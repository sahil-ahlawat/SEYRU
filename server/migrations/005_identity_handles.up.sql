-- Migration 005: Permanent zero-knowledge Seyru identity handles (no expiry; deleted with identity).
CREATE TABLE IF NOT EXISTS identity_handles (
    code_digest BLOB PRIMARY KEY,
    inbox_route_id TEXT NOT NULL,
    owner_digest BLOB NOT NULL,
    card_enc TEXT NOT NULL,
    created_at_utc TEXT NOT NULL,
    FOREIGN KEY(inbox_route_id) REFERENCES routes(route_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_identity_handles_route ON identity_handles(inbox_route_id);
