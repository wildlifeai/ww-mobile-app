-- A WW500 sends the AI processor's running counts, not each analysis, so a message's detections
-- are the rise in its positive count since the deployment's previous message (#358), and its
-- analyses, the photos the model checked, the rise in its total count (#415). The counts can
-- drop: the AI processor's counters reset, and can be lost after repeated resets (ww-hardware#81,
-- CLAUDE_note_AI_counters_lost.md). A drop is the counter restarting from 0, so the rise is the
-- new count, never a negative number.

-- The one rule, for a parsed row of deployment p_deployment_id received at p_received_at: each
-- count is compared with the newest earlier message, by received_at, that carried that count,
-- so a part 2 frame or a settings reply in between changes nothing, and a total sent without a
-- positive count (a 0x50 report) still counts. NULL for a count the row does not carry, a
-- deployment's first count, or no deployment. The trigger below, the early-link recount
-- (link_early_lorawan_messages) and #415's backfill call it. It reads every message of the
-- deployment, so only those SECURITY DEFINER callers may run it. plpgsql, not sql: functions/
-- loads before tables/ (config.toml), and a sql body is checked against the tables it reads.
CREATE OR REPLACE FUNCTION public.lorawan_nn_rises(
  p_deployment_id uuid,
  p_received_at timestamptz,
  p_positive_count integer,
  p_total_count integer,
  OUT nn_detections integer,
  OUT nn_analyses integer
)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  _previous integer;
BEGIN
  IF p_deployment_id IS NULL THEN
    RETURN;
  END IF;

  IF p_positive_count IS NOT NULL THEN
    SELECT p.nn_positive_count INTO _previous
    FROM public.lorawan_messages AS m
    INNER JOIN public.lorawan_parsed_messages AS p ON m.id = p.lorawan_message_id
    WHERE
      m.deployment_id = p_deployment_id
      AND m.received_at < p_received_at
      AND p.nn_positive_count IS NOT NULL
    ORDER BY m.received_at DESC
    LIMIT 1;
    nn_detections := CASE
      WHEN _previous IS NULL THEN NULL
      WHEN p_positive_count >= _previous THEN p_positive_count - _previous
      ELSE p_positive_count
    END;
  END IF;

  IF p_total_count IS NOT NULL THEN
    SELECT p.nn_total_count INTO _previous
    FROM public.lorawan_messages AS m
    INNER JOIN public.lorawan_parsed_messages AS p ON m.id = p.lorawan_message_id
    WHERE
      m.deployment_id = p_deployment_id
      AND m.received_at < p_received_at
      AND p.nn_total_count IS NOT NULL
    ORDER BY m.received_at DESC
    LIMIT 1;
    nn_analyses := CASE
      WHEN _previous IS NULL THEN NULL
      WHEN p_total_count >= _previous THEN p_total_count - _previous
      ELSE p_total_count
    END;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.lorawan_nn_rises(uuid, timestamptz, integer, integer)
FROM public, anon, authenticated;

-- BEFORE INSERT on lorawan_parsed_messages (triggers/30_triggers.sql): nn_detections and
-- nn_analyses, whatever the insert says. SECURITY DEFINER to read the deployment's earlier
-- messages whoever inserts (lorawan-ingest as the service role, or a ww_admin); a trigger
-- function cannot be called directly, so it shows a client nothing.
CREATE OR REPLACE FUNCTION public.set_lorawan_nn_detections()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.nn_detections := NULL;
  NEW.nn_analyses := NULL;
  IF NEW.nn_positive_count IS NULL AND NEW.nn_total_count IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT r.nn_detections, r.nn_analyses
  INTO NEW.nn_detections, NEW.nn_analyses
  FROM public.lorawan_messages AS m
  CROSS JOIN LATERAL public.lorawan_nn_rises(
    m.deployment_id, m.received_at, NEW.nn_positive_count, NEW.nn_total_count
  ) AS r
  WHERE m.id = NEW.lorawan_message_id AND m.deployment_id IS NOT NULL;
  RETURN NEW;
END;
$$;
