-- *** cluster_assignments RLS Policies ***
-- Access scoped via deployment -> project membership.
-- Cluster confirmation/locking is performed by the backend with the service role,
-- so no INSERT/UPDATE policy is granted to authenticated users.

CREATE POLICY "Project members can view cluster_assignments"
  ON cluster_assignments
  FOR SELECT
  TO authenticated
  USING (
    -- The deployments SELECT rule, once per statement through readable_deployment_ids (#349):
    -- row by row it cost 1.35 s to count 50,000 observations.
    cluster_assignments.deployment_id IN (SELECT public.readable_deployment_ids())
  );
