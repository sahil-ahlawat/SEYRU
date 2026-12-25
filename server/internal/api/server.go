package api

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"
	"github.com/sahil-ahlawat/SEYRU/server/internal/attestation"
	"github.com/sahil-ahlawat/SEYRU/server/internal/auth"
	"github.com/sahil-ahlawat/SEYRU/server/internal/blob"
	"github.com/sahil-ahlawat/SEYRU/server/internal/config"
	"github.com/sahil-ahlawat/SEYRU/server/internal/metrics"
	"github.com/sahil-ahlawat/SEYRU/server/internal/push"
	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
	"github.com/sahil-ahlawat/SEYRU/server/internal/turn"
)

type Server struct {
	cfg       config.Config
	store     *store.SQLiteStore
	blobs     *blob.LocalBlobStore
	push      push.Dispatcher
	metrics   *metrics.AggregateMetrics
	logger    *slog.Logger
	verifier  *attestation.Verifier
	hub       *deliveryHub
	liveRelay *liveRelayLedger
}

func NewServer(
	cfg config.Config,
	st *store.SQLiteStore,
	blobs *blob.LocalBlobStore,
	pushDisp push.Dispatcher,
	logger *slog.Logger,
) *Server {
	verifier, err := attestation.NewVerifier(cfg.AttestationMode, cfg.AttestationProviderKey)
	if err != nil && logger != nil {
		logger.Warn("attestation_verifier_init_warning", "err", err.Error())
	}
	if st != nil {
		st.SetRouteCacheConfig(cfg.RouteCacheMaxEntries, cfg.RouteCacheTTL)
	}
	srv := &Server{
		cfg:      cfg,
		store:    st,
		blobs:    blobs,
		push:     pushDisp,
		metrics:  &metrics.AggregateMetrics{},
		logger:   logger,
		verifier: verifier,
		hub:      newDeliveryHub(cfg.MaxActiveStreams),
	}
	srv.liveRelay = newLiveRelayLedger(srv, cfg.LiveAckTimeout, cfg.MaxPendingLiveCount, cfg.MaxPendingLiveBytes)
	return srv
}

// Close stops background relay sweepers and flushes permitted Standard/High pending messages cleanly.
func (s *Server) Close(ctx context.Context) {
	if s.liveRelay != nil {
		s.liveRelay.Close(ctx)
	}
}

func (s *Server) PublicRouter() http.Handler {
	r := chi.NewRouter()
	r.Use(s.securityHeaders)
	registerCompanion(r)

	r.Get("/healthz", s.handleHealth)
	r.Get("/readyz", s.handleReady)

	r.Route("/v1", func(r chi.Router) {
		r.Post("/attestation/challenge", s.handleAttestationChallenge)
		r.Post("/routes", s.handleCreateRoute)
		r.Delete("/routes/{routeId}", s.handleDeleteRoute)
		r.Post("/challenges", s.handleCreateChallenge)

		r.Post("/invites", s.handleCreateInvite)
		r.Post("/invites/lookup", s.handleLookupInvite)
		r.Post("/invites/redeem", s.handleRedeemInvite)
		r.Post("/invites/{inviteId}/confirm", s.handleConfirmInvite)
		r.Post("/invites/{inviteId}/status", s.handleConfirmInvite)
		r.Post("/invites/{inviteId}/cancel", s.handleConfirmInvite)

		r.Post("/handles", s.handleUpsertHandle)
		r.Post("/handles/lookup", s.handleLookupHandle)
		r.Delete("/handles", s.handleDeleteHandle)

		r.Post("/envelopes", s.handlePostEnvelope)
		r.Get("/stream", s.handleStream)
		r.Get("/mux", s.handleMux)
		r.Post("/acks", s.handleAck)

		r.Post("/blobs", s.handleCreateBlob)
		r.Put("/blobs/{blobId}/chunks/{index}", s.handlePutChunk)
		r.Post("/blobs/{blobId}/finalize", s.handleFinalizeBlob)
		r.Get("/blobs/{blobId}/chunks/{index}", s.handleGetChunk)
		r.Delete("/blobs/{blobId}", s.handleDeleteBlob)

		r.Put("/push", s.handleUpsertPush)
		r.Delete("/push", s.handleDeletePush)

		r.Post("/calls", s.handleCreateCall)
		r.Post("/calls/{callId}/accept", s.handleAcceptCall)
		r.Post("/calls/{callId}/end", s.handleEndCall)
		r.Post("/turn", s.handleIssueTurn)

		r.Post("/reports", s.handleCreateReport)
		r.Get("/reports/{reportId}", s.handleGetReportStatus)
	})
	return r
}

func (s *Server) AdminRouter() http.Handler {
	r := chi.NewRouter()
	r.Use(s.securityHeaders)
	r.Get("/healthz", s.handleHealth)
	r.Get("/admin/v1/metrics", s.handleAdminMetrics)
	r.Get("/admin/v1/reports", s.handleAdminListReports)
	r.Post("/admin/v1/reports/{reportId}/decision", s.handleAdminReportDecision)
	return r
}

func (s *Server) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Frame-Options", "DENY")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	if err := s.store.Ping(r.Context()); err != nil {
		writeErr(w, http.StatusServiceUnavailable, "storage_unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ready"})
}

func (s *Server) clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	parsedPeer := net.ParseIP(strings.TrimSpace(host))
	// Only trust X-Real-IP supplied directly by the loopback reverse proxy (never X-Forwarded-For).
	if s.cfg.TrustLoopbackProxyIP && parsedPeer != nil && parsedPeer.IsLoopback() {
		if realIP := strings.TrimSpace(r.Header.Get("X-Real-IP")); realIP != "" {
			if parsedReal := net.ParseIP(realIP); parsedReal != nil {
				return parsedReal.String()
			}
		}
	}
	if parsedPeer != nil {
		return parsedPeer.String()
	}
	return "unknown"
}

func (s *Server) handleAttestationChallenge(w http.ResponseWriter, r *http.Request) {
	ip := s.clientIP(r)
	now := time.Now().UTC()
	allowed, err := s.store.CheckRateLimit(r.Context(), "attest:"+ip, 60, 1.0, now)
	if err != nil || !allowed {
		w.Header().Set("Retry-After", "10")
		writeErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	nonce, err := auth.NewOpaqueID()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	nowStr := now.Format(time.RFC3339Nano)
	expStr := now.Add(60 * time.Second).Format(time.RFC3339Nano)
	if err := s.store.SaveAttestationChallenge(r.Context(), nonce, nowStr, expStr); err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{
		"nonce":        nonce,
		"expiresAtUtc": expStr,
	})
}

func (s *Server) handleCreateRoute(w http.ResponseWriter, r *http.Request) {
	ip := s.clientIP(r)
	now := time.Now().UTC()
	allowed, err := s.store.CheckRateLimit(r.Context(), "bootstrap:"+ip, 120, 2.0, now)
	if err != nil || !allowed {
		w.Header().Set("Retry-After", "5")
		writeErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}

	var req struct {
		OwnerPubKey string             `json:"ownerPubKey"`
		Mode        string             `json:"mode"`
		Attestation *attestation.Proof `json:"attestation"`
	}
	if !readBoundedJSON(w, r, 32768, &req) {
		return
	}
	if req.OwnerPubKey == "" {
		writeErr(w, http.StatusBadRequest, "missing_owner_pubkey")
		return
	}
	if req.Mode == "" {
		req.Mode = "high"
	}
	if req.Mode != "standard" && req.Mode != "high" && req.Mode != "maximum" {
		writeErr(w, http.StatusBadRequest, "invalid_mode")
		return
	}
	if s.verifier == nil {
		writeErr(w, http.StatusServiceUnavailable, "attestation_unconfigured")
		return
	}
	if s.cfg.AttestationMode == attestation.ModeEnforced {
		if err := attestation.ValidateProofBinding(req.OwnerPubKey, req.Attestation); err != nil {
			writeErr(w, http.StatusUnauthorized, "attestation_failed")
			return
		}
		// Consume single-use server-issued challenge only after binding & PoP verify.
		if err := s.store.ConsumeAttestationChallenge(r.Context(), req.Attestation.Nonce, now); err != nil {
			writeErr(w, http.StatusUnauthorized, "attestation_challenge_invalid")
			return
		}
	}
	if err := s.verifier.VerifyProof(r.Context(), req.OwnerPubKey, req.Attestation); err != nil {
		if errors.Is(err, attestation.ErrAttestationUnconfigured) {
			writeErr(w, http.StatusServiceUnavailable, "attestation_unconfigured")
			return
		}
		writeErr(w, http.StatusUnauthorized, "attestation_failed")
		return
	}

	routeID, err := auth.NewOpaqueID()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	writeTok, err1 := auth.NewCapabilityToken()
	readTok, err2 := auth.NewCapabilityToken()
	pushTok, err3 := auth.NewCapabilityToken()
	if err1 != nil || err2 != nil || err3 != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}

	nowStr := now.Format(time.RFC3339Nano)
	expStr := now.Add(s.cfg.InactivityTTL).Format(time.RFC3339Nano)

	route := store.Route{
		RouteID:       routeID,
		OwnerPubKey:   req.OwnerPubKey,
		WriteDigest:   auth.DigestToken(s.cfg.CapabilityHMAC, writeTok),
		ReadDigest:    auth.DigestToken(s.cfg.CapabilityHMAC, readTok),
		PushDigest:    auth.DigestToken(s.cfg.CapabilityHMAC, pushTok),
		Mode:          req.Mode,
		QuotaBytes:    s.cfg.DefaultRouteQuota,
		CreatedAtUTC:  nowStr,
		LastActiveUTC: nowStr,
		ExpiresAtUTC:  expStr,
	}
	if err := s.store.CreateRoute(r.Context(), route); err != nil {
		writeErr(w, http.StatusInternalServerError, "create_route_failed")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"routeId":         routeID,
		"writeCapability": writeTok,
		"readCapability":  readTok,
		"pushCapability":  pushTok,
		"expiresAtUtc":    expStr,
		"quotaBytes":      route.QuotaBytes,
	})
}

func (s *Server) handleCreateChallenge(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RouteID   string `json:"routeId"`
		Operation string `json:"operation"`
	}
	if !readBoundedJSON(w, r, 2048, &req) {
		return
	}
	if req.RouteID == "" || req.Operation == "" {
		writeErr(w, http.StatusBadRequest, "invalid_request")
		return
	}
	nonce, err := auth.NewOpaqueID()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	exp := time.Now().UTC().Add(60 * time.Second).Format(time.RFC3339Nano)
	if err := s.store.SaveChallenge(r.Context(), nonce, req.RouteID, req.Operation, exp); err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{
		"nonce":        nonce,
		"expiresAtUtc": exp,
	})
}

func (s *Server) handleDeleteRoute(w http.ResponseWriter, r *http.Request) {
	routeID := chi.URLParam(r, "routeId")
	nonce := r.Header.Get("X-Seyru-Challenge-Nonce")
	sig := r.Header.Get("X-Seyru-Challenge-Sig")
	if routeID == "" || nonce == "" || sig == "" {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), routeID, now)
	if errors.Is(err, store.ErrGone) {
		writeJSON(w, http.StatusOK, map[string]any{"revoked": true})
		return
	}
	if err != nil {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err := s.store.ConsumeChallenge(r.Context(), nonce, routeID, "DELETE_ROUTE", now); err != nil {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err := auth.VerifyChallengeSignature(route.OwnerPubKey, "DELETE_ROUTE", routeID, nonce, sig); err != nil {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	blobPaths, err := s.store.RevokeRoute(r.Context(), routeID, now, s.cfg.InactivityTTL)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "revoke_failed")
		return
	}
	for _, p := range blobPaths {
		_ = s.blobs.RemoveBlob(p)
	}
	s.liveRelay.DropRoute(routeID)
	s.hub.revokeRoute(routeID)
	writeJSON(w, http.StatusOK, map[string]any{"revoked": true})
}

func (s *Server) handleCreateInvite(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		RouteID            string `json:"routeId"`
		InviteSecretDigest string `json:"inviteSecretDigestHex"`
		ShortCodeDigest    string `json:"shortCodeDigestHex"`
		CreatorBundleEnc   string `json:"creatorBundleEnc"`
	}
	if !readBoundedJSON(w, r, 16*1024, &req) {
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	digestBytes, err := hex.DecodeString(req.InviteSecretDigest)
	if err != nil || len(digestBytes) != 32 || req.CreatorBundleEnc == "" {
		writeErr(w, http.StatusBadRequest, "invalid_invite_payload")
		return
	}
	var shortCodeBytes []byte
	if strings.TrimSpace(req.ShortCodeDigest) != "" {
		sb, err := hex.DecodeString(strings.TrimSpace(req.ShortCodeDigest))
		if err != nil || len(sb) != 32 {
			writeErr(w, http.StatusBadRequest, "invalid_short_code_digest")
			return
		}
		shortCodeBytes = sb
	}
	inviteID, err := auth.NewOpaqueID()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	nowStr := now.Format(time.RFC3339Nano)
	expStr := now.Add(s.cfg.InviteTTL).Format(time.RFC3339Nano)
	err = s.store.CreateInvite(r.Context(), store.Invitation{
		InviteID:           inviteID,
		CreatorRouteID:     req.RouteID,
		InviteSecretDigest: digestBytes,
		ShortCodeDigest:    shortCodeBytes,
		CreatorBundleEnc:   req.CreatorBundleEnc,
		CreatedAtUTC:       nowStr,
		ExpiresAtUTC:       expStr,
	})
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			writeErr(w, http.StatusConflict, "short_code_collision")
			return
		}
		writeErr(w, http.StatusInternalServerError, "create_invite_failed")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{
		"inviteId":     inviteID,
		"expiresAtUtc": expStr,
	})
}

func (s *Server) handleLookupInvite(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	ip := s.clientIP(r)
	now := time.Now().UTC()
	// Rate-limit brute-force lookups on short Seyru IDs while allowing normal retries/NAT users: 60 attempts/min/IP.
	allowed, err := s.store.CheckRateLimit(r.Context(), "invite_lookup:"+ip, 60, 1.0, now)
	if err != nil || !allowed {
		w.Header().Set("Retry-After", "30")
		writeErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	var req struct {
		RouteID       string `json:"routeId"`
		CodeDigestHex string `json:"codeDigestHex"`
	}
	if !readBoundedJSON(w, r, 1024, &req) {
		return
	}
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	codeDigest, err := hex.DecodeString(strings.TrimSpace(req.CodeDigestHex))
	if err != nil || len(codeDigest) != 32 {
		writeErr(w, http.StatusBadRequest, "invalid_code_digest")
		return
	}
	inviteID, expStr, err := s.store.LookupInviteByCodeDigest(r.Context(), codeDigest, now)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrGone):
			writeErr(w, http.StatusGone, "invite_expired")
		case errors.Is(err, store.ErrConflict):
			writeErr(w, http.StatusConflict, "invite_unavailable")
		default:
			writeErr(w, http.StatusNotFound, "invite_not_found")
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"inviteId":     inviteID,
		"expiresAtUtc": expStr,
	})
}

func (s *Server) handleUpsertHandle(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		RouteID        string `json:"routeId"`
		CodeDigestHex  string `json:"codeDigestHex"`
		OwnerDigestHex string `json:"ownerDigestHex"`
		CardEnc        string `json:"cardEnc"`
	}
	if !readBoundedJSON(w, r, 4096, &req) {
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	codeDigest, err1 := hex.DecodeString(strings.TrimSpace(req.CodeDigestHex))
	ownerDigest, err2 := hex.DecodeString(strings.TrimSpace(req.OwnerDigestHex))
	if err1 != nil || len(codeDigest) != 32 || err2 != nil || len(ownerDigest) != 32 ||
		req.CardEnc == "" || len(req.CardEnc) > 2048 {
		writeErr(w, http.StatusBadRequest, "invalid_handle_payload")
		return
	}
	h := store.IdentityHandle{
		CodeDigest:   codeDigest,
		InboxRouteID: req.RouteID,
		OwnerDigest:  ownerDigest,
		CardEnc:      req.CardEnc,
		CreatedAtUTC: now.Format(time.RFC3339Nano),
	}
	if err := s.store.UpsertIdentityHandle(r.Context(), h); err != nil {
		if errors.Is(err, store.ErrConflict) {
			writeErr(w, http.StatusConflict, "handle_taken")
			return
		}
		writeErr(w, http.StatusInternalServerError, "handle_save_failed")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"registered": true, "createdAtUtc": h.CreatedAtUTC})
}

func (s *Server) handleLookupHandle(w http.ResponseWriter, r *http.Request) {
	ip := s.clientIP(r)
	now := time.Now().UTC()
	allowed, err := s.store.CheckRateLimit(r.Context(), "handle_lookup:"+ip, 60, 1.0, now)
	if err != nil || !allowed {
		w.Header().Set("Retry-After", "15")
		writeErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	var req struct {
		CodeDigestHex string `json:"codeDigestHex"`
	}
	if !readBoundedJSON(w, r, 1024, &req) {
		return
	}
	codeDigest, err := hex.DecodeString(strings.TrimSpace(req.CodeDigestHex))
	if err != nil || len(codeDigest) != 32 {
		writeErr(w, http.StatusBadRequest, "invalid_code_digest")
		return
	}
	h, err := s.store.LookupIdentityHandle(r.Context(), codeDigest)
	if err != nil {
		writeErr(w, http.StatusNotFound, "handle_not_found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"cardEnc":      h.CardEnc,
		"createdAtUtc": h.CreatedAtUTC,
	})
}

func (s *Server) handleDeleteHandle(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		RouteID       string `json:"routeId"`
		CodeDigestHex string `json:"codeDigestHex"`
		OwnerSecret   string `json:"ownerSecret"`
	}
	if !readBoundedJSON(w, r, 2048, &req) {
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	codeDigest, err := hex.DecodeString(strings.TrimSpace(req.CodeDigestHex))
	if err != nil || len(codeDigest) != 32 || req.OwnerSecret == "" {
		writeErr(w, http.StatusBadRequest, "invalid_handle_delete")
		return
	}
	sum := sha256.Sum256([]byte(req.OwnerSecret))
	if err := s.store.DeleteIdentityHandle(r.Context(), codeDigest, req.RouteID, sum[:]); err != nil {
		if errors.Is(err, store.ErrUnauthorized) {
			writeErr(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		writeErr(w, http.StatusNotFound, "handle_not_found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

func (s *Server) handleRedeemInvite(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		InviteID          string `json:"inviteId"`
		InviteSecret      string `json:"inviteSecret"`
		RedeemerRouteID   string `json:"redeemerRouteId"`
		RedeemerBundleEnc string `json:"redeemerBundleEnc"`
	}
	if !readBoundedJSON(w, r, 16*1024, &req) {
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RedeemerRouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	sum := sha256.Sum256([]byte(req.InviteSecret))
	inv, err := s.store.RedeemInvite(r.Context(), req.InviteID, sum[:], req.RedeemerRouteID, req.RedeemerBundleEnc, now)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrGone):
			writeErr(w, http.StatusGone, "invite_expired")
		case errors.Is(err, store.ErrConflict):
			writeErr(w, http.StatusConflict, "invite_unavailable")
		default:
			writeErr(w, http.StatusUnauthorized, "invite_invalid")
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"inviteId":         inv.InviteID,
		"creatorRouteId":   inv.CreatorRouteID,
		"creatorBundleEnc": inv.CreatorBundleEnc,
		"status":           inv.Status,
	})
}

func (s *Server) handleConfirmInvite(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	inviteID := chi.URLParam(r, "inviteId")
	var req struct {
		RouteID string `json:"routeId"`
	}
	if !readBoundedJSON(w, r, 2048, &req) {
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	var inv store.Invitation
	switch {
	case strings.HasSuffix(r.URL.Path, "/status"):
		inv, err = s.store.InspectInvite(r.Context(), inviteID, req.RouteID, now)
	case strings.HasSuffix(r.URL.Path, "/cancel"):
		if err := s.store.CancelInvite(r.Context(), inviteID, req.RouteID); err != nil {
			writeErr(w, http.StatusConflict, "invite_unavailable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"cancelled": true})
		return
	default:
		inv, err = s.store.ConfirmInvite(r.Context(), inviteID, req.RouteID, now)
	}
	if err != nil {
		writeErr(w, http.StatusConflict, "confirm_failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"inviteId":          inv.InviteID,
		"status":            inv.Status,
		"creatorConfirmed":  inv.CreatorConfirmed,
		"redeemerConfirmed": inv.RedeemerConfirmed,
		"redeemerRouteId":   inv.RedeemerRouteID,
		"redeemerBundleEnc": inv.RedeemerBundleEnc,
	})
}

func (s *Server) handlePostEnvelope(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	// Reject oversized envelopes BEFORE buffering (B01: <= 64 KiB payload + JSON wrapper)
	var req struct {
		RouteID       string `json:"routeId"`
		DeliveryID    string `json:"deliveryId"`
		PayloadBase64 string `json:"payloadBase64"`
		TTLSeconds    int64  `json:"ttlSeconds"`
		LiveOnly      bool   `json:"liveOnly"`
		WakeKind      string `json:"wakeKind"`
		MediaType     string `json:"mediaType,omitempty"`
	}
	if !readBoundedJSON(w, r, s.cfg.MaxEnvelopeBytes+8192, &req) {
		return
	}
	if req.RouteID == "" || req.DeliveryID == "" || req.PayloadBase64 == "" {
		writeErr(w, http.StatusBadRequest, "invalid_envelope")
		return
	}
	rawPayload, err := base64.StdEncoding.DecodeString(req.PayloadBase64)
	if err != nil || int64(len(rawPayload)) == 0 || int64(len(rawPayload)) > s.cfg.MaxEnvelopeBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "payload_too_large")
		return
	}

	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if errors.Is(err, store.ErrGone) {
		writeErr(w, http.StatusGone, "route_gone")
		return
	}
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.WriteDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	allowed, err := s.store.CheckRateLimit(r.Context(), "env:"+req.RouteID, 30, 5, now)
	if err != nil || !allowed {
		w.Header().Set("Retry-After", "2")
		writeErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}

	ttl := s.cfg.UnreadTTL
	if req.TTLSeconds > 0 && time.Duration(req.TTLSeconds)*time.Second < ttl {
		ttl = time.Duration(req.TTLSeconds) * time.Second
	}

	isLiveOnly := route.Mode == "maximum" || req.LiveOnly
	if isLiveOnly && req.MediaType != "" && req.MediaType != "text" {
		writeErr(w, http.StatusUnprocessableEntity, "unsupported_live_media")
		return
	}

	payloadSHA := sha256.Sum256(rawPayload)
	expLiveAt := now.Add(ttl)
	if isLiveOnly {
		expLiveAt = now.Add(30 * time.Second)
	}
	expLiveStr := expLiveAt.Format(time.RFC3339Nano)

	// Online-first memory relay across ALL privacy modes:
	// Zero SQLite INSERT/UPDATE/DELETE and zero push notifications when peer is active on /v1/mux or /v1/stream.
	if s.hub.hasActiveSubscriber(req.RouteID) {
		staged, deduped, full, stErr := s.liveRelay.TryStage(
			req.RouteID,
			req.DeliveryID,
			rawPayload,
			payloadSHA,
			now,
			ttl,
			req.WakeKind,
			!isLiveOnly,
		)
		if stErr != nil {
			writeErr(w, http.StatusConflict, "delivery_id_conflict")
			return
		}
		if deduped {
			s.metrics.EnvelopesDeduped.Add(1)
			writeJSON(w, http.StatusAccepted, map[string]any{
				"routeId":       req.RouteID,
				"deliveryId":    req.DeliveryID,
				"seq":           0,
				"deduped":       true,
				"liveOnly":      isLiveOnly,
				"liveRelay":     true,
				"deliveryState": "awaiting_ack",
				"expiresAtUtc":  expLiveStr,
			})
			return
		}
		if staged {
			delivered, overflowed := s.hub.deliverLiveOnly(req.RouteID, liveMessage{
				RouteID:           req.RouteID,
				DeliveryID:        req.DeliveryID,
				PayloadCiphertext: rawPayload,
				CreatedAtUTC:      now.Format(time.RFC3339Nano),
				ExpiresAtUTC:      expLiveStr,
				LiveOnly:          isLiveOnly,
				LiveRelay:         true,
			})
			if delivered > 0 {
				s.metrics.EnvelopesAccepted.Add(1)
				writeJSON(w, http.StatusAccepted, map[string]any{
					"routeId":       req.RouteID,
					"deliveryId":    req.DeliveryID,
					"seq":           0,
					"deduped":       false,
					"liveOnly":      isLiveOnly,
					"liveRelay":     true,
					"deliveryState": "awaiting_ack",
					"expiresAtUtc":  expLiveStr,
				})
				return
			}
			// Socket closed concurrently before enqueue; cancel live stage cleanly.
			s.liveRelay.AbortUnsent(req.RouteID, req.DeliveryID)
			if isLiveOnly {
				if overflowed {
					writeErr(w, http.StatusServiceUnavailable, "live_backpressure_full")
					return
				}
				writeErr(w, http.StatusConflict, "peer_offline_live_only")
				return
			}
		} else if isLiveOnly && full {
			writeErr(w, http.StatusServiceUnavailable, "live_backpressure_full")
			return
		}
	} else if isLiveOnly {
		writeErr(w, http.StatusConflict, "peer_offline_live_only")
		return
	}

	if isLiveOnly {
		writeErr(w, http.StatusConflict, "peer_offline_live_only")
		return
	}

	stored, deduped, err := s.store.EnqueueEnvelope(r.Context(), store.Envelope{
		RouteID:           req.RouteID,
		DeliveryID:        req.DeliveryID,
		PayloadCiphertext: rawPayload,
		CreatedAtUTC:      now.Format(time.RFC3339Nano),
		ExpiresAtUTC:      now.Add(ttl).Format(time.RFC3339Nano),
	}, now, s.cfg.InactivityTTL)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrPayloadMismatch):
			writeErr(w, http.StatusConflict, "delivery_id_conflict")
		case errors.Is(err, store.ErrQuotaExceeded):
			writeErr(w, http.StatusRequestEntityTooLarge, "quota_exceeded")
		default:
			writeErr(w, http.StatusInternalServerError, "enqueue_failed")
		}
		return
	}

	if deduped {
		s.metrics.EnvelopesDeduped.Add(1)
	} else {
		s.metrics.EnvelopesAccepted.Add(1)
		s.hub.notifyDurable(stored.RouteID)
		if route.Mode != "maximum" {
			if pm, pErr := s.store.GetPushMapping(r.Context(), req.RouteID); pErr == nil && pm.PushEnabled {
				kind := push.WakeMessage
				if req.WakeKind == "call" {
					kind = push.WakeCall
				}
				_ = s.push.SendWake(r.Context(), pm.Platform, pm.TokenOpaque, kind)
			}
		}
	}

	writeJSON(w, http.StatusAccepted, map[string]any{
		"routeId":       stored.RouteID,
		"deliveryId":    stored.DeliveryID,
		"seq":           stored.Seq,
		"deduped":       deduped,
		"deliveryState": "queued",
		"expiresAtUtc":  stored.ExpiresAtUTC,
	})
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	routeID := r.Header.Get("X-Seyru-Route-Id")
	if !ok || routeID == "" {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), routeID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	afterSeq := parseAfterSeqHeader(r)
	sess, err := s.hub.newSession(
		r.Context(),
		"stream",
		1,
		s.cfg.MaxSessionLiveCount,
		s.cfg.MaxSessionLiveBytes,
	)
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, "too_many_streams")
		return
	}

	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		s.hub.removeSession(sess)
		return
	}
	conn.SetReadLimit(maxWSReadBytes)
	defer func() {
		orphaned := s.hub.removeSession(sess)
		_ = conn.Close(websocket.StatusNormalClosure, "closed")
		for _, rid := range orphaned {
			s.liveRelay.FallbackRoute(rid)
		}
	}()

	s.metrics.ActiveStreams.Add(1)
	defer s.metrics.ActiveStreams.Add(-1)

	if _, err := s.hub.subscribe(sess, route, afterSeq, true); err != nil {
		return
	}

	go s.runLegacyStreamReader(sess, conn)
	s.runSessionWriter(sess, conn)
}

func (s *Server) acknowledgeRoute(ctx context.Context, routeID string, deliveryIDs []string) (int64, error) {
	ackedRAM, remaining := s.liveRelay.Ack(routeID, deliveryIDs, time.Now().UTC())
	if len(remaining) == 0 {
		return ackedRAM, nil
	}
	deletedDB, err := s.store.AckEnvelopes(ctx, routeID, remaining)
	if err != nil {
		return ackedRAM, err
	}
	return ackedRAM + deletedDB, nil
}

func (s *Server) handleAck(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		RouteID     string   `json:"routeId"`
		DeliveryIDs []string `json:"deliveryIds"`
	}
	if !readBoundedJSON(w, r, 16*1024, &req) {
		return
	}
	route, err := s.store.GetRoute(r.Context(), req.RouteID, time.Now().UTC())
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	acked, err := s.acknowledgeRoute(r.Context(), req.RouteID, req.DeliveryIDs)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "ack_failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"acknowledged": acked})
}

func (s *Server) handleCreateBlob(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		RouteID        string `json:"routeId"`
		SizeBytes      int64  `json:"sizeBytes"`
		SHA256Expected string `json:"sha256Expected"`
	}
	if !readBoundedJSON(w, r, 4096, &req) {
		return
	}
	if req.SizeBytes <= 0 || req.SizeBytes > s.cfg.MaxBlobBytes || req.SHA256Expected == "" {
		writeErr(w, http.StatusRequestEntityTooLarge, "invalid_blob_size")
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.WriteDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if route.Mode == "maximum" {
		writeErr(w, http.StatusUnprocessableEntity, "unsupported_live_media")
		return
	}
	if err := s.blobs.HasDiskHeadroom(s.cfg.MinFreeDiskBytes, req.SizeBytes); err != nil {
		writeErr(w, http.StatusInsufficientStorage, "disk_headroom_exceeded")
		return
	}
	blobID, err := auth.NewOpaqueID()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	relPath, err := s.blobs.NewUnpredictableRelPath()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	upTok, err1 := auth.NewCapabilityToken()
	dlTok, err2 := auth.NewCapabilityToken()
	delTok, err3 := auth.NewCapabilityToken()
	if err1 != nil || err2 != nil || err3 != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}

	exp := now.Add(s.cfg.UnreadTTL).Format(time.RFC3339Nano)
	err = s.store.CreateBlobLease(r.Context(), store.BlobLease{
		BlobID:         blobID,
		RouteID:        req.RouteID,
		UploadDigest:   auth.DigestToken(s.cfg.CapabilityHMAC, upTok),
		DownloadDigest: auth.DigestToken(s.cfg.CapabilityHMAC, dlTok),
		DeleteDigest:   auth.DigestToken(s.cfg.CapabilityHMAC, delTok),
		ReservedBytes:  req.SizeBytes,
		SHA256Expected: req.SHA256Expected,
		StorageRelPath: relPath,
		CreatedAtUTC:   now.Format(time.RFC3339Nano),
		ExpiresAtUTC:   exp,
	})
	if err != nil {
		if errors.Is(err, store.ErrQuotaExceeded) {
			writeErr(w, http.StatusRequestEntityTooLarge, "quota_exceeded")
			return
		}
		writeErr(w, http.StatusInternalServerError, "blob_create_failed")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{
		"blobId":        blobID,
		"uploadToken":   upTok,
		"downloadToken": dlTok,
		"deleteToken":   delTok,
		"expiresAtUtc":  exp,
	})
}

func (s *Server) handlePutChunk(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	blobID := chi.URLParam(r, "blobId")
	idx, err := strconv.Atoi(chi.URLParam(r, "index"))
	if err != nil || idx < 0 {
		writeErr(w, http.StatusBadRequest, "invalid_chunk_index")
		return
	}
	now := time.Now().UTC()
	lease, err := s.store.GetBlobLease(r.Context(), blobID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, lease.UploadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	maxRemain := lease.ReservedBytes - lease.UploadedBytes
	if maxRemain <= 0 {
		writeErr(w, http.StatusRequestEntityTooLarge, "exceeds_reserved_size")
		return
	}
	if maxRemain > 1024*1024 {
		maxRemain = 1024 * 1024
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxRemain+1)
	written, shaHex, err := s.blobs.WriteChunkStream(lease.StorageRelPath, idx, r.Body, maxRemain)
	if err != nil {
		if errors.Is(err, blob.ErrChunkTooLarge) {
			writeErr(w, http.StatusRequestEntityTooLarge, "exceeds_reserved_size")
			return
		}
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeErr(w, http.StatusRequestEntityTooLarge, "chunk_too_large")
			return
		}
		writeErr(w, http.StatusInternalServerError, "chunk_write_failed")
		return
	}
	if err := s.store.RecordBlobChunk(r.Context(), blobID, idx, written, shaHex); err != nil {
		writeErr(w, http.StatusInternalServerError, "chunk_record_failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"chunkIndex": idx, "bytes": written})
}

func (s *Server) handleFinalizeBlob(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	blobID := chi.URLParam(r, "blobId")
	lease, err := s.store.GetBlobLease(r.Context(), blobID, time.Now().UTC())
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, lease.UploadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if lease.UploadedBytes != lease.ReservedBytes {
		writeErr(w, http.StatusConflict, "incomplete_blob")
		return
	}
	if err := s.store.FinalizeBlobLease(r.Context(), blobID); err != nil {
		writeErr(w, http.StatusInternalServerError, "finalize_failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"finalized": true})
}

func (s *Server) handleGetChunk(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	blobID := chi.URLParam(r, "blobId")
	idx, err := strconv.Atoi(chi.URLParam(r, "index"))
	if err != nil || idx < 0 {
		writeErr(w, http.StatusBadRequest, "invalid_chunk_index")
		return
	}
	lease, err := s.store.GetBlobLease(r.Context(), blobID, time.Now().UTC())
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, lease.DownloadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	f, sz, err := s.blobs.OpenChunk(lease.StorageRelPath, idx)
	if err != nil {
		writeErr(w, http.StatusNotFound, "chunk_not_found")
		return
	}
	defer func() { _ = f.Close() }()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(sz, 10))
	w.WriteHeader(http.StatusOK)
	buf := make([]byte, 32*1024)
	_, _ = io.CopyBuffer(w, f, buf)
}

func (s *Server) handleDeleteBlob(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	blobID := chi.URLParam(r, "blobId")
	lease, err := s.store.GetBlobLease(r.Context(), blobID, time.Now().UTC())
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, lease.DeleteDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	relPath, err := s.store.DeleteBlobLease(r.Context(), blobID)
	if err == nil {
		_ = s.blobs.RemoveBlob(relPath)
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleUpsertPush(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		RouteID     string `json:"routeId"`
		Platform    string `json:"platform"`
		TokenOpaque string `json:"tokenOpaque"`
		PushEnabled bool   `json:"pushEnabled"`
	}
	if !readBoundedJSON(w, r, 4096, &req) {
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.PushDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if req.Platform != "apns" && req.Platform != "fcm" {
		writeErr(w, http.StatusBadRequest, "invalid_platform")
		return
	}
	err = s.store.UpsertPushMapping(r.Context(), store.PushMapping{
		RouteID:     req.RouteID,
		Platform:    req.Platform,
		TokenOpaque: req.TokenOpaque,
		PushEnabled: req.PushEnabled,
		UpdatedAt:   now.Format(time.RFC3339Nano),
		ExpiresAt:   now.Add(s.cfg.InactivityTTL).Format(time.RFC3339Nano),
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "push_update_failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"updated": true})
}

func (s *Server) handleDeletePush(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	routeID := r.Header.Get("X-Seyru-Route-Id")
	route, err := s.store.GetRoute(r.Context(), routeID, time.Now().UTC())
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.PushDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	_ = s.store.DeletePushMapping(r.Context(), routeID)
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true})
}

func (s *Server) handleCreateCall(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		CallerRouteID string `json:"callerRouteId"`
		CalleeRouteID string `json:"calleeRouteId"`
	}
	if !readBoundedJSON(w, r, 4096, &req) {
		return
	}
	if req.CallerRouteID == "" || req.CalleeRouteID == "" || req.CallerRouteID == req.CalleeRouteID {
		writeErr(w, http.StatusBadRequest, "invalid_call_routes")
		return
	}
	now := time.Now().UTC()
	caller, err := s.store.GetRoute(r.Context(), req.CallerRouteID, now)
	if err != nil || (!auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, caller.ReadDigest) &&
		!auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, caller.WriteDigest)) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if _, err := s.store.GetRoute(r.Context(), req.CalleeRouteID, now); err != nil {
		writeErr(w, http.StatusNotFound, "callee_unavailable")
		return
	}
	callID, err := auth.NewOpaqueID()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	expStr := now.Add(30 * time.Second).Format(time.RFC3339Nano)
	if err := s.store.CreateCall(r.Context(), store.CallSession{
		CallID:        callID,
		CallerRouteID: req.CallerRouteID,
		CalleeRouteID: req.CalleeRouteID,
		Status:        "ringing",
		CreatedAtUTC:  now.Format(time.RFC3339Nano),
		ExpiresAtUTC:  expStr,
	}); err != nil {
		writeErr(w, http.StatusInternalServerError, "create_call_failed")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{
		"callId":       callID,
		"status":       "ringing",
		"expiresAtUtc": expStr,
	})
}

func (s *Server) handleAcceptCall(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	callID := chi.URLParam(r, "callId")
	var req struct {
		RouteID string `json:"routeId"`
	}
	if !readBoundedJSON(w, r, 2048, &req) {
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	expStr := now.Add(5 * time.Minute).Format(time.RFC3339Nano)
	cs, err := s.store.AcceptCall(r.Context(), callID, req.RouteID, now, expStr)
	if err != nil {
		writeErr(w, http.StatusConflict, "call_accept_failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"callId":       cs.CallID,
		"status":       cs.Status,
		"expiresAtUtc": cs.ExpiresAtUTC,
	})
}

func (s *Server) handleEndCall(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	callID := chi.URLParam(r, "callId")
	var req struct {
		RouteID string `json:"routeId"`
	}
	if !readBoundedJSON(w, r, 2048, &req) {
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || (!auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) &&
		!auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.WriteDigest)) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err := s.store.EndCall(r.Context(), callID, req.RouteID); err != nil {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ended"})
}

func (s *Server) handleIssueTurn(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	var req struct {
		RouteID string `json:"routeId"`
		CallID  string `json:"callId"`
	}
	if !readBoundedJSON(w, r, 2048, &req) {
		return
	}
	if req.RouteID == "" || req.CallID == "" {
		writeErr(w, http.StatusBadRequest, "missing_route_or_call")
		return
	}
	now := time.Now().UTC()
	route, err := s.store.GetRoute(r.Context(), req.RouteID, now)
	if err != nil || (!auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.ReadDigest) &&
		!auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, route.WriteDigest)) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if _, err := s.store.VerifyAcceptedCallParticipant(r.Context(), req.CallID, req.RouteID, now); err != nil {
		writeErr(w, http.StatusForbidden, "call_not_accepted_or_expired")
		return
	}
	allowed, err := s.store.CheckRateLimit(r.Context(), "turn:"+req.RouteID, 6, 0.1, now)
	if err != nil || !allowed {
		w.Header().Set("Retry-After", "10")
		writeErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	creds, err := turn.IssueCredentials(s.cfg.TurnSecret, s.cfg.TurnHost, s.cfg.TurnPort, s.cfg.TurnTLSPort, 60*time.Second, now)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "turn_failed")
		return
	}
	s.metrics.TurnIssued.Add(1)
	writeJSON(w, http.StatusOK, creds)
}

func (s *Server) handleCreateReport(w http.ResponseWriter, r *http.Request) {
	var req struct {
		RouteID           string   `json:"routeId"`
		Reason            string   `json:"reason"`
		AuthorizedPreview string   `json:"authorizedPreview"`
		DeliveryIDs       []string `json:"deliveryIds"`
	}
	if !readBoundedJSON(w, r, 16*1024, &req) {
		return
	}
	if req.RouteID == "" || len(req.Reason) < 5 {
		writeErr(w, http.StatusBadRequest, "invalid_report")
		return
	}
	now := time.Now().UTC()
	allowed, err := s.store.CheckRateLimit(r.Context(), "report:"+req.RouteID, 3, 0.01, now)
	if err != nil || !allowed {
		writeErr(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	reportID, err := auth.NewOpaqueID()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	statusTok, err := auth.NewCapabilityToken()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal_error")
		return
	}
	evBytes, _ := json.Marshal(map[string]any{
		"authorizedPreview": req.AuthorizedPreview,
		"deliveryIds":       req.DeliveryIDs,
	})
	err = s.store.CreateReport(r.Context(), store.ReportCase{
		ReportID:       reportID,
		RouteID:        req.RouteID,
		StatusDigest:   auth.DigestToken(s.cfg.CapabilityHMAC, statusTok),
		Reason:         req.Reason,
		EvidenceJSON:   string(evBytes),
		Status:         "open",
		CreatedAtUTC:   now.Format(time.RFC3339Nano),
		DeleteAfterUTC: now.Add(s.cfg.ReportTTL).Format(time.RFC3339Nano),
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "report_failed")
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{
		"reportId":    reportID,
		"statusToken": statusTok,
		"status":      "open",
	})
}

func (s *Server) handleGetReportStatus(w http.ResponseWriter, r *http.Request) {
	tok, ok := auth.ParseBearer(r.Header.Get("Authorization"))
	if !ok {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	reportID := chi.URLParam(r, "reportId")
	rc, err := s.store.GetReport(r.Context(), reportID)
	if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, tok, rc.StatusDigest) {
		writeErr(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"reportId":       rc.ReportID,
		"status":         rc.Status,
		"deleteAfterUtc": rc.DeleteAfterUTC,
	})
}

func (s *Server) handleAdminMetrics(w http.ResponseWriter, r *http.Request) {
	sqlSnap := s.store.SQLStats()
	var stats store.AggregateStats
	if r.URL.Query().Get("fast") != "1" {
		stats, _ = s.store.AggregateStats(r.Context(), time.Now().UTC())
	}
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	writeJSON(w, http.StatusOK, map[string]any{
		"counters":   s.metrics.Snapshot(),
		"store":      stats,
		"sql":        sqlSnap,
		"routeCache": s.store.RouteCacheMetrics(),
		"liveRelay":  s.liveRelay.stats(),
		"runtime": map[string]any{
			"goroutines":     runtime.NumGoroutine(),
			"heapAllocBytes": mem.HeapAlloc,
			"heapInuseBytes": mem.HeapInuse,
			"sysBytes":       mem.Sys,
		},
	})
}

func (s *Server) handleAdminListReports(w http.ResponseWriter, r *http.Request) {
	reports, err := s.store.ListReportsForAdmin(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "admin_query_failed")
		return
	}
	out := make([]map[string]string, 0, len(reports))
	for _, rc := range reports {
		out = append(out, map[string]string{
			"reportId":       rc.ReportID,
			"routeId":        rc.RouteID,
			"reason":         rc.Reason,
			"status":         rc.Status,
			"createdAtUtc":   rc.CreatedAtUTC,
			"deleteAfterUtc": rc.DeleteAfterUTC,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"reports": out})
}

func (s *Server) handleAdminReportDecision(w http.ResponseWriter, r *http.Request) {
	reportID := chi.URLParam(r, "reportId")
	var req struct {
		Actor       string `json:"actor"`
		Status      string `json:"status"`
		RevokeRoute bool   `json:"revokeRoute"`
	}
	if !readBoundedJSON(w, r, 4096, &req) {
		return
	}
	if req.Actor == "" || (req.Status != "reviewing" && req.Status != "actioned" && req.Status != "dismissed" && req.Status != "appealed") {
		writeErr(w, http.StatusBadRequest, "invalid_decision")
		return
	}
	now := time.Now().UTC()
	if err := s.store.UpdateReportDecision(r.Context(), reportID, req.Actor, req.Status, now); err != nil {
		writeErr(w, http.StatusNotFound, "report_not_found")
		return
	}
	if req.RevokeRoute {
		if rc, err := s.store.GetReport(r.Context(), reportID); err == nil {
			paths, _ := s.store.RevokeRoute(r.Context(), rc.RouteID, now, s.cfg.InactivityTTL)
			for _, p := range paths {
				_ = s.blobs.RemoveBlob(p)
			}
			s.liveRelay.DropRoute(rc.RouteID)
			s.hub.revokeRoute(rc.RouteID)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"updated": true, "status": req.Status})
}

func readBoundedJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeErr(w, http.StatusRequestEntityTooLarge, "body_too_large")
			return false
		}
		writeErr(w, http.StatusBadRequest, "invalid_json")
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeErr(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}
