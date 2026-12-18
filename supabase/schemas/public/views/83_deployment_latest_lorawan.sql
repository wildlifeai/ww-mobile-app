-- deployment_latest_lorawan: per deployment, its newest LoRaWAN message of any kind
-- (received_at), and the latest value of each part of the WW500 message, whichever frame
-- brought it, with the time it arrived (#358): battery and SD free (part 1 of the tag-value
-- message, or a 0x50 heartbeat), the NN counts, and temperature with health (part 2, or a
-- settings reply after an error). The new firmware can send the parts in separate frames, so
-- the newest message alone may hold only half. For the website's Realtime page (#333,
-- ww-website#427). One row per deployment. security_invoker, so
-- lorawan_messages_select_policy decides which: the deployment's project and ww_admin (#323).
-- Each part reads lorawan_messages_deployment_received_idx newest first, skipping a message
-- with no received_at, which DESC would put first. health_state and health_reasons are
-- camera_health_state's (#381), the rules in DATABASE_REFERENCE.md, Camera health; with
-- lorawan_ping_minutes a client has everything for a camera's state in one read. Silence is
-- not in it: it depends on the time, so the clients and notify_silent_cameras work it out.
-- rssi, snr and gateway_count are the newest message's that has them (#414), with its time.
CREATE OR REPLACE VIEW public.deployment_latest_lorawan
WITH (security_invoker = true) AS
SELECT
  latest.deployment_id,
  latest.received_at,
  battery.battery_level,
  battery.battery_mv,
  battery.battery_raw,
  battery.sd_free_pct,
  battery.received_at AS battery_received_at,
  counts.nn_total_count,
  counts.nn_positive_count,
  counts.received_at AS counts_received_at,
  health.temperature_c,
  health.self_test_bits,
  health.last_reset_reason,
  health.reset_count,
  health.hours_since_reset,
  health.ai_failures,
  health.received_at AS health_received_at,
  hs.state AS health_state,
  hs.reasons AS health_reasons,
  d.lorawan_ping_minutes,
  signal.rssi,
  signal.snr,
  signal.gateway_count,
  signal.received_at AS signal_received_at
FROM (
  SELECT DISTINCT ON (m.deployment_id)
    m.deployment_id,
    m.received_at
  FROM public.lorawan_messages AS m
  WHERE
    m.deployment_id IS NOT null
    AND m.received_at IS NOT null
  ORDER BY m.deployment_id ASC, m.received_at DESC
) AS latest
LEFT JOIN public.deployments AS d ON latest.deployment_id = d.id
LEFT JOIN LATERAL (
  SELECT
    m.received_at,
    p.battery_level,
    p.battery_mv,
    p.battery_raw,
    p.sd_free_pct
  FROM public.lorawan_messages AS m
  INNER JOIN public.lorawan_parsed_messages AS p ON m.id = p.lorawan_message_id
  WHERE
    m.deployment_id = latest.deployment_id
    AND m.received_at IS NOT null
    AND p.battery_level IS NOT null
  ORDER BY m.received_at DESC
  LIMIT 1
) AS battery ON true
LEFT JOIN LATERAL (
  SELECT
    m.received_at,
    p.nn_total_count,
    p.nn_positive_count
  FROM public.lorawan_messages AS m
  INNER JOIN public.lorawan_parsed_messages AS p ON m.id = p.lorawan_message_id
  WHERE
    m.deployment_id = latest.deployment_id
    AND m.received_at IS NOT null
    AND p.nn_total_count IS NOT null
  ORDER BY m.received_at DESC
  LIMIT 1
) AS counts ON true
LEFT JOIN LATERAL (
  SELECT
    m.received_at,
    p.temperature_c,
    p.self_test_bits,
    p.last_reset_reason,
    p.reset_count,
    p.hours_since_reset,
    p.ai_failures
  FROM public.lorawan_messages AS m
  INNER JOIN public.lorawan_parsed_messages AS p ON m.id = p.lorawan_message_id
  WHERE
    m.deployment_id = latest.deployment_id
    AND m.received_at IS NOT null
    AND p.self_test_bits IS NOT null
  ORDER BY m.received_at DESC
  LIMIT 1
) AS health ON true
LEFT JOIN LATERAL (
  SELECT
    m.received_at,
    m.rssi,
    m.snr,
    m.gateway_count
  FROM public.lorawan_messages AS m
  WHERE
    m.deployment_id = latest.deployment_id
    AND m.received_at IS NOT null
    AND m.gateway_count IS NOT null
  ORDER BY m.received_at DESC
  LIMIT 1
) AS signal ON true
LEFT JOIN LATERAL public.camera_health_state(latest.deployment_id, 'infinity') AS hs ON true;

GRANT SELECT ON public.deployment_latest_lorawan TO authenticated;
