CREATE TABLE IF NOT EXISTS invite_codes (
    code_digest BLOB PRIMARY KEY,
    invite_id TEXT NOT NULL UNIQUE REFERENCES invitations(invite_id) ON DELETE CASCADE,
    expires_at_utc TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invite_codes_expires ON invite_codes(expires_at_utc);
