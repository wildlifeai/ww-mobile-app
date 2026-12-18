-- lorawan-ingest tokens, one or more per organisation (#386). A network server's webhook URL
-- carries one as ?token=, and its organisation's admins can read it there, so a token links a
-- message only to a deployment of its own organisation's projects. Issued and revoked by a
-- ww_admin with issue_lorawan_ingest_token() and revoke_lorawan_ingest_token()
-- (documentation/resources/LORAWAN_INGEST.md). Read only by lorawan-ingest, as the service role.
CREATE TABLE lorawan_ingest_tokens (
  id uuid PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  organisation_id uuid NOT NULL REFERENCES organisations (id) ON DELETE CASCADE,
  -- SHA-256 hex of the token. 256 random bits, so a slow hash adds nothing.
  token_sha256 text NOT NULL UNIQUE,
  label text,
  created_at timestamptz NOT NULL DEFAULT (now()),
  revoked_at timestamptz
);

CREATE INDEX idx_lorawan_ingest_tokens_organisation_id ON lorawan_ingest_tokens (organisation_id);

COMMENT ON TABLE lorawan_ingest_tokens IS 'Per-organisation lorawan-ingest webhook tokens (#386). Service role only; issued and revoked by a ww_admin with issue_lorawan_ingest_token and revoke_lorawan_ingest_token.';
COMMENT ON COLUMN lorawan_ingest_tokens.token_sha256 IS 'SHA-256 hex of the token. The token itself is shown once, when issued, and never stored.';
COMMENT ON COLUMN lorawan_ingest_tokens.label IS 'Which network server or application the token is for.';
COMMENT ON COLUMN lorawan_ingest_tokens.revoked_at IS 'Set when revoked; a revoked token gets 401.';

ALTER TABLE lorawan_ingest_tokens ENABLE ROW LEVEL SECURITY;

-- Service-role only, like api_keys: RLS on with no policies denies every other role, and
-- 98_authenticated_write_grants.sql revokes what Supabase's defaults grant.
GRANT ALL PRIVILEGES ON TABLE lorawan_ingest_tokens TO service_role;
