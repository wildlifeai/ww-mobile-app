-- Parsed LoRaWAN message data (extracted from raw_payload)
CREATE TABLE lorawan_parsed_messages (
  -- Columns stay in the order the migrations created them; add new ones at the end (#220, MIGRATIONS.md).
  id uuid PRIMARY KEY DEFAULT (gen_random_uuid()),
  lorawan_message_id uuid NOT NULL REFERENCES lorawan_messages (id) ON DELETE CASCADE,
  device_id uuid REFERENCES devices (id),
  battery_level integer,
  model_output text,

  -- The WW500's tag-value message (#358, ww-hardware#81), alphabetical as migra adds them.
  ai_failures smallint,
  battery_mv integer,
  battery_raw smallint,
  hours_since_reset integer,
  kind text NOT NULL DEFAULT 'legacy' CHECK (kind IN ('legacy', 'report', 'op_get', 'op_set')),
  last_reset_reason smallint,
  nn_detections integer,
  nn_positive_count integer,
  nn_total_count integer,
  op_error smallint,
  op_index smallint,
  op_value integer,
  reset_count smallint,
  sd_free_pct smallint CHECK (sd_free_pct IS null OR (sd_free_pct >= 0 AND sd_free_pct <= 100)),
  self_test_bits integer,
  temperature_c smallint,

  -- The rise in nn_total_count, beside nn_detections (#415).
  nn_analyses integer
);

-- Index for quick lookup by original message
CREATE INDEX lorawan_parsed_messages_message_id_idx ON lorawan_parsed_messages (lorawan_message_id);
CREATE INDEX lorawan_parsed_messages_device_id_idx ON lorawan_parsed_messages (device_id);

COMMENT ON TABLE lorawan_parsed_messages IS 'Values decoded from each WW500 uplink by lorawan-ingest (supabase/functions/lorawan-ingest/parse.ts), one row per raw message that carried any.';
COMMENT ON COLUMN lorawan_parsed_messages.lorawan_message_id IS 'Reference to original raw LoRaWAN message';
COMMENT ON COLUMN lorawan_parsed_messages.device_id IS 'Device that sent this message';
COMMENT ON COLUMN lorawan_parsed_messages.battery_level IS 'Battery as a percentage of the camera''s 0-254 (old firmware) or 0-255 (new) scale, not of charge. ww-website reads it beside battery_mv (its Realtime page and public API).';
COMMENT ON COLUMN lorawan_parsed_messages.model_output IS 'One-line summary of the message for people reading it; the typed columns are the values.';
COMMENT ON COLUMN lorawan_parsed_messages.ai_failures IS 'Times the AI processor did not respond since the battery was connected, stops at 255 (health chunk 0x55).';
COMMENT ON COLUMN lorawan_parsed_messages.battery_mv IS 'Battery voltage in mV, 3000 + battery_raw * 3400 / 255 (WW500 C01 and C02); new firmware only, the old 0-254 level has no documented scale.';
COMMENT ON COLUMN lorawan_parsed_messages.battery_raw IS 'Battery byte as sent (tag 0x13): 0-255 on new firmware, 0-254 on old.';
COMMENT ON COLUMN lorawan_parsed_messages.hours_since_reset IS 'Hours since the camera last restarted, stops at 65535 (health chunk 0x55).';
COMMENT ON COLUMN lorawan_parsed_messages.kind IS 'legacy (0x50 ping report of older firmware, and every row parsed before #358), report (tag-value counts and health), op_get or op_set (reply to a settings downlink, tags 0x56 and 0x57).';
COMMENT ON COLUMN lorawan_parsed_messages.last_reset_reason IS 'Why the camera last restarted, codes in WW500_LoRaWAN_payloads.md section 2 (0 battery or brown-out, 7 reset switch, 8 BLE reset, 9 firmware update, 2-6 and 10 faults).';
COMMENT ON COLUMN lorawan_parsed_messages.nn_detections IS 'Rise in nn_positive_count since the deployment''s previous message with a count, set on insert by trg_lorawan_parsed_nn_detections. A drop is the counter restarting from 0, so the new count. NULL for a deployment''s first count, or a message with no deployment.';
COMMENT ON COLUMN lorawan_parsed_messages.nn_analyses IS 'Rise in nn_total_count since the deployment''s previous message with one, the photos the AI model checked, set on insert by trg_lorawan_parsed_nn_detections (#415). A drop is the counter restarting from 0, so the new count. NULL for a deployment''s first count, or a message with no deployment.';
COMMENT ON COLUMN lorawan_parsed_messages.nn_positive_count IS 'Positive NN analyses, the AI processor''s running total (tag 0x51). Can drop when the counters reset.';
COMMENT ON COLUMN lorawan_parsed_messages.nn_total_count IS 'NN analyses, the AI processor''s running total (tag 0x53, or bytes 3-4 of a 0x50 report).';
COMMENT ON COLUMN lorawan_parsed_messages.op_error IS 'Settings reply error: 1 the AI processor rejected the index or value, 2 it did not answer. NULL on success.';
COMMENT ON COLUMN lorawan_parsed_messages.op_index IS 'Operational parameter (op) number a settings reply is about.';
COMMENT ON COLUMN lorawan_parsed_messages.op_value IS 'Value read (op_get) or set (op_set); NULL on an error.';
COMMENT ON COLUMN lorawan_parsed_messages.reset_count IS 'Restarts since the battery was connected, stops at 255 (health chunk 0x55).';
COMMENT ON COLUMN lorawan_parsed_messages.sd_free_pct IS 'SD card free space, percent (tag 0x54); NULL when the camera reports it unknown (255).';
COMMENT ON COLUMN lorawan_parsed_messages.self_test_bits IS 'Self-test bits, 0 = all well; meanings in WW500_LoRaWAN_payloads.md section 2 (health chunk 0x55).';
COMMENT ON COLUMN lorawan_parsed_messages.temperature_c IS 'BLE processor chip temperature, degrees C (tag 0x12).';

ALTER TABLE lorawan_parsed_messages ENABLE ROW LEVEL SECURITY;
