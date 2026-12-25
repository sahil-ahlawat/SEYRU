package attestation

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/fxamacker/cbor/v2"
)

func signPoP(t *testing.T, priv ed25519.PrivateKey, pub ed25519.PublicKey, nonce, appID string) (string, string, []byte) {
	t.Helper()
	pubB64 := base64.RawURLEncoding.EncodeToString(pub)
	msg := fmt.Sprintf("seyru-attest-v1|%s|%s|%s", nonce, appID, pubB64)
	sig := ed25519.Sign(priv, []byte(msg))
	sum := sha256.Sum256([]byte(msg))
	return pubB64, base64.RawURLEncoding.EncodeToString(sig), sum[:]
}

func TestEmbeddedAppleAppAttestRootCAParses(t *testing.T) {
	pool, err := defaultAppleRootPool()
	if err != nil {
		t.Fatalf("failed parsing embedded Apple App Attestation Root CA: %v", err)
	}
	if pool == nil {
		t.Fatal("expected non-nil Apple Root CA pool")
	}
}

func TestMatchesAnyDigestHexAndBase64URL(t *testing.T) {
	hexColon := "53:65:41:57:B5:9A:25:6C:24:4A:6F:19:A0:9C:CC:A8:DA:87:2E:51:03:E3:87:4B:5B:DB:02:4D:4F:E5:E9:E5"
	b64url := "U2VBV7WaJWwkSm8ZoJzMqNqHLlED44dLW9sCTU_l6eU"
	other := "Iw4EJ4BoUc66hazk10TAmV59E6u949myl74QhHR7Hio"
	if !matchesAnyDigest([]string{hexColon}, []string{b64url}) {
		t.Fatal("expected colon-hex fingerprint to match Play Integrity base64url digest")
	}
	if !matchesAnyDigest([]string{b64url}, []string{hexColon}) {
		t.Fatal("expected base64url digest to match colon-hex fingerprint")
	}
	if matchesAnyDigest([]string{hexColon}, []string{other}) {
		t.Fatal("expected mismatched digest to be rejected")
	}
}

func TestHealthOnlyAndDummyKeyFailClosed(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	pubB64, popSig, _ := signPoP(t, priv, pub, "nonce-1", ExpectedAppID)

	if err := VerifyProof(ModeHealthOnly, "", pubB64, nil); !errors.Is(err, ErrAttestationUnconfigured) {
		t.Fatalf("expected ErrAttestationUnconfigured in health_only, got %v", err)
	}

	// Non-JSON / dummy provider key must NEVER verify proofs in enforced mode
	err := VerifyProof(ModeEnforced, "arbitrary-string-key", pubB64, &Proof{
		Platform:     "android_play_integrity",
		AppID:        ExpectedAppID,
		Nonce:        "nonce-1",
		Token:        "non-empty-token",
		PopSignature: popSig,
	})
	if !errors.Is(err, ErrAttestationUnconfigured) {
		t.Fatalf("expected ErrAttestationUnconfigured for invalid/missing provider key, got %v", err)
	}
}

func TestGooglePlayIntegrityVerification(t *testing.T) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(rsaKey)
	if err != nil {
		t.Fatal(err)
	}
	pemStr := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8}))

	fixedNow := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	nonce := "challenge-play-1"
	pubB64, popSig, clientHash := signPoP(t, priv, pub, nonce, ExpectedAppID)
	expectedReqHash := base64.RawURLEncoding.EncodeToString(clientHash)

	verdictAppRec := "PLAY_RECOGNIZED"
	verdictDevice := []string{"MEETS_DEVICE_INTEGRITY"}
	verdictReqHash := expectedReqHash
	verdictPkg := ExpectedAppID
	verdictTsMs := fmt.Sprintf("%d", fixedNow.Add(-30*time.Second).UnixMilli())
	verdictCertDigests := []string{"aa:bb:cc:dd"}

	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		assertion := r.Form.Get("assertion")
		parts := strings.Split(assertion, ".")
		if len(parts) != 3 {
			http.Error(w, "bad jwt", http.StatusBadRequest)
			return
		}
		// Verify RS256 signature from Service Account private key
		signingInput := parts[0] + "." + parts[1]
		sigBytes, decErr := base64.RawURLEncoding.DecodeString(parts[2])
		if decErr != nil {
			http.Error(w, "bad sig encoding", http.StatusUnauthorized)
			return
		}
		sum := sha256.Sum256([]byte(signingInput))
		if verifyErr := rsa.VerifyPKCS1v15(&rsaKey.PublicKey, crypto.SHA256, sum[:], sigBytes); verifyErr != nil {
			http.Error(w, "invalid jwt signature", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": "oauth-access-token-123",
			"expires_in":   3600,
		})
	})
	mux.HandleFunc("/v1/app.seyru.mobile:decodeIntegrityToken", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer oauth-access-token-123" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		var req struct {
			IntegrityToken string `json:"integrity_token"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.IntegrityToken != "valid-play-jwe-token" {
			http.Error(w, "bad token", http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tokenPayloadExternal": map[string]any{
				"requestDetails": map[string]any{
					"requestPackageName": verdictPkg,
					"timestampMillis":    verdictTsMs,
					"requestHash":        verdictReqHash,
				},
				"appIntegrity": map[string]any{
					"appRecognitionVerdict":   verdictAppRec,
					"packageName":             verdictPkg,
					"certificateSha256Digest": verdictCertDigests,
				},
				"deviceIntegrity": map[string]any{
					"deviceRecognitionVerdict": verdictDevice,
				},
			},
		})
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()

	cfgJSON, _ := json.Marshal(ProviderConfig{
		GoogleServiceAccountJSON: &GoogleServiceAccount{
			ClientEmail: "seyru-attest@project.iam.gserviceaccount.com",
			PrivateKey:  pemStr,
			TokenURI:    ts.URL + "/token",
		},
		AndroidPackageName:          ExpectedAppID,
		AndroidAppCertSha256Digests: []string{"AABBCCDD"},
	})
	v, err := NewVerifier(ModeEnforced, string(cfgJSON))
	if err != nil {
		t.Fatal(err)
	}
	v.playBaseURL = ts.URL + "/v1"
	v.httpClient = ts.Client()
	v.nowFunc = func() time.Time { return fixedNow }

	validProof := &Proof{
		Platform:     "android_play_integrity",
		AppID:        ExpectedAppID,
		Nonce:        nonce,
		Token:        "valid-play-jwe-token",
		PopSignature: popSig,
	}
	if err := v.VerifyProof(context.Background(), pubB64, validProof); err != nil {
		t.Fatalf("expected valid Play Integrity proof to succeed, got %v", err)
	}

	// Negative 1: UNRECOGNIZED_VERSION rejected
	verdictAppRec = "UNRECOGNIZED_VERSION"
	if err := v.VerifyProof(context.Background(), pubB64, validProof); !errors.Is(err, ErrAttestationRejected) {
		t.Fatalf("expected rejection on UNRECOGNIZED_VERSION, got %v", err)
	}
	verdictAppRec = "PLAY_RECOGNIZED"

	// Negative 2: missing MEETS_DEVICE_INTEGRITY rejected
	verdictDevice = []string{"MEETS_BASIC_INTEGRITY"}
	if err := v.VerifyProof(context.Background(), pubB64, validProof); !errors.Is(err, ErrAttestationRejected) {
		t.Fatalf("expected rejection on MEETS_BASIC_INTEGRITY, got %v", err)
	}
	verdictDevice = []string{"MEETS_DEVICE_INTEGRITY"}

	// Negative 3: mismatched requestHash rejected
	verdictReqHash = "tampered-hash"
	if err := v.VerifyProof(context.Background(), pubB64, validProof); !errors.Is(err, ErrAttestationRejected) {
		t.Fatalf("expected rejection on mismatched requestHash, got %v", err)
	}
	verdictReqHash = expectedReqHash

	// Negative 4: expired verdict (> 5m) rejected
	verdictTsMs = fmt.Sprintf("%d", fixedNow.Add(-10*time.Minute).UnixMilli())
	if err := v.VerifyProof(context.Background(), pubB64, validProof); !errors.Is(err, ErrAttestationRejected) {
		t.Fatalf("expected rejection on stale timestamp, got %v", err)
	}
	verdictTsMs = fmt.Sprintf("%d", fixedNow.Add(-30*time.Second).UnixMilli())

	// Negative 5: wrong signing cert digest rejected
	verdictCertDigests = []string{"deadbeef"}
	if err := v.VerifyProof(context.Background(), pubB64, validProof); !errors.Is(err, ErrAttestationRejected) {
		t.Fatalf("expected rejection on signing cert mismatch, got %v", err)
	}
}

func TestAppleAppAttestVerification(t *testing.T) {
	fixedNow := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)

	// Build Root -> Intermediate -> CredCert chain with real P-256 keys and OID 1.2.840.113635.100.8.2
	rootKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	rootTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Test Apple Root"},
		NotBefore:             fixedNow.Add(-time.Hour),
		NotAfter:              fixedNow.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	rootDER, err := x509.CreateCertificate(rand.Reader, rootTmpl, rootTmpl, &rootKey.PublicKey, rootKey)
	if err != nil {
		t.Fatal(err)
	}
	rootCert, _ := x509.ParseCertificate(rootDER)

	interKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	interTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(2),
		Subject:               pkix.Name{CommonName: "Test Apple Intermediate"},
		NotBefore:             fixedNow.Add(-time.Hour),
		NotAfter:              fixedNow.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	interDER, err := x509.CreateCertificate(rand.Reader, interTmpl, rootCert, &interKey.PublicKey, rootKey)
	if err != nil {
		t.Fatal(err)
	}
	interCert, _ := x509.ParseCertificate(interDER)

	credKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	uncompressed := elliptic.Marshal(elliptic.P256(), credKey.PublicKey.X, credKey.PublicKey.Y)
	keyIDSum := sha256.Sum256(uncompressed)
	keyIDB64 := base64.StdEncoding.EncodeToString(keyIDSum[:])

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	nonce := "challenge-apple-1"
	pubB64, popSig, clientDataHash := signPoP(t, priv, pub, nonce, ExpectedAppID)
	teamID := "TEAM123456"

	buildAttestObj := func(team string, counter uint32, aaguid []byte, overrideNonce []byte) string {
		ad := make([]byte, 55+len(keyIDSum))
		rpHash := sha256.Sum256([]byte(team + "." + ExpectedAppID))
		copy(ad[0:32], rpHash[:])
		ad[32] = 0x41 // UP + AT
		binary.BigEndian.PutUint32(ad[33:37], counter)
		copy(ad[37:53], aaguid)
		binary.BigEndian.PutUint16(ad[53:55], uint16(len(keyIDSum)))
		copy(ad[55:], keyIDSum[:])

		nonceBytes := overrideNonce
		if nonceBytes == nil {
			nSum := sha256.Sum256(append(append([]byte{}, ad...), clientDataHash...))
			nonceBytes = nSum[:]
		}

		// Encode SEQUENCE { [1] EXPLICIT OCTET STRING }
		octDER, _ := asn1.Marshal(nonceBytes)
		ctxElem, _ := asn1.Marshal(asn1.RawValue{
			Class:      asn1.ClassContextSpecific,
			Tag:        1,
			IsCompound: true,
			Bytes:      octDER,
		})
		extDER, _ := asn1.Marshal(asn1.RawValue{
			Class:      asn1.ClassUniversal,
			Tag:        asn1.TagSequence,
			IsCompound: true,
			Bytes:      ctxElem,
		})

		credTmpl := &x509.Certificate{
			SerialNumber: big.NewInt(3),
			Subject:      pkix.Name{CommonName: keyIDB64},
			NotBefore:    fixedNow.Add(-time.Hour),
			NotAfter:     fixedNow.Add(24 * time.Hour),
			KeyUsage:     x509.KeyUsageDigitalSignature,
			ExtraExtensions: []pkix.Extension{{
				Id:    appleNonceExtensionOID,
				Value: extDER,
			}},
		}
		credDER, err := x509.CreateCertificate(rand.Reader, credTmpl, interCert, &credKey.PublicKey, interKey)
		if err != nil {
			t.Fatal(err)
		}

		obj := appleAttestationObject{
			Fmt:      "apple-appattest",
			AuthData: ad,
		}
		obj.AttStmt.X5C = [][]byte{credDER, interDER}
		obj.AttStmt.Receipt = []byte("signed-cms-receipt-bytes")
		cborBytes, _ := cbor.Marshal(obj)
		return base64.StdEncoding.EncodeToString(cborBytes)
	}

	rootPool := x509.NewCertPool()
	rootPool.AddCert(rootCert)
	cfgJSON, _ := json.Marshal(ProviderConfig{
		AppleTeamID: teamID,
		AppleAppID:  ExpectedAppID,
	})
	v, err := NewVerifier(ModeEnforced, string(cfgJSON))
	if err != nil {
		t.Fatal(err)
	}
	v.appleRootPool = rootPool
	v.nowFunc = func() time.Time { return fixedNow }

	// 1. Valid production attestation succeeds
	validToken := buildAttestObj(teamID, 0, appleProdAAGUID, nil)
	if err := v.VerifyProof(context.Background(), pubB64, &Proof{
		Platform:     "ios_app_attest",
		AppID:        ExpectedAppID,
		Nonce:        nonce,
		KeyID:        keyIDB64,
		Token:        validToken,
		PopSignature: popSig,
	}); err != nil {
		t.Fatalf("expected valid Apple App Attest object to succeed, got %v", err)
	}

	// 2. Rejects untrusted root (embedded real Apple Root CA rejects self-generated test certs)
	vProdRoot, _ := NewVerifier(ModeEnforced, string(cfgJSON))
	vProdRoot.nowFunc = func() time.Time { return fixedNow }
	if err := vProdRoot.VerifyProof(context.Background(), pubB64, &Proof{
		Platform:     "ios_app_attest",
		AppID:        ExpectedAppID,
		Nonce:        nonce,
		KeyID:        keyIDB64,
		Token:        validToken,
		PopSignature: popSig,
	}); !errors.Is(err, ErrAttestationRejected) {
		t.Fatalf("expected real Apple root pool to reject synthetic CA chain, got %v", err)
	}

	// 3. Rejects sandbox AAGUID when AppleAllowSandbox is false
	sandboxToken := buildAttestObj(teamID, 0, appleSandboxAAGUID, nil)
	if err := v.VerifyProof(context.Background(), pubB64, &Proof{
		Platform:     "ios_app_attest",
		AppID:        ExpectedAppID,
		Nonce:        nonce,
		KeyID:        keyIDB64,
		Token:        sandboxToken,
		PopSignature: popSig,
	}); !errors.Is(err, ErrAttestationRejected) {
		t.Fatalf("expected sandbox AAGUID to be rejected by default, got %v", err)
	}

	// 4. Rejects wrong Team ID, non-zero counter, and mismatched nonce
	for name, tok := range map[string]string{
		"wrong_team":       buildAttestObj("EVIL999999", 0, appleProdAAGUID, nil),
		"non_zero_counter": buildAttestObj(teamID, 1, appleProdAAGUID, nil),
		"wrong_nonce":      buildAttestObj(teamID, 0, appleProdAAGUID, make([]byte, 32)),
	} {
		if err := v.VerifyProof(context.Background(), pubB64, &Proof{
			Platform:     "ios_app_attest",
			AppID:        ExpectedAppID,
			Nonce:        nonce,
			KeyID:        keyIDB64,
			Token:        tok,
			PopSignature: popSig,
		}); !errors.Is(err, ErrAttestationRejected) {
			t.Fatalf("%s: expected ErrAttestationRejected, got %v", name, err)
		}
	}
}
