-- *** inat_observation_media RLS Policies ***
-- Read scoped through the parent inat_observations row (deployment -> project
-- membership). Writes are service-role only (backend upload pipeline).

CREATE POLICY "Project members can view inat_observation_media"
  ON inat_observation_media
  FOR SELECT
  TO authenticated
  USING (
    -- The deployments SELECT rule, once per statement through readable_deployment_ids (#349):
    -- row by row it cost 1.35 s to count 50,000 observations.
    EXISTS (
      SELECT 1
      FROM inat_observations AS io
      WHERE
        io.id = inat_observation_media.inat_observation_id
        AND io.deployment_id IN (SELECT public.readable_deployment_ids())
    )
  );
