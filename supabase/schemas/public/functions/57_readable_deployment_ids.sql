-- The deployments the caller may read, for the SELECT policies of the tables keyed by
-- deployment (#349). Those policies ran an EXISTS on deployments with has_project_role for
-- every row they touched, so a read cost time in proportion to its rows: 1.35 s for a viewer to
-- count 50,000 observations. As `deployment_id IN (SELECT public.readable_deployment_ids())`
-- the rule runs once per statement.
--
-- The rule is the deployments SELECT policy's (yyy_policies/52_deployments.sql): not
-- soft-deleted, and has_project_role(auth.uid(), project_id, 'project_viewer'), which counts
-- organisation managers and ww_admin. has_project_role is per project, so it is asked once per
-- project rather than once per deployment. SECURITY DEFINER to read deployments and projects
-- without their own policies; it returns only what the deployments policy would show the
-- caller, so a direct call reveals nothing. No caller, no rows. plpgsql, not sql: the schema
-- files create functions before tables, and an sql body is checked at once.
CREATE OR REPLACE FUNCTION public.readable_deployment_ids()
RETURNS SETOF uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _uid uuid := (SELECT auth.uid());
BEGIN
  IF _uid IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT d.id
  FROM public.deployments AS d
  WHERE
    d.deleted_at IS NULL
    AND d.project_id IN (
      SELECT p.id
      FROM public.projects AS p
      WHERE public.has_project_role(_uid, p.id, 'project_viewer')
    );
END;
$$;

REVOKE ALL ON FUNCTION public.readable_deployment_ids() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.readable_deployment_ids() TO authenticated;
