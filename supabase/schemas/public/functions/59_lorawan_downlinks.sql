-- LoRaWAN downlinks: reading and setting a WW500's settings over LoRaWAN (#403). The
-- lorawan-downlink function checks the caller's JWT; request_lorawan_downlink() checks the rest
-- and records the request; the function pushes it to TTN and finish_lorawan_downlink() records
-- sent or failed. match_lorawan_downlink_reply() (trg_lorawan_parsed_downlink_reply) matches the
-- camera's reply, and expire_lorawan_downlinks() frees a camera whose reply never came. The TTN
-- API keys are Supabase Vault secrets (store_lorawan_downlink_key). The rules and the bytes are
-- in documentation/resources/LORAWAN_INGEST.md, Downlinks. plpgsql, not sql: the schema files
-- create functions before tables.

-- A TTN application or end device id: 3 to 36 lowercase letters, digits and single hyphens,
-- not at either end. Both go into the push URL's path, so nothing else is accepted.
CREATE OR REPLACE FUNCTION public.lorawan_ttn_id_valid(p_id text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
  RETURN p_id IS NOT NULL AND length(p_id) BETWEEN 3 AND 36 AND p_id ~ '^[a-z0-9](-?[a-z0-9])+$';
END;
$$;

-- The Vault name of the TTN API key for a cluster and application, or NULL when the cluster is
-- not a host name or the application not a TTN id. The cluster is the push URL's host, so a
-- value that could move the request elsewhere never names a key. One key per pair.
CREATE OR REPLACE FUNCTION public.lorawan_downlink_key_name(p_cluster_address text, p_application_id text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
  IF
    p_cluster_address IS NULL
    OR length(p_cluster_address) > 253
    OR p_cluster_address !~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
    OR NOT public.lorawan_ttn_id_valid(p_application_id)
  THEN
    RETURN null;
  END IF;
  RETURN 'lorawan_downlink_key:' || p_cluster_address || '/' || p_application_id;
END;
$$;

-- Stores, or replaces, the TTN API key lorawan-downlink uses for a cluster and application. A
-- ww_admin runs it in the dashboard's SQL editor; no client role may. The key needs only the
-- "Write downlink application traffic" right. Vault encrypts it, and a cloud dev reset keeps the
-- vault schema, so a key stored on dev survives the deploys that wipe lorawan_ingest_tokens.
-- Returns the Vault secret's id. SECURITY DEFINER to write Vault.
CREATE OR REPLACE FUNCTION public.store_lorawan_downlink_key(
  p_cluster_address text, p_application_id text, p_api_key text
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _name text := public.lorawan_downlink_key_name(p_cluster_address, p_application_id);
  _id uuid;
BEGIN
  IF _name IS NULL THEN
    RAISE EXCEPTION 'Not a TTN cluster address and application id: "%" "%"', p_cluster_address, p_application_id
      USING ERRCODE = '22023';
  END IF;
  IF p_api_key IS NULL OR p_api_key !~ '^\S{16,}$' THEN
    RAISE EXCEPTION 'p_api_key must be a TTN API key' USING ERRCODE = '22023';
  END IF;
  SELECT s.id INTO _id FROM vault.secrets AS s WHERE s.name = _name;
  IF FOUND THEN
    PERFORM vault.update_secret(_id, p_api_key);
  ELSE
    _id := vault.create_secret(
      p_api_key, _name, 'TTN API key for lorawan-downlink (#403): Write downlink application traffic only'
    );
  END IF;
  RETURN _id;
END;
$$;

-- Removes the key for a cluster and application: requests for its cameras then fail with "no
-- network connection". True when there was one.
CREATE OR REPLACE FUNCTION public.remove_lorawan_downlink_key(p_cluster_address text, p_application_id text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM vault.secrets AS s
  WHERE s.name = public.lorawan_downlink_key_name(p_cluster_address, p_application_id);
  RETURN FOUND;
END;
$$;

-- Frees cameras whose request will not be answered: a request still sent after 2 of its
-- deployment's ping periods (24 hours when none is recorded) is expired, and one still queued
-- after 5 minutes stopped before reaching TTN, so it failed. For one camera, or all with NULL.
-- Run by pg_cron every 15 minutes (job expire-lorawan-downlinks, scheduled by the #403
-- migration) and by request_lorawan_downlink before its in-flight check. Returns the rows changed.
CREATE OR REPLACE FUNCTION public.expire_lorawan_downlinks(p_device_id uuid DEFAULT null)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  _expired integer;
  _failed integer;
BEGIN
  UPDATE public.lorawan_downlinks AS r
  SET status = 'expired'
  FROM public.deployments AS d
  WHERE
    d.id = r.deployment_id
    AND r.status = 'sent'
    AND (p_device_id IS NULL OR r.device_id = p_device_id)
    AND coalesce(r.sent_at, r.requested_at) < now() - CASE
      WHEN d.lorawan_ping_minutes > 0 THEN make_interval(mins => 2 * d.lorawan_ping_minutes)
      ELSE interval '24 hours'
    END;
  GET DIAGNOSTICS _expired = ROW_COUNT;

  UPDATE public.lorawan_downlinks AS r
  SET status = 'failed', error = 'Not sent: the request stopped before it reached TTN'
  WHERE
    r.status = 'queued'
    AND (p_device_id IS NULL OR r.device_id = p_device_id)
    AND r.requested_at < now() - interval '5 minutes';
  GET DIAGNOSTICS _failed = ROW_COUNT;

  RETURN _expired + _failed;
END;
$$;

-- One settings request from p_user_id for the camera of p_deployment_id, for the
-- lorawan-downlink function, which has checked the caller's JWT. In the issue's order it checks
-- that the caller is a project_admin of the deployment's project or a ww_admin; that the
-- deployment is open and its camera has sent a message through TTN, whose newest gives the
-- target; that the setting and value are allowed (any op may be read; only op 32, the check-in
-- period, set, to 60 to 1440 minutes); that the camera has no request in flight; and that it
-- had fewer than 3 in 24 hours. Each refusal is {ok: false, code, message}. A camera whose TTN
-- application has no stored key gets a failed row, "no network connection", and code
-- no_network. Otherwise the request is recorded as queued and the result carries what the
-- function pushes: {ok: true, id, cluster_address, application_id, ttn_device_id, api_key}.
-- SECURITY DEFINER to read Vault and the camera's messages; only the service role may call it.
CREATE OR REPLACE FUNCTION public.request_lorawan_downlink(
  p_user_id uuid, p_deployment_id uuid, p_kind text, p_op_index integer, p_op_value integer DEFAULT null
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _d record;
  _payload jsonb;
  _cluster text;
  _application text;
  _ttn_device text;
  _key_name text;
  _key text;
  _id uuid;
BEGIN
  SELECT dep.id, dep.project_id, dep.device_id, dep.deployment_end
  INTO _d
  FROM public.deployments AS dep
  WHERE dep.id = p_deployment_id AND dep.deleted_at IS NULL;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'No such deployment.');
  END IF;

  IF
    p_user_id IS NULL
    OR NOT (
      public.has_project_role(p_user_id, _d.project_id, 'project_admin')
      OR public.has_system_role(p_user_id, 'ww_admin')
    )
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'not_allowed',
      'message', 'Only a project admin of the deployment''s project, or a ww_admin, may send a camera a request.'
    );
  END IF;

  IF _d.deployment_end IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'not_open',
      'message', 'This deployment has ended: only the camera of an open deployment takes requests.'
    );
  END IF;

  SELECT m.raw_payload INTO _payload
  FROM public.lorawan_messages AS m
  WHERE
    m.device_id = _d.device_id
    AND m.raw_payload #>> '{end_device_ids,application_ids,application_id}' IS NOT NULL
    AND m.raw_payload #>> '{uplink_message,network_ids,cluster_address}' IS NOT NULL
  ORDER BY m.received_at DESC
  LIMIT 1;
  _cluster := _payload #>> '{uplink_message,network_ids,cluster_address}';
  _application := _payload #>> '{end_device_ids,application_ids,application_id}';
  _ttn_device := _payload #>> '{end_device_ids,device_id}';
  _key_name := public.lorawan_downlink_key_name(_cluster, _application);
  IF _key_name IS NULL OR NOT public.lorawan_ttn_id_valid(_ttn_device) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'no_ttn_message',
      'message', 'The camera has sent no message through The Things Network, so there is nowhere to send a request.'
    );
  END IF;

  IF
    p_kind IS NULL OR p_kind NOT IN ('op_get', 'op_set')
    OR p_op_index IS NULL OR p_op_index NOT BETWEEN 0 AND 127
    OR (p_kind = 'op_get' AND p_op_value IS NOT NULL)
  THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'bad_request',
      'message', 'kind is op_get or op_set, op_index 0 to 127, and op_value is given for a set only.'
    );
  END IF;
  IF p_kind = 'op_set' AND NOT (p_op_index = 32 AND p_op_value BETWEEN 60 AND 1440) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'setting_not_allowed',
      'message', 'Only op 32, the check-in period, may be set, to 60 to 1440 minutes.'
    );
  END IF;

  PERFORM public.expire_lorawan_downlinks(_d.device_id);
  IF EXISTS (
    SELECT 1 FROM public.lorawan_downlinks AS r
    WHERE r.device_id = _d.device_id AND r.status IN ('queued', 'sent')
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'in_flight',
      'message', 'The camera has a request waiting for its answer. Send the next once it is answered or expires.'
    );
  END IF;

  IF (
    SELECT pg_catalog.count(*) FROM public.lorawan_downlinks AS r
    WHERE
      r.device_id = _d.device_id
      AND r.status IN ('sent', 'answered', 'expired')
      AND r.requested_at > pg_catalog.now() - interval '24 hours'
  ) >= 3 THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'rate_limited',
      'message', 'At most 3 requests per camera in 24 hours, to stay inside The Things Network''s fair use.'
    );
  END IF;

  SELECT s.decrypted_secret INTO _key FROM vault.decrypted_secrets AS s WHERE s.name = _key_name;
  IF _key IS NULL THEN
    INSERT INTO public.lorawan_downlinks (deployment_id, device_id, kind, op_index, op_value, requested_by, status, error)
    VALUES (
      _d.id, _d.device_id, p_kind, p_op_index, p_op_value, p_user_id, 'failed',
      'No network connection for this camera: no TTN API key is stored for its application'
    )
    RETURNING id INTO _id;
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'no_network', 'id', _id,
      'message', 'No network connection for this camera: no TTN API key is stored for its application.'
    );
  END IF;

  BEGIN
    INSERT INTO public.lorawan_downlinks (deployment_id, device_id, kind, op_index, op_value, requested_by)
    VALUES (_d.id, _d.device_id, p_kind, p_op_index, p_op_value, p_user_id)
    RETURNING id INTO _id;
  EXCEPTION WHEN unique_violation THEN
    -- Another request for the camera passed the in-flight check at the same moment.
    RETURN pg_catalog.jsonb_build_object(
      'ok', false, 'code', 'in_flight',
      'message', 'The camera has a request waiting for its answer. Send the next once it is answered or expires.'
    );
  END;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true, 'id', _id, 'cluster_address', _cluster, 'application_id', _application,
    'ttn_device_id', _ttn_device, 'api_key', _key
  );
END;
$$;

-- Records what TTN said to the push of a queued request: sent with no error, failed with one.
-- Returns the new status, or NULL when the request was not queued (already answered, or gone).
CREATE OR REPLACE FUNCTION public.finish_lorawan_downlink(p_id uuid, p_error text DEFAULT null)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  _status text;
BEGIN
  UPDATE public.lorawan_downlinks AS r
  SET
    status = CASE WHEN p_error IS NULL THEN 'sent' ELSE 'failed' END,
    sent_at = CASE WHEN p_error IS NULL THEN now() END,
    error = p_error
  WHERE r.id = p_id AND r.status = 'queued'
  RETURNING r.status INTO _status;
  RETURN _status;
END;
$$;

-- trg_lorawan_parsed_downlink_reply: on each parsed settings reply (kind op_get or op_set), the
-- camera's queued or sent request of the same kind and op becomes answered, with the reply, and
-- with the camera's error in words when it answered with one. A set of op 32 (the check-in
-- period, minutes) with no error also becomes the deployment's lorawan_ping_minutes, whoever sent
-- it, so Silent and camera_silent follow the camera. A failure is logged and never refuses the
-- parsed row: the data matters more.
CREATE OR REPLACE FUNCTION public.match_lorawan_downlink_reply()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _m record;
BEGIN
  IF NEW.kind NOT IN ('op_get', 'op_set') OR NEW.op_index IS NULL THEN
    RETURN null;
  END IF;
  BEGIN
    SELECT m.device_id, m.deployment_id, m.received_at INTO _m
    FROM public.lorawan_messages AS m
    WHERE m.id = NEW.lorawan_message_id;
    IF _m.device_id IS NULL THEN
      RETURN null;
    END IF;

    UPDATE public.lorawan_downlinks AS r
    SET
      status = 'answered',
      answered_at = _m.received_at,
      reply_message_id = NEW.lorawan_message_id,
      error = CASE
        WHEN NEW.op_error IS NULL THEN null
        WHEN NEW.op_error = 1 THEN 'The camera refused the setting or value'
        WHEN NEW.op_error = 2 THEN 'The AI processor did not answer'
        ELSE 'The camera answered with error ' || NEW.op_error
      END
    WHERE
      r.device_id = _m.device_id
      AND r.status IN ('queued', 'sent')
      AND r.kind = NEW.kind
      AND r.op_index = NEW.op_index;

    IF
      NEW.kind = 'op_set' AND NEW.op_index = 32 AND NEW.op_error IS NULL AND NEW.op_value IS NOT NULL
      AND _m.deployment_id IS NOT NULL
    THEN
      UPDATE public.deployments AS d
      SET lorawan_ping_minutes = NEW.op_value
      WHERE d.id = _m.deployment_id AND d.lorawan_ping_minutes IS DISTINCT FROM NEW.op_value;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'match_lorawan_downlink_reply: % (%)', sqlerrm, sqlstate;
  END;
  RETURN null;
END;
$$;

-- No client role calls any of these. The service role: lorawan-downlink calls request and
-- finish; a ww_admin stores and removes keys in the SQL editor (as postgres) or with it.
REVOKE ALL ON FUNCTION public.lorawan_ttn_id_valid(text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.lorawan_downlink_key_name(text, text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.store_lorawan_downlink_key(text, text, text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.remove_lorawan_downlink_key(text, text) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_lorawan_downlinks(uuid) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.request_lorawan_downlink(uuid, uuid, text, integer, integer) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_lorawan_downlink(uuid, text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_lorawan_downlink_key(text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.remove_lorawan_downlink_key(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_lorawan_downlinks(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.request_lorawan_downlink(uuid, uuid, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_lorawan_downlink(uuid, text) TO service_role;
