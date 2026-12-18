CREATE TABLE IF NOT EXISTS delivery_dedup (
    route_id TEXT NOT NULL REFERENCES routes(route_id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload_sha256 BLOB NOT NULL,
    expires_at_utc TEXT NOT NULL,
    PRIMARY KEY (route_id, delivery_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_delivery_dedup_expires ON delivery_dedup(expires_at_utc);
