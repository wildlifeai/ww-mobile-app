-- *** media_embeddings RLS Policies ***
-- Access scoped via deployment -> project membership.
-- Writes are performed by the backend with the service role (bypasses RLS).

CREATE POLICY "Project members can view media_embeddings"
  ON media_embeddings
  FOR SELECT
  TO authenticated
  USING (
    -- The deployments SELECT rule, once per statement through readable_deployment_ids (#349):
    -- row by row it cost 1.35 s to count 50,000 observations.
    media_embeddings.deployment_id IN (SELECT public.readable_deployment_ids())
  );
