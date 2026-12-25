package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"hash/fnv"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

var (
	ErrNotFound          = errors.New("not found")
	ErrUnauthorized      = errors.New("unauthorized")
	ErrConflict          = errors.New("conflict")
	ErrGone              = errors.New("gone")
	ErrQuotaExceeded     = errors.New("quota exceeded")
	ErrRateLimited       = errors.New("rate limited")
	ErrPayloadMismatch   = errors.New("delivery id payload mismatch")
	ErrInvalidTransition = errors.New("invalid state transition")
)

const (
	rateMaxBuckets      = 16384
	rateIdleTTLMs       = 10 * 60_000
	rateThrottledTTLMs  = 60 * 60_000
	ratePruneIntervalMs = 30_000
	rateOverflowShards  = 16
	ackBatchSize        = 100
)

type Route struct {
	RouteID       string
	OwnerPubKey   string
	WriteDigest   []byte
	ReadDigest    []byte
	PushDigest    []byte
	Mode          string
	QuotaBytes    int64
	UsedBytes     int64
	CreatedAtUTC  string
	LastActiveUTC string
	ExpiresAtUTC  string
}

type Envelope struct {
	Seq               int64
	RouteID           string
	DeliveryID        string
	PayloadCiphertext []byte
	PayloadSHA256     []byte
	CreatedAtUTC      string
	ExpiresAtUTC      string
}

type Invitation struct {
	InviteID           string
	CreatorRouteID     string
	InviteSecretDigest []byte
	ShortCodeDigest    []byte
	CreatorBundleEnc   string
	RedeemerRouteID    string
	RedeemerBundleEnc  string
	CreatorConfirmed   bool
	RedeemerConfirmed  bool
	Status             string
	CreatedAtUTC       string
	ExpiresAtUTC       string
}

type BlobLease struct {
	BlobID         string
	RouteID        string
	UploadDigest   []byte
	DownloadDigest []byte
	DeleteDigest   []byte
	ReservedBytes  int64
	UploadedBytes  int64
	SHA256Expected string
	StorageRelPath string
	Finalized      bool
	CreatedAtUTC   string
	ExpiresAtUTC   string
}

type PushMapping struct {
	RouteID     string
	Platform    string
	TokenOpaque string
	PushEnabled bool
	UpdatedAt   string
	ExpiresAt   string
}

type ReportCase struct {
	ReportID       string
	RouteID        string
	StatusDigest   []byte
	Reason         string
	EvidenceJSON   string
	Status         string
	CreatedAtUTC   string
	DeleteAfterUTC string
}

type CallSession struct {
	CallID        string
	CallerRouteID string
	CalleeRouteID string
	Status        string
	CreatedAtUTC  string
	ExpiresAtUTC  string
}

type AggregateStats struct {
	QueueDepth       int64 `json:"queueDepth"`
	QueuedBytes      int64 `json:"queuedBytes"`
	ActiveRoutes     int64 `json:"activeRoutes"`
	PendingBlobs     int64 `json:"pendingBlobs"`
	OpenReports      int64 `json:"openReports"`
	OldestExpiredLag int64 `json:"oldestExpiredLagSeconds"`
}

// PoolConfig controls SQLite connection budget, cache size suggestion, WAL growth cap, and synchronous durability.
type PoolConfig struct {
	MaxOpenConns      int
	MaxIdleConns      int
	CacheSizeKB       int
	Synchronous       string
	SplitReadPool     bool
	JournalSizeLimit  int64
	WALAutoCheckpoint int
}

func DefaultPoolConfig() PoolConfig {
	return PoolConfig{
		MaxOpenConns:      4,
		MaxIdleConns:      2,
		CacheSizeKB:       -4096,
		Synchronous:       "FULL",
		SplitReadPool:     false,
		JournalSizeLimit:  16 * 1024 * 1024,
		WALAutoCheckpoint: 1000,
	}
}

type memRateBucket struct {
	tokens   float64
	capacity float64
	lastMs   int64
}

// SQLiteStore implements serialized-writer SQLite WAL persistence (B01/B02).
type SQLiteStore struct {
	db              *sql.DB
	readDB          *sql.DB // optional separate read pool (SplitReadPool: 1 writer + 2 readers); nil uses db
	writeMu         sync.Mutex
	rateMu          sync.Mutex
	rateBuckets     map[string]*memRateBucket
	lastPruneMs     int64
	sqlStats        *sqlCounters
	cache           *authCache
	stmtMu          sync.Mutex
	stmtGetRoute    *sql.Stmt
	stmtListPending *sql.Stmt
}

func OpenSQLite(dbPath string) (*SQLiteStore, error) {
	return OpenSQLiteWithConfig(dbPath, DefaultPoolConfig())
}

func OpenSQLiteWithConfig(dbPath string, cfg PoolConfig) (*SQLiteStore, error) {
	if cfg.MaxOpenConns <= 0 {
		cfg.MaxOpenConns = 4
	}
	if cfg.MaxIdleConns <= 0 || cfg.MaxIdleConns > cfg.MaxOpenConns {
		cfg.MaxIdleConns = minInt(2, cfg.MaxOpenConns)
	}
	if cfg.CacheSizeKB == 0 {
		cfg.CacheSizeKB = -4096
	}
	syncMode := strings.ToUpper(strings.TrimSpace(cfg.Synchronous))
	if syncMode != "FULL" && syncMode != "NORMAL" {
		syncMode = "FULL"
	}
	if cfg.JournalSizeLimit <= 0 {
		cfg.JournalSizeLimit = 16 * 1024 * 1024
	}
	if cfg.WALAutoCheckpoint <= 0 {
		cfg.WALAutoCheckpoint = 1000
	}

	dsn := dbPath
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
			return nil, fmt.Errorf("mkdir db dir: %w", err)
		}
		dsn = buildSQLiteDSN(dbPath, cfg.CacheSizeKB, syncMode, cfg.JournalSizeLimit, cfg.WALAutoCheckpoint)
	}
	counters := &sqlCounters{}
	db, err := openTrackedSQLite(dsn, counters)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	if dbPath == ":memory:" {
		db.SetMaxOpenConns(1)
		db.SetMaxIdleConns(1)
		for _, p := range []string{
			"PRAGMA foreign_keys=ON;",
			"PRAGMA busy_timeout=5000;",
			"PRAGMA synchronous=" + syncMode + ";",
		} {
			if _, err := db.Exec(p); err != nil {
				_ = db.Close()
				return nil, fmt.Errorf("apply %s: %w", p, err)
			}
		}
		return &SQLiteStore{
			db:          db,
			rateBuckets: make(map[string]*memRateBucket, 256),
			sqlStats:    counters,
			cache:       newAuthCache(8192, 30*time.Second),
		}, nil
	}

	if err := applyFilePragmas(db, syncMode, cfg.CacheSizeKB, cfg.JournalSizeLimit, cfg.WALAutoCheckpoint); err != nil {
		_ = db.Close()
		return nil, err
	}

	var readDB *sql.DB
	if cfg.SplitReadPool {
		// Strictly 1 writer connection + 2 read connections (-2048 KiB default when requested); zero uncounted writer.
		db.SetMaxOpenConns(1)
		db.SetMaxIdleConns(1)
		readCache := cfg.CacheSizeKB
		readDSN := buildSQLiteDSN(dbPath, readCache, syncMode, cfg.JournalSizeLimit, cfg.WALAutoCheckpoint)
		readDB, err = openTrackedSQLite(readDSN, counters)
		if err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("open sqlite read pool: %w", err)
		}
		readDB.SetMaxOpenConns(2)
		readDB.SetMaxIdleConns(2)
		if err := readDB.Ping(); err != nil {
			_ = readDB.Close()
			_ = db.Close()
			return nil, fmt.Errorf("ping sqlite read pool: %w", err)
		}
	} else {
		db.SetMaxOpenConns(cfg.MaxOpenConns)
		db.SetMaxIdleConns(cfg.MaxIdleConns)
	}

	return &SQLiteStore{
		db:          db,
		readDB:      readDB,
		rateBuckets: make(map[string]*memRateBucket, 256),
		sqlStats:    counters,
		cache:       newAuthCache(8192, 30*time.Second),
	}, nil
}

func buildSQLiteDSN(dbPath string, cacheKB int, syncMode string, journalLimit int64, autoCheckpoint int) string {
	return fmt.Sprintf(
		"file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(%s)&_pragma=foreign_keys(ON)&_pragma=busy_timeout(5000)&_pragma=temp_store(MEMORY)&_pragma=cache_size(%d)&_pragma=wal_autocheckpoint(%d)&_pragma=journal_size_limit(%d)",
		filepath.ToSlash(dbPath), syncMode, cacheKB, autoCheckpoint, journalLimit,
	)
}

func applyFilePragmas(db *sql.DB, syncMode string, cacheKB int, journalLimit int64, autoCheckpoint int) error {
	for _, p := range []string{
		"PRAGMA journal_mode=WAL;",
		fmt.Sprintf("PRAGMA synchronous=%s;", syncMode),
		"PRAGMA foreign_keys=ON;",
		"PRAGMA busy_timeout=5000;",
		fmt.Sprintf("PRAGMA cache_size=%d;", cacheKB),
		fmt.Sprintf("PRAGMA wal_autocheckpoint=%d;", autoCheckpoint),
		fmt.Sprintf("PRAGMA journal_size_limit=%d;", journalLimit),
	} {
		if _, err := db.Exec(p); err != nil {
			return fmt.Errorf("apply %s: %w", p, err)
		}
	}
	return nil
}

func (s *SQLiteStore) reader() *sql.DB {
	if s.readDB != nil {
		return s.readDB
	}
	return s.db
}

func (s *SQLiteStore) clearPreparedStmts() {
	s.stmtMu.Lock()
	if s.stmtGetRoute != nil {
		_ = s.stmtGetRoute.Close()
		s.stmtGetRoute = nil
	}
	if s.stmtListPending != nil {
		_ = s.stmtListPending.Close()
		s.stmtListPending = nil
	}
	s.stmtMu.Unlock()
}

func (s *SQLiteStore) Close() error {
	s.clearPreparedStmts()
	var err1, err2 error
	if s.readDB != nil {
		err1 = s.readDB.Close()
	}
	if s.db != nil {
		err2 = s.db.Close()
	}
	if err2 != nil {
		return err2
	}
	return err1
}

// SQLStats returns cumulative SQL statement counters separated by operation and table class.
func (s *SQLiteStore) SQLStats() SQLSnapshot {
	return s.sqlStats.snapshot()
}

// ResetSQLStats zeroes cumulative SQL statement counters for isolated benchmark/test phases.
func (s *SQLiteStore) ResetSQLStats() {
	s.sqlStats.reset()
}

// SetRouteCacheConfig adjusts maximum cached routes/push entries and entry TTL (0 disables caching).
func (s *SQLiteStore) SetRouteCacheConfig(maxEntries int, ttl time.Duration) {
	s.cache.configure(maxEntries, ttl)
}

// InvalidateRouteCache immediately purges cached authorization and push entries for routeID.
func (s *SQLiteStore) InvalidateRouteCache(routeID string) {
	s.cache.invalidateRoute(routeID)
}

// RouteCacheMetrics returns hit/miss/eviction metrics for route and push lookup caches.
func (s *SQLiteStore) RouteCacheMetrics() RouteCacheStats {
	return s.cache.stats()
}

func (s *SQLiteStore) Ping(ctx context.Context) error {
	if err := s.db.PingContext(ctx); err != nil {
		return err
	}
	if s.readDB != nil {
		return s.readDB.PingContext(ctx)
	}
	return nil
}

func (s *SQLiteStore) ApplyMigrationSQL(ctx context.Context, version int, sqlText string) error {
	s.clearPreparedStmts()
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, sqlText); err != nil {
		return err
	}
	if version > 0 {
		_, err = tx.ExecContext(
			ctx,
			`INSERT OR REPLACE INTO schema_migrations(version, applied_at_utc) VALUES(?, ?)`,
			version,
			time.Now().UTC().Format(time.RFC3339Nano),
		)
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}

// CheckRateLimit enforces token-bucket rate limits with periodic idle cleanup, a hard bucket cap,
// preservation of actively throttled keys, and bounded overflow shards for unknown/churn keys.
func (s *SQLiteStore) CheckRateLimit(_ context.Context, key string, capacity, refillPerSec float64, now time.Time) (bool, error) {
	nowMs := now.UTC().UnixMilli()
	s.rateMu.Lock()
	defer s.rateMu.Unlock()

	// Bound scan frequency to once per ratePruneIntervalMs even at full capacity to avoid O(N) CPU spikes under churn.
	needPrune := nowMs-s.lastPruneMs >= ratePruneIntervalMs &&
		(len(s.rateBuckets) > 1024 || len(s.rateBuckets) >= rateMaxBuckets)
	if needPrune {
		s.pruneIdleBucketsLocked(nowMs, refillPerSec)
		s.lastPruneMs = nowMs
	}

	b, ok := s.rateBuckets[key]
	if !ok {
		if len(s.rateBuckets) >= rateMaxBuckets {
			// Hard cap reached with active tracked entries: fall back to bounded aggregate shards without evicting active limits.
			shardKey := overflowBucketKey(key)
			b, ok = s.rateBuckets[shardKey]
			if !ok {
				b = &memRateBucket{tokens: capacity, capacity: capacity, lastMs: nowMs}
				s.rateBuckets[shardKey] = b
			} else {
				refillBucket(b, capacity, refillPerSec, nowMs)
			}
			if b.tokens < 1.0 {
				return false, nil
			}
			b.tokens -= 1.0
			return true, nil
		}
		b = &memRateBucket{tokens: capacity, capacity: capacity, lastMs: nowMs}
		s.rateBuckets[key] = b
	} else {
		refillBucket(b, capacity, refillPerSec, nowMs)
	}

	if b.tokens < 1.0 {
		return false, nil
	}
	b.tokens -= 1.0
	return true, nil
}

func (s *SQLiteStore) RateBucketCount() int {
	s.rateMu.Lock()
	defer s.rateMu.Unlock()
	return len(s.rateBuckets)
}

func (s *SQLiteStore) pruneIdleBucketsLocked(nowMs int64, refillPerSec float64) {
	idleCutoff := nowMs - rateIdleTTLMs
	throttledCutoff := nowMs - rateThrottledTTLMs
	for k, b := range s.rateBuckets {
		if strings.HasPrefix(k, "_overflow:") {
			if b.lastMs < idleCutoff {
				delete(s.rateBuckets, k)
			}
			continue
		}
		if b.lastMs < throttledCutoff {
			delete(s.rateBuckets, k)
			continue
		}
		if b.lastMs < idleCutoff {
			elapsed := float64(nowMs-b.lastMs) / 1000.0
			// Only remove idle buckets that have refilled back to full capacity; never drop active throttles early.
			if b.tokens+elapsed*refillPerSec >= b.capacity {
				delete(s.rateBuckets, k)
			}
		}
	}
}

func refillBucket(b *memRateBucket, capacity, refillPerSec float64, nowMs int64) {
	b.capacity = capacity
	elapsed := float64(nowMs-b.lastMs) / 1000.0
	if elapsed > 0 {
		b.tokens += elapsed * refillPerSec
		if b.tokens > capacity {
			b.tokens = capacity
		}
	}
	b.lastMs = nowMs
}

func overflowBucketKey(key string) string {
	h := fnv.New32a()
	_, _ = h.Write([]byte(key))
	shard := h.Sum32() % rateOverflowShards
	return fmt.Sprintf("_overflow:%d", shard)
}

func (s *SQLiteStore) CreateRoute(ctx context.Context, r Route) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var tombstone string
	err = tx.QueryRowContext(ctx, `SELECT route_id FROM revocation_tombstones WHERE route_id = ?`, r.RouteID).Scan(&tombstone)
	if err == nil {
		return ErrGone
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	_, err = tx.ExecContext(ctx, `
		INSERT INTO routes(route_id, owner_pubkey, write_digest, read_digest, push_digest, mode, quota_bytes, used_bytes, created_at_utc, last_active_utc, expires_at_utc)
		VALUES(?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
		r.RouteID, r.OwnerPubKey, r.WriteDigest, r.ReadDigest, r.PushDigest, r.Mode, r.QuotaBytes, r.CreatedAtUTC, r.LastActiveUTC, r.ExpiresAtUTC,
	)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			return ErrConflict
		}
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.cache.invalidateRoute(r.RouteID)
	return nil
}

func (s *SQLiteStore) prepareGetRoute(ctx context.Context) (*sql.Stmt, error) {
	s.stmtMu.Lock()
	defer s.stmtMu.Unlock()
	if s.stmtGetRoute != nil {
		return s.stmtGetRoute, nil
	}
	st, err := s.reader().PrepareContext(ctx, `
		SELECT route_id, owner_pubkey, write_digest, read_digest, push_digest, mode, quota_bytes, used_bytes, created_at_utc, last_active_utc, expires_at_utc
		FROM routes WHERE route_id = ?`)
	if err != nil {
		return nil, err
	}
	s.stmtGetRoute = st
	return st, nil
}

func (s *SQLiteStore) GetRoute(ctx context.Context, routeID string, now time.Time) (Route, error) {
	if cached, cErr, ok := s.cache.getRoute(routeID, now); ok {
		return cached, cErr
	}
	var r Route
	var row *sql.Row
	if st, err := s.prepareGetRoute(ctx); err == nil {
		row = st.QueryRowContext(ctx, routeID)
	} else {
		row = s.reader().QueryRowContext(ctx, `
			SELECT route_id, owner_pubkey, write_digest, read_digest, push_digest, mode, quota_bytes, used_bytes, created_at_utc, last_active_utc, expires_at_utc
			FROM routes WHERE route_id = ?`, routeID,
		)
	}
	err := row.Scan(&r.RouteID, &r.OwnerPubKey, &r.WriteDigest, &r.ReadDigest, &r.PushDigest, &r.Mode, &r.QuotaBytes, &r.UsedBytes, &r.CreatedAtUTC, &r.LastActiveUTC, &r.ExpiresAtUTC)
	if errors.Is(err, sql.ErrNoRows) {
		var t string
		if tErr := s.reader().QueryRowContext(ctx, `SELECT route_id FROM revocation_tombstones WHERE route_id = ?`, routeID).Scan(&t); tErr == nil {
			s.cache.putRoute(routeID, Route{}, ErrGone, now)
			return Route{}, ErrGone
		}
		s.cache.putRoute(routeID, Route{}, ErrNotFound, now)
		return Route{}, ErrNotFound
	}
	if err != nil {
		return Route{}, err
	}
	exp, err := time.Parse(time.RFC3339Nano, r.ExpiresAtUTC)
	if err == nil && !now.Before(exp) {
		s.cache.putRoute(routeID, Route{}, ErrGone, now)
		return Route{}, ErrGone
	}
	s.cache.putRoute(routeID, r, nil, now)
	return r, nil
}

func (s *SQLiteStore) SaveChallenge(ctx context.Context, nonce, routeID, operation, expiresAtUTC string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `INSERT INTO challenges(nonce, route_id, operation, expires_at_utc, used) VALUES(?, ?, ?, ?, 0)`,
		nonce, routeID, operation, expiresAtUTC)
	return err
}

func (s *SQLiteStore) ConsumeChallenge(ctx context.Context, nonce, routeID, operation string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var expStr string
	var used int
	err = tx.QueryRowContext(ctx, `
		SELECT expires_at_utc, used FROM challenges WHERE nonce = ? AND route_id = ? AND operation = ?`,
		nonce, routeID, operation,
	).Scan(&expStr, &used)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthorized
	}
	if err != nil {
		return err
	}
	if used != 0 {
		return ErrUnauthorized
	}
	exp, err := time.Parse(time.RFC3339Nano, expStr)
	if err != nil || !now.Before(exp) {
		return ErrUnauthorized
	}
	res, err := tx.ExecContext(ctx, `UPDATE challenges SET used = 1 WHERE nonce = ? AND used = 0`, nonce)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n != 1 {
		return ErrUnauthorized
	}
	return tx.Commit()
}

func (s *SQLiteStore) RevokeRoute(ctx context.Context, routeID string, now time.Time, tombstoneTTL time.Duration) ([]string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	rows, err := tx.QueryContext(ctx, `SELECT storage_rel_path FROM blob_leases WHERE route_id = ?`, routeID)
	if err != nil {
		return nil, err
	}
	var blobPaths []string
	for rows.Next() {
		var p string
		if scanErr := rows.Scan(&p); scanErr == nil {
			blobPaths = append(blobPaths, p)
		}
	}
	_ = rows.Close()

	if _, err := tx.ExecContext(ctx, `DELETE FROM routes WHERE route_id = ?`, routeID); err != nil {
		return nil, err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT OR REPLACE INTO revocation_tombstones(route_id, revoked_at_utc, expires_at_utc) VALUES(?, ?, ?)`,
		routeID, now.UTC().Format(time.RFC3339Nano), now.UTC().Add(tombstoneTTL).Format(time.RFC3339Nano),
	)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.cache.invalidateRoute(routeID)
	return blobPaths, nil
}

func (s *SQLiteStore) CreateInvite(ctx context.Context, inv Invitation) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	_, err = tx.ExecContext(ctx, `
		INSERT INTO invitations(invite_id, creator_route_id, invite_secret_digest, creator_bundle_enc, status, created_at_utc, expires_at_utc)
		VALUES(?, ?, ?, ?, 'pending', ?, ?)`,
		inv.InviteID, inv.CreatorRouteID, inv.InviteSecretDigest, inv.CreatorBundleEnc, inv.CreatedAtUTC, inv.ExpiresAtUTC,
	)
	if err != nil {
		return err
	}
	if len(inv.ShortCodeDigest) == 32 {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO invite_codes(code_digest, invite_id, expires_at_utc)
			VALUES(?, ?, ?)`,
			inv.ShortCodeDigest, inv.InviteID, inv.ExpiresAtUTC,
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// LookupInviteByCodeDigest resolves a pending, unexpired inviteId from the SHA-256 digest of a Seyru ID.
// Never leaks creator route ID or encrypted bundle until RedeemInvite succeeds.
func (s *SQLiteStore) LookupInviteByCodeDigest(ctx context.Context, codeDigest []byte, now time.Time) (string, string, error) {
	if len(codeDigest) != 32 {
		return "", "", ErrNotFound
	}
	var inviteID, expStr, status string
	err := s.reader().QueryRowContext(ctx, `
		SELECT i.invite_id, i.expires_at_utc, i.status
		FROM invite_codes c
		JOIN invitations i ON i.invite_id = c.invite_id
		WHERE c.code_digest = ?`, codeDigest,
	).Scan(&inviteID, &expStr, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", ErrNotFound
	}
	if err != nil {
		return "", "", err
	}
	exp, err := time.Parse(time.RFC3339Nano, expStr)
	if err != nil || !now.Before(exp) {
		return "", "", ErrGone
	}
	if status != "pending" {
		return "", "", ErrConflict
	}
	return inviteID, expStr, nil
}

func (s *SQLiteStore) RedeemInvite(ctx context.Context, inviteID string, secretDigest []byte, redeemerRouteID, redeemerBundle string, now time.Time) (Invitation, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Invitation{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var inv Invitation
	err = tx.QueryRowContext(ctx, `
		SELECT invite_id, creator_route_id, invite_secret_digest, creator_bundle_enc, status, created_at_utc, expires_at_utc
		FROM invitations WHERE invite_id = ?`, inviteID,
	).Scan(&inv.InviteID, &inv.CreatorRouteID, &inv.InviteSecretDigest, &inv.CreatorBundleEnc, &inv.Status, &inv.CreatedAtUTC, &inv.ExpiresAtUTC)
	if errors.Is(err, sql.ErrNoRows) {
		return Invitation{}, ErrNotFound
	}
	if err != nil {
		return Invitation{}, err
	}
	if inv.CreatorRouteID == redeemerRouteID {
		return Invitation{}, ErrConflict
	}
	exp, err := time.Parse(time.RFC3339Nano, inv.ExpiresAtUTC)
	if err != nil || !now.Before(exp) {
		return Invitation{}, ErrGone
	}
	if inv.Status != "pending" {
		return Invitation{}, ErrConflict
	}
	if !constantTimeEqualBytes(secretDigest, inv.InviteSecretDigest) {
		return Invitation{}, ErrUnauthorized
	}

	res, err := tx.ExecContext(ctx, `
		UPDATE invitations SET status = 'redeemed', redeemer_route_id = ?, redeemer_bundle_enc = ?
		WHERE invite_id = ? AND status = 'pending'`,
		redeemerRouteID, redeemerBundle, inviteID,
	)
	if err != nil {
		return Invitation{}, err
	}
	n, _ := res.RowsAffected()
	if n != 1 {
		return Invitation{}, ErrConflict
	}
	inv.Status = "redeemed"
	inv.RedeemerRouteID = redeemerRouteID
	inv.RedeemerBundleEnc = redeemerBundle
	return inv, tx.Commit()
}

func (s *SQLiteStore) ConfirmInvite(ctx context.Context, inviteID, actorRouteID string, now time.Time) (Invitation, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Invitation{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var inv Invitation
	var redID, redBundle sql.NullString
	var cConf, rConf int
	err = tx.QueryRowContext(ctx, `
		SELECT invite_id, creator_route_id, creator_bundle_enc, redeemer_route_id, redeemer_bundle_enc, creator_confirmed, redeemer_confirmed, status, created_at_utc, expires_at_utc
		FROM invitations WHERE invite_id = ?`, inviteID,
	).Scan(&inv.InviteID, &inv.CreatorRouteID, &inv.CreatorBundleEnc, &redID, &redBundle, &cConf, &rConf, &inv.Status, &inv.CreatedAtUTC, &inv.ExpiresAtUTC)
	if errors.Is(err, sql.ErrNoRows) {
		return Invitation{}, ErrNotFound
	}
	if err != nil {
		return Invitation{}, err
	}
	inv.RedeemerRouteID = redID.String
	inv.RedeemerBundleEnc = redBundle.String
	inv.CreatorConfirmed = cConf == 1
	inv.RedeemerConfirmed = rConf == 1

	exp, err := time.Parse(time.RFC3339Nano, inv.ExpiresAtUTC)
	if err != nil || !now.Before(exp) {
		return Invitation{}, ErrGone
	}
	if inv.Status != "redeemed" && inv.Status != "confirmed" {
		return Invitation{}, ErrInvalidTransition
	}

	switch actorRouteID {
	case inv.CreatorRouteID:
		inv.CreatorConfirmed = true
	case inv.RedeemerRouteID:
		inv.RedeemerConfirmed = true
	default:
		return Invitation{}, ErrUnauthorized
	}

	if inv.CreatorConfirmed && inv.RedeemerConfirmed {
		inv.Status = "confirmed"
	}

	_, err = tx.ExecContext(ctx, `
		UPDATE invitations SET creator_confirmed = ?, redeemer_confirmed = ?, status = ? WHERE invite_id = ?`,
		boolToInt(inv.CreatorConfirmed), boolToInt(inv.RedeemerConfirmed), inv.Status, inviteID,
	)
	if err != nil {
		return Invitation{}, err
	}
	return inv, tx.Commit()
}

// EnqueueEnvelope atomically inserts ciphertext envelope with durable idempotent deduplication on (route_id, delivery_id),
// surviving even after an earlier delivery is acknowledged and deleted from the pending queue.
func (s *SQLiteStore) EnqueueEnvelope(ctx context.Context, env Envelope, now time.Time, inactivityTTL time.Duration) (Envelope, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Envelope{}, false, err
	}
	defer func() { _ = tx.Rollback() }()

	sum := sha256.Sum256(env.PayloadCiphertext)
	env.PayloadSHA256 = sum[:]

	var existing Envelope
	err = tx.QueryRowContext(ctx, `
		SELECT seq, payload_sha256, created_at_utc, expires_at_utc
		FROM envelopes WHERE route_id = ? AND delivery_id = ?`,
		env.RouteID, env.DeliveryID,
	).Scan(&existing.Seq, &existing.PayloadSHA256, &existing.CreatedAtUTC, &existing.ExpiresAtUTC)
	if err == nil {
		if !constantTimeEqualBytes(existing.PayloadSHA256, env.PayloadSHA256) {
			return Envelope{}, false, ErrPayloadMismatch
		}
		existing.RouteID = env.RouteID
		existing.DeliveryID = env.DeliveryID
		return existing, true, tx.Commit()
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Envelope{}, false, err
	}

	// Also check post-ACK deduplication ledger so retries after ACK remain idempotent.
	var dedupSeq int64
	var dedupSHA []byte
	var dedupExp string
	err = tx.QueryRowContext(ctx, `
		SELECT seq, payload_sha256, expires_at_utc
		FROM delivery_dedup WHERE route_id = ? AND delivery_id = ?`,
		env.RouteID, env.DeliveryID,
	).Scan(&dedupSeq, &dedupSHA, &dedupExp)
	if err == nil {
		expTime, parseErr := time.Parse(time.RFC3339Nano, dedupExp)
		if parseErr == nil && now.Before(expTime) {
			if !constantTimeEqualBytes(dedupSHA, env.PayloadSHA256) {
				return Envelope{}, false, ErrPayloadMismatch
			}
			return Envelope{
				Seq:           dedupSeq,
				RouteID:       env.RouteID,
				DeliveryID:    env.DeliveryID,
				PayloadSHA256: env.PayloadSHA256,
				CreatedAtUTC:  now.UTC().Format(time.RFC3339Nano),
				ExpiresAtUTC:  dedupExp,
			}, true, tx.Commit()
		}
	} else if !errors.Is(err, sql.ErrNoRows) && !isMissingTableErr(err) {
		return Envelope{}, false, err
	}

	var quotaBytes, usedBytes int64
	if err := tx.QueryRowContext(ctx, `SELECT quota_bytes, used_bytes FROM routes WHERE route_id = ?`, env.RouteID).Scan(&quotaBytes, &usedBytes); err != nil {
		return Envelope{}, false, ErrNotFound
	}
	if usedBytes+int64(len(env.PayloadCiphertext)) > quotaBytes {
		return Envelope{}, false, ErrQuotaExceeded
	}

	res, err := tx.ExecContext(ctx, `
		INSERT INTO envelopes(route_id, delivery_id, payload_ciphertext, payload_sha256, created_at_utc, expires_at_utc)
		VALUES(?, ?, ?, ?, ?, ?)`,
		env.RouteID, env.DeliveryID, env.PayloadCiphertext, env.PayloadSHA256, env.CreatedAtUTC, env.ExpiresAtUTC,
	)
	if err != nil {
		return Envelope{}, false, err
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return Envelope{}, false, err
	}
	env.Seq = seq

	dedupExpStr := env.ExpiresAtUTC
	if _, err := tx.ExecContext(ctx, `
		INSERT OR REPLACE INTO delivery_dedup(route_id, delivery_id, seq, payload_sha256, expires_at_utc)
		VALUES(?, ?, ?, ?, ?)`,
		env.RouteID, env.DeliveryID, env.Seq, env.PayloadSHA256, dedupExpStr,
	); err != nil && !isMissingTableErr(err) {
		return Envelope{}, false, err
	}

	nowStr := now.UTC().Format(time.RFC3339Nano)
	expStr := now.UTC().Add(inactivityTTL).Format(time.RFC3339Nano)
	_, err = tx.ExecContext(ctx, `
		UPDATE routes SET used_bytes = used_bytes + ?, last_active_utc = ?, expires_at_utc = ? WHERE route_id = ?`,
		len(env.PayloadCiphertext), nowStr, expStr, env.RouteID,
	)
	if err != nil {
		return Envelope{}, false, err
	}
	return env, false, tx.Commit()
}

func (s *SQLiteStore) ListPendingEnvelopes(ctx context.Context, routeID string, afterSeq int64, now time.Time, limit int) ([]Envelope, error) {
	items, _, err := s.ListPendingEnvelopesBounded(ctx, routeID, afterSeq, now, limit, 8*1024*1024)
	return items, err
}

// ListPendingEnvelopesBounded returns pending envelopes > afterSeq bounded by both row count and cumulative payload bytes.
// When hasMore is true, callers should update their cursor to the last item's Seq and fetch another page.
func (s *SQLiteStore) ListPendingEnvelopesBounded(
	ctx context.Context,
	routeID string,
	afterSeq int64,
	now time.Time,
	maxRows int,
	maxBytes int64,
) ([]Envelope, bool, error) {
	if maxRows <= 0 {
		maxRows = 100
	}
	if maxBytes <= 0 {
		maxBytes = 512 * 1024
	}
	nowStr := now.UTC().Format(time.RFC3339Nano)
	var rows *sql.Rows
	var err error
	s.stmtMu.Lock()
	if s.stmtListPending == nil {
		if st, pErr := s.reader().PrepareContext(ctx, `
			SELECT seq, route_id, delivery_id, payload_ciphertext, payload_sha256, created_at_utc, expires_at_utc
			FROM envelopes
			WHERE route_id = ? AND seq > ? AND expires_at_utc > ?
			ORDER BY seq ASC
			LIMIT ?`); pErr == nil {
			s.stmtListPending = st
		}
	}
	st := s.stmtListPending
	s.stmtMu.Unlock()
	if st != nil {
		rows, err = st.QueryContext(ctx, routeID, afterSeq, nowStr, maxRows+1)
	} else {
		rows, err = s.reader().QueryContext(ctx, `
			SELECT seq, route_id, delivery_id, payload_ciphertext, payload_sha256, created_at_utc, expires_at_utc
			FROM envelopes
			WHERE route_id = ? AND seq > ? AND expires_at_utc > ?
			ORDER BY seq ASC
			LIMIT ?`, routeID, afterSeq, nowStr, maxRows+1)
	}
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = rows.Close() }()

	var out []Envelope
	var totalBytes int64
	hasMore := false
	for rows.Next() {
		var e Envelope
		if err := rows.Scan(&e.Seq, &e.RouteID, &e.DeliveryID, &e.PayloadCiphertext, &e.PayloadSHA256, &e.CreatedAtUTC, &e.ExpiresAtUTC); err != nil {
			return nil, false, err
		}
		if len(out) >= maxRows || (len(out) > 0 && totalBytes+int64(len(e.PayloadCiphertext)) > maxBytes) {
			hasMore = true
			break
		}
		totalBytes += int64(len(e.PayloadCiphertext))
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	return out, hasMore, nil
}

func (s *SQLiteStore) AckEnvelopes(ctx context.Context, routeID string, deliveryIDs []string) (int64, error) {
	if len(deliveryIDs) == 0 {
		return 0, nil
	}

	seen := make(map[string]struct{}, len(deliveryIDs))
	unique := make([]string, 0, len(deliveryIDs))
	for _, id := range deliveryIDs {
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return 0, nil
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var totalDeleted int64
	var reclaimedBytes int64
	for start := 0; start < len(unique); start += ackBatchSize {
		end := start + ackBatchSize
		if end > len(unique) {
			end = len(unique)
		}
		batch := unique[start:end]
		placeholders := strings.Repeat("?,", len(batch)-1) + "?"
		args := make([]any, 0, len(batch)+1)
		args = append(args, routeID)
		for _, id := range batch {
			args = append(args, id)
		}

		var batchBytes int64
		sumSQL := fmt.Sprintf(
			`SELECT COALESCE(SUM(length(payload_ciphertext)), 0) FROM envelopes WHERE route_id = ? AND delivery_id IN (%s)`,
			placeholders,
		)
		if err := tx.QueryRowContext(ctx, sumSQL, args...).Scan(&batchBytes); err != nil {
			return 0, err
		}

		delSQL := fmt.Sprintf(
			`DELETE FROM envelopes WHERE route_id = ? AND delivery_id IN (%s)`,
			placeholders,
		)
		res, err := tx.ExecContext(ctx, delSQL, args...)
		if err != nil {
			return 0, err
		}
		n, _ := res.RowsAffected()
		totalDeleted += n
		reclaimedBytes += batchBytes
	}

	if reclaimedBytes > 0 {
		if _, err := tx.ExecContext(ctx, `UPDATE routes SET used_bytes = MAX(0, used_bytes - ?) WHERE route_id = ?`, reclaimedBytes, routeID); err != nil {
			return 0, err
		}
	}
	return totalDeleted, tx.Commit()
}

func (s *SQLiteStore) CreateBlobLease(ctx context.Context, b BlobLease) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var quotaBytes, usedBytes int64
	if err := tx.QueryRowContext(ctx, `SELECT quota_bytes, used_bytes FROM routes WHERE route_id = ?`, b.RouteID).Scan(&quotaBytes, &usedBytes); err != nil {
		return ErrNotFound
	}
	if usedBytes+b.ReservedBytes > quotaBytes {
		return ErrQuotaExceeded
	}

	_, err = tx.ExecContext(ctx, `
		INSERT INTO blob_leases(blob_id, route_id, upload_digest, download_digest, delete_digest, reserved_bytes, uploaded_bytes, sha256_expected, storage_rel_path, finalized, created_at_utc, expires_at_utc)
		VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?)`,
		b.BlobID, b.RouteID, b.UploadDigest, b.DownloadDigest, b.DeleteDigest, b.ReservedBytes, b.SHA256Expected, b.StorageRelPath, b.CreatedAtUTC, b.ExpiresAtUTC,
	)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE routes SET used_bytes = used_bytes + ? WHERE route_id = ?`, b.ReservedBytes, b.RouteID); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *SQLiteStore) GetBlobLease(ctx context.Context, blobID string, now time.Time) (BlobLease, error) {
	var b BlobLease
	var fin int
	err := s.reader().QueryRowContext(ctx, `
		SELECT blob_id, route_id, upload_digest, download_digest, delete_digest, reserved_bytes, uploaded_bytes, sha256_expected, storage_rel_path, finalized, created_at_utc, expires_at_utc
		FROM blob_leases WHERE blob_id = ?`, blobID,
	).Scan(&b.BlobID, &b.RouteID, &b.UploadDigest, &b.DownloadDigest, &b.DeleteDigest, &b.ReservedBytes, &b.UploadedBytes, &b.SHA256Expected, &b.StorageRelPath, &fin, &b.CreatedAtUTC, &b.ExpiresAtUTC)
	if errors.Is(err, sql.ErrNoRows) {
		return BlobLease{}, ErrNotFound
	}
	if err != nil {
		return BlobLease{}, err
	}
	b.Finalized = fin == 1
	exp, err := time.Parse(time.RFC3339Nano, b.ExpiresAtUTC)
	if err == nil && !now.Before(exp) {
		return BlobLease{}, ErrGone
	}
	return b, nil
}

func (s *SQLiteStore) RecordBlobChunk(ctx context.Context, blobID string, chunkIndex int, byteLen int64, shaHex string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var prev int64
	_ = tx.QueryRowContext(ctx, `SELECT byte_len FROM blob_chunks WHERE blob_id = ? AND chunk_index = ?`, blobID, chunkIndex).Scan(&prev)

	_, err = tx.ExecContext(ctx, `
		INSERT OR REPLACE INTO blob_chunks(blob_id, chunk_index, byte_len, sha256_hex) VALUES(?, ?, ?, ?)`,
		blobID, chunkIndex, byteLen, shaHex,
	)
	if err != nil {
		return err
	}
	delta := byteLen - prev
	_, err = tx.ExecContext(ctx, `UPDATE blob_leases SET uploaded_bytes = uploaded_bytes + ? WHERE blob_id = ?`, delta, blobID)
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *SQLiteStore) FinalizeBlobLease(ctx context.Context, blobID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `UPDATE blob_leases SET finalized = 1 WHERE blob_id = ?`, blobID)
	return err
}

func (s *SQLiteStore) DeleteBlobLease(ctx context.Context, blobID string) (string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()

	var relPath, routeID string
	var reservedBytes int64
	err = tx.QueryRowContext(ctx, `SELECT storage_rel_path, route_id, reserved_bytes FROM blob_leases WHERE blob_id = ?`, blobID).
		Scan(&relPath, &routeID, &reservedBytes)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM blob_leases WHERE blob_id = ?`, blobID)
	if err != nil {
		return "", err
	}
	if n, _ := res.RowsAffected(); n == 1 && reservedBytes > 0 {
		if _, err := tx.ExecContext(ctx, `UPDATE routes SET used_bytes = MAX(0, used_bytes - ?) WHERE route_id = ?`, reservedBytes, routeID); err != nil {
			return "", err
		}
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return relPath, nil
}

func (s *SQLiteStore) UpsertPushMapping(ctx context.Context, p PushMapping) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `
		INSERT OR REPLACE INTO push_mappings(route_id, platform, token_opaque, push_enabled, updated_at_utc, expires_at_utc)
		VALUES(?, ?, ?, ?, ?, ?)`,
		p.RouteID, p.Platform, p.TokenOpaque, boolToInt(p.PushEnabled), p.UpdatedAt, p.ExpiresAt,
	)
	if err == nil {
		s.cache.invalidatePush(p.RouteID)
	}
	return err
}

func (s *SQLiteStore) DeletePushMapping(ctx context.Context, routeID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `DELETE FROM push_mappings WHERE route_id = ?`, routeID)
	if err == nil {
		s.cache.invalidatePush(routeID)
	}
	return err
}

func (s *SQLiteStore) GetPushMapping(ctx context.Context, routeID string) (PushMapping, error) {
	now := time.Now().UTC()
	if cached, found, ok := s.cache.getPush(routeID, now); ok {
		if !found {
			return PushMapping{}, ErrNotFound
		}
		return cached, nil
	}
	var p PushMapping
	var enabled int
	err := s.reader().QueryRowContext(ctx, `
		SELECT route_id, platform, token_opaque, push_enabled, updated_at_utc, expires_at_utc
		FROM push_mappings WHERE route_id = ?`, routeID,
	).Scan(&p.RouteID, &p.Platform, &p.TokenOpaque, &enabled, &p.UpdatedAt, &p.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		s.cache.putPush(routeID, PushMapping{}, false, now)
		return PushMapping{}, ErrNotFound
	}
	if err != nil {
		return PushMapping{}, err
	}
	p.PushEnabled = enabled == 1
	s.cache.putPush(routeID, p, true, now)
	return p, nil
}

func (s *SQLiteStore) CreateReport(ctx context.Context, rc ReportCase) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	_, err = tx.ExecContext(ctx, `
		INSERT INTO report_cases(report_id, route_id, status_digest, reason, evidence_json, status, created_at_utc, delete_after_utc)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
		rc.ReportID, rc.RouteID, rc.StatusDigest, rc.Reason, rc.EvidenceJSON, rc.Status, rc.CreatedAtUTC, rc.DeleteAfterUTC,
	)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO report_audit_log(report_id, actor, action, created_at_utc) VALUES(?, 'reporter', 'created', ?)`,
		rc.ReportID, rc.CreatedAtUTC,
	)
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *SQLiteStore) GetReport(ctx context.Context, reportID string) (ReportCase, error) {
	var rc ReportCase
	err := s.reader().QueryRowContext(ctx, `
		SELECT report_id, route_id, status_digest, reason, evidence_json, status, created_at_utc, delete_after_utc
		FROM report_cases WHERE report_id = ?`, reportID,
	).Scan(&rc.ReportID, &rc.RouteID, &rc.StatusDigest, &rc.Reason, &rc.EvidenceJSON, &rc.Status, &rc.CreatedAtUTC, &rc.DeleteAfterUTC)
	if errors.Is(err, sql.ErrNoRows) {
		return ReportCase{}, ErrNotFound
	}
	return rc, err
}

func (s *SQLiteStore) ListReportsForAdmin(ctx context.Context) ([]ReportCase, error) {
	rows, err := s.reader().QueryContext(ctx, `
		SELECT report_id, route_id, status_digest, reason, evidence_json, status, created_at_utc, delete_after_utc
		FROM report_cases ORDER BY created_at_utc DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []ReportCase
	for rows.Next() {
		var rc ReportCase
		if err := rows.Scan(&rc.ReportID, &rc.RouteID, &rc.StatusDigest, &rc.Reason, &rc.EvidenceJSON, &rc.Status, &rc.CreatedAtUTC, &rc.DeleteAfterUTC); err != nil {
			return nil, err
		}
		out = append(out, rc)
	}
	return out, rows.Err()
}

func (s *SQLiteStore) UpdateReportDecision(ctx context.Context, reportID, actor, newStatus string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	res, err := tx.ExecContext(ctx, `UPDATE report_cases SET status = ? WHERE report_id = ?`, newStatus, reportID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n != 1 {
		return ErrNotFound
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO report_audit_log(report_id, actor, action, created_at_utc) VALUES(?, ?, ?, ?)`,
		reportID, actor, "status->"+newStatus, now.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return err
	}
	return tx.Commit()
}

// SweepExpired removes expired envelopes, dedup markers, challenges, invitations, blobs, inactive routes, and tombstones,
// accurately releasing routes.used_bytes once for each deleted expired envelope and blob lease inside the transaction.
func (s *SQLiteStore) SweepExpired(ctx context.Context, now time.Time) ([]string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	nowStr := now.UTC().Format(time.RFC3339Nano)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	reclaimByRoute := make(map[string]int64)

	envRows, err := tx.QueryContext(ctx, `
		SELECT route_id, COALESCE(SUM(length(payload_ciphertext)), 0)
		FROM envelopes WHERE expires_at_utc <= ? GROUP BY route_id`, nowStr)
	if err != nil {
		return nil, err
	}
	for envRows.Next() {
		var rid string
		var sz int64
		if scanErr := envRows.Scan(&rid, &sz); scanErr == nil && sz > 0 {
			reclaimByRoute[rid] += sz
		}
	}
	_ = envRows.Close()

	var expiredBlobPaths []string
	blobRows, err := tx.QueryContext(ctx, `SELECT storage_rel_path, route_id, reserved_bytes FROM blob_leases WHERE expires_at_utc <= ?`, nowStr)
	if err != nil {
		return nil, err
	}
	for blobRows.Next() {
		var p, rid string
		var reserved int64
		if scanErr := blobRows.Scan(&p, &rid, &reserved); scanErr == nil {
			expiredBlobPaths = append(expiredBlobPaths, p)
			if reserved > 0 {
				reclaimByRoute[rid] += reserved
			}
		}
	}
	_ = blobRows.Close()

	if _, err := tx.ExecContext(ctx, `DELETE FROM envelopes WHERE expires_at_utc <= ?`, nowStr); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM delivery_dedup WHERE expires_at_utc <= ?`, nowStr); err != nil && !isMissingTableErr(err) {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM invite_codes WHERE expires_at_utc <= ?`, nowStr); err != nil && !isMissingTableErr(err) {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM blob_leases WHERE expires_at_utc <= ?`, nowStr); err != nil {
		return nil, err
	}
	for rid, bytesToReclaim := range reclaimByRoute {
		if _, err := tx.ExecContext(ctx, `UPDATE routes SET used_bytes = MAX(0, used_bytes - ?) WHERE route_id = ?`, bytesToReclaim, rid); err != nil {
			return nil, err
		}
	}

	for _, stmt := range []string{
		`DELETE FROM challenges WHERE expires_at_utc <= ?`,
		`DELETE FROM invitations WHERE expires_at_utc <= ?`,
		`DELETE FROM push_mappings WHERE expires_at_utc <= ?`,
		`DELETE FROM routes WHERE expires_at_utc <= ?`,
		`DELETE FROM report_cases WHERE delete_after_utc <= ?`,
		`DELETE FROM revocation_tombstones WHERE expires_at_utc <= ?`,
		`DELETE FROM calls WHERE expires_at_utc <= ?`,
		`DELETE FROM attestation_challenges WHERE expires_at_utc <= ?`,
	} {
		if _, err := tx.ExecContext(ctx, stmt, nowStr); err != nil {
			return nil, err
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.cache.invalidateAll()
	return expiredBlobPaths, nil
}

func (s *SQLiteStore) SaveAttestationChallenge(ctx context.Context, nonce, createdAtUTC, expiresAtUTC string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `INSERT INTO attestation_challenges(nonce, created_at_utc, expires_at_utc, used) VALUES(?, ?, ?, 0)`,
		nonce, createdAtUTC, expiresAtUTC)
	return err
}

func (s *SQLiteStore) ConsumeAttestationChallenge(ctx context.Context, nonce string, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var expStr string
	var used int
	err = tx.QueryRowContext(ctx, `SELECT expires_at_utc, used FROM attestation_challenges WHERE nonce = ?`, nonce).Scan(&expStr, &used)
	if errors.Is(err, sql.ErrNoRows) || used != 0 {
		return ErrUnauthorized
	}
	if err != nil {
		return err
	}
	exp, err := time.Parse(time.RFC3339Nano, expStr)
	if err != nil || !now.Before(exp) {
		return ErrUnauthorized
	}
	res, err := tx.ExecContext(ctx, `UPDATE attestation_challenges SET used = 1 WHERE nonce = ? AND used = 0`, nonce)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return ErrUnauthorized
	}
	return tx.Commit()
}

func (s *SQLiteStore) CreateCall(ctx context.Context, cs CallSession) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO calls(call_id, caller_route_id, callee_route_id, status, created_at_utc, expires_at_utc)
		VALUES(?, ?, ?, 'ringing', ?, ?)`,
		cs.CallID, cs.CallerRouteID, cs.CalleeRouteID, cs.CreatedAtUTC, cs.ExpiresAtUTC,
	)
	return err
}

func (s *SQLiteStore) AcceptCall(ctx context.Context, callID, actorRouteID string, now time.Time, newExpiresAtUTC string) (CallSession, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return CallSession{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var cs CallSession
	err = tx.QueryRowContext(ctx, `
		SELECT call_id, caller_route_id, callee_route_id, status, created_at_utc, expires_at_utc
		FROM calls WHERE call_id = ?`, callID,
	).Scan(&cs.CallID, &cs.CallerRouteID, &cs.CalleeRouteID, &cs.Status, &cs.CreatedAtUTC, &cs.ExpiresAtUTC)
	if errors.Is(err, sql.ErrNoRows) {
		return CallSession{}, ErrNotFound
	}
	if err != nil {
		return CallSession{}, err
	}
	exp, err := time.Parse(time.RFC3339Nano, cs.ExpiresAtUTC)
	if err != nil || !now.Before(exp) {
		return CallSession{}, ErrGone
	}
	if cs.CalleeRouteID != actorRouteID {
		return CallSession{}, ErrUnauthorized
	}
	if cs.Status != "ringing" && cs.Status != "accepted" {
		return CallSession{}, ErrInvalidTransition
	}
	_, err = tx.ExecContext(ctx, `UPDATE calls SET status = 'accepted', expires_at_utc = ? WHERE call_id = ?`, newExpiresAtUTC, callID)
	if err != nil {
		return CallSession{}, err
	}
	cs.Status = "accepted"
	cs.ExpiresAtUTC = newExpiresAtUTC
	return cs, tx.Commit()
}

func (s *SQLiteStore) EndCall(ctx context.Context, callID, actorRouteID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	res, err := s.db.ExecContext(ctx, `
		UPDATE calls SET status = 'ended'
		WHERE call_id = ? AND (caller_route_id = ? OR callee_route_id = ?)`,
		callID, actorRouteID, actorRouteID,
	)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return ErrUnauthorized
	}
	return nil
}

func (s *SQLiteStore) VerifyAcceptedCallParticipant(ctx context.Context, callID, routeID string, now time.Time) (CallSession, error) {
	var cs CallSession
	err := s.reader().QueryRowContext(ctx, `
		SELECT call_id, caller_route_id, callee_route_id, status, created_at_utc, expires_at_utc
		FROM calls WHERE call_id = ?`, callID,
	).Scan(&cs.CallID, &cs.CallerRouteID, &cs.CalleeRouteID, &cs.Status, &cs.CreatedAtUTC, &cs.ExpiresAtUTC)
	if errors.Is(err, sql.ErrNoRows) {
		return CallSession{}, ErrNotFound
	}
	if err != nil {
		return CallSession{}, err
	}
	exp, err := time.Parse(time.RFC3339Nano, cs.ExpiresAtUTC)
	if err != nil || !now.Before(exp) {
		return CallSession{}, ErrGone
	}
	if cs.Status != "accepted" {
		return CallSession{}, ErrInvalidTransition
	}
	if cs.CallerRouteID != routeID && cs.CalleeRouteID != routeID {
		return CallSession{}, ErrUnauthorized
	}
	var tombCount int
	_ = s.reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM revocation_tombstones WHERE route_id IN (?, ?)`, cs.CallerRouteID, cs.CalleeRouteID).Scan(&tombCount)
	if tombCount > 0 {
		return CallSession{}, ErrGone
	}
	return cs, nil
}

func (s *SQLiteStore) AggregateStats(ctx context.Context, now time.Time) (AggregateStats, error) {
	var st AggregateStats
	rdb := s.reader()
	_ = rdb.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(length(payload_ciphertext)), 0) FROM envelopes`).Scan(&st.QueueDepth, &st.QueuedBytes)
	_ = rdb.QueryRowContext(ctx, `SELECT COUNT(*) FROM routes`).Scan(&st.ActiveRoutes)
	_ = rdb.QueryRowContext(ctx, `SELECT COUNT(*) FROM blob_leases`).Scan(&st.PendingBlobs)
	_ = rdb.QueryRowContext(ctx, `SELECT COUNT(*) FROM report_cases WHERE status IN ('open','reviewing')`).Scan(&st.OpenReports)

	var oldestStr sql.NullString
	_ = rdb.QueryRowContext(ctx, `SELECT MIN(expires_at_utc) FROM envelopes WHERE expires_at_utc <= ?`, now.UTC().Format(time.RFC3339Nano)).Scan(&oldestStr)
	if oldestStr.Valid {
		if t, err := time.Parse(time.RFC3339Nano, oldestStr.String); err == nil {
			lag := int64(now.UTC().Sub(t).Seconds())
			if lag > 0 {
				st.OldestExpiredLag = lag
			}
		}
	}
	return st, nil
}

// ExplainPendingQueryPlan inspects SQLite's query plan for paginated catch-up queries.
func (s *SQLiteStore) ExplainPendingQueryPlan(ctx context.Context) (string, error) {
	rows, err := s.reader().QueryContext(ctx, `
		EXPLAIN QUERY PLAN
		SELECT seq, route_id, delivery_id, payload_ciphertext, payload_sha256, created_at_utc, expires_at_utc
		FROM envelopes
		WHERE route_id = 'r1' AND seq > 0 AND expires_at_utc > '2026-01-01T00:00:00Z'
		ORDER BY seq ASC
		LIMIT 101`)
	if err != nil {
		return "", err
	}
	defer func() { _ = rows.Close() }()
	var details []string
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			return "", err
		}
		details = append(details, detail)
	}
	return strings.Join(details, "; "), rows.Err()
}

// WALCheckpoint runs PRAGMA wal_checkpoint with the requested mode (PASSIVE, TRUNCATE) for verification/benchmarks.
func (s *SQLiteStore) WALCheckpoint(ctx context.Context, mode string) (busy, logFrames, checkpointed int, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	m := "PASSIVE"
	if strings.EqualFold(mode, "TRUNCATE") {
		m = "TRUNCATE"
	}
	err = s.db.QueryRowContext(ctx, "PRAGMA wal_checkpoint("+m+");").Scan(&busy, &logFrames, &checkpointed)
	return
}

func constantTimeEqualBytes(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	var diff byte
	for i := range a {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}

func isMissingTableErr(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no such table")
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// InspectInvite is read-only. Polling must never count as human consent.
func (s *SQLiteStore) InspectInvite(ctx context.Context, id, route string, now time.Time) (Invitation, error) {
	var inv Invitation
	err := s.reader().QueryRowContext(ctx, `
		SELECT invite_id, creator_route_id, COALESCE(redeemer_route_id,''), COALESCE(redeemer_bundle_enc,''),
		       creator_confirmed, redeemer_confirmed, status, expires_at_utc
		FROM invitations WHERE invite_id=? AND (creator_route_id=? OR redeemer_route_id=?)`, id, route, route).
		Scan(&inv.InviteID, &inv.CreatorRouteID, &inv.RedeemerRouteID, &inv.RedeemerBundleEnc,
			&inv.CreatorConfirmed, &inv.RedeemerConfirmed, &inv.Status, &inv.ExpiresAtUTC)
	if err != nil {
		return Invitation{}, err
	}
	exp, err := time.Parse(time.RFC3339Nano, inv.ExpiresAtUTC)
	if err != nil || !now.Before(exp) {
		return Invitation{}, ErrGone
	}
	return inv, nil
}

func (s *SQLiteStore) CancelInvite(ctx context.Context, id, route string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	r, err := s.db.ExecContext(ctx, `DELETE FROM invitations WHERE invite_id=?
		AND status IN ('pending','redeemed') AND (creator_route_id=? OR redeemer_route_id=?)`, id, route, route)
	if err != nil {
		return err
	}
	if n, err := r.RowsAffected(); err != nil || n != 1 {
		return ErrInvalidTransition
	}
	return nil
}

type IdentityHandle struct {
	CodeDigest   []byte
	InboxRouteID string
	OwnerDigest  []byte
	CardEnc      string
	CreatedAtUTC string
}

// UpsertIdentityHandle registers a permanent zero-knowledge Seyru ID handle (no expiry)
// and pins the associated inbox route's expiration far in the future so the handle stays live
// until explicitly deleted with ownerSecret / identity erase.
func (s *SQLiteStore) UpsertIdentityHandle(ctx context.Context, h IdentityHandle) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var existingRoute string
	var existingOwner []byte
	err = tx.QueryRowContext(ctx, `SELECT inbox_route_id, owner_digest FROM identity_handles WHERE code_digest = ?`, h.CodeDigest).
		Scan(&existingRoute, &existingOwner)
	if err == nil {
		if existingRoute != h.InboxRouteID || !constantTimeEqualBytes(existingOwner, h.OwnerDigest) {
			return ErrConflict
		}
		if _, err := tx.ExecContext(ctx, `UPDATE identity_handles SET card_enc = ? WHERE code_digest = ?`, h.CardEnc, h.CodeDigest); err != nil {
			return err
		}
	} else if errors.Is(err, sql.ErrNoRows) {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO identity_handles(code_digest, inbox_route_id, owner_digest, card_enc, created_at_utc)
			VALUES(?, ?, ?, ?, ?)`,
			h.CodeDigest, h.InboxRouteID, h.OwnerDigest, h.CardEnc, h.CreatedAtUTC,
		); err != nil {
			return err
		}
	} else {
		return err
	}
	// Keep permanent handle's inbox route alive (10 years) until user erases their identity.
	farFuture := time.Now().UTC().Add(10 * 365 * 24 * time.Hour).Format(time.RFC3339Nano)
	if _, err := tx.ExecContext(ctx, `UPDATE routes SET expires_at_utc = ? WHERE route_id = ?`, farFuture, h.InboxRouteID); err != nil {
		return err
	}
	s.cache.invalidateRoute(h.InboxRouteID)
	return tx.Commit()
}

func (s *SQLiteStore) LookupIdentityHandle(ctx context.Context, codeDigest []byte) (IdentityHandle, error) {
	var h IdentityHandle
	err := s.reader().QueryRowContext(ctx, `
		SELECT code_digest, inbox_route_id, owner_digest, card_enc, created_at_utc
		FROM identity_handles WHERE code_digest = ?`, codeDigest,
	).Scan(&h.CodeDigest, &h.InboxRouteID, &h.OwnerDigest, &h.CardEnc, &h.CreatedAtUTC)
	if errors.Is(err, sql.ErrNoRows) {
		return IdentityHandle{}, ErrNotFound
	}
	return h, err
}

func (s *SQLiteStore) DeleteIdentityHandle(ctx context.Context, codeDigest []byte, routeID string, ownerDigest []byte) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var existingRoute string
	var existingOwner []byte
	err := s.db.QueryRowContext(ctx, `SELECT inbox_route_id, owner_digest FROM identity_handles WHERE code_digest = ?`, codeDigest).
		Scan(&existingRoute, &existingOwner)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if existingRoute != routeID || !constantTimeEqualBytes(existingOwner, ownerDigest) {
		return ErrUnauthorized
	}
	_, err = s.db.ExecContext(ctx, `DELETE FROM identity_handles WHERE code_digest = ?`, codeDigest)
	return err
}
