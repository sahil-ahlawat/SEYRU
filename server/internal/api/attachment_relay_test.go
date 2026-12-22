package api_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// Exercise the real HTTP / mux / SQLite boundary. The relay sees opaque
// synthetic bytes. Native Signal encryption is outside this test's scope.
func TestLiveAttachmentNoSpool(t *testing.T) {
	for _, mode := range []string{"standard", "high", "maximum"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("SEYRU_LIVE_ACK_TIMEOUT_MS", "500")
			env := newTestEnv(t)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			alice, bob := env.createRoute(t, mode), env.createRoute(t, mode)

			// Count even short-lived inserts that an ACK or a sweep would erase.
			db, err := sql.Open("sqlite", env.dbPath)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			for _, q := range []string{
				"CREATE TABLE observed_inserts (delivery_id TEXT)",
				"CREATE TRIGGER observe_queue AFTER INSERT ON envelopes BEGIN INSERT INTO observed_inserts VALUES (NEW.delivery_id); END",
			} {
				if _, err := db.ExecContext(ctx, q); err != nil {
					t.Fatal(err)
				}
			}
			check := func(want int) {
				t.Helper()
				var n int
				if err := db.QueryRowContext(ctx, "SELECT count(*) FROM observed_inserts").Scan(&n); err != nil {
					t.Fatal(err)
				}
				if n != want {
					t.Fatalf("observed %d queue inserts, want %d", n, want)
				}
			}
			type frame struct {
				Type, Channel, DeliveryID, PayloadBase64 string
				LiveOnly, LiveRelay                      bool
				Seq                                      int64
				Results                                  []struct {
					Channel string
					OK      bool
				}
			}
			read := func(c *websocket.Conn, kind string) frame {
				t.Helper()
				var f frame
				if err := wsjson.Read(ctx, c, &f); err != nil {
					t.Fatal(err)
				}
				if f.Type != kind {
					t.Fatalf("got %q, want %q", f.Type, kind)
				}
				return f
			}
			write := func(c *websocket.Conn, m map[string]any) {
				t.Helper()
				if err := wsjson.Write(ctx, c, m); err != nil {
					t.Fatal(err)
				}
			}
			connect := func(r routeCreds) *websocket.Conn {
				t.Helper()
				c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(env.pub.URL, "http")+"/v1/mux", nil)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { c.CloseNow() })
				c.SetReadLimit(128 * 1024)
				write(c, map[string]any{"type": "hello", "version": 1})
				read(c, "hello_ok")
				write(c, map[string]any{"type": "subscribe", "requestId": "sub-1", "subscriptions": []map[string]any{{
					"routeId": r.RouteID, "readCapability": r.ReadCapability, "afterSeq": 0, "liveActive": true,
				}}})
				f := read(c, "subscribe_result")
				if len(f.Results) != 1 || !f.Results[0].OK || f.Results[0].Channel == "" {
					t.Fatal("subscription was not authorized")
				}
				return c
			}
			send := func(to routeCreds, id string, raw []byte, live bool, want int) {
				t.Helper()
				res, _ := doJSON(t, http.MethodPost, env.pub.URL+"/v1/envelopes", to.WriteCapability, map[string]any{
					"routeId": to.RouteID, "deliveryId": id, "liveOnly": live, "ttlSeconds": 60,
					"payloadBase64": base64.StdEncoding.EncodeToString(raw), "wakeKind": "message",
				})
				if res.StatusCode != want {
					t.Fatalf("%s returned %d, want %d", id, res.StatusCode, want)
				}
			}
			// HTTP acceptance returns seq=0. The mux assigns a per-channel live
			// sequence, independent of SQLite's durable cursor.
			lastLive := make(map[*websocket.Conn]int64)
			relay := func(to routeCreds, c *websocket.Conn, id string, raw []byte, ack bool) []byte {
				t.Helper()
				send(to, id, raw, true, http.StatusAccepted)
				f := read(c, "envelope")
				out, err := base64.StdEncoding.DecodeString(f.PayloadBase64)
				if err != nil || !bytes.Equal(out, raw) || f.DeliveryID != id || !f.LiveOnly || !f.LiveRelay || f.Seq <= lastLive[c] {
					t.Fatalf("invalid live delivery for %s: seq=%d liveOnly=%t liveRelay=%t bytes=%d", id, f.Seq, f.LiveOnly, f.LiveRelay, len(out))
				}
				lastLive[c] = f.Seq
				if ack {
					write(c, map[string]any{"type": "ack", "requestId": "ack-"+id, "channel": f.Channel, "deliveryIds": []string{id}})
					read(c, "ack_ok")
				}
				return out
			}
			// Register a recipient so an accidental push would be observable.
			resp, _ := doJSON(t, http.MethodPut, env.pub.URL+"/v1/push", bob.PushCapability, map[string]any{
				"routeId": bob.RouteID, "platform": "fcm", "tokenOpaque": "synthetic-test-token", "pushEnabled": true,
			})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("register synthetic wake: %d", resp.StatusCode)
			}
			payload := make([]byte, 2*30000+713)
			if _, err := rand.Read(payload); err != nil {
				t.Fatal(err)
			}
			send(bob, "offline-frame", payload[:30000], true, http.StatusConflict)
			check(0)
			a, b := connect(alice), connect(bob)
			var got []byte
			for i, start := 0, 0; start < len(payload); i, start = i+1, start+30000 {
				relay(alice, a, fmt.Sprintf("request-%d", i), []byte{byte(i), 1}, true)
				got = append(got, relay(bob, b, fmt.Sprintf("chunk-%d", i), payload[start:min(start+30000, len(payload))], true)...)
			}
			if !bytes.Equal(payload, got) {
				t.Fatal("reassembled file mismatch")
			}
			relay(alice, a, "recipient-complete", []byte("opaque receipt"), true)
			relay(bob, b, "ack-timeout", payload[:30000], false)
			time.Sleep(1800 * time.Millisecond)
			check(0)
			relay(bob, b, "lost-connection", payload[:30000], false)
			b.CloseNow()
			env.srv.Close(ctx)
			check(0)
			if len(env.pushDisp.Snapshot()) != 0 {
				t.Fatal("unexpected wake for live-only traffic")
			}
			// Positive control proves this DB connection actually sees writes.
			if mode != "maximum" {
				other := env.createRoute(t, mode)
				send(other, "small-offer", []byte("placeholder"), false, http.StatusAccepted)
				check(1)
			}
		})
	}
}
