package api_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/sahil-ahlawat/SEYRU/server/internal/api"
	"github.com/sahil-ahlawat/SEYRU/server/internal/attestation"
	"github.com/sahil-ahlawat/SEYRU/server/internal/blob"
	"github.com/sahil-ahlawat/SEYRU/server/internal/config"
	"github.com/sahil-ahlawat/SEYRU/server/internal/push"
	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
	"github.com/sahil-ahlawat/SEYRU/server/migrations"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type testEnv struct {
	srv      *api.Server
	pub      *httptest.Server
	admin    *httptest.Server
	store    *store.SQLiteStore
	blobs    *blob.LocalBlobStore
	pushDisp *push.NoopRecordingDispatcher
	dbPath   string
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	blobDir := filepath.Join(dir, "blobs")

	st, err := store.OpenSQLite(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	// T01: verify up -> down -> up migrations cleanly (v1 + v2)
	ctx := context.Background()
	if err := st.ApplyMigrationSQL(ctx, 1, migrations.InitialUpSQL); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyMigrationSQL(ctx, 2, migrations.CallsAndAttestationUpSQL); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyMigrationSQL(ctx, 3, migrations.DeliveryDedupUpSQL); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyMigrationSQL(ctx, 0, migrations.DeliveryDedupDownSQL); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyMigrationSQL(ctx, 0, migrations.CallsAndAttestationDownSQL); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyMigrationSQL(ctx, 0, migrations.InitialDownSQL); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyMigrationSQL(ctx, 1, migrations.InitialUpSQL); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyMigrationSQL(ctx, 2, migrations.CallsAndAttestationUpSQL); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyMigrationSQL(ctx, 3, migrations.DeliveryDedupUpSQL); err != nil {
		t.Fatal(err)
	}

	bs, err := blob.NewLocalBlobStore(blobDir)
	if err != nil {
		t.Fatal(err)
	}
	pd := &push.NoopRecordingDispatcher{}
	t.Setenv("SEYRU_TURN_ENABLE_PLAIN", "")
	t.Setenv("SEYRU_TURN_PORT", "3478")
	cfg := config.LoadFromEnv()
	cfg.DBPath = dbPath
	cfg.BlobDir = blobDir
	cfg.CapabilityHMAC = []byte("0123456789abcdef0123456789abcdef")
	cfg.TurnSecret = "test-turn-secret"
	cfg.TurnHost = "coturn.varjiis.com"
	cfg.AttestationMode = "dev_isolated"

	srv := api.NewServer(cfg, st, bs, pd, slog.New(slog.NewTextHandler(io.Discard, nil)))
	pub := httptest.NewServer(srv.PublicRouter())
	admin := httptest.NewServer(srv.AdminRouter())

	t.Cleanup(func() {
		pub.Close()
		admin.Close()
		_ = st.Close()
	})
	return &testEnv{srv: srv, pub: pub, admin: admin, store: st, blobs: bs, pushDisp: pd, dbPath: dbPath}
}

type routeCreds struct {
	RouteID         string `json:"routeId"`
	WriteCapability string `json:"writeCapability"`
	ReadCapability  string `json:"readCapability"`
	PushCapability  string `json:"pushCapability"`
	PrivKey         ed25519.PrivateKey
	PubKeyB64       string
}

func (e *testEnv) createRoute(t *testing.T, mode string) routeCreds {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.RawURLEncoding.EncodeToString(pub)
	res, body := doJSON(t, http.MethodPost, e.pub.URL+"/v1/routes", "", map[string]string{
		"ownerPubKey": pubB64,
		"mode":        mode,
	})
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("createRoute status %d: %s", res.StatusCode, body)
	}
	var c routeCreds
	if err := json.Unmarshal(body, &c); err != nil {
		t.Fatal(err)
	}
	c.PrivKey = priv
	c.PubKeyB64 = pubB64
	return c
}

func doJSON(t *testing.T, method, url, bearer string, payload any) (*http.Response, []byte) {
	t.Helper()
	var reader io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

func TestScopedCapabilitiesAndNegativeCases(t *testing.T) {
	env := newTestEnv(t)
	alice := env.createRoute(t, "high")
	bob := env.createRoute(t, "high")

	// Read capability MUST NOT post envelopes
	resp, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", alice.ReadCapability, map[string]any{
		"routeId":       alice.RouteID,
		"deliveryId":    "deliv-read-cannot-write-01",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("ciphertext")),
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when using read token to write, got %d", resp.StatusCode)
	}

	// Cross-route isolation: Bob's write token cannot write to Alice's route
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", bob.WriteCapability, map[string]any{
		"routeId":       alice.RouteID,
		"deliveryId":    "deliv-cross-route-01",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("ciphertext")),
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for cross-route write, got %d", resp.StatusCode)
	}

	// Oversized envelope (>64 KiB) rejected before buffering
	oversized := make([]byte, 65*1024)
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", alice.WriteCapability, map[string]any{
		"routeId":       alice.RouteID,
		"deliveryId":    "deliv-too-big-01",
		"payloadBase64": base64.StdEncoding.EncodeToString(oversized),
	})
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized envelope, got %d", resp.StatusCode)
	}
}

func TestInviteConcurrencyAndMutualConfirmation(t *testing.T) {
	env := newTestEnv(t)
	alice := env.createRoute(t, "high")
	bob := env.createRoute(t, "high")
	eve := env.createRoute(t, "high")

	secret := "high-entropy-invite-secret-256-bits-mock-token"
	secretSum := sha256.Sum256([]byte(secret))
	resp, body := doJSON(t, http.MethodPost, env.pub.URL+"/v1/invites", alice.ReadCapability, map[string]string{
		"routeId":               alice.RouteID,
		"inviteSecretDigestHex": hex.EncodeToString(secretSum[:]),
		"creatorBundleEnc":      "enc-bundle-alice",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create invite failed %d: %s", resp.StatusCode, body)
	}
	var inv struct {
		InviteID string `json:"inviteId"`
	}
	_ = json.Unmarshal(body, &inv)

	// Self-redemption must fail
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/invites/redeem", alice.ReadCapability, map[string]string{
		"inviteId":          inv.InviteID,
		"inviteSecret":      secret,
		"redeemerRouteId":   alice.RouteID,
		"redeemerBundleEnc": "self",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on self-redeem, got %d", resp.StatusCode)
	}

	// Concurrent redemption: Bob vs Eve, exactly one must succeed
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i, actor := range []routeCreds{bob, eve} {
		wg.Add(1)
		go func(idx int, c routeCreds) {
			defer wg.Done()
			r, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/invites/redeem", c.ReadCapability, map[string]string{
				"inviteId":          inv.InviteID,
				"inviteSecret":      secret,
				"redeemerRouteId":   c.RouteID,
				"redeemerBundleEnc": "enc-bundle-peer",
			})
			codes[idx] = r.StatusCode
		}(i, actor)
	}
	wg.Wait()
	if !((codes[0] == http.StatusOK && codes[1] == http.StatusConflict) ||
		(codes[1] == http.StatusOK && codes[0] == http.StatusConflict)) {
		t.Fatalf("expected exactly one 200 and one 409, got %v", codes)
	}
}

func TestEnvelopeDedupStreamAckPushAndCanaryScan(t *testing.T) {
	env := newTestEnv(t)
	alice := env.createRoute(t, "high")

	// Register push mapping
	resp, _ := doJSON(t, http.MethodPut, env.pub.URL+"/v1/push", alice.PushCapability, map[string]any{
		"routeId":     alice.RouteID,
		"platform":    "fcm",
		"tokenOpaque": "fcm-opaque-token",
		"pushEnabled": true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("push register failed: %d", resp.StatusCode)
	}

	ciphertext := []byte("sealed-e2ee-envelope-no-canary-leak")
	payloadB64 := base64.StdEncoding.EncodeToString(ciphertext)

	// Send initial envelope
	resp, body := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", alice.WriteCapability, map[string]any{
		"routeId":       alice.RouteID,
		"deliveryId":    "deliv-idempotent-1",
		"payloadBase64": payloadB64,
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("post envelope failed: %d %s", resp.StatusCode, body)
	}

	// Retry identical deliveryId + payload -> deduped=true
	resp, body = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", alice.WriteCapability, map[string]any{
		"routeId":       alice.RouteID,
		"deliveryId":    "deliv-idempotent-1",
		"payloadBase64": payloadB64,
	})
	if resp.StatusCode != http.StatusAccepted || !strings.Contains(string(body), `"deduped":true`) {
		t.Fatalf("expected deduped=true, got %d %s", resp.StatusCode, body)
	}

	// Retry same deliveryId with DIFFERENT payload -> 409 Conflict
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", alice.WriteCapability, map[string]any{
		"routeId":       alice.RouteID,
		"deliveryId":    "deliv-idempotent-1",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("tampered")),
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on mismatched retry, got %d", resp.StatusCode)
	}

	// Verify generic "New message" wake event fired without plaintext
	wakes := env.pushDisp.Snapshot()
	if len(wakes) != 1 || wakes[0].Alert != "New message" {
		t.Fatalf("expected generic New message wake, got %+v", wakes)
	}

	// Connect WSS stream via Authorization header (never URL secret) and receive queued envelope
	wsURL := "ws" + strings.TrimPrefix(env.pub.URL, "http") + "/v1/stream"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization":   []string{"Bearer " + alice.ReadCapability},
			"X-Seyru-Route-Id": []string{alice.RouteID},
		},
	})
	if err != nil {
		t.Fatalf("ws dial failed: %v", err)
	}
	_, msgBytes, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("ws read failed: %v", err)
	}
	_ = conn.Close(websocket.StatusNormalClosure, "done")
	if !strings.Contains(string(msgBytes), "deliv-idempotent-1") {
		t.Fatalf("expected envelope in stream, got %s", msgBytes)
	}

	// ACK deletes envelope idempotently
	resp, body = doJSON(t, http.MethodPost, env.pub.URL+"/v1/acks", alice.ReadCapability, map[string]any{
		"routeId":     alice.RouteID,
		"deliveryIds": []string{"deliv-idempotent-1"},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"acknowledged":1`) {
		t.Fatalf("expected acknowledged:1, got %d %s", resp.StatusCode, body)
	}

	// Verify SQLite DB contains zero unencrypted capability strings
	dbBytes, err := os.ReadFile(env.dbPath)
	if err == nil && bytes.Contains(dbBytes, []byte(alice.WriteCapability)) {
		t.Fatalf("raw bearer capability leaked into SQLite database")
	}
}

func TestBlobLifecycleTurnChallengeRevokeAndModeration(t *testing.T) {
	env := newTestEnv(t)
	maxRoute := env.createRoute(t, "maximum")
	alice := env.createRoute(t, "high")

	// Maximum mode rejects offline envelope when no stream is connected
	resp, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", maxRoute.WriteCapability, map[string]any{
		"routeId":       maxRoute.RouteID,
		"deliveryId":    "max-offline-reject",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("cipher")),
		"liveOnly":      true,
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for offline maximum mode, got %d", resp.StatusCode)
	}

	// Maximum mode MUST reject durable blob leases (no persistent media storage)
	chunk := []byte("encrypted-media-chunk-0")
	sum := sha256.Sum256(chunk)
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/blobs", maxRoute.WriteCapability, map[string]any{
		"routeId":        maxRoute.RouteID,
		"sizeBytes":      len(chunk),
		"sha256Expected": hex.EncodeToString(sum[:]),
	})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for blob lease on maximum route, got %d", resp.StatusCode)
	}

	// Blob scoped tokens (high mode)
	resp, body := doJSON(t, http.MethodPost, env.pub.URL+"/v1/blobs", alice.WriteCapability, map[string]any{
		"routeId":        alice.RouteID,
		"sizeBytes":      len(chunk),
		"sha256Expected": hex.EncodeToString(sum[:]),
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create blob failed %d: %s", resp.StatusCode, body)
	}
	var blobInfo struct {
		BlobID        string `json:"blobId"`
		UploadToken   string `json:"uploadToken"`
		DownloadToken string `json:"downloadToken"`
		DeleteToken   string `json:"deleteToken"`
	}
	_ = json.Unmarshal(body, &blobInfo)

	// Upload chunk
	req, _ := http.NewRequest(http.MethodPut, env.pub.URL+"/v1/blobs/"+blobInfo.BlobID+"/chunks/0", bytes.NewReader(chunk))
	req.Header.Set("Authorization", "Bearer "+blobInfo.UploadToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("put chunk failed: %v %v", err, resp)
	}
	_ = resp.Body.Close()

	// UploadToken MUST NOT download chunk
	req, _ = http.NewRequest(http.MethodGet, env.pub.URL+"/v1/blobs/"+blobInfo.BlobID+"/chunks/0", nil)
	req.Header.Set("Authorization", "Bearer "+blobInfo.UploadToken)
	resp, _ = http.DefaultClient.Do(req)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when uploadToken downloads, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Finalize & download with downloadToken
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/blobs/"+blobInfo.BlobID+"/finalize", blobInfo.UploadToken, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("finalize failed: %d", resp.StatusCode)
	}
	req, _ = http.NewRequest(http.MethodGet, env.pub.URL+"/v1/blobs/"+blobInfo.BlobID+"/chunks/0", nil)
	req.Header.Set("Authorization", "Bearer "+blobInfo.DownloadToken)
	resp, _ = http.DefaultClient.Do(req)
	got, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !bytes.Equal(got, chunk) {
		t.Fatalf("downloaded chunk mismatch")
	}

	// TURN issuance MUST fail without an accepted call
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/turn", alice.ReadCapability, map[string]string{
		"routeId": alice.RouteID,
		"callId":  "nonexistent-call",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unaccepted/missing call TURN request, got %d", resp.StatusCode)
	}

	// Create peer route, initiate call, reject TURN while still ringing, accept call, then issue TURN
	bob := env.createRoute(t, "high")
	eve := env.createRoute(t, "high")
	resp, body = doJSON(t, http.MethodPost, env.pub.URL+"/v1/calls", alice.WriteCapability, map[string]string{
		"callerRouteId": alice.RouteID,
		"calleeRouteId": bob.RouteID,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create call failed: %d %s", resp.StatusCode, body)
	}
	var callInfo struct {
		CallID string `json:"callId"`
	}
	_ = json.Unmarshal(body, &callInfo)

	// Ringing call cannot issue TURN yet
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/turn", alice.ReadCapability, map[string]string{
		"routeId": alice.RouteID,
		"callId":  callInfo.CallID,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 while call is only ringing, got %d", resp.StatusCode)
	}

	// Accept call as callee (Bob)
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/calls/"+callInfo.CallID+"/accept", bob.ReadCapability, map[string]string{
		"routeId": bob.RouteID,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("accept call failed: %d", resp.StatusCode)
	}

	// Non-participant Eve MUST be rejected
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/turn", eve.ReadCapability, map[string]string{
		"routeId": eve.RouteID,
		"callId":  callInfo.CallID,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-participant TURN request, got %d", resp.StatusCode)
	}

	// Accepted participant Alice receives short-lived coturn.varjiis.com credentials
	resp, body = doJSON(t, http.MethodPost, env.pub.URL+"/v1/turn", alice.ReadCapability, map[string]string{
		"routeId": alice.RouteID,
		"callId":  callInfo.CallID,
	})
	var issued struct {
		URIs []string `json:"uris"`
	}
	if resp.StatusCode != http.StatusOK || json.Unmarshal(body, &issued) != nil ||
		len(issued.URIs) != 1 || issued.URIs[0] != "turns:coturn.varjiis.com:443?transport=tcp" {
		t.Fatalf("expected only the TLS relay, status=%d uris=%v", resp.StatusCode, issued.URIs)
	}

	// Report & private admin moderation
	resp, body = doJSON(t, http.MethodPost, env.pub.URL+"/v1/reports", "", map[string]any{
		"routeId":           alice.RouteID,
		"reason":            "Harassment test report",
		"authorizedPreview": "Selected preview text",
		"deliveryIds":       []string{"d-1"},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("report failed: %d %s", resp.StatusCode, body)
	}
	var rep struct {
		ReportID    string `json:"reportId"`
		StatusToken string `json:"statusToken"`
	}
	_ = json.Unmarshal(body, &rep)

	// Admin router is separate from public router
	resp, _ = doJSON(t, http.MethodGet, env.pub.URL+"/admin/v1/reports", "", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("admin endpoint must NOT be mounted on public router, got %d", resp.StatusCode)
	}

	resp, _ = doJSON(t, http.MethodPost, env.admin.URL+"/admin/v1/reports/"+rep.ReportID+"/decision", "", map[string]any{
		"actor":       "moderator-1",
		"status":      "actioned",
		"revokeRoute": false,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("admin decision failed: %d", resp.StatusCode)
	}

	// Challenge + Ed25519 proof-of-possession route deletion + single-use challenge replay defense
	resp, body = doJSON(t, http.MethodPost, env.pub.URL+"/v1/challenges", "", map[string]string{
		"routeId":   alice.RouteID,
		"operation": "DELETE_ROUTE",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("challenge failed: %d", resp.StatusCode)
	}
	var ch struct {
		Nonce string `json:"nonce"`
	}
	_ = json.Unmarshal(body, &ch)

	msg := fmt.Sprintf("seyru-challenge-v1|%s|%s|%s", "DELETE_ROUTE", alice.RouteID, ch.Nonce)
	sig := ed25519.Sign(alice.PrivKey, []byte(msg))
	sigB64 := base64.RawURLEncoding.EncodeToString(sig)

	delReq, _ := http.NewRequest(http.MethodDelete, env.pub.URL+"/v1/routes/"+alice.RouteID, nil)
	delReq.Header.Set("X-Seyru-Challenge-Nonce", ch.Nonce)
	delReq.Header.Set("X-Seyru-Challenge-Sig", sigB64)
	resp, _ = http.DefaultClient.Do(delReq)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete route failed: %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// Subsequent write to deleted route returns 410 Gone
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", alice.WriteCapability, map[string]any{
		"routeId":       alice.RouteID,
		"deliveryId":    "after-delete",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("x")),
	})
	if resp.StatusCode != http.StatusGone {
		t.Fatalf("expected 410 Gone after route revocation, got %d", resp.StatusCode)
	}

	// Cleanup expired sweep test
	if _, err := env.store.SweepExpired(context.Background(), time.Now().UTC().Add(31*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
}

func TestAttestationFailClosedAndEnforcedPoP(t *testing.T) {
	dir := t.TempDir()
	st, err := store.OpenSQLite(filepath.Join(dir, "att.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	ctx := context.Background()
	_ = st.ApplyMigrationSQL(ctx, 1, migrations.InitialUpSQL)
	_ = st.ApplyMigrationSQL(ctx, 2, migrations.CallsAndAttestationUpSQL)
	bs, _ := blob.NewLocalBlobStore(filepath.Join(dir, "blobs"))

	// 1. health_only mode MUST fail closed with 503 on POST /v1/routes
	cfgHealth := config.LoadFromEnv()
	cfgHealth.AttestationMode = "health_only"
	srvHealth := api.NewServer(cfgHealth, st, bs, &push.NoopRecordingDispatcher{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	tsHealth := httptest.NewServer(srvHealth.PublicRouter())
	defer tsHealth.Close()

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	pubB64 := base64.RawURLEncoding.EncodeToString(pub)
	resp, _ := doJSON(t, http.MethodPost, tsHealth.URL+"/v1/routes", "", map[string]string{"ownerPubKey": pubB64, "mode": "high"})
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 in health_only mode, got %d", resp.StatusCode)
	}

	// 2. enforced mode WITHOUT real provider JSON fails closed with 503 (dummy token strings rejected)
	cfgDummy := config.LoadFromEnv()
	cfgDummy.AttestationMode = "enforced"
	cfgDummy.AttestationProviderKey = "dummy-non-json-key"
	srvDummy := api.NewServer(cfgDummy, st, bs, &push.NoopRecordingDispatcher{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	tsDummy := httptest.NewServer(srvDummy.PublicRouter())
	defer tsDummy.Close()

	resp, body := doJSON(t, http.MethodPost, tsDummy.URL+"/v1/attestation/challenge", "", nil)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("attestation challenge failed: %d", resp.StatusCode)
	}
	var ch struct {
		Nonce string `json:"nonce"`
	}
	_ = json.Unmarshal(body, &ch)

	popMsg := fmt.Sprintf("seyru-attest-v1|%s|%s|%s", ch.Nonce, "app.seyru.mobile", pubB64)
	popSig := base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, []byte(popMsg)))

	resp, _ = doJSON(t, http.MethodPost, tsDummy.URL+"/v1/routes", "", map[string]any{
		"ownerPubKey": pubB64,
		"mode":        "high",
		"attestation": map[string]string{
			"platform":     "android_play_integrity",
			"appId":        "app.seyru.mobile",
			"nonce":        ch.Nonce,
			"token":        "integrity-verdict-token",
			"popSignature": popSig,
		},
	})
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when enforced mode lacks real provider credentials, got %d", resp.StatusCode)
	}

	// 3. enforced mode WITH genuine Play Integrity verifier checks requestHash, PLAY_RECOGNIZED, MEETS_DEVICE_INTEGRITY, and single-use nonce
	rsaKey, _ := rsa.GenerateKey(rand.Reader, 2048)
	pkcs8, _ := x509.MarshalPKCS8PrivateKey(rsaKey)
	pemStr := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8}))

	var ch2 struct {
		Nonce string `json:"nonce"`
	}
	resp, body = doJSON(t, http.MethodPost, tsDummy.URL+"/v1/attestation/challenge", "", nil)
	_ = json.Unmarshal(body, &ch2)

	popMsg2 := fmt.Sprintf("seyru-attest-v1|%s|%s|%s", ch2.Nonce, "app.seyru.mobile", pubB64)
	popSig2 := base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, []byte(popMsg2)))
	msgSum2 := sha256.Sum256([]byte(popMsg2))
	expectedHash2 := base64.RawURLEncoding.EncodeToString(msgSum2[:])

	playSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "tok-1", "expires_in": 3600})
		case "/v1/app.seyru.mobile:decodeIntegrityToken":
			var b struct {
				IntegrityToken string `json:"integrity_token"`
			}
			_ = json.NewDecoder(r.Body).Decode(&b)
			if b.IntegrityToken != "real-jwe-from-play" {
				http.Error(w, "invalid", http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tokenPayloadExternal": map[string]any{
					"requestDetails": map[string]any{
						"requestPackageName": "app.seyru.mobile",
						"timestampMillis":    fmt.Sprintf("%d", time.Now().UTC().UnixMilli()),
						"requestHash":        expectedHash2,
					},
					"appIntegrity":    map[string]any{"appRecognitionVerdict": "PLAY_RECOGNIZED", "packageName": "app.seyru.mobile"},
					"deviceIntegrity": map[string]any{"deviceRecognitionVerdict": []string{"MEETS_DEVICE_INTEGRITY"}},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer playSrv.Close()

	cfgEnf := config.LoadFromEnv()
	cfgEnf.AttestationMode = "enforced"
	provJSON, _ := json.Marshal(attestation.ProviderConfig{
		GoogleServiceAccountJSON: &attestation.GoogleServiceAccount{
			ClientEmail: "attester@seyru.iam.gserviceaccount.com",
			PrivateKey:  pemStr,
			TokenURI:    playSrv.URL + "/token",
		},
		AndroidPackageName: "app.seyru.mobile",
	})
	cfgEnf.AttestationProviderKey = string(provJSON)
	srvEnf := api.NewServer(cfgEnf, st, bs, &push.NoopRecordingDispatcher{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	playURL := playSrv.URL
	testHTTP := &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			cloned := req.Clone(req.Context())
			cloned.URL.Scheme = "http"
			cloned.URL.Host = strings.TrimPrefix(playURL, "http://")
			return http.DefaultTransport.RoundTrip(cloned)
		}),
	}
	realVerifier, err := attestation.NewVerifierWithHTTPClient("enforced", string(provJSON), testHTTP)
	if err != nil {
		t.Fatal(err)
	}
	srvEnf.SetAttestationVerifierForTest(realVerifier)
	tsEnf := httptest.NewServer(srvEnf.PublicRouter())
	defer tsEnf.Close()

	// Wrong appId rejected before consuming valid nonce
	resp, _ = doJSON(t, http.MethodPost, tsEnf.URL+"/v1/routes", "", map[string]any{
		"ownerPubKey": pubB64,
		"mode":        "high",
		"attestation": map[string]string{
			"platform":     "android_play_integrity",
			"appId":        "com.evil.clone",
			"nonce":        ch2.Nonce,
			"token":        "real-jwe-from-play",
			"popSignature": popSig2,
		},
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong appId, got %d", resp.StatusCode)
	}

	// Valid genuine verdict accepted ONCE
	resp, _ = doJSON(t, http.MethodPost, tsEnf.URL+"/v1/routes", "", map[string]any{
		"ownerPubKey": pubB64,
		"mode":        "high",
		"attestation": map[string]string{
			"platform":     "android_play_integrity",
			"appId":        "app.seyru.mobile",
			"nonce":        ch2.Nonce,
			"token":        "real-jwe-from-play",
			"popSignature": popSig2,
		},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for valid attested route bootstrap, got %d", resp.StatusCode)
	}

	// Replaying the same nonce MUST fail
	resp, _ = doJSON(t, http.MethodPost, tsEnf.URL+"/v1/routes", "", map[string]any{
		"ownerPubKey": pubB64,
		"mode":        "high",
		"attestation": map[string]string{
			"platform":     "android_play_integrity",
			"appId":        "app.seyru.mobile",
			"nonce":        ch2.Nonce,
			"token":        "real-jwe-from-play",
			"popSignature": popSig2,
		},
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on replayed attestation nonce, got %d", resp.StatusCode)
	}
}

func TestPairingNeedsTwoExplicitApprovals(t *testing.T) {
	e := newTestEnv(t)
	defer e.srv.Close(context.Background())
	a, b, stranger := e.createRoute(t, "high"), e.createRoute(t, "high"), e.createRoute(t, "high")
	sum := sha256.Sum256([]byte("test-only secret"))
	call := func(actor routeCreds, suffix string, data map[string]string, want int) map[string]any {
		t.Helper()
		if data == nil {
			data = map[string]string{"routeId": actor.RouteID}
		}
		resp, raw := doJSON(t, http.MethodPost, e.pub.URL+"/v1/invites"+suffix, actor.ReadCapability, data)
		if resp.StatusCode != want {
			t.Fatalf("%s: got %d want %d", suffix, resp.StatusCode, want)
		}
		var v map[string]any
		if err := json.Unmarshal(raw, &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	newInvite := func() string {
		return call(a, "", map[string]string{"routeId": a.RouteID, "inviteSecretDigestHex": hex.EncodeToString(sum[:]), "creatorBundleEnc": "sealed-a"}, 201)["inviteId"].(string)
	}
	id := newInvite()
	path := "/" + id
	if call(a, path+"/status", nil, 200)["status"] != "pending" {
		t.Fatal("expected pending")
	}
	call(b, "/redeem", map[string]string{"inviteId": id, "inviteSecret": "test-only secret", "redeemerRouteId": b.RouteID, "redeemerBundleEnc": "sealed-b"}, 200)
	call(stranger, path+"/status", nil, 409)
	call(stranger, path+"/cancel", nil, 409)
	call(stranger, path+"/status", map[string]string{"routeId": a.RouteID}, 401)
	for _, actor := range []routeCreds{a, b, a} {
		row := call(actor, path+"/status", nil, 200)
		if row["creatorConfirmed"] != false || row["redeemerConfirmed"] != false || row["redeemerBundleEnc"] != "sealed-b" {
			t.Fatal("polling changed consent or lost the peer bundle")
		}
	}
	call(b, path+"/confirm", nil, 200)
	if call(a, path+"/status", nil, 200)["creatorConfirmed"] != false {
		t.Fatal("one-sided approval")
	}
	if call(a, path+"/confirm", nil, 200)["status"] != "confirmed" {
		t.Fatal("both participants approved")
	}
	call(b, path+"/cancel", nil, 409)
	path = "/" + newInvite()
	call(a, path+"/cancel", nil, 200)
	call(a, path+"/status", nil, 409)
}
