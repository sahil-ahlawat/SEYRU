package attestation

import (
	"bytes"
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/fxamacker/cbor/v2"
)

const (
	ModeHealthOnly  = "health_only"
	ModeEnforced    = "enforced"
	ModeDevIsolated = "dev_isolated"
	ExpectedAppID   = "app.seyru.mobile"

	playIntegrityScope          = "https://www.googleapis.com/auth/playintegrity"
	defaultPlayIntegrityBaseURL = "https://playintegrity.googleapis.com/v1"
	defaultGoogleTokenURI       = "https://oauth2.googleapis.com/token"
	maxProviderResponseBytes    = 64 * 1024
	maxTokenAge                 = 5 * time.Minute
	maxClockSkew                = 60 * time.Second
)

var (
	ErrAttestationUnconfigured = errors.New("attestation provider not configured")
	ErrAttestationRejected     = errors.New("attestation verification failed")

	appleNonceExtensionOID = asn1.ObjectIdentifier{1, 2, 840, 113635, 100, 8, 2}
	appleProdAAGUID        = []byte("appattest\x00\x00\x00\x00\x00\x00\x00")
	appleSandboxAAGUID     = []byte("appattestdevelop")
)

type Proof struct {
	Platform     string `json:"platform"`
	AppID        string `json:"appId"`
	Nonce        string `json:"nonce"`
	KeyID        string `json:"keyId,omitempty"`
	Token        string `json:"token"`
	PopSignature string `json:"popSignature"`
}

type ProviderConfig struct {
	GoogleServiceAccountJSON    *GoogleServiceAccount `json:"googleServiceAccountJson,omitempty"`
	AndroidPackageName          string                `json:"androidPackageName,omitempty"`
	AndroidAppCertSha256Digests []string              `json:"androidAppCertSha256Digests,omitempty"`
	AppleTeamID                 string                `json:"appleTeamId,omitempty"`
	AppleAppID                  string                `json:"appleAppId,omitempty"`
	AppleAllowSandbox           bool                  `json:"appleAllowSandboxEnvironment,omitempty"`
}

type GoogleServiceAccount struct {
	ClientEmail string `json:"client_email"`
	PrivateKey  string `json:"private_key"`
	TokenURI    string `json:"token_uri"`
}

type Verifier struct {
	mode           string
	cfg            *ProviderConfig
	googleKey      *rsa.PrivateKey
	appleRootPool  *x509.CertPool
	httpClient     *http.Client
	playBaseURL    string
	nowFunc        func() time.Time
	tokenMu        sync.Mutex
	cachedToken    string
	cachedTokenExp time.Time
}

// NewVerifier parses provider configuration (JSON string or path to 0640 JSON file)
// and initializes verified cryptographic pools and Play Integrity clients.
func NewVerifier(mode, providerSpec string) (*Verifier, error) {
	return NewVerifierWithHTTPClient(mode, providerSpec, &http.Client{Timeout: 10 * time.Second})
}

// NewVerifierWithHTTPClient initializes a Verifier with an explicit HTTP client.
func NewVerifierWithHTTPClient(mode, providerSpec string, client *http.Client) (*Verifier, error) {
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	v := &Verifier{
		mode:        mode,
		httpClient:  client,
		playBaseURL: defaultPlayIntegrityBaseURL,
		nowFunc:     time.Now,
	}
	pool, err := defaultAppleRootPool()
	if err != nil {
		return nil, err
	}
	v.appleRootPool = pool

	trimmed := strings.TrimSpace(providerSpec)
	if trimmed != "" {
		raw := []byte(trimmed)
		if strings.HasPrefix(trimmed, "/") {
			fileBytes, readErr := os.ReadFile(trimmed)
			if readErr != nil {
				return v, fmt.Errorf("read attestation config: %w", readErr)
			}
			raw = fileBytes
		}
		var cfg ProviderConfig
		if unmarshalErr := json.Unmarshal(raw, &cfg); unmarshalErr != nil {
			return v, fmt.Errorf("parse attestation config: %w", unmarshalErr)
		}
		if cfg.GoogleServiceAccountJSON != nil && strings.TrimSpace(cfg.GoogleServiceAccountJSON.PrivateKey) != "" {
			rsaKey, keyErr := parsePKCS8RSAPrivateKey(cfg.GoogleServiceAccountJSON.PrivateKey)
			if keyErr != nil {
				return v, fmt.Errorf("parse google service account private key: %w", keyErr)
			}
			v.googleKey = rsaKey
		}
		v.cfg = &cfg
	}
	return v, nil
}

// VerifyProof validates platform attestation synchronously without provider state cache.
func VerifyProof(mode, providerSecret, ownerPubKey string, p *Proof) error {
	v, err := NewVerifier(mode, providerSecret)
	if err != nil && mode == ModeEnforced {
		return ErrAttestationUnconfigured
	}
	if v == nil {
		return ErrAttestationUnconfigured
	}
	return v.VerifyProof(context.Background(), ownerPubKey, p)
}

// ValidateProofBinding validates structural fields, expected appId, platform, and Ed25519 PoP
// signature prior to consuming a single-use server challenge or calling external verifiers.
func ValidateProofBinding(ownerPubKey string, p *Proof) error {
	if p == nil {
		return ErrAttestationRejected
	}
	if p.AppID != ExpectedAppID || strings.TrimSpace(p.Nonce) == "" || strings.TrimSpace(p.Token) == "" {
		return ErrAttestationRejected
	}
	if p.Platform != "android_play_integrity" && p.Platform != "ios_app_attest" {
		return ErrAttestationRejected
	}
	return verifyOwnerPop(ownerPubKey, p)
}

// VerifyProof validates proof-of-possession and real Google Play Integrity or Apple App Attest evidence.
func (v *Verifier) VerifyProof(ctx context.Context, ownerPubKey string, p *Proof) error {
	switch v.mode {
	case ModeHealthOnly, "":
		return ErrAttestationUnconfigured
	case ModeDevIsolated:
		return nil
	case ModeEnforced:
		if err := ValidateProofBinding(ownerPubKey, p); err != nil {
			return err
		}

		bindingMessage := fmt.Sprintf("seyru-attest-v1|%s|%s|%s", p.Nonce, p.AppID, ownerPubKey)
		clientDataHash := sha256.Sum256([]byte(bindingMessage))

		switch p.Platform {
		case "android_play_integrity":
			return v.verifyAndroidPlayIntegrity(ctx, clientDataHash[:], p)
		case "ios_app_attest":
			return v.verifyAppleAppAttest(clientDataHash[:], p)
		default:
			return ErrAttestationRejected
		}
	default:
		return ErrAttestationUnconfigured
	}
}

func verifyOwnerPop(ownerPubKey string, p *Proof) error {
	pubBytes, err := base64.RawURLEncoding.DecodeString(ownerPubKey)
	if err != nil || len(pubBytes) != ed25519.PublicKeySize {
		return ErrAttestationRejected
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(p.PopSignature)
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return ErrAttestationRejected
	}
	msg := fmt.Sprintf("seyru-attest-v1|%s|%s|%s", p.Nonce, p.AppID, ownerPubKey)
	if !ed25519.Verify(ed25519.PublicKey(pubBytes), []byte(msg), sigBytes) {
		return ErrAttestationRejected
	}
	return nil
}

func (v *Verifier) verifyAndroidPlayIntegrity(ctx context.Context, clientDataHash []byte, p *Proof) error {
	if v.cfg == nil || v.cfg.GoogleServiceAccountJSON == nil || v.googleKey == nil ||
		strings.TrimSpace(v.cfg.GoogleServiceAccountJSON.ClientEmail) == "" {
		return ErrAttestationUnconfigured
	}
	pkgName := strings.TrimSpace(v.cfg.AndroidPackageName)
	if pkgName == "" {
		pkgName = ExpectedAppID
	}
	if pkgName != ExpectedAppID {
		return ErrAttestationUnconfigured
	}

	accessToken, err := v.getGoogleAccessToken(ctx)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrAttestationRejected, err)
	}

	reqBody, err := json.Marshal(map[string]string{"integrity_token": p.Token})
	if err != nil {
		return ErrAttestationRejected
	}
	endpoint := fmt.Sprintf("%s/%s:decodeIntegrityToken", strings.TrimRight(v.playBaseURL, "/"), url.PathEscape(pkgName))
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(reqBody))
	if err != nil {
		return ErrAttestationRejected
	}
	httpReq.Header.Set("Authorization", "Bearer "+accessToken)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := v.httpClient.Do(httpReq)
	if err != nil {
		return fmt.Errorf("%w: google api error", ErrAttestationRejected)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return ErrAttestationRejected
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxProviderResponseBytes))
	if err != nil {
		return ErrAttestationRejected
	}

	var decoded struct {
		TokenPayloadExternal struct {
			RequestDetails struct {
				RequestPackageName string `json:"requestPackageName"`
				TimestampMillis    string `json:"timestampMillis"`
				Nonce              string `json:"nonce"`
				RequestHash        string `json:"requestHash"`
			} `json:"requestDetails"`
			AppIntegrity struct {
				AppRecognitionVerdict    string   `json:"appRecognitionVerdict"`
				CertificateSha256Digest  []string `json:"certificateSha256Digest"`
				PackageName              string   `json:"packageName"`
			} `json:"appIntegrity"`
			DeviceIntegrity struct {
				DeviceRecognitionVerdict []string `json:"deviceRecognitionVerdict"`
			} `json:"deviceIntegrity"`
		} `json:"tokenPayloadExternal"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		return ErrAttestationRejected
	}

	tp := decoded.TokenPayloadExternal
	if tp.RequestDetails.RequestPackageName != pkgName {
		return ErrAttestationRejected
	}
	if tp.AppIntegrity.PackageName != "" && tp.AppIntegrity.PackageName != pkgName {
		return ErrAttestationRejected
	}
	tsMs, err := parseInt64String(tp.RequestDetails.TimestampMillis)
	if err != nil {
		return ErrAttestationRejected
	}
	now := v.nowFunc().UTC()
	ts := time.UnixMilli(tsMs)
	if ts.Before(now.Add(-maxTokenAge)) || ts.After(now.Add(maxClockSkew)) {
		return ErrAttestationRejected
	}

	if !matchesClientDataHash(clientDataHash, tp.RequestDetails.RequestHash, tp.RequestDetails.Nonce) {
		return ErrAttestationRejected
	}
	if tp.AppIntegrity.AppRecognitionVerdict != "PLAY_RECOGNIZED" {
		return ErrAttestationRejected
	}
	if !hasStrongOrDeviceIntegrity(tp.DeviceIntegrity.DeviceRecognitionVerdict) {
		return ErrAttestationRejected
	}
	if len(v.cfg.AndroidAppCertSha256Digests) > 0 &&
		!matchesAnyDigest(v.cfg.AndroidAppCertSha256Digests, tp.AppIntegrity.CertificateSha256Digest) {
		return ErrAttestationRejected
	}
	return nil
}

func (v *Verifier) getGoogleAccessToken(ctx context.Context) (string, error) {
	v.tokenMu.Lock()
	now := v.nowFunc().UTC()
	if v.cachedToken != "" && now.Add(60*time.Second).Before(v.cachedTokenExp) {
		tok := v.cachedToken
		v.tokenMu.Unlock()
		return tok, nil
	}
	v.tokenMu.Unlock()

	sa := v.cfg.GoogleServiceAccountJSON
	tokenURI := strings.TrimSpace(sa.TokenURI)
	if tokenURI == "" {
		tokenURI = defaultGoogleTokenURI
	}

	assertion, err := signGoogleServiceAccountJWT(sa.ClientEmail, tokenURI, v.googleKey, now)
	if err != nil {
		return "", err
	}

	form := url.Values{}
	form.Set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
	form.Set("assertion", assertion)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURI, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := v.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("oauth token status %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxProviderResponseBytes))
	if err != nil {
		return "", err
	}
	var tokResp struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.Unmarshal(raw, &tokResp); err != nil || strings.TrimSpace(tokResp.AccessToken) == "" {
		return "", errors.New("invalid oauth token payload")
	}
	ttl := time.Duration(tokResp.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = 300 * time.Second
	}

	v.tokenMu.Lock()
	v.cachedToken = tokResp.AccessToken
	v.cachedTokenExp = now.Add(ttl)
	v.tokenMu.Unlock()
	return tokResp.AccessToken, nil
}

func signGoogleServiceAccountJWT(issuer, audience string, key *rsa.PrivateKey, now time.Time) (string, error) {
	hdrJSON, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT"})
	claimsJSON, _ := json.Marshal(map[string]any{
		"iss":   issuer,
		"scope": playIntegrityScope,
		"aud":   audience,
		"iat":   now.Unix(),
		"exp":   now.Add(15 * time.Minute).Unix(),
	})
	signingInput := base64.RawURLEncoding.EncodeToString(hdrJSON) + "." + base64.RawURLEncoding.EncodeToString(claimsJSON)
	sum := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(nil, key, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func parsePKCS8RSAPrivateKey(pemStr string) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(strings.ReplaceAll(pemStr, `\n`, "\n")))
	if block == nil {
		return nil, errors.New("invalid private key pem")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	rsaKey, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return nil, errors.New("private key is not RSA")
	}
	return rsaKey, nil
}

type appleAttestationObject struct {
	Fmt      string `cbor:"fmt"`
	AuthData []byte `cbor:"authData"`
	AttStmt  struct {
		X5C     [][]byte `cbor:"x5c"`
		Receipt []byte   `cbor:"receipt"`
	} `cbor:"attStmt"`
}

func (v *Verifier) verifyAppleAppAttest(clientDataHash []byte, p *Proof) error {
	if v.cfg == nil || strings.TrimSpace(v.cfg.AppleTeamID) == "" || v.appleRootPool == nil {
		return ErrAttestationUnconfigured
	}
	appID := strings.TrimSpace(v.cfg.AppleAppID)
	if appID == "" {
		appID = ExpectedAppID
	}
	if appID != ExpectedAppID {
		return ErrAttestationUnconfigured
	}
	decodedKeyID, err := base64.StdEncoding.DecodeString(strings.TrimSpace(p.KeyID))
	if err != nil || len(decodedKeyID) != sha256.Size {
		decodedKeyID, err = base64.RawURLEncoding.DecodeString(strings.TrimSpace(p.KeyID))
		if err != nil || len(decodedKeyID) != sha256.Size {
			return ErrAttestationRejected
		}
	}

	rawObj, err := base64.StdEncoding.DecodeString(strings.TrimSpace(p.Token))
	if err != nil {
		return ErrAttestationRejected
	}
	var attObj appleAttestationObject
	if err := cbor.Unmarshal(rawObj, &attObj); err != nil {
		return ErrAttestationRejected
	}
	if attObj.Fmt != "apple-appattest" || len(attObj.AttStmt.X5C) < 2 || len(attObj.AttStmt.Receipt) == 0 {
		return ErrAttestationRejected
	}

	var credCert *x509.Certificate
	intermediates := x509.NewCertPool()
	for i, der := range attObj.AttStmt.X5C {
		cert, parseErr := x509.ParseCertificate(der)
		if parseErr != nil {
			return ErrAttestationRejected
		}
		if i == 0 {
			credCert = cert
		} else {
			intermediates.AddCert(cert)
		}
	}
	if credCert == nil {
		return ErrAttestationRejected
	}

	// Verify credCert -> intermediate(s) -> pinned Apple App Attestation Root CA.
	_, err = credCert.Verify(x509.VerifyOptions{
		Roots:         v.appleRootPool,
		Intermediates: intermediates,
		CurrentTime:   v.nowFunc().UTC(),
		KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageAny},
	})
	if err != nil {
		return ErrAttestationRejected
	}

	// authData layout (minimum 55 bytes): rpIdHash(32) | flags(1) | signCount(4) | aaguid(16) | credIdLen(2) | credId(...)
	ad := attObj.AuthData
	if len(ad) < 55 {
		return ErrAttestationRejected
	}

	// 1. Verify nonce extension (OID 1.2.840.113635.100.8.2) equals SHA256(authData || clientDataHash)
	expectedNonce := sha256.Sum256(append(append([]byte{}, ad...), clientDataHash...))
	certNonce, err := extractAppleNonceExtension(credCert)
	if err != nil || len(certNonce) != sha256.Size || subtle.ConstantTimeCompare(certNonce, expectedNonce[:]) != 1 {
		return ErrAttestationRejected
	}

	// 2. Verify credCert holds EC P-256 key whose SHA-256 uncompressed encoding matches keyId
	pubEC, ok := credCert.PublicKey.(*ecdsa.PublicKey)
	if !ok || pubEC.Curve != elliptic.P256() {
		return ErrAttestationRejected
	}
	uncompressed := elliptic.Marshal(pubEC.Curve, pubEC.X, pubEC.Y)
	pubDigest := sha256.Sum256(uncompressed)
	if subtle.ConstantTimeCompare(pubDigest[:], decodedKeyID) != 1 {
		return ErrAttestationRejected
	}

	// 3. Verify rpIdHash equals SHA256("<TEAM_ID>.app.seyru.mobile")
	expectedRPID := sha256.Sum256([]byte(strings.TrimSpace(v.cfg.AppleTeamID) + "." + appID))
	if subtle.ConstantTimeCompare(ad[0:32], expectedRPID[:]) != 1 {
		return ErrAttestationRejected
	}

	// 4. Verify initial attestation counter == 0 and AAGUID matches production (or sandbox if opted in)
	if binary.BigEndian.Uint32(ad[33:37]) != 0 {
		return ErrAttestationRejected
	}
	aaguid := ad[37:53]
	isProd := subtle.ConstantTimeCompare(aaguid, appleProdAAGUID) == 1
	isSandbox := v.cfg.AppleAllowSandbox && subtle.ConstantTimeCompare(aaguid, appleSandboxAAGUID) == 1
	if !isProd && !isSandbox {
		return ErrAttestationRejected
	}

	// 5. Verify attested credential ID matches keyId
	credIDLen := int(binary.BigEndian.Uint16(ad[53:55]))
	if credIDLen != len(decodedKeyID) || len(ad) < 55+credIDLen {
		return ErrAttestationRejected
	}
	if subtle.ConstantTimeCompare(ad[55:55+credIDLen], decodedKeyID) != 1 {
		return ErrAttestationRejected
	}

	return nil
}

func extractAppleNonceExtension(cert *x509.Certificate) ([]byte, error) {
	for _, ext := range cert.Extensions {
		if ext.Id.Equal(appleNonceExtensionOID) {
			var seq asn1.RawValue
			rest, err := asn1.Unmarshal(ext.Value, &seq)
			if err != nil || len(rest) != 0 || seq.Class != asn1.ClassUniversal || seq.Tag != asn1.TagSequence {
				return nil, ErrAttestationRejected
			}
			var inner asn1.RawValue
			if _, err := asn1.Unmarshal(seq.Bytes, &inner); err != nil || inner.Class != asn1.ClassContextSpecific || inner.Tag != 1 {
				return nil, ErrAttestationRejected
			}
			var octet []byte
			if rest2, err := asn1.Unmarshal(inner.Bytes, &octet); err != nil || len(rest2) != 0 {
				return nil, ErrAttestationRejected
			}
			return octet, nil
		}
	}
	return nil, ErrAttestationRejected
}

func matchesClientDataHash(expectedHash []byte, candidates ...string) bool {
	b64Unpadded := base64.RawURLEncoding.EncodeToString(expectedHash)
	b64Padded := base64.URLEncoding.EncodeToString(expectedHash)
	b64Std := base64.StdEncoding.EncodeToString(expectedHash)
	hexLower := hex.EncodeToString(expectedHash)
	for _, raw := range candidates {
		c := strings.TrimSpace(raw)
		if c == "" {
			continue
		}
		if subtle.ConstantTimeCompare([]byte(c), []byte(b64Unpadded)) == 1 ||
			subtle.ConstantTimeCompare([]byte(c), []byte(b64Padded)) == 1 ||
			subtle.ConstantTimeCompare([]byte(c), []byte(b64Std)) == 1 ||
			subtle.ConstantTimeCompare([]byte(strings.ToLower(c)), []byte(hexLower)) == 1 {
			return true
		}
	}
	return false
}

func hasStrongOrDeviceIntegrity(verdicts []string) bool {
	for _, v := range verdicts {
		if v == "MEETS_DEVICE_INTEGRITY" || v == "MEETS_STRONG_INTEGRITY" {
			return true
		}
	}
	return false
}

func matchesAnyDigest(allowed []string, returned []string) bool {
	// Normalize both hex (with/without colons) and base64/base64url SHA-256 digests to raw bytes hex
	// because Play Console displays colon-separated hex while Play Integrity API returns base64url.
	norm := func(s string) string {
		s = strings.TrimSpace(s)
		if s == "" {
			return ""
		}
		noColons := strings.ToLower(strings.ReplaceAll(s, ":", ""))
		if b, err := hex.DecodeString(noColons); err == nil && len(b) > 0 {
			return hex.EncodeToString(b)
		}
		trimmedPad := strings.TrimRight(s, "=")
		if b, err := base64.RawURLEncoding.DecodeString(trimmedPad); err == nil && len(b) == sha256.Size {
			return hex.EncodeToString(b)
		}
		if b, err := base64.RawStdEncoding.DecodeString(trimmedPad); err == nil && len(b) == sha256.Size {
			return hex.EncodeToString(b)
		}
		return strings.TrimRight(noColons, "=")
	}
	for _, a := range allowed {
		na := norm(a)
		if na == "" {
			continue
		}
		for _, r := range returned {
			if subtle.ConstantTimeCompare([]byte(na), []byte(norm(r))) == 1 {
				return true
			}
		}
	}
	return false
}

func parseInt64String(s string) (int64, error) {
	var out int64
	if _, err := fmt.Sscanf(strings.TrimSpace(s), "%d", &out); err != nil {
		return 0, err
	}
	return out, nil
}
