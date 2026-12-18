package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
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
	InviteID            string
	CreatorRouteID      string
	InviteSecretDigest  []byte
	CreatorBundleEnc    string
	RedeemerRouteID     string
	RedeemerBundleEnc   string
	CreatorConfirmed    bool
	RedeemerConfirmed   bool
	Status              string
	CreatedAtUTC        string
	ExpiresAtUTC        string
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

type memRateBucket struct {
	tokens float64
	lastMs int64
}

// SQLiteStore implements serialized-writer SQLite WAL persistence (B01/B02).
type SQLiteStore struct {
	db          *sql.DB
	writeMu     sync.Mutex
	rateMu      sync.Mutex
	rateBuckets map[string]*memRateBucket
}

func OpenSQLite(dbPath string) (*SQLiteStore, error) {
	dsn := dbPath
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o750); err != nil {
			return nil, fmt.Errorf("mkdir db dir: %w", err)
		}
		// Apply per-connection PRAGMAs via modernc.org/sqlite DSN so pooled WAL readers share foreign_keys & timeouts.
		dsn = fmt.Sprintf(
			"file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(ON)&_pragma=busy_timeout(5000)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-16000)",
			filepath.ToSlash(dbPath),
		)
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	if dbPath == ":memory:" {
		db.SetMaxOpenConns(1)
		db.SetMaxIdleConns(1)
		for _, p := range []string{
			"PRAGMA foreign_keys=ON;",
			"PRAGMA busy_timeout=5000;",
			"PRAGMA synchronous=NORMAL;",
		} {
			if _, err := db.Exec(p); err != nil {
				_ = db.Close()
				return nil, fmt.Errorf("apply %s: %w", p, err)
			}
		}
	} else {
		db.SetMaxOpenConns(8)
		db.SetMaxIdleConns(4)
		for _, p := range []string{
			"PRAGMA journal_mode=WAL;",
			"PRAGMA synchronous=NORMAL;",
			"PRAGMA foreign_keys=ON;",
			"PRAGMA busy_timeout=5000;",
		} {
			if _, err := db.Exec(p); err != nil {
				_ = db.Close()
				return nil, fmt.Errorf("apply %s: %w", p, err)
			}
		}
	}
	return &SQLiteStore{
		db:          db,
		rateBuckets: make(map[string]*memRateBucket, 256),
	}, nil
}

func (s *SQLiteStore) Close() error {
	return s.db.Close()
}

func (s *SQLiteStore) Ping(ctx context.Context) error {
	return s.db.PingContext(ctx)
}

func (s *SQLiteStore) ApplyMigrationSQL(ctx context.Context, version int, sqlText string) error {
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

func (s *SQLiteStore) CheckRateLimit(_ context.Context, key string, capacity, refillPerSec float64, now time.Time) (bool, error) {
	nowMs := now.UTC().UnixMilli()
	s.rateMu.Lock()
	defer s.rateMu.Unlock()

	if len(s.rateBuckets) > 8192 {
		cutoff := nowMs - 10*60_000
		for k, b := range s.rateBuckets {
			if b.lastMs < cutoff {
				delete(s.rateBuckets, k)
			}
		}
	}

	b, ok := s.rateBuckets[key]
	if !ok {
		b = &memRateBucket{tokens: capacity, lastMs: nowMs}
		s.rateBuckets[key] = b
	} else {
		elapsed := float64(nowMs-b.lastMs) / 1000.0
		if elapsed > 0 {
			b.tokens += elapsed * refillPerSec
			if b.tokens > capacity {
				b.tokens = capacity
			}
		}
		b.lastMs = nowMs
	}

	if b.tokens < 1.0 {
		return false, nil
	}
	b.tokens -= 1.0
	return true, nil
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
	return tx.Commit()
}

func (s *SQLiteStore) GetRoute(ctx context.Context, routeID string, now time.Time) (Route, error) {
	var r Route
	err := s.db.QueryRowContext(ctx, `
		SELECT route_id, owner_pubkey, write_digest, read_digest, push_digest, mode, quota_bytes, used_bytes, created_at_utc, last_active_utc, expires_at_utc
		FROM routes WHERE route_id = ?`, routeID,
	).Scan(&r.RouteID, &r.OwnerPubKey, &r.WriteDigest, &r.ReadDigest, &r.PushDigest, &r.Mode, &r.QuotaBytes, &r.UsedBytes, &r.CreatedAtUTC, &r.LastActiveUTC, &r.ExpiresAtUTC)
	if errors.Is(err, sql.ErrNoRows) {
		var t string
		if tErr := s.db.QueryRowContext(ctx, `SELECT route_id FROM revocation_tombstones WHERE route_id = ?`, routeID).Scan(&t); tErr == nil {
			return Route{}, ErrGone
		}
		return Route{}, ErrNotFound
	}
	if err != nil {
		return Route{}, err
	}
	exp, err := time.Parse(time.RFC3339Nano, r.ExpiresAtUTC)
	if err == nil && !now.Before(exp) {
		return Route{}, ErrGone
	}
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

	_, _ = tx.ExecContext(ctx, `DELETE FROM routes WHERE route_id = ?`, routeID)
	_, err = tx.ExecContext(ctx, `
		INSERT OR REPLACE INTO revocation_tombstones(route_id, revoked_at_utc, expires_at_utc) VALUES(?, ?, ?)`,
		routeID, now.UTC().Format(time.RFC3339Nano), now.UTC().Add(tombstoneTTL).Format(time.RFC3339Nano),
	)
	if err != nil {
		return nil, err
	}
	return blobPaths, tx.Commit()
}

func (s *SQLiteStore) CreateInvite(ctx context.Context, inv Invitation) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO invitations(invite_id, creator_route_id, invite_secret_digest, creator_bundle_enc, status, created_at_utc, expires_at_utc)
		VALUES(?, ?, ?, ?, 'pending', ?, ?)`,
		inv.InviteID, inv.CreatorRouteID, inv.InviteSecretDigest, inv.CreatorBundleEnc, inv.CreatedAtUTC, inv.ExpiresAtUTC,
	)
	return err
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
	if len(secretDigest) != len(inv.InviteSecretDigest) {
		return Invitation{}, ErrUnauthorized
	}
	var diff byte
	for i := range secretDigest {
		diff |= secretDigest[i] ^ inv.InviteSecretDigest[i]
	}
	if diff != 0 {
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

// EnqueueEnvelope atomically inserts ciphertext envelope with idempotent deduplication on (route_id, delivery_id).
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
		if len(existing.PayloadSHA256) != len(env.PayloadSHA256) {
			return Envelope{}, false, ErrPayloadMismatch
		}
		for i := range existing.PayloadSHA256 {
			if existing.PayloadSHA256[i] != env.PayloadSHA256[i] {
				return Envelope{}, false, ErrPayloadMismatch
			}
		}
		existing.RouteID = env.RouteID
		existing.DeliveryID = env.DeliveryID
		return existing, true, tx.Commit()
	}
	if !errors.Is(err, sql.ErrNoRows) {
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
	nowStr := now.UTC().Format(time.RFC3339Nano)
	rows, err := s.db.QueryContext(ctx, `
		SELECT seq, route_id, delivery_id, payload_ciphertext, payload_sha256, created_at_utc, expires_at_utc
		FROM envelopes
		WHERE route_id = ? AND seq > ? AND expires_at_utc > ?
		ORDER BY seq ASC
		LIMIT ?`, routeID, afterSeq, nowStr, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []Envelope
	for rows.Next() {
		var e Envelope
		if err := rows.Scan(&e.Seq, &e.RouteID, &e.DeliveryID, &e.PayloadCiphertext, &e.PayloadSHA256, &e.CreatedAtUTC, &e.ExpiresAtUTC); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *SQLiteStore) AckEnvelopes(ctx context.Context, routeID string, deliveryIDs []string) (int64, error) {
	if len(deliveryIDs) == 0 {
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
	for _, did := range deliveryIDs {
		var byteLen int64
		err := tx.QueryRowContext(ctx, `SELECT length(payload_ciphertext) FROM envelopes WHERE route_id = ? AND delivery_id = ?`, routeID, did).Scan(&byteLen)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return 0, err
		}
		res, err := tx.ExecContext(ctx, `DELETE FROM envelopes WHERE route_id = ? AND delivery_id = ?`, routeID, did)
		if err != nil {
			return 0, err
		}
		n, _ := res.RowsAffected()
		totalDeleted += n
		reclaimedBytes += byteLen
	}
	if reclaimedBytes > 0 {
		_, _ = tx.ExecContext(ctx, `UPDATE routes SET used_bytes = MAX(0, used_bytes - ?) WHERE route_id = ?`, reclaimedBytes, routeID)
	}
	return totalDeleted, tx.Commit()
}

func (s *SQLiteStore) CreateBlobLease(ctx context.Context, b BlobLease) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO blob_leases(blob_id, route_id, upload_digest, download_digest, delete_digest, reserved_bytes, uploaded_bytes, sha256_expected, storage_rel_path, finalized, created_at_utc, expires_at_utc)
		VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?)`,
		b.BlobID, b.RouteID, b.UploadDigest, b.DownloadDigest, b.DeleteDigest, b.ReservedBytes, b.SHA256Expected, b.StorageRelPath, b.CreatedAtUTC, b.ExpiresAtUTC,
	)
	return err
}

func (s *SQLiteStore) GetBlobLease(ctx context.Context, blobID string, now time.Time) (BlobLease, error) {
	var b BlobLease
	var fin int
	err := s.db.QueryRowContext(ctx, `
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
	var relPath string
	err := s.db.QueryRowContext(ctx, `SELECT storage_rel_path FROM blob_leases WHERE blob_id = ?`, blobID).Scan(&relPath)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	_, err = s.db.ExecContext(ctx, `DELETE FROM blob_leases WHERE blob_id = ?`, blobID)
	return relPath, err
}

func (s *SQLiteStore) UpsertPushMapping(ctx context.Context, p PushMapping) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `
		INSERT OR REPLACE INTO push_mappings(route_id, platform, token_opaque, push_enabled, updated_at_utc, expires_at_utc)
		VALUES(?, ?, ?, ?, ?, ?)`,
		p.RouteID, p.Platform, p.TokenOpaque, boolToInt(p.PushEnabled), p.UpdatedAt, p.ExpiresAt,
	)
	return err
}

func (s *SQLiteStore) DeletePushMapping(ctx context.Context, routeID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.ExecContext(ctx, `DELETE FROM push_mappings WHERE route_id = ?`, routeID)
	return err
}

func (s *SQLiteStore) GetPushMapping(ctx context.Context, routeID string) (PushMapping, error) {
	var p PushMapping
	var enabled int
	err := s.db.QueryRowContext(ctx, `
		SELECT route_id, platform, token_opaque, push_enabled, updated_at_utc, expires_at_utc
		FROM push_mappings WHERE route_id = ?`, routeID,
	).Scan(&p.RouteID, &p.Platform, &p.TokenOpaque, &enabled, &p.UpdatedAt, &p.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return PushMapping{}, ErrNotFound
	}
	p.PushEnabled = enabled == 1
	return p, err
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
	err := s.db.QueryRowContext(ctx, `
		SELECT report_id, route_id, status_digest, reason, evidence_json, status, created_at_utc, delete_after_utc
		FROM report_cases WHERE report_id = ?`, reportID,
	).Scan(&rc.ReportID, &rc.RouteID, &rc.StatusDigest, &rc.Reason, &rc.EvidenceJSON, &rc.Status, &rc.CreatedAtUTC, &rc.DeleteAfterUTC)
	if errors.Is(err, sql.ErrNoRows) {
		return ReportCase{}, ErrNotFound
	}
	return rc, err
}

func (s *SQLiteStore) ListReportsForAdmin(ctx context.Context) ([]ReportCase, error) {
	rows, err := s.db.QueryContext(ctx, `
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

// SweepExpired removes expired envelopes, challenges, invitations, blobs, inactive routes, and old tombstones.
// Returns storage relative paths for deleted blob files so the blob store can unlink them outside the transaction.
func (s *SQLiteStore) SweepExpired(ctx context.Context, now time.Time) ([]string, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	nowStr := now.UTC().Format(time.RFC3339Nano)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var expiredBlobPaths []string
	rows, err := tx.QueryContext(ctx, `SELECT storage_rel_path FROM blob_leases WHERE expires_at_utc <= ?`, nowStr)
	if err == nil {
		for rows.Next() {
			var p string
			if scanErr := rows.Scan(&p); scanErr == nil {
				expiredBlobPaths = append(expiredBlobPaths, p)
			}
		}
		_ = rows.Close()
	}

	_, _ = tx.ExecContext(ctx, `DELETE FROM envelopes WHERE expires_at_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM challenges WHERE expires_at_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM invitations WHERE expires_at_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM blob_leases WHERE expires_at_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM push_mappings WHERE expires_at_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM routes WHERE expires_at_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM report_cases WHERE delete_after_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM revocation_tombstones WHERE expires_at_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM calls WHERE expires_at_utc <= ?`, nowStr)
	_, _ = tx.ExecContext(ctx, `DELETE FROM attestation_challenges WHERE expires_at_utc <= ?`, nowStr)

	return expiredBlobPaths, tx.Commit()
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
	err := s.db.QueryRowContext(ctx, `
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
	// Neither route may be revoked
	var tombCount int
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM revocation_tombstones WHERE route_id IN (?, ?)`, cs.CallerRouteID, cs.CalleeRouteID).Scan(&tombCount)
	if tombCount > 0 {
		return CallSession{}, ErrGone
	}
	return cs, nil
}

func (s *SQLiteStore) AggregateStats(ctx context.Context, now time.Time) (AggregateStats, error) {
	var st AggregateStats
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(length(payload_ciphertext)), 0) FROM envelopes`).Scan(&st.QueueDepth, &st.QueuedBytes)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM routes`).Scan(&st.ActiveRoutes)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM blob_leases`).Scan(&st.PendingBlobs)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM report_cases WHERE status IN ('open','reviewing')`).Scan(&st.OpenReports)

	var oldestStr sql.NullString
	_ = s.db.QueryRowContext(ctx, `SELECT MIN(expires_at_utc) FROM envelopes WHERE expires_at_utc <= ?`, now.UTC().Format(time.RFC3339Nano)).Scan(&oldestStr)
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

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
