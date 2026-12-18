package auth

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

// NewOpaqueID generates a >=128-bit random opaque identifier (hex, 32 chars).
func NewOpaqueID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// NewCapabilityToken generates a 256-bit high-entropy bearer capability token.
func NewCapabilityToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// DigestToken computes a keyed HMAC-SHA256 digest of a bearer capability.
func DigestToken(hmacKey []byte, token string) []byte {
	mac := hmac.New(sha256.New, hmacKey)
	_, _ = mac.Write([]byte(token))
	return mac.Sum(nil)
}

// VerifyTokenDigest compares a raw token against a stored keyed digest in constant time.
func VerifyTokenDigest(hmacKey []byte, rawToken string, expectedDigest []byte) bool {
	if rawToken == "" || len(expectedDigest) == 0 {
		return false
	}
	actual := DigestToken(hmacKey, rawToken)
	return subtle.ConstantTimeCompare(actual, expectedDigest) == 1
}

// ParseBearer extracts the token from an Authorization: Bearer <token> header.
func ParseBearer(headerVal string) (string, bool) {
	if headerVal == "" {
		return "", false
	}
	parts := strings.SplitN(headerVal, " ", 2)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return "", false
	}
	tok := strings.TrimSpace(parts[1])
	if tok == "" {
		return "", false
	}
	return tok, true
}

// VerifyChallengeSignature checks an Ed25519 owner signature over canonical challenge text:
// "seyru-challenge-v1|" + operation + "|" + routeID + "|" + nonce
func VerifyChallengeSignature(pubKeyB64, operation, routeID, nonce, sigB64 string) error {
	pubBytes, err := base64.RawURLEncoding.DecodeString(pubKeyB64)
	if err != nil {
		pubBytes, err = base64.StdEncoding.DecodeString(pubKeyB64)
		if err != nil {
			return errors.New("invalid public key encoding")
		}
	}
	if len(pubBytes) != ed25519.PublicKeySize {
		return errors.New("invalid ed25519 public key length")
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(sigB64)
	if err != nil {
		sigBytes, err = base64.StdEncoding.DecodeString(sigB64)
		if err != nil {
			return errors.New("invalid signature encoding")
		}
	}
	if len(sigBytes) != ed25519.SignatureSize {
		return errors.New("invalid ed25519 signature length")
	}

	msg := fmt.Sprintf("seyru-challenge-v1|%s|%s|%s", operation, routeID, nonce)
	if !ed25519.Verify(ed25519.PublicKey(pubBytes), []byte(msg), sigBytes) {
		return errors.New("signature verification failed")
	}
	return nil
}
