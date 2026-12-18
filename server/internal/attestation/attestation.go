package attestation

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
)

const (
	ModeHealthOnly  = "health_only"
	ModeEnforced    = "enforced"
	ModeDevIsolated = "dev_isolated"
	ExpectedAppID   = "app.seyru.mobile"
)

var (
	ErrAttestationUnconfigured = errors.New("attestation provider not configured")
	ErrAttestationRejected     = errors.New("attestation verification failed")
)

type Proof struct {
	Platform     string `json:"platform"`
	AppID        string `json:"appId"`
	Nonce        string `json:"nonce"`
	Token        string `json:"token"`
	PopSignature string `json:"popSignature"`
}

// VerifyProof validates app ID, platform, and hardware proof-of-possession signature over:
// "seyru-attest-v1|" + nonce + "|" + appId + "|" + ownerPubKey
// In enforced mode, non-empty provider verdict tokens and configured provider credentials are required.
func VerifyProof(mode, providerSecret, ownerPubKey string, p *Proof) error {
	switch mode {
	case ModeHealthOnly, "":
		return ErrAttestationUnconfigured
	case ModeDevIsolated:
		return nil
	case ModeEnforced:
		if p == nil {
			return ErrAttestationRejected
		}
		if p.AppID != ExpectedAppID {
			return ErrAttestationRejected
		}
		if p.Platform != "android_play_integrity" && p.Platform != "ios_app_attest" {
			return ErrAttestationRejected
		}
		if strings.TrimSpace(p.Token) == "" || strings.TrimSpace(p.Nonce) == "" {
			return ErrAttestationRejected
		}
		if strings.TrimSpace(providerSecret) == "" {
			// Fail closed if Google Play Integrity / Apple App Attest verifier credential is absent
			return ErrAttestationUnconfigured
		}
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
	default:
		return ErrAttestationUnconfigured
	}
}
