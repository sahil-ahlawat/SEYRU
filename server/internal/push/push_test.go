package push_test

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sahil-ahlawat/SEYRU/server/internal/push"
)

func TestNoopRecordingDispatcherBoundedRingBuffer(t *testing.T) {
	d := &push.NoopRecordingDispatcher{MaxEvents: 4}
	for i := 0; i < 100; i++ {
		if err := d.SendWake(context.Background(), "fcm", "tok", push.WakeMessage); err != nil {
			t.Fatal(err)
		}
	}
	snap := d.Snapshot()
	if len(snap) != 4 {
		t.Fatalf("expected ring cap 4, got %d", len(snap))
	}
}

func TestFCMDispatcherGenericWakeAndRS256JWT(t *testing.T) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(rsaKey)
	if err != nil {
		t.Fatal(err)
	}
	privPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})

	var sawAuthHeader string
	var sawBody string
	oauthSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		parts := strings.Split(r.FormValue("assertion"), ".")
		if len(parts) != 3 {
			t.Fatalf("expected JWT assertion, got %q", r.FormValue("assertion"))
		}
		sig, err := base64.RawURLEncoding.DecodeString(parts[2])
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
		if err := rsa.VerifyPKCS1v15(&rsaKey.PublicKey, crypto.SHA256, sum[:], sig); err != nil {
			t.Fatalf("invalid JWT RS256 signature: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"oauth-tok-123","expires_in":3600}`))
	}))
	defer oauthSrv.Close()

	fcmSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawAuthHeader = r.Header.Get("Authorization")
		b, _ := io.ReadAll(r.Body)
		sawBody = string(b)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"name":"projects/seyru-test/messages/1"}`))
	}))
	defer fcmSrv.Close()

	fcmMux := http.NewServeMux()
	fcmMux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		oauthSrv.Config.Handler.ServeHTTP(w, r)
	})
	fcmMux.HandleFunc("/v1/projects/seyru-test/messages:send", func(w http.ResponseWriter, r *http.Request) {
		fcmSrv.Config.Handler.ServeHTTP(w, r)
	})
	combined := httptest.NewTLSServer(fcmMux)
	defer combined.Close()

	disp, err := push.NewFCMDispatcher(push.FCMConfig{
		ProjectID:   "seyru-test",
		ClientEmail: "push@seyru-test.iam.gserviceaccount.com",
		PrivateKey:  string(privPEM),
		BaseURL:     combined.URL,
		TokenURL:    combined.URL + "/token",
		HTTPClient:  combined.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := disp.SendWake(context.Background(), "fcm", "device-fcm-tok-abc", push.WakeMessage); err != nil {
		t.Fatal(err)
	}
	if sawAuthHeader != "Bearer oauth-tok-123" {
		t.Fatalf("unexpected FCM auth header %q", sawAuthHeader)
	}
	if !strings.Contains(sawBody, "New activity") || strings.Contains(sawBody, "notification") {
		t.Fatalf("expected generic data-only New activity payload without notification block, got %s", sawBody)
	}
}

func TestAPNsDispatcherHTTP2ES256JWT(t *testing.T) {
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(ecKey)
	if err != nil {
		t.Fatal(err)
	}
	p8PEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})

	var sawTopic, sawPushType, sawProto, sawBody string
	apnsSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sawTopic = r.Header.Get("apns-topic")
		sawPushType = r.Header.Get("apns-push-type")
		sawProto = r.Proto
		authHdr := strings.TrimPrefix(r.Header.Get("Authorization"), "bearer ")
		parts := strings.Split(authHdr, ".")
		if len(parts) != 3 {
			t.Fatalf("expected JWT bearer token, got %q", r.Header.Get("Authorization"))
		}
		sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
		if len(sig) != 64 {
			t.Fatalf("expected 64-byte ES256 sig, got %d", len(sig))
		}
		rInt := new(big.Int).SetBytes(sig[:32])
		sInt := new(big.Int).SetBytes(sig[32:])
		sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
		if !ecdsa.Verify(&ecKey.PublicKey, sum[:], rInt, sInt) {
			t.Fatalf("invalid ES256 APNs JWT signature")
		}
		b, _ := io.ReadAll(r.Body)
		sawBody = string(b)
		w.WriteHeader(http.StatusOK)
	}))
	apnsSrv.EnableHTTP2 = true
	apnsSrv.StartTLS()
	defer apnsSrv.Close()

	disp, err := push.NewAPNsDispatcher(push.APNsConfig{
		TeamID:     "TEAM123456",
		KeyID:      "KEY1234567",
		BundleID:   "app.seyru.mobile",
		PrivateKey: string(p8PEM),
		BaseURL:    apnsSrv.URL,
		HTTPClient: apnsSrv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := disp.SendWake(context.Background(), "apns", "deadbeef01020304", push.WakeCall); err != nil {
		t.Fatal(err)
	}
	if sawProto != "HTTP/2.0" {
		t.Fatalf("expected HTTP/2.0 to APNs, got %s", sawProto)
	}
	if sawTopic != "app.seyru.mobile.voip" || sawPushType != "voip" {
		t.Fatalf("unexpected APNs call headers: topic=%q push-type=%q", sawTopic, sawPushType)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(sawBody), &parsed); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(sawBody, "Incoming call") {
		t.Fatalf("expected Incoming call generic wake, got %s", sawBody)
	}
}
