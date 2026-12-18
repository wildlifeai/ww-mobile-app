-- Issue and revoke an organisation's lorawan-ingest token (#386). A ww_admin runs them in the
-- dashboard's SQL editor (as postgres) or with the service role; no client role may execute
-- them, so they need no caller check. SECURITY INVOKER: the caller's own privileges write the
-- table. plpgsql, not sql: the schema files create functions before tables.

-- A new token for p_organisation_id: 64 hex characters from 32 random bytes. Returned once;
-- only its SHA-256 is stored, as lorawan-ingest compares it.
CREATE OR REPLACE FUNCTION public.issue_lorawan_ingest_token(p_organisation_id uuid, p_label text DEFAULT null)
RETURNS TABLE (token_id uuid, token text)
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  _token text := encode(extensions.gen_random_bytes(32), 'hex');
  _id uuid;
BEGIN
  IF p_organisation_id IS NULL THEN
    RAISE EXCEPTION 'p_organisation_id cannot be null' USING ERRCODE = '22004';
  END IF;
  INSERT INTO public.lorawan_ingest_tokens (organisation_id, token_sha256, label)
  VALUES (p_organisation_id, encode(extensions.digest(_token, 'sha256'), 'hex'), p_label)
  RETURNING id INTO _id;
  RETURN QUERY SELECT _id, _token;
END;
$$;

-- Revoke a token: lorawan-ingest answers 401 to it from the next message. True when it was
-- live, false when it was already revoked or does not exist.
CREATE OR REPLACE FUNCTION public.revoke_lorawan_ingest_token(p_token_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
BEGIN
  UPDATE public.lorawan_ingest_tokens
  SET revoked_at = now()
  WHERE id = p_token_id AND revoked_at IS NULL;
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.issue_lorawan_ingest_token(uuid, text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.revoke_lorawan_ingest_token(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_lorawan_ingest_token(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.revoke_lorawan_ingest_token(uuid) TO service_role;
