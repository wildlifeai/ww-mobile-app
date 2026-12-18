-- Camera alerts (#359). camera_silent comes from a pg_cron job, camera_fault from each parsed
-- LoRaWAN message. The states are the ones ww-website#427 writes down for the website and the
-- app: Silent after 3 ping periods with no uplink; Fault and Warning from the latest health.
-- Both go to the users with an active rule for the event in the deployment's project, on the
-- rule's web and email channels: web rows show in the feed, email rows wait for the website to
-- email them (#433).

-- Who hears about p_event_type in p_project_id, and on which channels: an active rule with web
-- or email among its channels, from a user who can still read the project, with the rule's
-- channels among those two (#433). push is the app's to deliver and makes no row. Internal: no
-- client may call it. plpgsql, not sql: the schema files create functions before tables, and an
-- sql body is checked at once.
CREATE OR REPLACE FUNCTION public.camera_alert_deliveries(p_project_id uuid, p_event_type text)
RETURNS TABLE (user_id uuid, channels text [])
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN QUERY
  SELECT
    r.user_id,
    ARRAY(
      SELECT DISTINCT c.channel
      FROM unnest(r.channels) AS c (channel)
      WHERE c.channel IN ('web', 'email')
      ORDER BY c.channel DESC
    )
  FROM public.notification_rules AS r
  WHERE
    r.project_id = p_project_id
    AND r.event_type = p_event_type
    AND r.is_active
    AND r.channels && ARRAY['web', 'email']::text []
    AND public.has_project_role(r.user_id, p_project_id, 'project_viewer');
END;
$$;

-- A deployment's camera health from its LoRaWAN rows received up to p_until (#381): the one
-- implementation of the rules in DATABASE_REFERENCE.md, Camera health, which the website and
-- the app read through deployment_latest_lorawan and the camera_fault alert reads here.
-- state is 'fault', 'warning', 'ok', or NULL when the deployment has sent no health chunk;
-- reasons are codes, worst first (self_test_bit_<n>, sd_low, unexpected_restart_<reason>,
-- ai_failures_rose), empty when 'ok' and NULL with no state. SD free comes from the newest
-- part 1, so an unknown SD (255) there is no warning even after a low reading. SECURITY
-- INVOKER: a caller sees only the rows RLS lets them read, so another project's deployment is
-- NULL, while the alert trigger, a definer function, sees every row.
CREATE OR REPLACE FUNCTION public.camera_health_state(p_deployment_id uuid, p_until timestamptz)
RETURNS TABLE (state text, reasons text [])
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  _h record;
  _p record;
  _has_previous boolean;
  _sd smallint;
  _faults text[] := ARRAY[]::text[];
  _warnings text[] := ARRAY[]::text[];
  _bit integer;
BEGIN
  SELECT p.self_test_bits, p.last_reset_reason, p.reset_count, p.ai_failures, m.received_at
  INTO _h
  FROM public.lorawan_messages AS m
  INNER JOIN public.lorawan_parsed_messages AS p ON m.id = p.lorawan_message_id
  WHERE m.deployment_id = p_deployment_id AND m.received_at <= p_until AND p.self_test_bits IS NOT NULL
  ORDER BY m.received_at DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::text, NULL::text[];
    RETURN;
  END IF;

  -- The health chunk before it. None for a deployment's first: then only the bits and SD count.
  SELECT p.reset_count, p.ai_failures
  INTO _p
  FROM public.lorawan_messages AS m
  INNER JOIN public.lorawan_parsed_messages AS p ON m.id = p.lorawan_message_id
  WHERE m.deployment_id = p_deployment_id AND m.received_at < _h.received_at AND p.self_test_bits IS NOT NULL
  ORDER BY m.received_at DESC
  LIMIT 1;
  _has_previous := FOUND;

  FOR _bit IN 0..15 LOOP
    CONTINUE WHEN (_h.self_test_bits >> _bit) & 1 = 0;
    IF _bit IN (1, 8, 9, 11) THEN
      _faults := _faults || ('self_test_bit_' || _bit);
    ELSE
      _warnings := _warnings || ('self_test_bit_' || _bit);
    END IF;
  END LOOP;

  -- A lower count than before means the battery was reconnected, which is no rise. Reason 10
  -- (other software reset) is no warning: a Bluetooth firmware update reports it, because the
  -- update's own marker (9) does not survive the bootloader (#398).
  IF _has_previous AND _h.reset_count > _p.reset_count AND _h.last_reset_reason IN (2, 3, 4, 5, 6) THEN
    _warnings := _warnings || ('unexpected_restart_' || _h.last_reset_reason);
  END IF;
  IF _has_previous AND _h.ai_failures > _p.ai_failures THEN
    _warnings := _warnings || 'ai_failures_rose'::text;
  END IF;

  SELECT p.sd_free_pct
  INTO _sd
  FROM public.lorawan_messages AS m
  INNER JOIN public.lorawan_parsed_messages AS p ON m.id = p.lorawan_message_id
  WHERE m.deployment_id = p_deployment_id AND m.received_at <= p_until AND p.kind = 'report' AND p.battery_raw IS NOT NULL
  ORDER BY m.received_at DESC
  LIMIT 1;
  IF _sd <= 10 THEN
    _warnings := _warnings || 'sd_low'::text;
  END IF;

  RETURN QUERY SELECT
    CASE
      WHEN cardinality(_faults) > 0 THEN 'fault'
      WHEN cardinality(_warnings) > 0 THEN 'warning'
      ELSE 'ok'
    END,
    _faults || _warnings;
END;
$$;

-- The words for a camera_health_state reason code, the one list the website (ww-website#427)
-- and the app (ww-mobile-app#518) also use (#389; DATABASE_REFERENCE.md, Camera health).
-- Change them together.
CREATE OR REPLACE FUNCTION public.camera_health_reason_text(p_code text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  -- Index = bit + 1; NULL reads "Self-test bit N". Bit 12 was the microphone, never fitted, until
  -- the firmware gave it to a damaged CONFIG.TXT (ww-hardware#83, #399).
  _bit_texts constant text[] := ARRAY[
    'Battery low', 'AI processor not responding', 'LoRaWAN error', 'Restarted by its watchdog',
    'Restarted after a brownout', 'Restarted after a firmware fault', NULL, NULL,
    'Main camera failed', 'HM0360 camera failed', 'LED flash failed', 'SD card missing',
    'Settings file damaged, photo counters restarted', 'AI model failed',
    'AI processor missed the BLE processor at start-up', NULL];
  -- Index = last reset reason + 1, for the reasons that make a restart unexpected.
  _restart_texts constant text[] := ARRAY[
    NULL, NULL, 'Restarted after a firmware error check', 'Restarted after an SDK assert',
    'Restarted after a radio stack assert', 'Restarted after a hard fault', 'Restarted by its watchdog'];
  _n integer;
BEGIN
  IF p_code = 'sd_low' THEN
    RETURN 'SD card nearly full';
  ELSIF p_code = 'ai_failures_rose' THEN
    RETURN 'AI processor did not respond';
  ELSIF starts_with(p_code, 'self_test_bit_') THEN
    _n := substr(p_code, 15)::integer;
    RETURN coalesce(_bit_texts[_n + 1], 'Self-test bit ' || _n);
  ELSIF starts_with(p_code, 'unexpected_restart_') THEN
    _n := substr(p_code, 20)::integer;
    RETURN coalesce(_restart_texts[_n + 1], 'Restarted unexpectedly (reason ' || _n || ')');
  END IF;
  RETURN p_code;
END;
$$;

-- AFTER INSERT on lorawan_parsed_messages (triggers/30_triggers.sql): when a message moves its
-- deployment's camera into a worse state (no state or ok to warning, anything to fault), tell
-- the camera_fault recipients once. The same bits again, or a part 1 after a fault, send
-- nothing. A failure here is logged and never refuses the parsed row: the data matters more.
CREATE OR REPLACE FUNCTION public.notify_camera_fault()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _deployment_id uuid;
  _received_at timestamptz;
  _project_id uuid;
  _name text;
  _before record;
  _after record;
BEGIN
  IF NEW.self_test_bits IS NULL AND NEW.sd_free_pct IS NULL THEN
    RETURN NULL;
  END IF;
  BEGIN
    SELECT m.deployment_id, m.received_at INTO _deployment_id, _received_at
    FROM public.lorawan_messages AS m
    WHERE m.id = NEW.lorawan_message_id;

    SELECT d.project_id, d.name INTO _project_id, _name
    FROM public.deployments AS d
    WHERE d.id = _deployment_id AND d.deleted_at IS NULL;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    SELECT * INTO _after FROM public.camera_health_state(_deployment_id, _received_at);
    IF _after.state IS NULL OR _after.state NOT IN ('warning', 'fault') THEN
      RETURN NULL;
    END IF;
    SELECT * INTO _before FROM public.camera_health_state(_deployment_id, _received_at - interval '1 microsecond');
    IF _before.state IS NOT DISTINCT FROM 'fault' OR _before.state IS NOT DISTINCT FROM _after.state THEN
      RETURN NULL;
    END IF;

    INSERT INTO public.notifications (user_id, project_id, deployment_id, type, title, body, data, channels)
    SELECT
      r.user_id,
      _project_id,
      _deployment_id,
      'camera_fault',
      CASE _after.state WHEN 'fault' THEN 'Camera fault: ' ELSE 'Camera warning: ' END || _name,
      -- Each text once, in the reasons' order: bit 3 and restart 6 read the same (#389).
      (
        SELECT string_agg(t.txt, '; ' ORDER BY t.first_o)
        FROM (
          SELECT public.camera_health_reason_text(u.c) AS txt, min(u.o) AS first_o
          FROM unnest(_after.reasons) WITH ORDINALITY AS u (c, o)
          GROUP BY 1
        ) AS t
      ),
      jsonb_build_object(
        'state', _after.state,
        'reasons', to_jsonb(_after.reasons),
        'lorawan_message_id', NEW.lorawan_message_id,
        'link', '/field'
      ),
      r.channels
    FROM public.camera_alert_deliveries(_project_id, 'camera_fault') AS r;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'notify_camera_fault failed for lorawan message %: % (%)', NEW.lorawan_message_id, SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END;
$$;

-- Run by pg_cron every 15 minutes (job notify-silent-cameras, scheduled by the #359
-- migration). A camera is silent when its open deployment has a ping period above 0 and nothing
-- has arrived for 3 periods, counted from deployment_start when nothing ever has. One
-- camera_silent notification per recipient per silence: none again until the camera sends
-- something. A deployment with no period recorded (before #372), or 0 (LoRaWAN off), is never
-- silent. Returns the notifications sent.
CREATE OR REPLACE FUNCTION public.notify_silent_cameras()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _sent integer;
BEGIN
  WITH open_deployments AS (
    SELECT
      d.id,
      d.project_id,
      d.name,
      d.lorawan_ping_minutes,
      COALESCE(
        (SELECT max(m.received_at) FROM public.lorawan_messages AS m WHERE m.deployment_id = d.id),
        d.deployment_start
      ) AS last_heard_at
    FROM public.deployments AS d
    WHERE d.deployment_end IS NULL AND d.deleted_at IS NULL AND d.lorawan_ping_minutes > 0
  )

  INSERT INTO public.notifications (user_id, project_id, deployment_id, type, title, body, data, channels)
  SELECT
    r.user_id,
    o.project_id,
    o.id,
    'camera_silent',
    'Camera silent: ' || o.name,
    format(
      'Nothing received for %s hours; it pings every %s minutes.',
      floor(extract(EPOCH FROM now() - o.last_heard_at) / 3600), o.lorawan_ping_minutes
    ),
    jsonb_build_object('last_heard_at', o.last_heard_at, 'ping_minutes', o.lorawan_ping_minutes, 'link', '/field'),
    r.channels
  FROM open_deployments AS o
  CROSS JOIN LATERAL public.camera_alert_deliveries(o.project_id, 'camera_silent') AS r
  WHERE
    o.last_heard_at < now() - make_interval(mins => 3 * o.lorawan_ping_minutes)
    AND NOT EXISTS (
      SELECT 1
      FROM public.notifications AS n
      WHERE
        n.user_id = r.user_id
        AND n.deployment_id = o.id
        AND n.type = 'camera_silent'
        AND n.created_at > o.last_heard_at
    );
  GET DIAGNOSTICS _sent = ROW_COUNT;
  RETURN _sent;
END;
$$;

-- Internal: the trigger and the cron job call them as their owner. A definer function is
-- otherwise callable by anon through PUBLIC (test 14).
REVOKE ALL ON FUNCTION public.camera_alert_deliveries(uuid, text) FROM public, anon, authenticated;
-- camera_health_state is SECURITY INVOKER, so a signed-in user may run it (deployment_latest_lorawan
-- does, for them) and sees only what RLS lets them read.
REVOKE ALL ON FUNCTION public.camera_health_state(uuid, timestamptz) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.camera_health_state(uuid, timestamptz) TO authenticated;
REVOKE ALL ON FUNCTION public.notify_silent_cameras() FROM public, anon, authenticated;
