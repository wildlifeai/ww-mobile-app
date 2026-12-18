-- Usage per project and user for a UTC month (#417), the measures the hosting bill
-- (cost_months) is split by on Admin > Usage (ww-website#585):
--   photos_uploaded  media created in the month (later deleted or not: the work was done)
--   bytes_held       the originals' sizes (media_assets.file_size_bytes) of media created before
--                    the month's end and not deleted by then
--   gpu_seconds      annotation_runs.gpu_seconds of runs completed in the month
-- Photos and bytes go to the uploader, GPU seconds to the run's creator, each to the project of
-- the deployment. A row for each project and user with any of the three; a NULL user is media
-- whose uploader is gone or unknown.

-- The rows themselves; p_project_id NULL for every project. Internal: the two functions below
-- gate it. plpgsql, not sql: the schema files create functions before tables.
CREATE OR REPLACE FUNCTION public.project_usage_rows(p_month date, p_project_id uuid)
RETURNS TABLE (
  organisation_id uuid,
  organisation_name text,
  project_id uuid,
  project_name text,
  user_id uuid,
  user_name text,
  photos_uploaded bigint,
  bytes_held bigint,
  gpu_seconds double precision
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  -- The month in UTC, whatever day of it was given.
  _start constant timestamptz := date_trunc('month', p_month::timestamp) AT TIME ZONE 'UTC';
  _end constant timestamptz := (date_trunc('month', p_month::timestamp) + interval '1 month') AT TIME ZONE 'UTC';
BEGIN
  RETURN QUERY
  WITH parts AS (
    SELECT
      d.project_id AS pid,
      m.uploaded_by AS uid,
      count(*)::bigint AS photos,
      0::bigint AS bytes,
      0::double precision AS gpu
    FROM public.media AS m
    INNER JOIN public.deployments AS d ON m.deployment_id = d.id
    WHERE
      m.created_at >= _start AND m.created_at < _end
      AND (p_project_id IS NULL OR d.project_id = p_project_id)
    GROUP BY d.project_id, m.uploaded_by

    UNION ALL

    SELECT
      d.project_id,
      m.uploaded_by,
      0,
      coalesce(sum(ma.file_size_bytes), 0)::bigint,
      0
    FROM public.media AS m
    INNER JOIN public.deployments AS d ON m.deployment_id = d.id
    LEFT JOIN public.media_assets AS ma ON m.id = ma.media_id
    WHERE
      m.created_at < _end
      AND (m.deleted_at IS NULL OR m.deleted_at >= _end)
      AND (p_project_id IS NULL OR d.project_id = p_project_id)
    GROUP BY d.project_id, m.uploaded_by

    UNION ALL

    SELECT
      d.project_id,
      ar.created_by,
      0,
      0,
      sum(ar.gpu_seconds)
    FROM public.annotation_runs AS ar
    INNER JOIN public.deployments AS d ON ar.deployment_id = d.id
    WHERE
      ar.completed_at >= _start AND ar.completed_at < _end
      AND ar.gpu_seconds IS NOT NULL
      AND (p_project_id IS NULL OR d.project_id = p_project_id)
    GROUP BY d.project_id, ar.created_by
  ),

  totals AS (
    SELECT
      parts.pid,
      parts.uid,
      sum(parts.photos)::bigint AS photos,
      sum(parts.bytes)::bigint AS bytes,
      sum(parts.gpu) AS gpu
    FROM parts
    GROUP BY parts.pid, parts.uid
  )

  SELECT
    p.organisation_id,
    o.name,
    t.pid,
    p.name,
    t.uid,
    CASE WHEN u.id IS NOT NULL THEN concat_ws(' ', u.firstname, u.surname) END,
    t.photos,
    t.bytes,
    t.gpu
  FROM totals AS t
  INNER JOIN public.projects AS p ON t.pid = p.id
  INNER JOIN public.organisations AS o ON p.organisation_id = o.id
  LEFT JOIN public.users AS u ON t.uid = u.id
  WHERE t.photos > 0 OR t.bytes > 0 OR t.gpu > 0
  ORDER BY o.name, p.name, 6 NULLS LAST;
END;
$$;

-- Every project's rows, for a ww_admin; anyone else gets none.
CREATE OR REPLACE FUNCTION public.admin_project_usage(p_month date)
RETURNS TABLE (
  organisation_id uuid,
  organisation_name text,
  project_id uuid,
  project_name text,
  user_id uuid,
  user_name text,
  photos_uploaded bigint,
  bytes_held bigint,
  gpu_seconds double precision
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.has_system_role((SELECT auth.uid()), 'ww_admin') THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM public.project_usage_rows(p_month, NULL);
END;
$$;

-- One project's rows, for its project_admins (and ww_admins); 42501 for anyone else.
CREATE OR REPLACE FUNCTION public.project_usage(p_project_id uuid, p_month date)
RETURNS TABLE (
  organisation_id uuid,
  organisation_name text,
  project_id uuid,
  project_name text,
  user_id uuid,
  user_name text,
  photos_uploaded bigint,
  bytes_held bigint,
  gpu_seconds double precision
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_project_id IS NULL OR NOT public.has_project_role((SELECT auth.uid()), p_project_id, 'project_admin') THEN
    RAISE EXCEPTION 'project_usage: project admins only' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT * FROM public.project_usage_rows(p_month, p_project_id);
END;
$$;

-- BEFORE UPDATE on cost_months (triggers/30_triggers.sql): when and by whom the amount was last
-- typed. The service role has no auth.uid() and keeps the given updated_by.
CREATE OR REPLACE FUNCTION public.set_cost_month_updated()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := now();
  NEW.updated_by := coalesce(auth.uid(), NEW.updated_by);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.project_usage_rows(date, uuid) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_project_usage(date) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.admin_project_usage(date) TO authenticated;
REVOKE ALL ON FUNCTION public.project_usage(uuid, date) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.project_usage(uuid, date) TO authenticated;
