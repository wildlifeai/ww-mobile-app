CREATE TABLE devices (
  id uuid PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  created_at timestamptz DEFAULT (now()),
  updated_at timestamptz DEFAULT (now()),
  deleted_at timestamptz,
  modified_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  bluetooth_id text NOT NULL UNIQUE,
  name text NOT NULL,
  device_eui text,
  merged_into uuid REFERENCES devices (id)
);

-- Indexes
CREATE UNIQUE INDEX devices_bluetooth_id_unique_idx ON devices (bluetooth_id);
CREATE INDEX idx_devices_deleted_at ON devices (deleted_at);
-- One live camera per DevEUI, in any case, so lorawan-ingest's case-insensitive lookup finds one
-- camera (#410). A soft-deleted camera's DevEUI may go to its replacement.
CREATE UNIQUE INDEX devices_device_eui_live_unique_idx
  ON devices (upper(device_eui))
  WHERE deleted_at IS NULL AND device_eui IS NOT NULL;

COMMENT ON TABLE devices IS 'Physical camera trap hardware tracking. Each firmware component is tracked independently.';
COMMENT ON COLUMN devices.device_eui IS 'LoRaWAN Device EUI';
COMMENT ON COLUMN devices.modified_by IS 'User who last modified this record';
COMMENT ON COLUMN devices.deleted_at IS 'Soft delete timestamp - NULL means active';
COMMENT ON COLUMN devices.merged_into IS 'On a soft-deleted duplicate of a camera, the camera''s kept row: a deployment written to this row goes to that one (trg_deployments_redirect_merged_device, #478). Set by migrations only; a client change is refused (trg_devices_lock_columns).';
ALTER TABLE devices ENABLE ROW LEVEL SECURITY;

-- Ensure authenticated users can select (RLS will still apply)
GRANT SELECT ON public.devices TO authenticated;
