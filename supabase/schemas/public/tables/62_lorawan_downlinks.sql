-- Settings requests sent to WW500 cameras by LoRaWAN downlink (#403), one row per request:
-- written by request_lorawan_downlink() and the lorawan-downlink function as the service role,
-- answered by trg_lorawan_parsed_downlink_reply when lorawan-ingest stores the camera's reply,
-- and expired by expire_lorawan_downlinks() (functions/59_lorawan_downlinks.sql). No client
-- writes; the deployment's project reads it, as lorawan_messages. The bytes are in
-- documentation/resources/LORAWAN_INGEST.md, Downlinks.
CREATE TABLE lorawan_downlinks (
  id uuid PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  deployment_id uuid NOT NULL REFERENCES deployments (id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  kind text NOT NULL,
  op_index smallint NOT NULL,
  op_value integer,
  status text NOT NULL DEFAULT 'queued',
  error text,
  requested_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT (now()),
  sent_at timestamptz,
  answered_at timestamptz,
  reply_message_id uuid REFERENCES lorawan_messages (id) ON DELETE SET NULL,
  CONSTRAINT lorawan_downlinks_kind_check CHECK (kind IN ('op_get', 'op_set')),
  CONSTRAINT lorawan_downlinks_op_index_check CHECK (op_index BETWEEN 0 AND 127),
  CONSTRAINT lorawan_downlinks_op_value_check CHECK (op_value BETWEEN 0 AND 65535),
  -- A read carries no value; a set always does.
  CONSTRAINT lorawan_downlinks_value_for_set CHECK ((kind = 'op_set') = (op_value IS NOT null)),
  CONSTRAINT lorawan_downlinks_status_check CHECK (status IN ('queued', 'sent', 'answered', 'failed', 'expired'))
);

-- The camera takes one request at a time (payloads section 4), so at most one is in flight per
-- camera. The index also refuses the second of two requests that pass the check together.
CREATE UNIQUE INDEX lorawan_downlinks_one_in_flight_per_device ON lorawan_downlinks (device_id)
WHERE status IN ('queued', 'sent');
CREATE INDEX lorawan_downlinks_device_requested_idx ON lorawan_downlinks (device_id, requested_at DESC);
CREATE INDEX lorawan_downlinks_deployment_id_idx ON lorawan_downlinks (deployment_id);

COMMENT ON TABLE lorawan_downlinks IS 'Settings requests to WW500 cameras by LoRaWAN downlink, one row per request (#403). Written by request_lorawan_downlink and the lorawan-downlink function as the service role, answered by trg_lorawan_parsed_downlink_reply; read by the deployment''s project.';
COMMENT ON COLUMN lorawan_downlinks.deployment_id IS 'The camera''s open deployment when the request was made.';
COMMENT ON COLUMN lorawan_downlinks.kind IS 'op_get reads a setting, op_set sets it: the words of lorawan_parsed_messages.kind for the reply.';
COMMENT ON COLUMN lorawan_downlinks.op_index IS 'The setting (op) number, 0 to 127.';
COMMENT ON COLUMN lorawan_downlinks.op_value IS 'The value to set, 0 to 65535; NULL for a read. The value read is the reply''s lorawan_parsed_messages.op_value.';
COMMENT ON COLUMN lorawan_downlinks.status IS 'queued (not yet at TTN), sent (in TTN''s downlink queue), answered (the camera replied), failed (never sent), expired (no reply within 2 ping periods).';
COMMENT ON COLUMN lorawan_downlinks.error IS 'Why it failed, or the error the camera answered with. NULL otherwise.';
COMMENT ON COLUMN lorawan_downlinks.requested_by IS 'Who asked.';
COMMENT ON COLUMN lorawan_downlinks.sent_at IS 'When TTN accepted the downlink.';
COMMENT ON COLUMN lorawan_downlinks.answered_at IS 'When the camera''s reply was received.';
COMMENT ON COLUMN lorawan_downlinks.reply_message_id IS 'The camera''s reply; its lorawan_parsed_messages row holds the value or the error code.';

ALTER TABLE lorawan_downlinks ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON TABLE lorawan_downlinks TO authenticated;
GRANT ALL PRIVILEGES ON TABLE lorawan_downlinks TO service_role;
