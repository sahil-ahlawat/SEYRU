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

func TestInviteShortCodeLookupAndSecurity(t *testing.T) {
	dir := t.TempDir()
	st, err := store.OpenSQLite(filepath.Join(dir, "seyru.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer func() { _ = st.Close() }()
	ctx := context.Background()
	orderedMigs := []struct {
		v   int
		sql string
	}{
		{1, migrations.InitialUpSQL},
		{2, migrations.CallsAndAttestationUpSQL},
		{3, migrations.DeliveryDedupUpSQL},
		{4, migrations.InviteShortCodesUpSQL},
	}
	for _, m := range orderedMigs {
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

	alice := createRoute("alice-pub-key")
	bob := createRoute("bob-pub-key")

	secret := "derived-secret-value"
	secSum := sha256.Sum256([]byte(secret))
	codeSum := sha256.Sum256([]byte("seyru-code-v1|7K4M9P2X8Q"))
	wrongSum := sha256.Sum256([]byte("seyru-code-v1|0000000000"))

	// Create invite with short code digest
	invBody, _ := json.Marshal(map[string]any{
		"routeId":               alice["routeId"],
		"inviteSecretDigestHex": hex.EncodeToString(secSum[:]),
		"shortCodeDigestHex":    hex.EncodeToString(codeSum[:]),
		"creatorBundleEnc":      "sealed-alice-bundle",
	})
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/invites", bytes.NewReader(invBody))
	req.Header.Set("Authorization", "Bearer "+alice["readCapability"].(string))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("create invite failed: %v status=%v", err, resp.StatusCode)
	}
	var created map[string]string
	_ = json.NewDecoder(resp.Body).Decode(&created)
	_ = resp.Body.Close()

	lookup := func(codeDigestHex string) *http.Response {
		b, _ := json.Marshal(map[string]string{
			"routeId":       bob["routeId"].(string),
			"codeDigestHex": codeDigestHex,
		})
		r, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/invites/lookup", bytes.NewReader(b))
		r.Header.Set("Authorization", "Bearer "+bob["readCapability"].(string))
		r.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatalf("lookup error: %v", err)
		}
		return res
	}

	// Wrong code returns 404
	wrongRes := lookup(hex.EncodeToString(wrongSum[:]))
	_ = wrongRes.Body.Close()
	if wrongRes.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for wrong Seyru ID, got %d", wrongRes.StatusCode)
	}

	// Correct code resolves inviteId without exposing creator bundle
	okRes := lookup(hex.EncodeToString(codeSum[:]))
	var found map[string]string
	_ = json.NewDecoder(okRes.Body).Decode(&found)
	_ = okRes.Body.Close()
	if okRes.StatusCode != http.StatusOK || found["inviteId"] != created["inviteId"] {
		t.Fatalf("expected matching inviteId, got status=%d body=%v", okRes.StatusCode, found)
	}
	if _, leaked := found["creatorBundleEnc"]; leaked {
		t.Fatalf("lookup leaked creatorBundleEnc before redeem")
	}

	// Redeem invite with derived secret
	redBody, _ := json.Marshal(map[string]string{
		"inviteId":          found["inviteId"],
		"inviteSecret":      secret,
		"redeemerRouteId":   bob["routeId"].(string),
		"redeemerBundleEnc": "sealed-bob-bundle",
	})
	redReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/invites/redeem", bytes.NewReader(redBody))
	redReq.Header.Set("Authorization", "Bearer "+bob["readCapability"].(string))
	redReq.Header.Set("Content-Type", "application/json")
	redRes, err := http.DefaultClient.Do(redReq)
	_ = redRes.Body.Close()
	if err != nil || redRes.StatusCode != http.StatusOK {
		t.Fatalf("redeem failed: %v status=%v", err, redRes.StatusCode)
	}

	// Double lookup after redeem returns 409 Conflict
	again := lookup(hex.EncodeToString(codeSum[:]))
	_ = again.Body.Close()
	if again.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 after redeem, got %d", again.StatusCode)
	}
}
