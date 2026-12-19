package turn

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // coturn REST API (RFC / coturn use-auth-secret) strictly specifies HMAC-SHA1
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"time"
)

type Credentials struct {
	Username   string   `json:"username"`
	Password   string   `json:"password"`
	TTLSeconds int      `json:"ttlSeconds"`
	URIs       []string `json:"uris"`
}

// IssueCredentials creates short-lived coturn REST credentials (B01/S04).
func IssueCredentials(secret, host string, port, tlsPort int, ttl time.Duration, now time.Time) (Credentials, error) {
	if ttl <= 0 || ttl > 2*time.Minute {
		ttl = 60 * time.Second
	}
	nonce := make([]byte, 8)
	if _, err := rand.Read(nonce); err != nil {
		return Credentials{}, err
	}
	expiryUnix := now.UTC().Add(ttl).Unix()
	username := fmt.Sprintf("%d:%s", expiryUnix, hex.EncodeToString(nonce))

	mac := hmac.New(sha1.New, []byte(secret))
	_, _ = mac.Write([]byte(username))
	password := base64.StdEncoding.EncodeToString(mac.Sum(nil))

	uris := []string{fmt.Sprintf("turns:%s:%d?transport=tcp", host, tlsPort)}
	if port > 0 && port <= 65535 {
		uris = append(uris,
			fmt.Sprintf("turn:%s:%d?transport=udp", host, port),
			fmt.Sprintf("turn:%s:%d?transport=tcp", host, port),
		)
	}
	return Credentials{
		Username:   username,
		Password:   password,
		TTLSeconds: int(ttl.Seconds()),
		URIs:       uris,
	}, nil
}
