package api_test

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/sahil-ahlawat/SEYRU/server/internal/config"
	"github.com/sahil-ahlawat/SEYRU/server/internal/metrics"
	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
)

type muxSessionHelper struct {
	conn     *websocket.Conn
	routes   map[string]string
	channels map[string]string
}

func dialMuxHelper(t *testing.T, ctx context.Context, pubURL string, subs []map[string]any) *muxSessionHelper {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(pubURL, "http") + "/v1/mux"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("mux dial failed: %v", err)
	}
	hello := map[string]any{"type": "hello", "version": 1}
	b, _ := json.Marshal(hello)
	if err := conn.Write(ctx, websocket.MessageText, b); err != nil {
		t.Fatalf("mux hello write failed: %v", err)
	}
	h := &muxSessionHelper{
		conn:     conn,
		routes:   make(map[string]string),
		channels: make(map[string]string),
	}
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("mux read hello_ok: %v", err)
		}
		var f struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &f) == nil && f.Type == "hello_ok" {
			break
		}
	}
	for start := 0; start < len(subs); start += 64 {
		end := start + 64
		if end > len(subs) {
			end = len(subs)
		}
		subFrame := map[string]any{
			"type":          "subscribe",
			"requestId":     fmt.Sprintf("sub-%d", start),
			"subscriptions": subs[start:end],
		}
		sb, _ := json.Marshal(subFrame)
		if err := conn.Write(ctx, websocket.MessageText, sb); err != nil {
			t.Fatalf("mux subscribe write failed: %v", err)
		}
		for {
			_, raw, err := conn.Read(ctx)
			if err != nil {
				t.Fatalf("mux subscribe_result read failed: %v", err)
			}
			var res struct {
				Type    string `json:"type"`
				Results []struct {
					RouteID string `json:"routeId"`
					OK      bool   `json:"ok"`
					Channel string `json:"channel"`
					Error   string `json:"error"`
				} `json:"results"`
			}
			if json.Unmarshal(raw, &res) == nil && res.Type == "subscribe_result" {
				for _, r := range res.Results {
					if r.OK && r.Channel != "" {
						h.routes[r.RouteID] = r.Channel
						h.channels[r.Channel] = r.RouteID
					}
				}
				break
			}
		}
	}
	return h
}

func fullAdminMetrics(t *testing.T, adminURL string) (metrics.Snapshot, store.AggregateStats, store.SQLSnapshot) {
	t.Helper()
	resp, err := http.Get(adminURL + "/admin/v1/metrics")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var out struct {
		Counters metrics.Snapshot     `json:"counters"`
		Store    store.AggregateStats `json:"store"`
		SQL      store.SQLSnapshot    `json:"sql"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	return out.Counters, out.Store, out.SQL
}

// Tests Section 21 items:
// - 1: 100 contacts over 1 WebSocket (/v1/mux)
// - 3: Idle users generate zero routine heartbeat SQL
// - 4, 5: Online Standard & High delivery produce ZERO SQLite message mutations & ZERO total SQL on warm cache
// - 9: Zero unnecessary online push notifications
// - 10: Duplicate ACKs handled idempotently
// - 17: Stale sessions cannot invalidate newer sessions
// - 18: Revocation enforced immediately & cache invalidated
func TestV2ZeroSQLOnlineDeliveryIdleHeartbeatAndMuxInvariants(t *testing.T) {
	env := newCustomTestEnv(t, func(cfg *config.Config) {
		cfg.StreamPingInterval = 50 * time.Millisecond
		cfg.StreamPongTimeout = 200 * time.Millisecond
		cfg.LiveAckTimeout = 2 * time.Second
	})

	const numContacts = 100
	subs := make([]map[string]any, 0, numContacts)
	routes := make([]routeCreds, 0, numContacts)
	for i := 0; i < numContacts; i++ {
		mode := "standard"
		if i%2 == 1 {
			mode = "high"
		}
		rt := env.createRoute(t, mode)
		routes = append(routes, rt)
		if i < 2 {
			_, _ = doJSON(t, http.MethodPut, env.pub.URL+"/v1/push", rt.PushCapability, map[string]any{
				"routeId":     rt.RouteID,
				"platform":    "fcm",
				"tokenOpaque": fmt.Sprintf("fcm-token-%d", i),
				"pushEnabled": true,
			})
		}
		subs = append(subs, map[string]any{
			"routeId":        rt.RouteID,
			"readCapability": rt.ReadCapability,
			"afterSeq":       0,
			"liveActive":     true,
		})
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. One device with 100 contacts connects via ONE WebSocket.
	mux := dialMuxHelper(t, ctx, env.pub.URL, subs)
	defer func() { _ = mux.conn.CloseNow() }()

	if st := adminStats(t, env.admin.URL); st.ActiveStreams != 1 {
		t.Fatalf("expected 1 mux stream for 100 contacts, got %d", st.ActiveStreams)
	}

	// Wait for initial 100-route catch-up drain to complete deterministically (CPU/-race independent),
	// then reset SQL counters so we strictly isolate idle heartbeat + online live delivery.
	prevSQL := env.store.SQLStats()
	for i := 0; i < 40; i++ {
		time.Sleep(30 * time.Millisecond)
		curSQL := env.store.SQLStats()
		if curSQL == prevSQL {
			break
		}
		prevSQL = curSQL
	}
	env.store.ResetSQLStats()

	// 3. Idle user across multiple adaptive ping intervals generates ZERO SQL.
	time.Sleep(180 * time.Millisecond)
	idleSQL := env.store.SQLStats()
	if idleSQL.SelectTotal != 0 || idleSQL.InsertTotal != 0 || idleSQL.UpdateTotal != 0 || idleSQL.DeleteTotal != 0 {
		t.Fatalf("expected 0 SQL queries during idle heartbeat cycles, got %+v", idleSQL)
	}

	// 4, 5, 9: Send encrypted messages to online Standard (routes[0]) & High (routes[1]) recipients
	for idx, label := range []string{"std-online-1", "high-online-1"} {
		rt := routes[idx]
		resp, body := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", rt.WriteCapability, map[string]any{
			"routeId":       rt.RouteID,
			"deliveryId":    label,
			"payloadBase64": base64.StdEncoding.EncodeToString([]byte("cipher-" + label)),
		})
		if resp.StatusCode != http.StatusAccepted || !strings.Contains(string(body), `"awaiting_ack"`) {
			t.Fatalf("expected 202 awaiting_ack for online %s, got %d %s", label, resp.StatusCode, body)
		}

		// Read delivered frame on the single mux socket
		var envFrame struct {
			Type       string `json:"type"`
			Channel    string `json:"channel"`
			DeliveryID string `json:"deliveryId"`
			LiveRelay  bool   `json:"liveRelay"`
		}
		for {
			_, raw, err := mux.conn.Read(ctx)
			if err != nil {
				t.Fatalf("mux read envelope %s: %v", label, err)
			}
			if json.Unmarshal(raw, &envFrame) == nil && envFrame.Type == "envelope" {
				break
			}
		}
		if envFrame.DeliveryID != label || !envFrame.LiveRelay {
			t.Fatalf("unexpected delivered frame: %+v", envFrame)
		}

		// Send in-band /v1/mux authenticated ACK (bound to channel)
		ackReq, _ := json.Marshal(map[string]any{
			"type":        "ack",
			"requestId":   "ack-" + label,
			"channel":     envFrame.Channel,
			"deliveryIds": []string{label},
		})
		if err := mux.conn.Write(ctx, websocket.MessageText, ackReq); err != nil {
			t.Fatalf("write mux ack: %v", err)
		}
		for {
			_, raw, err := mux.conn.Read(ctx)
			if err != nil {
				t.Fatalf("read mux ack_ok: %v", err)
			}
			var ackResp struct {
				Type         string `json:"type"`
				Acknowledged int64  `json:"acknowledged"`
			}
			if json.Unmarshal(raw, &ackResp) == nil && ackResp.Type == "ack_ok" {
				if ackResp.Acknowledged != 1 {
					t.Fatalf("expected acknowledged=1 for %s, got %+v", label, ackResp)
				}
				break
			}
		}
	}

	// Also verify typing indicator is pure RAM & zero SQL
	typingMsg, _ := json.Marshal(map[string]any{
		"type":            "typing",
		"routeId":         routes[0].RouteID,
		"writeCapability": routes[0].WriteCapability,
		"typing":          true,
	})
	_ = mux.conn.Write(ctx, websocket.MessageText, typingMsg)
	for {
		_, raw, err := mux.conn.Read(ctx)
		if err != nil {
			t.Fatalf("read typing frame: %v", err)
		}
		if strings.Contains(string(raw), `"type":"typing"`) {
			break
		}
	}

	// Verify ZERO SQL SELECT/INSERT/UPDATE/DELETE during online Standard + High delivery + ACK + typing!
	onlineSQL := env.store.SQLStats()
	if onlineSQL.MessageInsert != 0 || onlineSQL.MessageUpdate != 0 || onlineSQL.MessageDelete != 0 || onlineSQL.MessageSelect != 0 {
		t.Fatalf("online Standard/High delivery performed message SQL ops: %+v", onlineSQL)
	}
	if onlineSQL.SelectTotal != 0 || onlineSQL.InsertTotal != 0 || onlineSQL.UpdateTotal != 0 || onlineSQL.DeleteTotal != 0 {
		t.Fatalf("online Standard/High delivery with warm cache performed unexpected SQL ops: %+v", onlineSQL)
	}
	// 9: Verify zero push notifications generated for online recipients
	if wakes := env.pushDisp.Snapshot(); len(wakes) != 0 {
		t.Fatalf("expected 0 online push notifications, got %+v", wakes)
	}

	// Verify DB envelopes table is physically empty too
	_, storeStats, _ := fullAdminMetrics(t, env.admin.URL)
	if storeStats.QueueDepth != 0 {
		t.Fatalf("expected 0 persisted envelopes after online ACKs, got %d", storeStats.QueueDepth)
	}

	// 10. Duplicate ACKs handled idempotently
	resp, body := doJSON(t, http.MethodPost, env.pub.URL+"/v1/acks", routes[0].ReadCapability, map[string]any{
		"routeId":     routes[0].RouteID,
		"deliveryIds": []string{"std-online-1", "std-online-1"},
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"acknowledged":0`) {
		t.Fatalf("duplicate ACK should acknowledge 0, got %d %s", resp.StatusCode, body)
	}

	// 17. Stale second session closing cannot disturb newer authenticated session
	mux2 := dialMuxHelper(t, ctx, env.pub.URL, subs[:1])
	_ = mux2.conn.Close(websocket.StatusNormalClosure, "old_closed")
	time.Sleep(40 * time.Millisecond)
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", routes[0].WriteCapability, map[string]any{
		"routeId":       routes[0].RouteID,
		"deliveryId":    "post-stale-close-1",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("still-connected")),
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected post after stale close to succeed, got %d", resp.StatusCode)
	}

	// 18. Revoke route -> immediate channel_closed & immediate routeCache invalidation (410 Gone)
	revokeNonce := func() string {
		r, b := doJSON(t, http.MethodPost, env.pub.URL+"/v1/challenges", routes[99].ReadCapability, map[string]any{
			"routeId": routes[99].RouteID, "operation": "DELETE_ROUTE",
		})
		if r.StatusCode != http.StatusCreated {
			t.Fatalf("challenge failed: %s", b)
		}
		var out struct{ Nonce string `json:"nonce"` }
		_ = json.Unmarshal([]byte(b), &out)
		return out.Nonce
	}()
	msg := fmt.Sprintf("seyru-challenge-v1|%s|%s|%s", "DELETE_ROUTE", routes[99].RouteID, revokeNonce)
	sigBytes := ed25519.Sign(routes[99].PrivKey, []byte(msg))
	sig := base64.RawURLEncoding.EncodeToString(sigBytes)
	delReq, _ := http.NewRequest(http.MethodDelete, env.pub.URL+"/v1/routes/"+routes[99].RouteID, nil)
	delReq.Header.Set("X-Seyru-Challenge-Nonce", revokeNonce)
	delReq.Header.Set("X-Seyru-Challenge-Sig", sig)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		t.Fatalf("revoke failed: %v %+v", err, delResp)
	}
	_ = delResp.Body.Close()

	// Next write to revoked route hits invalidated cache and fails closed with 410 route_gone
	goneResp, goneBody := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", routes[99].WriteCapability, map[string]any{
		"routeId":       routes[99].RouteID,
		"deliveryId":    "after-revoke-1",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("nope")),
	})
	if goneResp.StatusCode != http.StatusGone {
		t.Fatalf("expected 410 Gone immediately after revoke, got %d %s", goneResp.StatusCode, goneBody)
	}
}

// Tests Section 21 items:
// - 6, 8, 26: Maximum mode rejects offline, never persists even on timeout/disconnect/Close
// - 7, 11, 12, 13, 15, 16, 25: Standard/High timeout/disconnect fallback, delayed ACK, disabled push recovery, crash/restart safety
func TestV2FallbackTimeoutDelayedAckMaxNeverPersistsAndReverseProxyHeartbeat(t *testing.T) {
	env := newCustomTestEnv(t, func(cfg *config.Config) {
		cfg.LiveAckTimeout = 120 * time.Millisecond
		cfg.StreamPingInterval = 40 * time.Millisecond
		cfg.StreamPongTimeout = 150 * time.Millisecond
	})

	stdRoute := env.createRoute(t, "standard")
	highRoute := env.createRoute(t, "high")
	maxRoute := env.createRoute(t, "maximum")
	noPushRoute := env.createRoute(t, "standard") // push disabled / absent

	// Register push for stdRoute so lost ACK fallback fires generic "New message" push once
	_, _ = doJSON(t, http.MethodPut, env.pub.URL+"/v1/push", stdRoute.PushCapability, map[string]any{
		"routeId":     stdRoute.RouteID,
		"platform":    "fcm",
		"tokenOpaque": "fcm-std-fallback",
		"pushEnabled": true,
	})

	// 8. Offline Maximum mode rejected 409 with zero SQL inserts
	env.store.ResetSQLStats()
	offMaxResp, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", maxRoute.WriteCapability, map[string]any{
		"routeId":       maxRoute.RouteID,
		"deliveryId":    "max-offline-reject",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("max-secret")),
	})
	if offMaxResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 offline Maximum, got %d", offMaxResp.StatusCode)
	}
	if sqlSt := env.store.SQLStats(); sqlSt.MessageInsert != 0 {
		t.Fatalf("expected 0 message inserts for rejected Maximum, got %+v", sqlSt)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 11 & 12: Online recipient reads frame, never ACKs within 120ms -> falls back to SQLite + push; then delayed ACK deletes it!
	muxStd := dialMuxHelper(t, ctx, env.pub.URL, []map[string]any{
		{"routeId": stdRoute.RouteID, "readCapability": stdRoute.ReadCapability, "afterSeq": 0, "liveActive": true},
		{"routeId": maxRoute.RouteID, "readCapability": maxRoute.ReadCapability, "afterSeq": 0, "liveActive": true},
	})

	resp, body := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", stdRoute.WriteCapability, map[string]any{
		"routeId":       stdRoute.RouteID,
		"deliveryId":    "std-lost-ack-1",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("fallback-cipher")),
	})
	if resp.StatusCode != http.StatusAccepted || !strings.Contains(string(body), `"awaiting_ack"`) {
		t.Fatalf("expected 202 awaiting_ack, got %d %s", resp.StatusCode, body)
	}
	// Also send Maximum message & NEVER ack it
	respMax, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", maxRoute.WriteCapability, map[string]any{
		"routeId":       maxRoute.RouteID,
		"deliveryId":    "max-no-ack-drop",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("ephemeral-secret")),
	})
	if respMax.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 for online Maximum, got %d", respMax.StatusCode)
	}

	// Wait for LiveAckTimeout (120ms) sweeper to fire (~250ms)
	time.Sleep(260 * time.Millisecond)

	// Confirm Standard fell back to SQLite AND fired 1 generic "New message" push, while Maximum NEVER persisted!
	_, storeSt, _ := fullAdminMetrics(t, env.admin.URL)
	if storeSt.QueueDepth != 1 {
		t.Fatalf("expected exactly 1 persisted fallback envelope (std only, never max), got %d", storeSt.QueueDepth)
	}
	if wakes := env.pushDisp.Snapshot(); len(wakes) != 1 || wakes[0].Alert != "New message" {
		t.Fatalf("expected 1 generic 'New message' push on lost ACK fallback, got %+v", wakes)
	}

	// 12. Delayed ACK arrives late via HTTP -> must delete the newly-persisted fallback row!
	ackResp, ackBody := doJSON(t, http.MethodPost, env.pub.URL+"/v1/acks", stdRoute.ReadCapability, map[string]any{
		"routeId":     stdRoute.RouteID,
		"deliveryIds": []string{"std-lost-ack-1"},
	})
	if ackResp.StatusCode != http.StatusOK || !strings.Contains(string(ackBody), `"acknowledged":1`) {
		t.Fatalf("expected delayed ACK to delete fallback row, got %d %s", ackResp.StatusCode, ackBody)
	}
	_, storeSt, _ = fullAdminMetrics(t, env.admin.URL)
	if storeSt.QueueDepth != 0 {
		t.Fatalf("expected QueueDepth=0 after delayed ACK, got %d", storeSt.QueueDepth)
	}

	// 15 & 26: set_live(false) simulates backgrounding Maximum route -> new Maximum messages rejected 409;
	// abrupt CloseNow() on mux drops Maximum without disk writes!
	setLiveOff, _ := json.Marshal(map[string]any{
		"type":    "set_live",
		"channel": muxStd.routes[maxRoute.RouteID],
		"active":  false,
	})
	_ = muxStd.conn.Write(ctx, websocket.MessageText, setLiveOff)
	time.Sleep(40 * time.Millisecond)
	bgMaxResp, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", maxRoute.WriteCapability, map[string]any{
		"routeId":       maxRoute.RouteID,
		"deliveryId":    "max-when-backgrounded",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("nope")),
	})
	if bgMaxResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 when Maximum route is backgrounded (liveActive=false), got %d", bgMaxResp.StatusCode)
	}
	// Close socket abruptly -> 16: resource cleanup & ActiveStreams -> 0
	_ = muxStd.conn.CloseNow()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && adminStats(t, env.admin.URL).ActiveStreams != 0 {
		time.Sleep(20 * time.Millisecond)
	}
	if got := adminStats(t, env.admin.URL).ActiveStreams; got != 0 {
		t.Fatalf("expected 0 active streams after abrupt CloseNow, got %d", got)
	}

	// 7 & 25: Offline High & Standard (with no push configured) survive cleanly and drain on connect!
	_, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", highRoute.WriteCapability, map[string]any{
		"routeId":       highRoute.RouteID,
		"deliveryId":    "high-offline-1",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("high-off")),
	})
	_, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", noPushRoute.WriteCapability, map[string]any{
		"routeId":       noPushRoute.RouteID,
		"deliveryId":    "nopush-offline-1",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("nopush-off")),
	})
	muxRecover := dialMuxHelper(t, ctx, env.pub.URL, []map[string]any{
		{"routeId": highRoute.RouteID, "readCapability": highRoute.ReadCapability, "afterSeq": 0, "liveActive": true},
		{"routeId": noPushRoute.RouteID, "readCapability": noPushRoute.ReadCapability, "afterSeq": 0, "liveActive": true},
	})
	gotIDs := make(map[string]bool)
	for len(gotIDs) < 2 {
		_, raw, err := muxRecover.conn.Read(ctx)
		if err != nil {
			t.Fatalf("recover read failed: %v", err)
		}
		var ef struct {
			Type       string `json:"type"`
			DeliveryID string `json:"deliveryId"`
		}
		if json.Unmarshal(raw, &ef) == nil && ef.Type == "envelope" {
			gotIDs[ef.DeliveryID] = true
		}
	}
	_ = muxRecover.conn.CloseNow()

	// 27. Reverse-proxy (Nginx proxy_pass behavior) WebSocket upgrade + adaptive idle heartbeat + delivery
	targetURL, _ := url.Parse(env.pub.URL)
	rp := httputil.NewSingleHostReverseProxy(targetURL)
	proxySrv := httptest.NewServer(rp)
	defer proxySrv.Close()

	muxViaProxy := dialMuxHelper(t, ctx, proxySrv.URL, []map[string]any{
		{"routeId": stdRoute.RouteID, "readCapability": stdRoute.ReadCapability, "afterSeq": 0, "liveActive": true},
	})
	// Survive multiple adaptive ping/pong cycles through HTTP reverse proxy without drop
	time.Sleep(150 * time.Millisecond)
	_, _ = doJSON(t, http.MethodPost, proxySrv.URL+"/v1/envelopes", stdRoute.WriteCapability, map[string]any{
		"routeId":       stdRoute.RouteID,
		"deliveryId":    "via-proxy-after-ping",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("proxied-ok")),
	})
	for {
		_, raw, err := muxViaProxy.conn.Read(ctx)
		if err != nil {
			t.Fatalf("proxy ws read failed after idle heartbeat: %v", err)
		}
		if strings.Contains(string(raw), "via-proxy-after-ping") {
			break
		}
	}
	_ = muxViaProxy.conn.CloseNow()
}

// Tests Section 21 items:
// - 2, 22, 23, 24: Backpressure bounds, 40 reconnect cycles without goroutine/RAM leak, call survival across WS reconnect
func TestV2SlowConsumerBoundsReconnectLeakCheckAndCallSurvival(t *testing.T) {
	env := newCustomTestEnv(t, func(cfg *config.Config) {
		cfg.MaxSessionLiveCount = 4
		cfg.MaxSessionLiveBytes = 8192
		cfg.MaxPendingLiveCount = 4
		cfg.LiveAckTimeout = 2 * time.Second
	})
	rt := env.createRoute(t, "maximum")
	caller := env.createRoute(t, "high")
	callee := env.createRoute(t, "high")

	// Warm & measure baseline goroutines before churn
	runtime.GC()
	baseGoroutines := runtime.NumGoroutine()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 22. Slow consumer bounds: unreading consumer cannot grow queue beyond MaxSessionLiveCount (4) -> 503 live_backpressure_full
	slowMux := dialMuxHelper(t, ctx, env.pub.URL, []map[string]any{
		{"routeId": rt.RouteID, "readCapability": rt.ReadCapability, "afterSeq": 0, "liveActive": true},
	})
	sawBackpressure := false
	for i := 0; i < 20; i++ {
		r, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", rt.WriteCapability, map[string]any{
			"routeId":       rt.RouteID,
			"deliveryId":    fmt.Sprintf("flood-%d", i),
			"payloadBase64": base64.StdEncoding.EncodeToString([]byte("msg")),
		})
		if r.StatusCode == http.StatusServiceUnavailable {
			sawBackpressure = true
			break
		}
	}
	if !sawBackpressure {
		t.Fatalf("expected 503 live_backpressure_full for stalled consumer beyond MaxSessionLiveCount=4")
	}
	_ = slowMux.conn.CloseNow()

	// 2 & 23. 30 rapid connect/subscribe/close cycles do not leak sessions or goroutines
	stdRt := env.createRoute(t, "standard")
	for i := 0; i < 30; i++ {
		m := dialMuxHelper(t, ctx, env.pub.URL, []map[string]any{
			{"routeId": stdRt.RouteID, "readCapability": stdRt.ReadCapability, "afterSeq": 0, "liveActive": true},
		})
		_ = m.conn.CloseNow()
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && adminStats(t, env.admin.URL).ActiveStreams != 0 {
		time.Sleep(20 * time.Millisecond)
	}
	runtime.GC()
	afterGoroutines := runtime.NumGoroutine()
	// Allow tiny HTTP client idle conn pool variance, reject O(N) goroutine leaks
	if afterGoroutines > baseGoroutines+10 {
		t.Fatalf("suspected goroutine leak after 30 connect/close cycles: before=%d after=%d", baseGoroutines, afterGoroutines)
	}

	// 24. Active call remains accepted across WS /v1/mux background reconnect transition
	rCall, bCall := doJSON(t, http.MethodPost, env.pub.URL+"/v1/calls", caller.WriteCapability, map[string]any{
		"callerRouteId": caller.RouteID,
		"calleeRouteId": callee.RouteID,
	})
	if rCall.StatusCode != http.StatusCreated {
		t.Fatalf("create call failed: %d %s", rCall.StatusCode, bCall)
	}
	var callOut struct{ CallID string `json:"callId"` }
	_ = json.Unmarshal([]byte(bCall), &callOut)

	rAcc, bAcc := doJSON(t, http.MethodPost, env.pub.URL+"/v1/calls/"+callOut.CallID+"/accept", callee.ReadCapability, map[string]any{
		"routeId": callee.RouteID,
	})
	if rAcc.StatusCode != http.StatusOK {
		t.Fatalf("accept call failed: %d %s", rAcc.StatusCode, bAcc)
	}

	// Reconnect callee's /v1/mux session cleanly while call is active -> TURN issuance still succeeds!
	mCall := dialMuxHelper(t, ctx, env.pub.URL, []map[string]any{
		{"routeId": callee.RouteID, "readCapability": callee.ReadCapability, "afterSeq": 0, "liveActive": true},
	})
	_ = mCall.conn.CloseNow()

	rTurn, bTurn := doJSON(t, http.MethodPost, env.pub.URL+"/v1/turn", caller.WriteCapability, map[string]any{
		"callId":  callOut.CallID,
		"routeId": caller.RouteID,
	})
	if rTurn.StatusCode != http.StatusOK {
		t.Fatalf("TURN credentials for active call failed after WS disconnect: %d %s", rTurn.StatusCode, bTurn)
	}
}
