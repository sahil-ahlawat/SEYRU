package push

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	defaultAPNsProdURL    = "https://api.push.apple.com"
	defaultAPNsSandboxURL = "https://api.sandbox.push.apple.com"
)

type APNsConfig struct {
	TeamID      string
	KeyID       string
	BundleID    string
	PrivateKey  string
	Environment string // "production" or "sandbox"
	BaseURL     string
	HTTPClient  *http.Client
}

// APNsDispatcher delivers generic APNs HTTP/2 wakes authenticated via ES256 provider JWT (.p8).
type APNsDispatcher struct {
	teamID   string
	keyID    string
	bundleID string
	key      *ecdsa.PrivateKey
	baseURL  string
	client   *http.Client

	mu        sync.Mutex
	cachedJWT string
	jwtIssued time.Time
}

func NewAPNsDispatcher(cfg APNsConfig) (*APNsDispatcher, error) {
	if strings.TrimSpace(cfg.TeamID) == "" || strings.TrimSpace(cfg.KeyID) == "" ||
		strings.TrimSpace(cfg.BundleID) == "" || strings.TrimSpace(cfg.PrivateKey) == "" {
		return nil, ErrPushUnconfigured
	}
	normalizedKey := strings.ReplaceAll(cfg.PrivateKey, `\n`, "\n")
	block, _ := pem.Decode([]byte(normalizedKey))
	if block == nil {
		return nil, errors.New("invalid apns p8 private key pem")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse apns p8 key: %w", err)
	}
	ecKey, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || ecKey.Curve != elliptic.P256() {
		return nil, errors.New("apns private key must be ECDSA P-256")
	}

	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if baseURL == "" {
		if strings.EqualFold(strings.TrimSpace(cfg.Environment), "sandbox") {
			baseURL = defaultAPNsSandboxURL
		} else {
			baseURL = defaultAPNsProdURL
		}
	}
	hc := cfg.HTTPClient
	if hc == nil {
		tr := &http.Transport{
			ForceAttemptHTTP2:   true,
			MaxIdleConns:        16,
			IdleConnTimeout:     90 * time.Second,
			TLSHandshakeTimeout: 5 * time.Second,
		}
		hc = &http.Client{Transport: tr, Timeout: 5 * time.Second}
	}

	return &APNsDispatcher{
		teamID:   strings.TrimSpace(cfg.TeamID),
		keyID:    strings.TrimSpace(cfg.KeyID),
		bundleID: strings.TrimSpace(cfg.BundleID),
		key:      ecKey,
		baseURL:  baseURL,
		client:   hc,
	}, nil
}

func (d *APNsDispatcher) SendWake(ctx context.Context, _ string, deviceToken string, kind WakeKind) error {
	cleanTok := strings.TrimSpace(deviceToken)
	if cleanTok == "" {
		return errors.New("empty apns device token")
	}
	jwtTok, err := d.providerJWT()
	if err != nil {
		return err
	}

	topic := d.bundleID
	pushType := "alert"
	priority := "10"
	aps := map[string]any{
		"alert": map[string]any{
			"title": "Seyru",
			"body":  GenericWakeAlert(kind),
		},
		"sound": "default",
	}
	if kind == WakeCall {
		// Generic incoming-call wake without caller identity or plaintext.
		topic = d.bundleID + ".voip"
		pushType = "voip"
	}

	payload, err := json.Marshal(map[string]any{
		"aps":        aps,
		"seyru_wake": 1,
		"kind":       string(kind),
	})
	if err != nil {
		return err
	}

	endpoint := fmt.Sprintf("%s/3/device/%s", d.baseURL, cleanTok)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "bearer "+jwtTok)
	req.Header.Set("apns-topic", topic)
	req.Header.Set("apns-push-type", pushType)
	req.Header.Set("apns-priority", priority)
	req.Header.Set("Content-Type", "application/json")

	resp, err := d.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxPushResponseRead))

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("apns dispatch rejected with status %d", resp.StatusCode)
	}
	return nil
}

func (d *APNsDispatcher) providerJWT() (string, error) {
	now := time.Now().UTC()
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.cachedJWT != "" && now.Sub(d.jwtIssued) < 45*time.Minute {
		return d.cachedJWT, nil
	}

	hdr, _ := json.Marshal(map[string]string{
		"alg": "ES256",
		"kid": d.keyID,
	})
	claims, _ := json.Marshal(map[string]any{
		"iss": d.teamID,
		"iat": now.Unix(),
	})
	signingInput := base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(claims)
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, d.key, digest[:])
	if err != nil {
		return "", err
	}
	sig := encodeES256Signature(r, s)
	tok := signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
	d.cachedJWT = tok
	d.jwtIssued = now
	return tok, nil
}

func encodeES256Signature(r, s *big.Int) []byte {
	out := make([]byte, 64)
	r.FillBytes(out[:32])
	s.FillBytes(out[32:])
	return out
}
