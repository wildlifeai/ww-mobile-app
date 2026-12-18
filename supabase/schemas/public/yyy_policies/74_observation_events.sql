-- *** observation_events RLS Policies ***
-- Access scoped via deployment -> project membership.

-- SELECT: Project members can view events
CREATE POLICY "Project members can view observation_events"
  ON observation_events
  FOR SELECT
  TO authenticated
  USING (
    -- The deployments SELECT rule, once per statement through readable_deployment_ids (#349):
    -- row by row it cost 1.35 s to count 50,000 observations.
    observation_events.deployment_id IN (SELECT public.readable_deployment_ids())
  );

-- INSERT: Project members can create events
CREATE POLICY "Project members can create observation_events"
  ON observation_events
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM deployments AS d
      WHERE d.id = observation_events.deployment_id
        AND d.deleted_at IS NULL
        AND has_project_role((SELECT auth.uid()), d.project_id, 'project_member')
    )
  );

-- UPDATE: Project admins/members can update events
CREATE POLICY "Project members can update observation_events"
  ON observation_events
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM deployments AS d
      WHERE d.id = observation_events.deployment_id
        AND d.deleted_at IS NULL
        AND has_project_role((SELECT auth.uid()), d.project_id, 'project_member')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM deployments AS d
      WHERE d.id = observation_events.deployment_id
        AND d.deleted_at IS NULL
        AND has_project_role((SELECT auth.uid()), d.project_id, 'project_member')
    )
  );
