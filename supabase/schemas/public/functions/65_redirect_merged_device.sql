-- An iPhone that still holds its copy of a camera row merged by #474 (or by a later merge) can
-- write a deployment onto that soft-deleted row. Nothing refuses it: a deployment's device
-- need not be live, deployments_one_open_per_device is per row, and camera_open_deployment
-- skips deleted rows, so the deployment would get no LoRaWAN messages and the camera could
-- hold two open deployments. ww-mobile-app#685 fixes updated installs; this covers the rest.
--
-- When NEW.device_id names a soft-deleted row with merged_into set, the deployment goes to
-- merged_into, the camera's kept row, with that row's device_eui. If the kept row already has
-- an open deployment, deployments_one_open_per_device refuses the write at commit with 23P01,
-- which the app shows as a refused change. A deployment already on a merged row before this
-- trigger existed is not moved: nothing rewrites its device_id (#480 moves those).
--
-- SECURITY DEFINER because a client cannot see soft-deleted devices under RLS (#160), and the
-- lookup must. A trigger function cannot be called directly, so it shows a client nothing.
CREATE OR REPLACE FUNCTION public.redirect_merged_device()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _kept uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.device_id IS NOT DISTINCT FROM OLD.device_id THEN
    RETURN NEW;
  END IF;

  SELECT d.merged_into INTO _kept
  FROM public.devices AS d
  WHERE d.id = NEW.device_id AND d.deleted_at IS NOT NULL AND d.merged_into IS NOT NULL;

  IF _kept IS NOT NULL THEN
    NEW.device_id := _kept;
    NEW.device_eui := (SELECT d.device_eui FROM public.devices AS d WHERE d.id = _kept);
  END IF;
  RETURN NEW;
END;
$$;
