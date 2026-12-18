package push

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	defaultFCMBaseURL   = "https://fcm.googleapis.com"
	defaultFCMTokenURL  = "https://oauth2.googleapis.com/token"
	fcmMessagingScope   = "https://www.googleapis.com/auth/firebase.messaging"
	maxPushResponseRead = 8 * 1024
)

type FCMConfig struct {
	ProjectID   string
	ClientEmail string
	PrivateKey  string
	BaseURL     string
	TokenURL    string
	HTTPClient  *http.Client
}

// FCMDispatcher sends generic data-only high-priority wakes over FCM HTTP v1 using OAuth2 RS256 service account assertions.
type FCMDispatcher struct {
	projectID   string
	clientEmail string
	key         *rsa.PrivateKey
	baseURL     string
	tokenURL    string
	client      *http.Client

	mu          sync.Mutex
	cachedToken string
	tokenExp    time.Time
}

func NewFCMDispatcher(cfg FCMConfig) (*FCMDispatcher, error) {
	if strings.TrimSpace(cfg.ProjectID) == "" || strings.TrimSpace(cfg.ClientEmail) == "" || strings.TrimSpace(cfg.PrivateKey) == "" {
		return nil, ErrPushUnconfigured
	}
	normalizedKey := strings.ReplaceAll(cfg.PrivateKey, `\n`, "\n")
	block, _ := pem.Decode([]byte(normalizedKey))
	if block == nil {
		return nil, errors.New("invalid fcm private key pem")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		if pkcs1, kErr := x509.ParsePKCS1PrivateKey(block.Bytes); kErr == nil {
			parsed = pkcs1
		} else {
			return nil, fmt.Errorf("parse fcm private key: %w", err)
		}
	}
	rsaKey, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return nil, errors.New("fcm private key is not rsa")
	}

	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if baseURL == "" {
		baseURL = defaultFCMBaseURL
	}
	tokenURL := strings.TrimSpace(cfg.TokenURL)
	if tokenURL == "" {
		tokenURL = defaultFCMTokenURL
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 5 * time.Second}
	}
	return &FCMDispatcher{
		projectID:   strings.TrimSpace(cfg.ProjectID),
		clientEmail: strings.TrimSpace(cfg.ClientEmail),
		key:         rsaKey,
		baseURL:     baseURL,
		tokenURL:    tokenURL,
		client:      hc,
	}, nil
}

func (d *FCMDispatcher) SendWake(ctx context.Context, _ string, deviceToken string, kind WakeKind) error {
	if strings.TrimSpace(deviceToken) == "" {
		return errors.New("empty fcm token")
	}
	tok, err := d.accessToken(ctx)
	if err != nil {
		return err
	}

	// Strictly generic data-only wake so OS lock screen reveals zero sender/route metadata before client decrypts.
	kindStr := string(WakeMessage)
	if kind == WakeCall {
		kindStr = string(WakeCall)
	}
	body := map[string]any{
		"message": map[string]any{
			"token": deviceToken,
			"data": map[string]string{
				"seyru_wake": "1",
				"kind":       kindStr,
				"alert":      GenericWakeAlert(kind),
			},
			"android": map[string]any{
				"priority": "HIGH",
				"ttl":      "300s",
			},
		},
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return err
	}

	endpoint := fmt.Sprintf("%s/v1/projects/%s/messages:send", d.baseURL, url.PathEscape(d.projectID))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "application/json")

	resp, err := d.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxPushResponseRead))

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("fcm dispatch rejected with status %d", resp.StatusCode)
	}
	return nil
}

func (d *FCMDispatcher) accessToken(ctx context.Context) (string, error) {
	now := time.Now().UTC()
	d.mu.Lock()
	if d.cachedToken != "" && now.Add(60*time.Second).Before(d.tokenExp) {
		tok := d.cachedToken
		d.mu.Unlock()
		return tok, nil
	}
	d.mu.Unlock()

	assertion, err := d.signJWT(now)
	if err != nil {
		return "", err
	}
	form := url.Values{}
	form.Set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
	form.Set("assertion", assertion)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := d.client.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxPushResponseRead))
	if err != nil {
		return "", err
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("fcm oauth token status %d", resp.StatusCode)
	}
	var out struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.AccessToken == "" {
		return "", errors.New("invalid fcm oauth token response")
	}
	ttl := time.Duration(out.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = 30 * time.Minute
	}

	d.mu.Lock()
	d.cachedToken = out.AccessToken
	d.tokenExp = now.Add(ttl)
	d.mu.Unlock()
	return out.AccessToken, nil
}

func (d *FCMDispatcher) signJWT(now time.Time) (string, error) {
	hdr, _ := json.Marshal(map[string]string{
		"alg": "RS256",
		"typ": "JWT",
	})
	claims, _ := json.Marshal(map[string]any{
		"iss":   d.clientEmail,
		"scope": fcmMessagingScope,
		"aud":   d.tokenURL,
		"iat":   now.Unix(),
		"exp":   now.Add(55 * time.Minute).Unix(),
	})
	signingInput := base64.RawURLEncoding.EncodeToString(hdr) + "." + base64.RawURLEncoding.EncodeToString(claims)
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, d.key, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}
