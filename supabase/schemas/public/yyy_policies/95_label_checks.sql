-- *** label_checks RLS (#360) ***
--
-- Read: whoever can read the flagged observation. The EXISTS reads observations under its
-- own SELECT policy, so the rule is the observations rule by construction, including a
-- soft-deleted deployment hiding it, and it follows a moved deployment.
-- Update: whoever can update the observation (project_member or above on the deployment's
-- project, as 71_observations.sql), on checked_by, checked_at and outcome only (the column
-- grant in 98_authenticated_write_grants.sql), and checked_by can only be the caller or NULL.
-- Insert and delete: the website's recompute job, with the service role. No policy, no grant.
CREATE POLICY "Readers of the observation can view label checks"
  ON label_checks
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM observations AS o
      WHERE o.id = label_checks.observation_id
    )
  );

CREATE POLICY "Project members can mark label checks"
  ON label_checks
  FOR UPDATE
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM observations AS o
      INNER JOIN deployments AS d ON o.deployment_id = d.id
      WHERE o.id = label_checks.observation_id
        AND d.deleted_at IS NULL
        AND has_project_role((SELECT auth.uid()), d.project_id, 'project_member')
    )
  )
  WITH CHECK (
    (label_checks.checked_by IS NULL OR label_checks.checked_by = (SELECT auth.uid()))
    AND EXISTS (
      SELECT 1
      FROM observations AS o
      INNER JOIN deployments AS d ON o.deployment_id = d.id
      WHERE o.id = label_checks.observation_id
        AND d.deleted_at IS NULL
        AND has_project_role((SELECT auth.uid()), d.project_id, 'project_member')
    )
  );
