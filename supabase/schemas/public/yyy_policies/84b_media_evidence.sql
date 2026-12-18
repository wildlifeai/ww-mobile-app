-- *** media_evidence RLS Policies ***
-- Read access through deployment -> project membership, as for observations. No write
-- policy: only the website's service role writes (98_authenticated_write_grants.sql).
CREATE POLICY "Project members can view media evidence"
  ON media_evidence
  FOR SELECT
  TO authenticated
  USING (
    -- The deployments SELECT rule, once per statement through readable_deployment_ids (#349):
    -- row by row it cost 1.35 s to count 50,000 observations.
    media_evidence.deployment_id IN (SELECT public.readable_deployment_ids())
  );
