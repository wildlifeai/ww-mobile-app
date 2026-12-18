-- *** inat_observations RLS Policies ***
-- Access scoped via deployment -> project membership. Records are created and
-- updated by the backend service role (iNat upload + community-ID sync daemon);
-- project members may read the sync state to render the iNaturalist thumbnail badge.

CREATE POLICY "Project members can view inat_observations"
  ON inat_observations
  FOR SELECT
  TO authenticated
  USING (
    -- The deployments SELECT rule, once per statement through readable_deployment_ids (#349):
    -- row by row it cost 1.35 s to count 50,000 observations.
    inat_observations.deployment_id IN (SELECT public.readable_deployment_ids())
  );
