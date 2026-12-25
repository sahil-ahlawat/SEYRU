package config

import (
	"os"
	"strconv"
	"strings"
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

	// SQLite resource budget (Section 3)
	SQLiteMaxOpenConns      int
	SQLiteMaxIdleConns      int
	SQLiteCacheSizeKB       int
	SQLiteSynchronous       string
	SQLiteSplitReadPool     bool
	SQLiteJournalLimitBytes int64
	GoMemLimitMiB           int64
	MinFreeDiskBytes        int64

	// WebSocket, live memory relay, & multiplex limits (Sections 1, 2, 4, 6)
	StreamPingInterval   time.Duration
	StreamPongTimeout    time.Duration
	LiveAckTimeout       time.Duration
	MuxAuthDeadline      time.Duration
	MaxActiveStreams     int
	MaxMuxRoutesPerConn  int
	MaxSessionLiveBytes  int64
	MaxSessionLiveCount  int
	MaxPendingLiveCount  int
	MaxPendingLiveBytes  int64
	RouteCacheMaxEntries int
	RouteCacheTTL        time.Duration
	TrustLoopbackProxyIP bool

	// Push delivery configuration (FCM HTTP v1 + APNs HTTP/2)
	PushMode              string
	FCMProjectID          string
	FCMClientEmail        string
	FCMPrivateKey         string
	FCMServiceAccountFile string
	APNsTeamID            string
	APNsKeyID             string
	APNsBundleID          string
	APNsPrivateKey        string
	APNsKeyFile           string
	APNsEnv               string
}

func LoadFromEnv() Config {
	// Keep TLS as the only advertised transport until plain TURN is reachable.
	// Existing hosts already set SEYRU_TURN_PORT, so require an explicit opt-in.
	plainTurnPort := 0
	if envBool("SEYRU_TURN_ENABLE_PLAIN", false) {
		plainTurnPort = envInt("SEYRU_TURN_PORT", 3478)
	}
	syncMode := strings.ToUpper(envOr("SEYRU_SQLITE_SYNCHRONOUS", "FULL"))
	if syncMode != "FULL" && syncMode != "NORMAL" {
		syncMode = "FULL"
	}
	return Config{
		ListenAddr:              envOr("SEYRU_LISTEN_ADDR", "127.0.0.1:8443"),
		AdminListenAddr:         envOr("SEYRU_ADMIN_ADDR", "127.0.0.1:9443"),
		DBPath:                  envOr("SEYRU_DB_PATH", "./data/seyru.db"),
		BlobDir:                 envOr("SEYRU_BLOB_DIR", "./data/blobs"),
		CapabilityHMAC:          []byte(envOr("SEYRU_CAP_HMAC_KEY", "dev-only-replace-with-32-byte-secret")),
		TurnSecret:              envOr("SEYRU_TURN_SECRET", "dev-only-turn-secret-replace"),
		TurnHost:                envOr("SEYRU_TURN_HOST", "coturn.varjiis.com"),
		TurnPort:                plainTurnPort,
		TurnTLSPort:             envInt("SEYRU_TURN_TLS_PORT", 443),
		AttestationMode:         envOr("SEYRU_ATTESTATION_MODE", "dev_isolated"),
		AttestationProviderKey:  os.Getenv("SEYRU_ATTESTATION_PROVIDER_KEY"),
		MaxEnvelopeBytes:        64 * 1024,
		MaxBlobBytes:            25 * 1024 * 1024,
		DefaultRouteQuota:       64 * 1024 * 1024,
		UnreadTTL:               24 * time.Hour,
		InviteTTL:               30 * time.Minute,
		InactivityTTL:           30 * 24 * time.Hour,
		ReportTTL:               90 * 24 * time.Hour,
		TLSCertFile:             os.Getenv("SEYRU_TLS_CERT"),
		TLSKeyFile:              os.Getenv("SEYRU_TLS_KEY"),
		SQLiteMaxOpenConns:      envInt("SEYRU_SQLITE_MAX_OPEN", 4),
		SQLiteMaxIdleConns:      envInt("SEYRU_SQLITE_MAX_IDLE", 2),
		SQLiteCacheSizeKB:       envInt("SEYRU_SQLITE_CACHE_KB", -4096),
		SQLiteSynchronous:       syncMode,
		SQLiteSplitReadPool:     envBool("SEYRU_SQLITE_SPLIT_POOL", false),
		SQLiteJournalLimitBytes: int64(envInt("SEYRU_SQLITE_JOURNAL_LIMIT_MB", 16)) * 1024 * 1024,
		GoMemLimitMiB:           int64(envInt("SEYRU_GOMEMLIMIT_MIB", 384)),
		MinFreeDiskBytes:        int64(envInt("SEYRU_MIN_FREE_DISK_MB", 64)) * 1024 * 1024,
		StreamPingInterval:      envDurationMs("SEYRU_STREAM_PING_MS", 45_000),
		StreamPongTimeout:       envDurationMs("SEYRU_STREAM_PONG_TIMEOUT_MS", 10_000),
		LiveAckTimeout:          envDurationMs("SEYRU_LIVE_ACK_TIMEOUT_MS", 3_000),
		MuxAuthDeadline:         envDurationMs("SEYRU_MUX_AUTH_DEADLINE_MS", 10_000),
		MaxActiveStreams:        envInt("SEYRU_MAX_ACTIVE_STREAMS", 4096),
		MaxMuxRoutesPerConn:     envInt("SEYRU_MAX_MUX_ROUTES", 256),
		MaxSessionLiveBytes:     int64(envInt("SEYRU_MAX_SESSION_LIVE_KB", 512)) * 1024,
		MaxSessionLiveCount:     envInt("SEYRU_MAX_SESSION_LIVE_COUNT", 64),
		MaxPendingLiveCount:     envInt("SEYRU_MAX_PENDING_LIVE_COUNT", 8192),
		MaxPendingLiveBytes:     int64(envInt("SEYRU_MAX_PENDING_LIVE_MB", 64)) * 1024 * 1024,
		RouteCacheMaxEntries:    envInt("SEYRU_ROUTE_CACHE_MAX", 8192),
		RouteCacheTTL:           envDurationMs("SEYRU_ROUTE_CACHE_TTL_MS", 30_000),
		TrustLoopbackProxyIP:    envBool("SEYRU_TRUST_LOOPBACK_PROXY_IP", true),
		PushMode:                envOr("SEYRU_PUSH_MODE", "auto"),
		FCMProjectID:            os.Getenv("SEYRU_FCM_PROJECT_ID"),
		FCMClientEmail:          os.Getenv("SEYRU_FCM_CLIENT_EMAIL"),
		FCMPrivateKey:           os.Getenv("SEYRU_FCM_PRIVATE_KEY_PEM"),
		FCMServiceAccountFile:   os.Getenv("SEYRU_FCM_SERVICE_ACCOUNT_JSON_FILE"),
		APNsTeamID:              os.Getenv("SEYRU_APNS_TEAM_ID"),
		APNsKeyID:               os.Getenv("SEYRU_APNS_KEY_ID"),
		APNsBundleID:            os.Getenv("SEYRU_APNS_BUNDLE_ID"),
		APNsPrivateKey:          os.Getenv("SEYRU_APNS_PRIVATE_KEY_P8"),
		APNsKeyFile:             os.Getenv("SEYRU_APNS_KEY_FILE"),
		APNsEnv:                 envOr("SEYRU_APNS_ENV", "production"),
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

func envBool(k string, fallback bool) bool {
	if v := os.Getenv(k); v != "" {
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "1", "true", "yes":
			return true
		case "0", "false", "no":
			return false
		}
	}
	return fallback
}

func envDurationMs(k string, fallbackMs int) time.Duration {
	ms := envInt(k, fallbackMs)
	if ms <= 0 {
		ms = fallbackMs
	}
	return time.Duration(ms) * time.Millisecond
}
