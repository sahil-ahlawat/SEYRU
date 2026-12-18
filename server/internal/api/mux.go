package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/sahil-ahlawat/SEYRU/server/internal/auth"
	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
)

const (
	muxProtocolVersion     = 1
	muxProtocolName        = "seyru-mux-v1"
	maxWSReadBytes         = 64 * 1024
	maxMuxSubscribeBatch   = 64
	maxControlQueueLen     = 128
	wsWriteTimeout         = 10 * time.Second
	durableDrainBatchRows  = 100
	durableDrainBatchBytes = 512 * 1024
)

type muxSubscribeItem struct {
	RouteID        string `json:"routeId"`
	ReadCapability string `json:"readCapability"`
	AfterSeq       int64  `json:"afterSeq"`
	LiveActive     bool   `json:"liveActive"`
}

type muxInboundFrame struct {
	Type            string             `json:"type"`
	Version         int                `json:"version"`
	RequestID       string             `json:"requestId"`
	ID              string             `json:"id"`
	Subscriptions   []muxSubscribeItem `json:"subscriptions"`
	Channels        []string           `json:"channels"`
	Channel         string             `json:"channel"`
	Active          bool               `json:"active"`
	DeliveryIDs     []string           `json:"deliveryIds"`
	RouteID         string             `json:"routeId"`
	WriteCapability string             `json:"writeCapability"`
	Typing          bool               `json:"typing"`
}

type muxSubscribeResult struct {
	RouteID string `json:"routeId"`
	OK      bool   `json:"ok"`
	Channel string `json:"channel,omitempty"`
	Mode    string `json:"mode,omitempty"`
	Error   string `json:"error,omitempty"`
}

// handleMux serves one multiplexed WebSocket connection per active device without query/header capability secrets.
func (s *Server) handleMux(w http.ResponseWriter, r *http.Request) {
	sess, err := s.hub.newSession(
		r.Context(),
		"mux",
		s.cfg.MaxMuxRoutesPerConn,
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

	var authed atomic.Bool
	authDeadline := s.cfg.MuxAuthDeadline
	if authDeadline <= 0 {
		authDeadline = 10 * time.Second
	}
	authTimer := time.AfterFunc(authDeadline, func() {
		if !authed.Load() {
			sess.cancel()
			_ = conn.Close(websocket.StatusPolicyViolation, "auth_deadline")
		}
	})
	defer authTimer.Stop()

	go s.runMuxReader(sess, conn, &authed)
	s.runSessionWriter(sess, conn)
}

func (s *Server) runMuxReader(sess *deliverySession, conn *websocket.Conn, authed *atomic.Bool) {
	defer sess.cancel()

	for {
		msgType, raw, err := conn.Read(sess.ctx)
		if err != nil {
			return
		}
		sess.touchTraffic()
		if msgType != websocket.MessageText {
			s.pushControlJSON(sess, map[string]any{"type": "error", "error": "unsupported_frame_type"})
			return
		}

		var frame muxInboundFrame
		if err := json.Unmarshal(raw, &frame); err != nil {
			s.pushControlJSON(sess, map[string]any{"type": "error", "error": "invalid_json"})
			continue
		}

		if !authed.Load() {
			if frame.Type != "hello" || frame.Version != muxProtocolVersion {
				s.pushControlJSON(sess, map[string]any{"type": "error", "error": "auth_required"})
				return
			}
			authed.Store(true)
			s.pushControlJSON(sess, map[string]any{
				"type":             "hello_ok",
				"version":          muxProtocolVersion,
				"protocol":         muxProtocolName,
				"maxSubscriptions": s.cfg.MaxMuxRoutesPerConn,
				"pingIntervalMs":   s.cfg.StreamPingInterval.Milliseconds(),
			})
			if len(frame.Subscriptions) > 0 {
				if !s.processMuxSubscribeBatch(sess, frame.RequestID, frame.Subscriptions) {
					return
				}
			}
			continue
		}

		switch frame.Type {
		case "ping":
			s.pushControlJSON(sess, map[string]any{
				"type": "pong",
				"id":   frame.ID,
			})
		case "subscribe":
			if !s.processMuxSubscribeBatch(sess, frame.RequestID, frame.Subscriptions) {
				return
			}
		case "unsubscribe":
			removed := make([]string, 0, len(frame.Channels))
			var orphaned []string
			for _, ch := range frame.Channels {
				if ch == "" {
					continue
				}
				if rid, ok := s.hub.unsubscribeHandle(sess, ch); ok {
					removed = append(removed, ch)
					if !s.hub.hasActiveSubscriber(rid) {
						orphaned = append(orphaned, rid)
					}
				}
			}
			for _, rid := range orphaned {
				s.liveRelay.FallbackRoute(rid)
			}
			s.pushControlJSON(sess, map[string]any{
				"type":      "unsubscribe_ok",
				"requestId": frame.RequestID,
				"channels":  removed,
			})
		case "set_live":
			if frame.Channel != "" {
				if rid, becameInactive := s.hub.setLiveActive(sess, frame.Channel, frame.Active); becameInactive {
					s.liveRelay.FallbackRoute(rid)
				}
			}
		case "ack":
			routeID, ok := s.hub.resolveChannelRoute(sess, frame.Channel)
			if !ok {
				s.pushControlJSON(sess, map[string]any{
					"type":      "error",
					"requestId": frame.RequestID,
					"error":     "unknown_channel",
				})
				continue
			}
			acked, ackErr := s.acknowledgeRoute(sess.ctx, routeID, frame.DeliveryIDs)
			if ackErr != nil {
				s.pushControlJSON(sess, map[string]any{
					"type":      "error",
					"requestId": frame.RequestID,
					"error":     "ack_failed",
				})
				continue
			}
			s.pushControlJSON(sess, map[string]any{
				"type":         "ack_ok",
				"requestId":    frame.RequestID,
				"channel":      frame.Channel,
				"acknowledged": acked,
			})
		case "typing":
			if frame.RouteID == "" || frame.WriteCapability == "" {
				continue
			}
			route, err := s.store.GetRoute(sess.ctx, frame.RouteID, time.Now().UTC())
			if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, frame.WriteCapability, route.WriteDigest) {
				continue
			}
			typingState := frame.Typing
			s.hub.pushEphemeralToRoute(frame.RouteID, func(ch string) []byte {
				b, _ := json.Marshal(map[string]any{
					"type":    "typing",
					"channel": ch,
					"typing":  typingState,
				})
				return b
			})
		default:
			s.pushControlJSON(sess, map[string]any{"type": "error", "error": "unknown_frame_type"})
		}
	}
}

func (s *Server) processMuxSubscribeBatch(sess *deliverySession, reqID string, items []muxSubscribeItem) bool {
	if len(items) > maxMuxSubscribeBatch {
		s.pushControlJSON(sess, map[string]any{
			"type":      "error",
			"requestId": reqID,
			"error":     "subscribe_batch_too_large",
		})
		return true
	}

	now := time.Now().UTC()
	results := make([]muxSubscribeResult, 0, len(items))
	activatedRoutes := make([]string, 0, len(items))
	for _, it := range items {
		if it.RouteID == "" || it.ReadCapability == "" {
			results = append(results, muxSubscribeResult{
				RouteID: it.RouteID,
				OK:      false,
				Error:   "unauthorized",
			})
			continue
		}
		afterSeq := it.AfterSeq
		if afterSeq < 0 {
			afterSeq = 0
		}
		route, err := s.store.GetRoute(sess.ctx, it.RouteID, now)
		if errors.Is(err, store.ErrGone) {
			results = append(results, muxSubscribeResult{
				RouteID: it.RouteID,
				OK:      false,
				Error:   "route_gone",
			})
			continue
		}
		if err != nil || !auth.VerifyTokenDigest(s.cfg.CapabilityHMAC, it.ReadCapability, route.ReadDigest) {
			results = append(results, muxSubscribeResult{
				RouteID: it.RouteID,
				OK:      false,
				Error:   "unauthorized",
			})
			continue
		}

		handle, subErr := s.hub.subscribeDeferred(sess, route, afterSeq, it.LiveActive)
		if subErr != nil {
			code := "subscribe_failed"
			switch {
			case errors.Is(subErr, ErrLiveSessionRequired):
				code = "live_session_required"
			case errors.Is(subErr, ErrTooManyRoutes):
				code = "max_subscriptions_exceeded"
			}
			results = append(results, muxSubscribeResult{
				RouteID: it.RouteID,
				OK:      false,
				Error:   code,
			})
			continue
		}
		activatedRoutes = append(activatedRoutes, it.RouteID)
		results = append(results, muxSubscribeResult{
			RouteID: it.RouteID,
			OK:      true,
			Channel: handle,
			Mode:    route.Mode,
		})
	}

	ok := s.pushControlJSON(sess, map[string]any{
		"type":      "subscribe_result",
		"requestId": reqID,
		"results":   results,
	})
	if ok {
		s.hub.activateSubscribed(sess, activatedRoutes)
	}
	return ok
}

func (s *Server) pushControlJSON(sess *deliverySession, payload any) bool {
	b, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed || len(sess.controlQueue) >= maxControlQueueLen {
		return false
	}
	sess.controlQueue = append(sess.controlQueue, b)
	sess.signalWake()
	return true
}

func (s *Server) runLegacyStreamReader(sess *deliverySession, conn *websocket.Conn) {
	defer sess.cancel()
	for {
		msgType, raw, err := conn.Read(sess.ctx)
		if err != nil {
			return
		}
		sess.touchTraffic()
		if msgType == websocket.MessageText && len(raw) <= 256 {
			var ctl struct {
				Type string `json:"type"`
				ID   string `json:"id"`
			}
			if json.Unmarshal(raw, &ctl) == nil && ctl.Type == "ping" {
				_ = s.pushControlJSON(sess, map[string]any{"type": "pong", "id": ctl.ID})
			}
		}
	}
}

// runSessionWriter owns all outbound writes & adaptive jittered keepalive pings on one WebSocket connection.
func (s *Server) runSessionWriter(sess *deliverySession, conn *websocket.Conn) {
	pingInterval := s.cfg.StreamPingInterval
	if pingInterval <= 0 {
		pingInterval = 45 * time.Second
	}
	pongTimeout := s.cfg.StreamPongTimeout
	if pongTimeout <= 0 {
		pongTimeout = 10 * time.Second
	}

	// Deterministic per-session bounded jitter (±10%) prevents synchronized heartbeat bursts across devices.
	jitterPct := float64(int64((sess.id*2654435761)%201)-100) / 1000.0
	effectiveInterval := time.Duration(float64(pingInterval) * (1.0 + jitterPct))
	if effectiveInterval < 100*time.Millisecond {
		effectiveInterval = pingInterval
	}

	pingTimer := time.NewTimer(effectiveInterval)
	defer pingTimer.Stop()

	for {
		for {
			if sess.ctx.Err() != nil {
				return
			}
			item, ok := sess.nextWorkItem()
			if !ok {
				break
			}
			switch item.kind {
			case "control":
				if err := writeTextWithTimeout(sess.ctx, conn, item.control); err != nil {
					return
				}
				sess.touchTraffic()
			case "revoked":
				notice, _ := json.Marshal(map[string]any{
					"type":    "channel_closed",
					"channel": item.chanHandle,
					"reason":  "revoked",
				})
				if err := writeTextWithTimeout(sess.ctx, conn, notice); err != nil {
					return
				}
				sess.touchTraffic()
			case "route":
				if err := s.drainSessionRoute(sess, conn, item.routeID); err != nil {
					return
				}
				sess.touchTraffic()
			}
		}

		select {
		case <-sess.ctx.Done():
			return
		case <-sess.wakeCh:
		case <-pingTimer.C:
			elapsed := time.Since(time.Unix(0, sess.lastTrafficNano.Load()))
			if elapsed < effectiveInterval {
				nextWait := effectiveInterval - elapsed
				if nextWait < 50*time.Millisecond {
					nextWait = effectiveInterval
				}
				pingTimer.Reset(nextWait)
				continue
			}
			pctx, pcancel := context.WithTimeout(sess.ctx, pongTimeout)
			err := conn.Ping(pctx)
			pcancel()
			if err != nil {
				return
			}
			sess.touchTraffic()
			pingTimer.Reset(effectiveInterval)
		}
	}
}

func (s *Server) drainSessionRoute(sess *deliverySession, conn *websocket.Conn, routeID string) error {
	chanHandle, _, afterSeq, liveBatch, needDurable, ok := sess.beginRouteDrain(routeID)
	if !ok {
		return nil
	}

	for _, lm := range liveBatch {
		if err := writeDeliveryFrame(sess.ctx, conn, chanHandle, lm.Seq, lm.DeliveryID, lm.PayloadCiphertext, lm.CreatedAtUTC, lm.ExpiresAtUTC, lm.LiveOnly, lm.LiveRelay); err != nil {
			return err
		}
		sess.touchTraffic()
		s.metrics.EnvelopesDelivered.Add(1)
	}

	if !needDurable {
		sess.finishRouteDrain(routeID, afterSeq, false)
		return nil
	}

	pending, hasMore, err := s.store.ListPendingEnvelopesBounded(
		sess.ctx,
		routeID,
		afterSeq,
		time.Now().UTC(),
		durableDrainBatchRows,
		durableDrainBatchBytes,
	)
	if err != nil {
		return nil
	}
	curSeq := afterSeq
	for _, env := range pending {
		if err := writeDeliveryFrame(sess.ctx, conn, chanHandle, env.Seq, env.DeliveryID, env.PayloadCiphertext, env.CreatedAtUTC, env.ExpiresAtUTC, false, false); err != nil {
			return err
		}
		sess.touchTraffic()
		curSeq = env.Seq
		s.metrics.EnvelopesDelivered.Add(1)
	}
	sess.finishRouteDrain(routeID, curSeq, hasMore)
	return nil
}

func writeDeliveryFrame(
	ctx context.Context,
	conn *websocket.Conn,
	chanHandle string,
	seq int64,
	deliveryID string,
	payload []byte,
	createdAtUTC string,
	expiresAtUTC string,
	liveOnly bool,
	liveRelay bool,
) error {
	m := map[string]any{
		"type":          "envelope",
		"seq":           seq,
		"deliveryId":    deliveryID,
		"payloadBase64": base64.StdEncoding.EncodeToString(payload),
		"createdAtUtc":  createdAtUTC,
		"expiresAtUtc":  expiresAtUTC,
	}
	if chanHandle != "" {
		m["channel"] = chanHandle
		m["liveOnly"] = liveOnly
	} else if liveOnly {
		m["liveOnly"] = true
	}
	if liveRelay {
		m["liveRelay"] = true
	}
	frame, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return writeTextWithTimeout(ctx, conn, frame)
}

func writeTextWithTimeout(ctx context.Context, conn *websocket.Conn, frame []byte) error {
	wctx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, frame)
}

func parseAfterSeqHeader(r *http.Request) int64 {
	if cur := r.Header.Get("X-Seyru-After-Seq"); cur != "" {
		if parsed, err := strconv.ParseInt(cur, 10, 64); err == nil && parsed >= 0 {
			return parsed
		}
	}
	return 0
}
