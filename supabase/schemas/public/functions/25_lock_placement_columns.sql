-- Columns that place a row in a deployment, a project or an organisation, locked
-- against client updates (#260, #267). The triggers are in triggers/30_triggers.sql.
--
-- A policy cannot do this. It sees one row at a time, never the old and the new
-- together, and permissive UPDATE policies combine with OR: a project_admin of the
-- source passed the admin policy's USING on the old row and the creator policy's
-- WITH CHECK on a new row whose setup_by they had set to themselves, which moved
-- the deployment into any project they could read.
--
-- Only the client roles are refused. The service role, postgres, and SECURITY
-- DEFINER functions owned by postgres run as those roles and pass, so a move goes
-- through a function that checks the caller itself. SECURITY INVOKER on purpose:
-- as DEFINER, current_user would always be the owner.

-- deployments.project_id and setup_by: refused for any client role. So are
-- location_changed_by and location_changed_at, which say who corrected the location last:
-- set_deployment_location sets them (#416), and a creator's own UPDATE must not name someone else.
CREATE OR REPLACE FUNCTION public.lock_deployment_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND (NEW.project_id IS DISTINCT FROM OLD.project_id
          OR NEW.setup_by IS DISTINCT FROM OLD.setup_by) THEN
    RAISE EXCEPTION 'Permission denied: a deployment''s project_id and setup_by cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  IF current_user IN ('authenticated', 'anon')
     AND (NEW.location_changed_by IS DISTINCT FROM OLD.location_changed_by
          OR NEW.location_changed_at IS DISTINCT FROM OLD.location_changed_at) THEN
    RAISE EXCEPTION 'Permission denied: a deployment''s location_changed_by and location_changed_at are set by set_deployment_location'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- media.deployment_id and uploaded_by: refused for any client role (#267). The
-- uploader policy checked only uploaded_by, so an uploader could move their media
-- into any deployment they could read, and a project_admin could too by also
-- setting uploaded_by to themselves.
CREATE OR REPLACE FUNCTION public.lock_media_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND (NEW.deployment_id IS DISTINCT FROM OLD.deployment_id
          OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by) THEN
    RAISE EXCEPTION 'Permission denied: a media record''s deployment_id and uploaded_by cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- deployments.device_id is not locked: any project member may deploy any camera, whatever
-- its organisation (#320, which replaced #304's same-organisation rule). A camera has at
-- most one open deployment (deployments_one_open_per_device, tables/28_deployments.sql).

-- devices.bluetooth_id and device_eui: refused for any client role except a
-- ww_admin (#327). The deploying project's admins may rename a camera, nothing more: a
-- camera's EUI decides which deployment receives its LoRaWAN messages (#323), and its
-- Bluetooth id is how every phone finds it. A camera's first EUI comes through
-- fill_device_eui (functions/61_fill_device_eui.sql, #420), which this trigger does not see.
CREATE OR REPLACE FUNCTION public.lock_device_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND (NEW.bluetooth_id IS DISTINCT FROM OLD.bluetooth_id
          OR NEW.device_eui IS DISTINCT FROM OLD.device_eui
          OR NEW.merged_into IS DISTINCT FROM OLD.merged_into) THEN
    -- Nested, so has_system_role runs only for a real change by a client.
    IF NOT public.has_system_role((SELECT auth.uid()), 'ww_admin') THEN
      RAISE EXCEPTION 'Permission denied: only a ww_admin can change a device''s bluetooth_id, device_eui or merged_into'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- projects.organisation_id: refused for any client role except a ww_admin.
CREATE OR REPLACE FUNCTION public.lock_project_organisation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND NEW.organisation_id IS DISTINCT FROM OLD.organisation_id THEN
    -- Nested, so has_system_role runs only for a real change by a client.
    IF NOT public.has_system_role((SELECT auth.uid()), 'ww_admin') THEN
      RAISE EXCEPTION 'Permission denied: only a ww_admin can change a project''s organisation_id'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
