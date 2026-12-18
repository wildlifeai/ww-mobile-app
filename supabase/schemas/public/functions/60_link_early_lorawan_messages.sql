-- Links a camera's LoRaWAN messages that arrived before its deployment reached the server (#406).
-- At a site with no phone signal the camera checks in within a minute of being deployed, while
-- the deployment reaches the server only when the phone next syncs, so lorawan-ingest stored
-- those messages unlinked: only a ww_admin read them, the website showed the camera as Awaiting,
-- and their detections were never counted.
--
-- link_lorawan_messages(deployment) links the camera's unlinked messages that
-- - match the camera's device_eui, in any case;
-- - arrived from deployment_start, up to deployment_end when it has one;
-- - arrived after the camera's previous deployment ended (never, while one is still open), so a
--   back-dated deployment_start cannot take older messages;
-- - came through a token whose scope reaches the deployment's project: the shared token
--   (token_organisation_id NULL) or the project's organisation's own, as lorawan-ingest's
--   mayLink (scope.ts, #386).
-- It sets device_id and deployment_id on the messages and device_id on their parsed rows, then
-- recounts nn_detections and nn_analyses (#415) through lorawan_nn_rises, the rule
-- set_lorawan_nn_detections applies, from the first message it linked, so the first message
-- linked live counts its rise from the last early one. A message before deployment_start, such
-- as the app's LoRaWAN Signal test (ww-mobile-app#552), stays unlinked. It returns how many it
-- linked, and reads every unlinked message, so only the SECURITY DEFINER triggers below and the
-- migrations run it.
--
-- Two triggers call it (triggers/30_triggers.sql):
-- - trg_deployments_link_early_lorawan, AFTER INSERT on deployments and AFTER UPDATE of
--   device_id, deployment_start or deployment_end (#406);
-- - trg_devices_link_lorawan, AFTER UPDATE of device_eui to a value (#431): a camera registered
--   without a DevEUI sends messages lorawan-ingest cannot place, and the app fills the DevEUI
--   later (fill_device_eui, #420), or a ww_admin sets or corrects it. Its live deployments then
--   take the messages their windows cover.
CREATE OR REPLACE FUNCTION public.link_lorawan_messages(p_deployment_id uuid)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  _deployment record;
  _eui text;
  _organisation_id uuid;
  _after timestamptz;
  _first timestamptz;
  _linked integer;
BEGIN
  SELECT d.id, d.project_id, d.device_id, d.deployment_start, d.deployment_end INTO _deployment
  FROM public.deployments AS d
  WHERE d.id = p_deployment_id AND d.deleted_at IS NULL AND d.deployment_start IS NOT NULL;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  SELECT dev.device_eui INTO _eui FROM public.devices AS dev WHERE dev.id = _deployment.device_id;
  IF _eui IS NULL OR _eui = '' THEN
    RETURN 0;
  END IF;
  SELECT p.organisation_id INTO _organisation_id FROM public.projects AS p WHERE p.id = _deployment.project_id;

  -- The end of the camera's latest deployment before this one; one still open ends never.
  SELECT pg_catalog.max(coalesce(o.deployment_end, 'infinity'::timestamptz)) INTO _after
  FROM public.deployments AS o
  WHERE
    o.device_id = _deployment.device_id
    AND o.id <> _deployment.id
    AND o.deployment_start < _deployment.deployment_start;

  WITH linked AS (
    UPDATE public.lorawan_messages AS m
    SET device_id = _deployment.device_id, deployment_id = _deployment.id
    WHERE
      m.deployment_id IS NULL
      AND lower(m.device_eui) = lower(_eui)
      AND m.received_at >= _deployment.deployment_start
      AND (_after IS NULL OR m.received_at > _after)
      AND (_deployment.deployment_end IS NULL OR m.received_at <= _deployment.deployment_end)
      AND (m.token_organisation_id IS NULL OR m.token_organisation_id = _organisation_id)
    RETURNING m.id, m.received_at
  ),

  parsed AS (
    UPDATE public.lorawan_parsed_messages AS p
    SET device_id = _deployment.device_id
    FROM linked
    WHERE p.lorawan_message_id = linked.id
  )

  SELECT pg_catalog.min(linked.received_at), pg_catalog.count(*)::integer INTO _first, _linked
  FROM linked;

  IF _first IS NOT NULL THEN
    UPDATE public.lorawan_parsed_messages AS p
    SET nn_detections = r.nn_detections, nn_analyses = r.nn_analyses
    FROM (
      SELECT p2.id, x.nn_detections, x.nn_analyses
      FROM public.lorawan_messages AS m2
      INNER JOIN public.lorawan_parsed_messages AS p2 ON m2.id = p2.lorawan_message_id
      CROSS JOIN LATERAL public.lorawan_nn_rises(
        m2.deployment_id, m2.received_at, p2.nn_positive_count, p2.nn_total_count
      ) AS x
      WHERE
        m2.deployment_id = _deployment.id
        AND m2.received_at >= _first
        AND (p2.nn_positive_count IS NOT NULL OR p2.nn_total_count IS NOT NULL)
    ) AS r
    WHERE
      p.id = r.id
      AND (
        p.nn_detections IS DISTINCT FROM r.nn_detections
        OR p.nn_analyses IS DISTINCT FROM r.nn_analyses
      );
  END IF;
  RETURN _linked;
END;
$$;

REVOKE ALL ON FUNCTION public.link_lorawan_messages(uuid) FROM public, anon, authenticated;

-- The deployments trigger. SECURITY DEFINER: the deployment arrives through push_changes as the
-- user, who reads no unlinked message. A failure is logged and never refuses the deployment.
CREATE OR REPLACE FUNCTION public.link_early_lorawan_messages()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF
    TG_OP = 'UPDATE'
    AND NEW.device_id IS NOT DISTINCT FROM OLD.device_id
    AND NEW.deployment_start IS NOT DISTINCT FROM OLD.deployment_start
    AND NEW.deployment_end IS NOT DISTINCT FROM OLD.deployment_end
  THEN
    RETURN null;
  END IF;
  BEGIN
    PERFORM public.link_lorawan_messages(NEW.id);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'link_early_lorawan_messages: % (%)', sqlerrm, sqlstate;
  END;
  RETURN null;
END;
$$;

-- The devices trigger (#431), for each of the camera's live deployments, oldest first.
-- SECURITY DEFINER: fill_device_eui runs as its owner, but a ww_admin's update runs as the
-- admin. A failure is logged and never refuses the DevEUI.
CREATE OR REPLACE FUNCTION public.link_device_lorawan_messages()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _deployment_id uuid;
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    RETURN null;
  END IF;
  BEGIN
    FOR _deployment_id IN
      SELECT d.id FROM public.deployments AS d
      WHERE d.device_id = NEW.id AND d.deleted_at IS NULL AND d.deployment_start IS NOT NULL
      ORDER BY d.deployment_start
    LOOP
      PERFORM public.link_lorawan_messages(_deployment_id);
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'link_device_lorawan_messages: % (%)', sqlerrm, sqlstate;
  END;
  RETURN null;
END;
$$;
