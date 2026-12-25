package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/sahil-ahlawat/SEYRU/server/internal/blob"
	"github.com/sahil-ahlawat/SEYRU/server/internal/config"
	"github.com/sahil-ahlawat/SEYRU/server/internal/store"
	"github.com/sahil-ahlawat/SEYRU/server/migrations"
)

func TestPermanentIdentityHandleLifecycle(t *testing.T) {
	dir := t.TempDir()
	st, err := store.OpenSQLite(filepath.Join(dir, "seyru.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer func() { _ = st.Close() }()
	ctx := context.Background()
	for _, m := range []struct {
		v   int
		sql string
	}{
		{1, migrations.InitialUpSQL},
		{2, migrations.CallsAndAttestationUpSQL},
		{3, migrations.DeliveryDedupUpSQL},
		{4, migrations.InviteShortCodesUpSQL},
		{5, migrations.IdentityHandlesUpSQL},
	} {
		if err := st.ApplyMigrationSQL(ctx, m.v, m.sql); err != nil {
			t.Fatalf("migration %d: %v", m.v, err)
		}
	}
	bs, err := blob.NewLocalBlobStore(filepath.Join(dir, "blobs"))
	if err != nil {
		t.Fatalf("blob store: %v", err)
	}
	cfg := config.LoadFromEnv()
	cfg.AttestationMode = "dev_isolated"
	srv := NewServer(cfg, st, bs, nil, nil)
	ts := httptest.NewServer(srv.PublicRouter())
	defer ts.Close()

	createRoute := func(pub string) map[string]any {
		body, _ := json.Marshal(map[string]any{"ownerPubKey": pub, "mode": "standard"})
		resp, err := http.Post(ts.URL+"/v1/routes", "application/json", bytes.NewReader(body))
		if err != nil || resp.StatusCode != http.StatusCreated {
			t.Fatalf("create route failed: %v status=%v", err, resp.StatusCode)
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		_ = resp.Body.Close()
		return out
	}

	alice := createRoute("alice-inbox")
	bob := createRoute("bob-inbox")

	codeSum := sha256.Sum256([]byte("seyru-handle-v1|7K4M9P2X8Q"))
	codeHex := hex.EncodeToString(codeSum[:])
	ownerSecret := "alice-owner-secret-token"
	ownerSum := sha256.Sum256([]byte(ownerSecret))
	ownerHex := hex.EncodeToString(ownerSum[:])

	// Register permanent handle
	doReq := func(method, path, bearer string, body any) *http.Response {
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(method, ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s error: %v", method, path, err)
		}
		return res
	}

	reg := doReq(http.MethodPost, "/v1/handles", alice["readCapability"].(string), map[string]string{
		"routeId":        alice["routeId"].(string),
		"codeDigestHex":  codeHex,
		"ownerDigestHex": ownerHex,
		"cardEnc":        "sealed-card-v1",
	})
	_ = reg.Body.Close()
	if reg.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 registering handle, got %d", reg.StatusCode)
	}

	// Idempotent update by same owner succeeds
	reg2 := doReq(http.MethodPost, "/v1/handles", alice["readCapability"].(string), map[string]string{
		"routeId":        alice["routeId"].(string),
		"codeDigestHex":  codeHex,
		"ownerDigestHex": ownerHex,
		"cardEnc":        "sealed-card-v2",
	})
	_ = reg2.Body.Close()
	if reg2.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 updating own handle, got %d", reg2.StatusCode)
	}

	// Different route trying to hijack the same Seyru ID gets 409 Conflict
	hijack := doReq(http.MethodPost, "/v1/handles", bob["readCapability"].(string), map[string]string{
		"routeId":        bob["routeId"].(string),
		"codeDigestHex":  codeHex,
		"ownerDigestHex": ownerHex,
		"cardEnc":        "evil",
	})
	_ = hijack.Body.Close()
	if hijack.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 hijack conflict, got %d", hijack.StatusCode)
	}

	// Lookup returns sealed card (multiple reusable lookups allowed — never expires or burns)
	for i := 0; i < 3; i++ {
		look := doReq(http.MethodPost, "/v1/handles/lookup", "", map[string]string{"codeDigestHex": codeHex})
		var found map[string]string
		_ = json.NewDecoder(look.Body).Decode(&found)
		_ = look.Body.Close()
		if look.StatusCode != http.StatusOK || found["cardEnc"] != "sealed-card-v2" {
			t.Fatalf("lookup %d failed: status=%d body=%v", i, look.StatusCode, found)
		}
	}

	// Wrong ownerSecret cannot delete handle
	badDel := doReq(http.MethodDelete, "/v1/handles", alice["readCapability"].(string), map[string]string{
		"routeId":       alice["routeId"].(string),
		"codeDigestHex": codeHex,
		"ownerSecret":   "wrong-secret",
	})
	_ = badDel.Body.Close()
	if badDel.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on wrong delete secret, got %d", badDel.StatusCode)
	}

	// Valid delete removes handle permanently
	okDel := doReq(http.MethodDelete, "/v1/handles", alice["readCapability"].(string), map[string]string{
		"routeId":       alice["routeId"].(string),
		"codeDigestHex": codeHex,
		"ownerSecret":   ownerSecret,
	})
	_ = okDel.Body.Close()
	if okDel.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 deleting handle, got %d", okDel.StatusCode)
	}

	// Lookup after delete returns 404
	after := doReq(http.MethodPost, "/v1/handles/lookup", "", map[string]string{"codeDigestHex": codeHex})
	_ = after.Body.Close()
	if after.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after delete, got %d", after.StatusCode)
	}
}
