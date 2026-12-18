-- A correction to a deployment's location, by any member of its project, from the website or
-- the app, offline included (#416, ww-mobile-app#588). A correction is for the whole
-- deployment, never a move: a camera that moved is a new deployment. location_data keeps the
-- app's first fix and is left alone.
--
-- Who: project_member on the deployment's project (has_project_role, so project_admin and
-- ww_admin pass), whether or not they started it, and whether it has ended. The UPDATE
-- policies let only the creator or a project_admin write a deployment, so this runs as its
-- owner and checks the caller itself.
--
-- The later correction wins: it writes only when p_changed_at is newer than the stored
-- location_changed_at, or there is none. p_changed_at is when the caller made the edit, which
-- for an offline phone is before the push; a time ahead of the server's clock counts as now,
-- so a phone with a fast clock cannot hold the location against every later correction. It
-- writes the seven location columns, location_changed_by, location_changed_at and updated_at,
-- nothing else. The website passes the zone of the new point; a NULL zone is refilled by the
-- website's fill_missing_timezones, as for a deployment the app created (ww-website#309).
-- push_changes passes the app's corrections here, keeping the stored value of a column the
-- push left out.
--
-- Returns the location as stored afterwards, so a caller whose correction lost sees the one
-- that won: {deployment_id, location_name, location_description, latitude, longitude,
-- altitude, accuracy, timezone, location_changed_by, location_changed_at, applied}.
--
-- Error contract (clients map on SQLSTATE):
--   22004  p_deployment_id is null
--   42501  not authenticated, or not project_member on the deployment's project
--   P0002  the deployment does not exist, or it or its project is soft-deleted
--   23502, 23514  the row's own rules: a null location_name, a latitude or longitude out of range
--
-- plpgsql: functions load before the tables they read.
CREATE OR REPLACE FUNCTION public.set_deployment_location(
  p_deployment_id uuid,
  p_location_name text,
  p_location_description text,
  p_latitude double precision,
  p_longitude double precision,
  p_altitude double precision,
  p_accuracy double precision,
  p_timezone text,
  p_changed_at timestamptz DEFAULT pg_catalog.now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_changed_at timestamptz := LEAST(COALESCE(p_changed_at, pg_catalog.now()), pg_catalog.now());
  v_project_id uuid;
  v_deleted_at timestamptz;
  v_project_deleted_at timestamptz;
  v_stored_changed_at timestamptz;
  v_applied boolean := false;
  v_result jsonb;
BEGIN
  IF p_deployment_id IS NULL THEN
    RAISE EXCEPTION 'Parameter p_deployment_id cannot be null' USING ERRCODE = '22004';
  END IF;

  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  -- Locked, so of two corrections at once the later p_changed_at still wins.
  SELECT d.project_id, d.deleted_at, d.location_changed_at
  INTO v_project_id, v_deleted_at, v_stored_changed_at
  FROM public.deployments AS d
  WHERE d.id = p_deployment_id
  FOR UPDATE;

  IF FOUND THEN
    SELECT p.deleted_at INTO v_project_deleted_at
    FROM public.projects AS p
    WHERE p.id = v_project_id;
  END IF;

  -- has_project_role does not look at projects.deleted_at, so the project is checked here:
  -- a deployment of a soft-deleted project is gone with it.
  IF v_project_id IS NULL OR v_deleted_at IS NOT NULL OR v_project_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Deployment not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT public.has_project_role(v_uid, v_project_id, 'project_member') THEN
    RAISE EXCEPTION 'Permission denied: correcting a deployment''s location needs project_member on its project'
      USING ERRCODE = '42501';
  END IF;

  IF v_stored_changed_at IS NULL OR v_changed_at > v_stored_changed_at THEN
    UPDATE public.deployments AS d
    SET location_name = p_location_name,
        location_description = p_location_description,
        latitude = p_latitude,
        longitude = p_longitude,
        altitude = p_altitude,
        accuracy = p_accuracy,
        timezone = p_timezone,
        location_changed_by = v_uid,
        location_changed_at = v_changed_at,
        updated_at = pg_catalog.now()
    WHERE d.id = p_deployment_id;
    v_applied := true;
  END IF;

  SELECT pg_catalog.jsonb_build_object(
    'deployment_id', d.id,
    'location_name', d.location_name,
    'location_description', d.location_description,
    'latitude', d.latitude,
    'longitude', d.longitude,
    'altitude', d.altitude,
    'accuracy', d.accuracy,
    'timezone', d.timezone,
    'location_changed_by', d.location_changed_by,
    'location_changed_at', d.location_changed_at,
    'applied', v_applied
  )
  INTO v_result
  FROM public.deployments AS d
  WHERE d.id = p_deployment_id;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.set_deployment_location(
  uuid, text, text, double precision, double precision, double precision, double precision, text, timestamptz
) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.set_deployment_location(
  uuid, text, text, double precision, double precision, double precision, double precision, text, timestamptz
) TO authenticated;

COMMENT ON FUNCTION public.set_deployment_location(
  uuid, text, text, double precision, double precision, double precision, double precision, text, timestamptz
) IS 'Any project member corrects a deployment''s location; the later p_changed_at wins (#416). Returns the location as stored.';
