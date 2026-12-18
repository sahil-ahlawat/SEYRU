package config

import (
	"os"
	"strconv"
	"time"
)

type Config struct {
	ListenAddr             string
	AdminListenAddr        string
	DBPath                 string
	BlobDir                string
	CapabilityHMAC         []byte
	TurnSecret             string
	TurnHost               string
	TurnPort               int
	TurnTLSPort            int
	AttestationMode        string
	AttestationProviderKey string
	MaxEnvelopeBytes       int64
	MaxBlobBytes           int64
	DefaultRouteQuota      int64
	UnreadTTL              time.Duration
	InviteTTL              time.Duration
	InactivityTTL          time.Duration
	ReportTTL              time.Duration
	TLSCertFile            string
	TLSKeyFile             string
}

func LoadFromEnv() Config {
	return Config{
		ListenAddr:             envOr("SEYRU_LISTEN_ADDR", "127.0.0.1:8443"),
		AdminListenAddr:        envOr("SEYRU_ADMIN_ADDR", "127.0.0.1:9443"),
		DBPath:                 envOr("SEYRU_DB_PATH", "./data/seyru.db"),
		BlobDir:                envOr("SEYRU_BLOB_DIR", "./data/blobs"),
		CapabilityHMAC:         []byte(envOr("SEYRU_CAP_HMAC_KEY", "dev-only-replace-with-32-byte-secret")),
		TurnSecret:             envOr("SEYRU_TURN_SECRET", "dev-only-turn-secret-replace"),
		TurnHost:               envOr("SEYRU_TURN_HOST", "coturn.varjiis.com"),
		TurnPort:               envInt("SEYRU_TURN_PORT", 3478),
		TurnTLSPort:            envInt("SEYRU_TURN_TLS_PORT", 5349),
		AttestationMode:        envOr("SEYRU_ATTESTATION_MODE", "health_only"),
		AttestationProviderKey: os.Getenv("SEYRU_ATTESTATION_PROVIDER_KEY"),
		MaxEnvelopeBytes:       64 * 1024,
		MaxBlobBytes:           25 * 1024 * 1024,
		DefaultRouteQuota:      64 * 1024 * 1024,
		UnreadTTL:              24 * time.Hour,
		InviteTTL:              5 * time.Minute,
		InactivityTTL:          30 * 24 * time.Hour,
		ReportTTL:              90 * 24 * time.Hour,
		TLSCertFile:            os.Getenv("SEYRU_TLS_CERT"),
		TLSKeyFile:             os.Getenv("SEYRU_TLS_KEY"),
	}
}

func envOr(k, fallback string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return fallback
}

func envInt(k string, fallback int) int {
	if v := os.Getenv(k); v != "" {
		if parsed, err := strconv.Atoi(v); err == nil {
			return parsed
		}
	}
	return fallback
}
