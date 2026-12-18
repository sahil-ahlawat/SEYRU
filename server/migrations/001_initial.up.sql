PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS routes (
    route_id TEXT PRIMARY KEY,
    owner_pubkey TEXT NOT NULL,
    write_digest BLOB NOT NULL,
    read_digest BLOB NOT NULL,
    push_digest BLOB NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('standard', 'high', 'maximum')),
    quota_bytes INTEGER NOT NULL,
    used_bytes INTEGER NOT NULL DEFAULT 0,
    created_at_utc TEXT NOT NULL,
    last_active_utc TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_routes_expires ON routes(expires_at_utc);

CREATE TABLE IF NOT EXISTS challenges (
    nonce TEXT PRIMARY KEY,
    route_id TEXT NOT NULL,
    operation TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_challenges_expires ON challenges(expires_at_utc);

CREATE TABLE IF NOT EXISTS invitations (
    invite_id TEXT PRIMARY KEY,
    creator_route_id TEXT NOT NULL REFERENCES routes(route_id) ON DELETE CASCADE,
    invite_secret_digest BLOB NOT NULL,
    creator_bundle_enc TEXT NOT NULL,
    redeemer_route_id TEXT,
    redeemer_bundle_enc TEXT,
    creator_confirmed INTEGER NOT NULL DEFAULT 0,
    redeemer_confirmed INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('pending', 'redeemed', 'confirmed', 'cancelled')),
    created_at_utc TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invites_expires ON invitations(expires_at_utc);

CREATE TABLE IF NOT EXISTS envelopes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    route_id TEXT NOT NULL REFERENCES routes(route_id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL,
    payload_ciphertext BLOB NOT NULL,
    payload_sha256 BLOB NOT NULL,
    created_at_utc TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL,
    UNIQUE(route_id, delivery_id)
);

CREATE INDEX IF NOT EXISTS idx_envelopes_route_seq ON envelopes(route_id, seq);
CREATE INDEX IF NOT EXISTS idx_envelopes_expires ON envelopes(expires_at_utc);

CREATE TABLE IF NOT EXISTS blob_leases (
    blob_id TEXT PRIMARY KEY,
    route_id TEXT NOT NULL REFERENCES routes(route_id) ON DELETE CASCADE,
    upload_digest BLOB NOT NULL,
    download_digest BLOB NOT NULL,
    delete_digest BLOB NOT NULL,
    reserved_bytes INTEGER NOT NULL,
    uploaded_bytes INTEGER NOT NULL DEFAULT 0,
    sha256_expected TEXT NOT NULL,
    storage_rel_path TEXT NOT NULL,
    finalized INTEGER NOT NULL DEFAULT 0,
    created_at_utc TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blobs_expires ON blob_leases(expires_at_utc);

CREATE TABLE IF NOT EXISTS blob_chunks (
    blob_id TEXT NOT NULL REFERENCES blob_leases(blob_id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    byte_len INTEGER NOT NULL,
    sha256_hex TEXT NOT NULL,
    PRIMARY KEY (blob_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS push_mappings (
    route_id TEXT PRIMARY KEY REFERENCES routes(route_id) ON DELETE CASCADE,
    platform TEXT NOT NULL CHECK (platform IN ('apns', 'fcm')),
    token_opaque TEXT NOT NULL,
    push_enabled INTEGER NOT NULL DEFAULT 1,
    updated_at_utc TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_expires ON push_mappings(expires_at_utc);

CREATE TABLE IF NOT EXISTS rate_buckets (
    bucket_key TEXT PRIMARY KEY,
    tokens REAL NOT NULL,
    updated_at_unix_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS report_cases (
    report_id TEXT PRIMARY KEY,
    route_id TEXT NOT NULL,
    status_digest BLOB NOT NULL,
    reason TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'reviewing', 'actioned', 'dismissed', 'appealed')),
    created_at_utc TEXT NOT NULL,
    delete_after_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS report_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id TEXT NOT NULL REFERENCES report_cases(report_id) ON DELETE CASCADE,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    created_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revocation_tombstones (
    route_id TEXT PRIMARY KEY,
    revoked_at_utc TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tombstones_expires ON revocation_tombstones(expires_at_utc);
