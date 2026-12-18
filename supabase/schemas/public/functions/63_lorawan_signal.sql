-- A LoRaWAN message's signal, from The Things Network's uplink_message.rx_metadata or
-- ChirpStack v4's rxInfo, the two envelopes lorawan-ingest reads: one entry per gateway that
-- heard it, each with its RSSI (dBm) and SNR (dB) (#414). The message keeps
-- the gateway with the highest SNR, the best reception, then the highest RSSI; a gateway that
-- reports no SNR comes after those that do. gateway_count is how many gateways heard it. All
-- three are NULL when the body has neither list, or an empty one. The website's Realtime page
-- shows them (ww-website#578), and the trap.nz record (#373) takes its rssi and snr from the
-- columns, so this is the one rule that picks the gateway.
--
-- An RSSI that is not a whole number is rounded; a value that is not a JSON number is skipped.
CREATE OR REPLACE FUNCTION public.lorawan_rx_signal(
  p_raw_payload jsonb,
  OUT rssi integer,
  OUT snr double precision,
  OUT gateway_count integer
)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  WITH gateways AS (
    SELECT g.value AS gateway
    FROM pg_catalog.jsonb_array_elements(
      CASE
        WHEN pg_catalog.jsonb_typeof(p_raw_payload -> 'uplink_message' -> 'rx_metadata') = 'array'
          THEN p_raw_payload -> 'uplink_message' -> 'rx_metadata'
        WHEN pg_catalog.jsonb_typeof(p_raw_payload -> 'rxInfo') = 'array'
          THEN p_raw_payload -> 'rxInfo'
        ELSE '[]'::jsonb
      END
    ) AS g
  ),
  readings AS (
    SELECT
      CASE WHEN pg_catalog.jsonb_typeof(gw.gateway -> 'rssi') = 'number'
        THEN pg_catalog.round((gw.gateway ->> 'rssi')::numeric)::integer END AS rssi,
      CASE WHEN pg_catalog.jsonb_typeof(gw.gateway -> 'snr') = 'number'
        THEN (gw.gateway ->> 'snr')::double precision END AS snr
    FROM gateways AS gw
  )
  SELECT
    best.rssi,
    best.snr,
    NULLIF((SELECT pg_catalog.count(*) FROM gateways)::integer, 0)
  FROM (SELECT 1) AS one
  LEFT JOIN LATERAL (
    SELECT r.rssi, r.snr
    FROM readings AS r
    ORDER BY r.snr DESC NULLS LAST, r.rssi DESC NULLS LAST
    LIMIT 1
  ) AS best ON true;
$$;

COMMENT ON FUNCTION public.lorawan_rx_signal(jsonb) IS 'A LoRaWAN message''s RSSI and SNR at the gateway with the highest SNR, and how many gateways heard it, from The Things Network''s rx_metadata or ChirpStack''s rxInfo (#414). NULLs without either.';

-- BEFORE INSERT on lorawan_messages (triggers/30_triggers.sql): every stored message gets its
-- signal from its own body, whoever inserts it (lorawan-ingest as the service role). It reads
-- nothing else, so it runs as the inserter.
CREATE OR REPLACE FUNCTION public.set_lorawan_signal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  SELECT s.rssi, s.snr, s.gateway_count
  INTO NEW.rssi, NEW.snr, NEW.gateway_count
  FROM public.lorawan_rx_signal(NEW.raw_payload) AS s;
  RETURN NEW;
END;
$$;
