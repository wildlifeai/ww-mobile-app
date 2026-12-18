-- *** annotation_runs RLS Policies ***
-- Access scoped via deployment -> project membership.

-- SELECT: Project members can view annotation runs
CREATE POLICY "Project members can view annotation_runs"
  ON annotation_runs
  FOR SELECT
  TO authenticated
  USING (
    -- The deployments SELECT rule, once per statement through readable_deployment_ids (#349):
    -- row by row it cost 1.35 s to count 50,000 observations.
    annotation_runs.deployment_id IN (SELECT public.readable_deployment_ids())
  );

-- INSERT: Project members can create annotation runs
CREATE POLICY "Project members can create annotation_runs"
  ON annotation_runs
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM deployments AS d
      WHERE d.id = annotation_runs.deployment_id
        AND d.deleted_at IS NULL
        AND has_project_role((SELECT auth.uid()), d.project_id, 'project_member')
    )
  );

-- UPDATE: Project members can update annotation runs
CREATE POLICY "Project members can update annotation_runs"
  ON annotation_runs
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM deployments AS d
      WHERE d.id = annotation_runs.deployment_id
        AND d.deleted_at IS NULL
        AND has_project_role((SELECT auth.uid()), d.project_id, 'project_member')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM deployments AS d
      WHERE d.id = annotation_runs.deployment_id
        AND d.deleted_at IS NULL
        AND has_project_role((SELECT auth.uid()), d.project_id, 'project_member')
    )
  );
