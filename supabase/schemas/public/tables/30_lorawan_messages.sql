-- LoRaWAN messages received from camera devices
CREATE TABLE lorawan_messages (
  id uuid PRIMARY KEY DEFAULT (gen_random_uuid()),
  device_eui text NOT NULL,
  device_id uuid REFERENCES devices (id),
  deployment_id uuid REFERENCES deployments (id),
  raw_payload jsonb NOT NULL,
  received_at timestamptz DEFAULT (now()),
  processed_at timestamptz,
  -- The organisation of the token that delivered the message, NULL for the shared token (#406).
  -- No foreign key: the id must keep stopping the message from linking elsewhere even after its
  -- organisation is gone, and NULL means the shared token.
  token_organisation_id uuid,
  -- The signal (#414), set from raw_payload's gateway list on insert by set_lorawan_signal.
  gateway_count integer,
  rssi integer,
  snr double precision
);

-- Indexes for common queries
CREATE INDEX lorawan_messages_device_eui_idx ON lorawan_messages (device_eui);
CREATE INDEX lorawan_messages_device_id_idx ON lorawan_messages (device_id);
-- A deployment's messages newest first, for deployment_latest_lorawan (#333); it also serves
-- lookups by deployment_id alone, which had their own index until then.
CREATE INDEX lorawan_messages_deployment_received_idx ON lorawan_messages (deployment_id, received_at DESC);
CREATE INDEX lorawan_messages_received_at_idx ON lorawan_messages (received_at DESC);
CREATE INDEX lorawan_messages_unprocessed_idx ON lorawan_messages (processed_at) WHERE processed_at IS NULL;

COMMENT ON TABLE lorawan_messages IS 'Stores raw data received from cameras via LoRaWAN for debugging and processing.';
COMMENT ON COLUMN lorawan_messages.device_eui IS 'LoRaWAN Device EUI (registration ID from LoRaWAN network)';
COMMENT ON COLUMN lorawan_messages.device_id IS 'Reference to devices table (matched from device_eui)';
COMMENT ON COLUMN lorawan_messages.deployment_id IS 'Reference to deployment (if device is currently deployed)';
COMMENT ON COLUMN lorawan_messages.raw_payload IS 'Raw LoRaWAN message payload (JSON)';
COMMENT ON COLUMN lorawan_messages.received_at IS 'Timestamp when message was received by backend';
-- A camera's unlinked messages, for link_early_lorawan_messages (#406): by the EUI as any case.
CREATE INDEX lorawan_messages_unlinked_eui_idx ON lorawan_messages (lower(device_eui), received_at)
WHERE deployment_id IS NULL;

COMMENT ON COLUMN lorawan_messages.token_organisation_id IS 'The organisation of the lorawan-ingest token that delivered the message; NULL for the shared LORAWAN_INGEST_TOKEN, and for every message stored before #406, all of which came through it. A message is linked later only to a deployment that token could reach (#406).';
COMMENT ON COLUMN lorawan_messages.processed_at IS 'Timestamp when message was parsed (NULL = unprocessed)';
COMMENT ON COLUMN lorawan_messages.gateway_count IS 'How many gateways heard the message, from the gateways the network server lists (lorawan_rx_signal, #414); NULL without them.';
COMMENT ON COLUMN lorawan_messages.rssi IS 'RSSI in dBm at the gateway with the highest SNR (lorawan_rx_signal, #414); NULL without a gateway list.';
COMMENT ON COLUMN lorawan_messages.snr IS 'SNR in dB at the gateway with the highest SNR (lorawan_rx_signal, #414); NULL without a gateway list.';

ALTER TABLE lorawan_messages ENABLE ROW LEVEL SECURITY;
