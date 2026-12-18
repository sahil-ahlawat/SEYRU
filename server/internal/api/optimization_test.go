package api_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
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
	"github.com/sahil-ahlawat/SEYRU/server/internal/blob"
	"github.com/sahil-ahlawat/SEYRU/server/internal/config"
	"github.com/sahil-ahlawat/SEYRU/server/internal/metrics"
	"github.com/sahil-ahlawat/SEYRU/server/internal/push"
	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
	"github.com/sahil-ahlawat/SEYRU/server/migrations"
)

func newCustomTestEnv(t *testing.T, mutateCfg func(*config.Config)) *testEnv {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	blobDir := filepath.Join(dir, "blobs")

	st, err := store.OpenSQLite(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	for _, m := range []struct {
		ver int
		sql string
	}{
		{1, migrations.InitialUpSQL},
		{2, migrations.CallsAndAttestationUpSQL},
		{3, migrations.DeliveryDedupUpSQL},
	} {
		if err := st.ApplyMigrationSQL(ctx, m.ver, m.sql); err != nil {
			t.Fatal(err)
		}
	}
	bs, err := blob.NewLocalBlobStore(blobDir)
	if err != nil {
		t.Fatal(err)
	}
	pd := &push.NoopRecordingDispatcher{MaxEvents: 64}
	cfg := config.LoadFromEnv()
	cfg.DBPath = dbPath
	cfg.BlobDir = blobDir
	cfg.CapabilityHMAC = []byte("0123456789abcdef0123456789abcdef")
	cfg.TurnSecret = "test-turn-secret"
	cfg.TurnHost = "coturn.varjiis.com"
	cfg.AttestationMode = "dev_isolated"
	if mutateCfg != nil {
		mutateCfg(&cfg)
	}

	srv := api.NewServer(cfg, st, bs, pd, slog.New(slog.NewTextHandler(io.Discard, nil)))
	pub := httptest.NewServer(srv.PublicRouter())
	admin := httptest.NewServer(srv.AdminRouter())
	t.Cleanup(func() {
		pub.Close()
		admin.Close()
		_ = st.Close()
	})
	return &testEnv{
		srv:      srv,
		pub:      pub,
		admin:    admin,
		store:    st,
		blobs:    bs,
		pushDisp: pd,
		dbPath:   dbPath,
	}
}

func adminStats(t *testing.T, adminURL string) metrics.Snapshot {
	t.Helper()
	resp, err := http.Get(adminURL + "/admin/v1/metrics")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var envelope struct {
		Counters metrics.Snapshot `json:"counters"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&envelope); err != nil {
		t.Fatal(err)
	}
	return envelope.Counters
}

func TestStreamIdlePingHeartbeatAndDeadSocketCleanup(t *testing.T) {
	env := newCustomTestEnv(t, func(cfg *config.Config) {
		cfg.StreamPingInterval = 40 * time.Millisecond
		cfg.StreamPongTimeout = 80 * time.Millisecond
	})
	alice := env.createRoute(t, "high")

	wsURL := "ws" + strings.TrimPrefix(env.pub.URL, "http") + "/v1/stream"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Live active reader survives >= 3 idle ping intervals and still receives subsequent message!
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization":   []string{"Bearer " + alice.ReadCapability},
			"X-Seyru-Route-Id": []string{alice.RouteID},
		},
	})
	if err != nil {
		t.Fatalf("ws dial failed: %v", err)
	}

	readErrCh := make(chan error, 1)
	msgCh := make(chan []byte, 4)
	go func() {
		for {
			_, raw, err := conn.Read(ctx)
			if err != nil {
				readErrCh <- err
				return
			}
			msgCh <- raw
		}
	}()

	// Wait > 4 idle ping intervals (4 * 40ms = 160ms; wait 220ms)
	time.Sleep(220 * time.Millisecond)

	// Deliver message AFTER idle pings
	resp, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", alice.WriteCapability, map[string]any{
		"routeId":       alice.RouteID,
		"deliveryId":    "post-idle-ping-1",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("still-alive")),
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("post envelope after idle pings returned %d", resp.StatusCode)
	}

	select {
	case raw := <-msgCh:
		if !strings.Contains(string(raw), "post-idle-ping-1") {
			t.Fatalf("unexpected ws message: %s", raw)
		}
	case err := <-readErrCh:
		t.Fatalf("stream dropped unexpectedly during idle ping intervals: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for envelope after 3+ idle ping intervals")
	}
	_ = conn.Close(websocket.StatusNormalClosure, "done")

	// Wait briefly for cleanup and confirm ActiveStreams returns to 0
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if adminStats(t, env.admin.URL).ActiveStreams == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got := adminStats(t, env.admin.URL).ActiveStreams; got != 0 {
		t.Fatalf("expected 0 active streams after close, got %d", got)
	}

	// 2. Dead/stalled socket (connected at HTTP/TCP level without calling Read/Pong) MUST be cleaned up after pong timeout
	deadConn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization":   []string{"Bearer " + alice.ReadCapability},
			"X-Seyru-Route-Id": []string{alice.RouteID},
		},
	})
	if err != nil {
		t.Fatalf("dead ws dial failed: %v", err)
	}
	// Do NOT call deadConn.Read — no pongs sent! Server ping + 80ms pong timeout must reap it cleanly.
	defer func() { _ = deadConn.CloseNow() }()

	reapDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(reapDeadline) {
		if adminStats(t, env.admin.URL).ActiveStreams == 0 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("dead WebSocket without reader/pong was not cleaned up; activeStreams=%d", adminStats(t, env.admin.URL).ActiveStreams)
}

func TestPaginatedCatchupOver501WithConcurrentLiveArrivals(t *testing.T) {
	env := newCustomTestEnv(t, nil)
	alice := env.createRoute(t, "high")

	const offlineCount = 520
	const liveCount = 25
	ctx := context.Background()
	now := time.Now().UTC()

	// Seed 520 durable envelopes directly in SQLite while peer is offline (exceeds old 200-row cap)
	for i := 1; i <= offlineCount; i++ {
		_, _, err := env.store.EnqueueEnvelope(ctx, store.Envelope{
			RouteID:           alice.RouteID,
			DeliveryID:        fmt.Sprintf("offline-%04d", i),
			PayloadCiphertext: []byte(fmt.Sprintf("cipher-%04d", i)),
			CreatedAtUTC:      now.Format(time.RFC3339Nano),
			ExpiresAtUTC:      now.Add(time.Hour).Format(time.RFC3339Nano),
		}, now, 24*time.Hour)
		if err != nil {
			t.Fatalf("seed envelope %d: %v", i, err)
		}
	}

	wsURL := "ws" + strings.TrimPrefix(env.pub.URL, "http") + "/v1/stream"
	dialCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization":   []string{"Bearer " + alice.ReadCapability},
			"X-Seyru-Route-Id": []string{alice.RouteID},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()

	// Inject live arrivals concurrently WHILE paginated replay runs
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 1; i <= liveCount; i++ {
			resp, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", alice.WriteCapability, map[string]any{
				"routeId":       alice.RouteID,
				"deliveryId":    fmt.Sprintf("live-%04d", i),
				"payloadBase64": base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("live-cipher-%d", i))),
			})
			if resp.StatusCode != http.StatusAccepted {
				t.Errorf("concurrent live post %d failed: %d", i, resp.StatusCode)
			}
			time.Sleep(2 * time.Millisecond)
		}
	}()

	received := make(map[string]int64, offlineCount+liveCount)
	lastSeq := int64(0)
	for len(received) < offlineCount+liveCount {
		_, raw, err := conn.Read(dialCtx)
		if err != nil {
			t.Fatalf("read failed after %d messages: %v", len(received), err)
		}
		var frame struct {
			Type       string `json:"type"`
			Seq        int64  `json:"seq"`
			DeliveryID string `json:"deliveryId"`
		}
		if err := json.Unmarshal(raw, &frame); err != nil {
			t.Fatal(err)
		}
		if frame.Type != "envelope" {
			continue
		}
		if frame.Seq <= lastSeq {
			t.Fatalf("non-monotonic delivery seq %d after %d (%s)", frame.Seq, lastSeq, frame.DeliveryID)
		}
		lastSeq = frame.Seq
		if _, dup := received[frame.DeliveryID]; dup {
			t.Fatalf("duplicate delivery over single stream for %s", frame.DeliveryID)
		}
		received[frame.DeliveryID] = frame.Seq
	}
	wg.Wait()
}

func TestMaximumModeMemoryOnlyZeroPersistence(t *testing.T) {
	env := newCustomTestEnv(t, nil)
	maxRoute := env.createRoute(t, "maximum")

	wsURL := "ws" + strings.TrimPrefix(env.pub.URL, "http") + "/v1/stream"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization":   []string{"Bearer " + maxRoute.ReadCapability},
			"X-Seyru-Route-Id": []string{maxRoute.RouteID},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()

	// Reject unsupported live media before any persistence
	resp, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", maxRoute.WriteCapability, map[string]any{
		"routeId":       maxRoute.RouteID,
		"deliveryId":    "max-live-media",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("secret-media")),
		"liveOnly":      true,
		"mediaType":     "image",
	})
	if resp.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 unsupported_live_media, got %d", resp.StatusCode)
	}

	canaryCipher := "MEM_ONLY_CANARY_CIPHER_998877"
	resp, body := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", maxRoute.WriteCapability, map[string]any{
		"routeId":       maxRoute.RouteID,
		"deliveryId":    "max-live-text-1",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte(canaryCipher)),
		"liveOnly":      true,
	})
	if resp.StatusCode != http.StatusAccepted || !strings.Contains(string(body), `"liveOnly":true`) {
		t.Fatalf("expected 202 liveOnly accepted, got %d %s", resp.StatusCode, body)
	}

	_, raw, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "max-live-text-1") || !strings.Contains(string(raw), `"liveOnly":true`) {
		t.Fatalf("unexpected live frame: %s", raw)
	}

	// Zero SQLite queue depth, zero used bytes, zero push wakes, zero WAL/db canary!
	stats, _ := env.store.AggregateStats(ctx, time.Now().UTC())
	if stats.QueueDepth != 0 || stats.QueuedBytes != 0 {
		t.Fatalf("expected zero persisted envelopes for maximum mode, got %+v", stats)
	}
	if wakes := env.pushDisp.Snapshot(); len(wakes) != 0 {
		t.Fatalf("expected zero push wakes for maximum mode, got %+v", wakes)
	}
	rState, err := env.store.GetRoute(ctx, maxRoute.RouteID, time.Now().UTC())
	if err != nil || rState.UsedBytes != 0 {
		t.Fatalf("expected used_bytes=0 for maximum route, got %d err=%v", rState.UsedBytes, err)
	}
	_, _, _, _ = env.store.WALCheckpoint(ctx, "TRUNCATE")
	if rawDB, err := os.ReadFile(env.dbPath); err == nil && strings.Contains(string(rawDB), canaryCipher) {
		t.Fatalf("liveOnly canary persisted to SQLite db file")
	}
}

func TestMux50And200RoutesIsolationAndSingleRouteRevoke(t *testing.T) {
	env := newCustomTestEnv(t, func(cfg *config.Config) {
		cfg.MuxAuthDeadline = 80 * time.Millisecond
		cfg.MaxMuxRoutesPerConn = 256
	})

	wsMuxURL := "ws" + strings.TrimPrefix(env.pub.URL, "http") + "/v1/mux"
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. Unauthenticated connection drops within MuxAuthDeadline
	unauthConn, _, err := websocket.Dial(ctx, wsMuxURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _, readErr := unauthConn.Read(ctx)
	if readErr == nil {
		t.Fatalf("expected unauthenticated mux socket to close at deadline")
	}
	_ = unauthConn.CloseNow()

	// 2. Create 200 contacts/routes (mixed normal + bad token + write-token misuse + inactive maximum)
	contacts := make([]routeCreds, 200)
	for i := 0; i < 200; i++ {
		if i < 100 {
			contacts[i] = env.createRoute(t, "high")
		} else {
			// Simulate devices coming from distinct client IPs via trusted loopback X-Real-IP proxy header
			contacts[i] = createRouteWithIP(t, env.pub.URL, "high", fmt.Sprintf("198.51.100.%d", i/40+1))
		}
	}
	maxInactive := env.createRoute(t, "maximum")

	conn, _, err := websocket.Dial(ctx, wsMuxURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()

	// Hello handshake
	helloBytes, _ := json.Marshal(map[string]any{"type": "hello", "version": 1})
	if err := conn.Write(ctx, websocket.MessageText, helloBytes); err != nil {
		t.Fatal(err)
	}
	_, rawHello, err := conn.Read(ctx)
	if err != nil || !strings.Contains(string(rawHello), `"type":"hello_ok"`) {
		t.Fatalf("expected hello_ok, got %s err=%v", rawHello, err)
	}

	// Batch 1: 50 valid + 3 unauthorized (wrong token, cross-route write token, inactive maximum)
	batch := make([]map[string]any, 0, 53)
	for i := 0; i < 50; i++ {
		batch = append(batch, map[string]any{
			"routeId":        contacts[i].RouteID,
			"readCapability": contacts[i].ReadCapability,
			"afterSeq":       0,
		})
	}
	batch = append(batch,
		map[string]any{"routeId": contacts[50].RouteID, "readCapability": contacts[50].WriteCapability, "afterSeq": 0},
		map[string]any{"routeId": contacts[51].RouteID, "readCapability": contacts[0].ReadCapability, "afterSeq": 0},
		map[string]any{"routeId": maxInactive.RouteID, "readCapability": maxInactive.ReadCapability, "afterSeq": 0, "liveActive": false},
	)
	subReq, _ := json.Marshal(map[string]any{
		"type":          "subscribe",
		"requestId":     "sub-batch-1",
		"subscriptions": batch,
	})
	if err := conn.Write(ctx, websocket.MessageText, subReq); err != nil {
		t.Fatal(err)
	}
	_, rawSub, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawSub), contacts[0].ReadCapability) || strings.Contains(string(rawSub), contacts[50].WriteCapability) {
		t.Fatalf("capability secret leaked in subscribe_result frame")
	}

	var subResp struct {
		Type    string `json:"type"`
		Results []struct {
			RouteID string `json:"routeId"`
			OK      bool   `json:"ok"`
			Channel string `json:"channel"`
			Error   string `json:"error"`
		} `json:"results"`
	}
	if err := json.Unmarshal(rawSub, &subResp); err != nil {
		t.Fatal(err)
	}
	if len(subResp.Results) != 53 {
		t.Fatalf("expected 53 subscribe results, got %d", len(subResp.Results))
	}
	chanByRoute := make(map[string]string, 200)
	for i := 0; i < 50; i++ {
		if !subResp.Results[i].OK || subResp.Results[i].Channel == "" {
			t.Fatalf("route %d failed mux subscribe: %+v", i, subResp.Results[i])
		}
		chanByRoute[subResp.Results[i].RouteID] = subResp.Results[i].Channel
	}
	if subResp.Results[50].OK || subResp.Results[50].Error != "unauthorized" {
		t.Fatalf("expected writeCapability rejected with unauthorized, got %+v", subResp.Results[50])
	}
	if subResp.Results[51].OK || subResp.Results[51].Error != "unauthorized" {
		t.Fatalf("expected cross-route readCapability rejected with unauthorized, got %+v", subResp.Results[51])
	}
	if subResp.Results[52].OK || subResp.Results[52].Error != "live_session_required" {
		t.Fatalf("expected inactive maximum rejected with live_session_required, got %+v", subResp.Results[52])
	}

	// Subscribe remaining 150 routes across additional bounded batches (total 200 on ONE mux socket)
	for offset := 50; offset < 200; offset += 50 {
		b := make([]map[string]any, 0, 50)
		for j := offset; j < offset+50; j++ {
			b = append(b, map[string]any{
				"routeId":        contacts[j].RouteID,
				"readCapability": contacts[j].ReadCapability,
				"afterSeq":       0,
			})
		}
		req, _ := json.Marshal(map[string]any{"type": "subscribe", "requestId": fmt.Sprintf("sub-%d", offset), "subscriptions": b})
		_ = conn.Write(ctx, websocket.MessageText, req)
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var sr struct {
			Results []struct {
				RouteID string `json:"routeId"`
				OK      bool   `json:"ok"`
				Channel string `json:"channel"`
			} `json:"results"`
		}
		_ = json.Unmarshal(raw, &sr)
		for _, r := range sr.Results {
			if !r.OK {
				t.Fatalf("200-route subscribe failed on %s", r.RouteID)
			}
			chanByRoute[r.RouteID] = r.Channel
		}
	}
	if got := adminStats(t, env.admin.URL).ActiveStreams; got != 1 {
		t.Fatalf("expected 1 mux connection across 200 contacts, got %d", got)
	}

	// Revoke contact 0 and ensure ONLY contact 0 receives channel_closed while contact 199 still receives!
	resp, body := doJSON(t, http.MethodPost, env.pub.URL+"/v1/challenges", "", map[string]string{
		"routeId":   contacts[0].RouteID,
		"operation": "DELETE_ROUTE",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("challenge failed: %d", resp.StatusCode)
	}
	var ch struct {
		Nonce string `json:"nonce"`
	}
	_ = json.Unmarshal(body, &ch)
	delMsg := fmt.Sprintf("seyru-challenge-v1|DELETE_ROUTE|%s|%s", contacts[0].RouteID, ch.Nonce)
	delSig := base64.RawURLEncoding.EncodeToString(ed25519.Sign(contacts[0].PrivKey, []byte(delMsg)))
	delReq, _ := http.NewRequest(http.MethodDelete, env.pub.URL+"/v1/routes/"+contacts[0].RouteID, nil)
	delReq.Header.Set("X-Seyru-Challenge-Nonce", ch.Nonce)
	delReq.Header.Set("X-Seyru-Challenge-Sig", delSig)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil || delResp.StatusCode != http.StatusOK {
		t.Fatalf("revoke failed: %v %v", err, delResp)
	}
	_ = delResp.Body.Close()

	// Send message to contact 199 AFTER revoking contact 0
	resp, _ = doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", contacts[199].WriteCapability, map[string]any{
		"routeId":       contacts[199].RouteID,
		"deliveryId":    "mux-route-199-msg",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte("hello-199")),
	})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("post to contact 199 failed: %d", resp.StatusCode)
	}

	var sawRevoked, saw199 bool
	for !sawRevoked || !saw199 {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("mux read error waiting for revocation + route 199: %v", err)
		}
		var f struct {
			Type       string `json:"type"`
			Channel    string `json:"channel"`
			Reason     string `json:"reason"`
			DeliveryID string `json:"deliveryId"`
		}
		_ = json.Unmarshal(raw, &f)
		if f.Type == "channel_closed" && f.Channel == chanByRoute[contacts[0].RouteID] && f.Reason == "revoked" {
			sawRevoked = true
		}
		if f.Type == "envelope" && f.Channel == chanByRoute[contacts[199].RouteID] && f.DeliveryID == "mux-route-199-msg" {
			saw199 = true
		}
	}
}

func createRouteWithIP(t *testing.T, pubURL, mode, clientIP string) routeCreds {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.RawURLEncoding.EncodeToString(pub)
	bodyBytes, _ := json.Marshal(map[string]string{
		"ownerPubKey": pubB64,
		"mode":        mode,
	})
	req, _ := http.NewRequest(http.MethodPost, pubURL+"/v1/routes", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	if clientIP != "" {
		req.Header.Set("X-Real-IP", clientIP)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("createRouteWithIP(%s) status %d: %s", clientIP, resp.StatusCode, raw)
	}
	var c routeCreds
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	c.PrivKey = priv
	c.PubKeyB64 = pubB64
	return c
}

func TestTrustedProxyClientIPHeader(t *testing.T) {
	env := newCustomTestEnv(t, nil)

	// Exhaust X-Real-IP 203.0.113.5 bucket on /v1/attestation/challenge (60 burst), while ignoring X-Forwarded-For spoofing.
	for i := 0; i < 60; i++ {
		req, _ := http.NewRequest(http.MethodPost, env.pub.URL+"/v1/attestation/challenge", nil)
		req.Header.Set("X-Real-IP", "203.0.113.5")
		req.Header.Set("X-Forwarded-For", fmt.Sprintf("1.2.3.%d", i))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("expected 201 on challenge %d, got %d", i, resp.StatusCode)
		}
	}
	// 61st from same X-Real-IP MUST rate-limit even if X-Forwarded-For varies!
	req, _ := http.NewRequest(http.MethodPost, env.pub.URL+"/v1/attestation/challenge", nil)
	req.Header.Set("X-Real-IP", "203.0.113.5")
	req.Header.Set("X-Forwarded-For", "9.9.9.9")
	resp, _ := http.DefaultClient.Do(req)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when same X-Real-IP exhausts limit regardless of spoofed XFF, got %d", resp.StatusCode)
	}

	// Legitimate distinct peer IP MUST still succeed cleanly
	req2, _ := http.NewRequest(http.MethodPost, env.pub.URL+"/v1/attestation/challenge", nil)
	req2.Header.Set("X-Real-IP", "203.0.113.6")
	resp2, _ := http.DefaultClient.Do(req2)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusCreated {
		t.Fatalf("expected distinct peer IP to succeed, got %d", resp2.StatusCode)
	}
}
