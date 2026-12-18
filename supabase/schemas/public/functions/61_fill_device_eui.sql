-- A camera's first DevEUI, from the app (#420). A camera registered before the app recorded
-- DevEUIs has none, so lorawan-ingest cannot find it; the app reads the DevEUI from the camera
-- when the record has none (ww-mobile-app#620) and push_changes passes it here.
--
-- Filled once: the camera must be live with no DevEUI, and the value 16 hex digits, not all
-- zeros, not the firmware's default 0080E10101010101, and on no other live camera in any case
-- (devices_device_eui_live_unique_idx, #410). A DevEUI the camera already has stays a
-- ww_admin's (trg_devices_lock_columns). The trust is the insert's: any signed-in user but the
-- demo account may register a camera with a DevEUI, so any may fill a live camera's empty one.
--
-- SECURITY DEFINER, because the devices UPDATE policy and trg_devices_lock_columns keep the
-- DevEUI to a ww_admin; it writes device_eui and modified_by only. Returns whether it filled
-- the DevEUI, and never raises for a value it will not take, so a phone's push goes on.
CREATE OR REPLACE FUNCTION public.fill_device_eui(p_device_id uuid, p_device_eui text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF
    (SELECT auth.uid()) IS NULL
    OR public.caller_is_demo()
    OR p_device_id IS NULL
    OR p_device_eui IS NULL
    OR p_device_eui !~ '^[0-9A-Fa-f]{16}$'
    OR p_device_eui = '0000000000000000'
    OR pg_catalog.upper(p_device_eui) = '0080E10101010101'
  THEN
    RETURN false;
  END IF;

  UPDATE public.devices AS d
  SET
    device_eui = p_device_eui,
    modified_by = (SELECT auth.uid())
  WHERE
    d.id = p_device_id
    AND d.deleted_at IS NULL
    AND d.device_eui IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.devices AS o
      WHERE
        pg_catalog.upper(o.device_eui) = pg_catalog.upper(p_device_eui)
        AND o.deleted_at IS NULL
    );
  RETURN FOUND;
EXCEPTION
  -- Another push gave a camera this DevEUI between the check and the write.
  WHEN unique_violation THEN
    RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.fill_device_eui(uuid, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.fill_device_eui(uuid, text) TO authenticated;
