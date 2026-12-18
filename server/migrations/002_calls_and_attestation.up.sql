PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS calls (
    call_id TEXT PRIMARY KEY,
    caller_route_id TEXT NOT NULL REFERENCES routes(route_id) ON DELETE CASCADE,
    callee_route_id TEXT NOT NULL REFERENCES routes(route_id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('ringing', 'accepted', 'ended')),
    created_at_utc TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_calls_expires ON calls(expires_at_utc);

CREATE TABLE IF NOT EXISTS attestation_challenges (
    nonce TEXT PRIMARY KEY,
    created_at_utc TEXT NOT NULL,
    expires_at_utc TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_attest_challenges_expires ON attestation_challenges(expires_at_utc);
