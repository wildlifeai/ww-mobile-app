-- SECURITY INVOKER, deliberately (issue #166). This was SECURITY DEFINER and so
-- bypassed RLS, while performing no authorisation of its own: every write below is
-- a bare `WHERE id = (_item->>'id')::uuid` with no ownership test. Any authenticated
-- user could modify any organisation's projects, devices and deployments —
-- demonstrated by renaming another org's project from an unrelated user's session.
-- The `deleted` branches were cheaper still, needing only an id.
--
-- Since #160 the `deleted` branches call the soft_delete_* functions (SECURITY
-- DEFINER, with their own permission checks) instead of updating the tables: the
-- SELECT policies now hide soft-deleted rows, which makes RLS refuse any client
-- UPDATE that sets deleted_at.
--
-- As INVOKER the existing INSERT/UPDATE policies authorise each write, so a row the
-- caller may not touch simply does not match and is reported in `conflicts` rather
-- than silently applied. `authenticated` already holds INSERT/UPDATE/DELETE on all
-- three tables, so RLS — not a missing grant — is what does the rejecting.
--
-- A row that affects 0 rows is reported in `conflicts` as {id, reason: 'not_applied'}
-- and is NOT counted in `processed`. The reason is deliberately non-specific: an
-- UPDATE matching nothing may be an RLS rejection, a deleted row or a bad id, and an
-- INSERT ... ON CONFLICT DO NOTHING may simply be a duplicate — distinguishing them
-- would need extra queries per row. Before this, every branch incremented
-- `processed` unconditionally, so a write RLS had silently dropped was reported to
-- the client as success; WatermelonDB would mark it synced and lose the change.
CREATE OR REPLACE FUNCTION public.push_changes(changes jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path = ''
AS $function$
DECLARE
    _projects_created jsonb;
    _projects_updated jsonb;
    _projects_deleted jsonb;
    _deployments_created jsonb;
    _deployments_updated jsonb;
    _deployments_deleted jsonb;
    _devices_created jsonb;
    _devices_updated jsonb;
    _devices_deleted jsonb;
    _processed_count int := 0;
    _conflicts jsonb := '[]'::jsonb;
    _affected int;
    _item jsonb;
    _device_eui text;
    _filled boolean;
    _stored record;
    _latitude double precision;
    _longitude double precision;
    _corrected boolean;
BEGIN
    -- Extract changes
    _projects_created := changes->'projects'->'created';
    _projects_updated := changes->'projects'->'updated';
    _projects_deleted := changes->'projects'->'deleted';
    
    _devices_created := changes->'devices'->'created';
    _devices_updated := changes->'devices'->'updated';
    _devices_deleted := changes->'devices'->'deleted';

    _deployments_created := changes->'deployments'->'created';
    _deployments_updated := changes->'deployments'->'updated';
    _deployments_deleted := changes->'deployments'->'deleted';

    -- 1. PROJECTS: Created
    IF _projects_created IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_projects_created)
        LOOP
            INSERT INTO public.projects (
                id, name, description, organisation_id, created_by, modified_by,
                is_active, sampling_design_id, website, model_id, capture_method_id,
                activity_detection_sensitivity_id, timelapse_interval_seconds,
                is_baited, is_monitoring_marked_individuals, project_image,
                lorawan_required, record_gps_in_images, is_archived,
                flash_mode, flash_led,
                flash_window_start_minutes_utc, flash_window_minutes,
                photos_per_trigger, photo_interval_milliseconds,
                detection_threshold_pct, lorawan_ping_minutes,
                created_at, updated_at
            )
            VALUES (
                (_item->>'id')::uuid,
                _item->>'name',
                _item->>'description',
                (_item->>'organisation_id')::uuid,
                (_item->>'created_by')::uuid,
                (_item->>'modified_by')::uuid,
                COALESCE((_item->>'is_active')::boolean, true),
                (_item->>'sampling_design_id')::int,
                _item->>'website',
                (_item->>'model_id')::uuid,
                (_item->>'capture_method_id')::int,
                (_item->>'activity_detection_sensitivity_id')::int,
                (_item->>'timelapse_interval_seconds')::int,
                (_item->>'is_baited')::boolean,
                (_item->>'is_monitoring_marked_individuals')::boolean,
                _item->>'project_image',
                -- Added in #170. Each fallback must equal the column's own DEFAULT: a
                -- payload from an older app build carries none of these keys, and
                -- because this INSERT names the columns explicitly the table default
                -- never gets a chance to apply. On INSERT (unlike UPDATE) there is no
                -- stored value to preserve, so the fallback is the only value there is.
                --
                -- flash_mode was 'light_sensor' here until #173 changed the column
                -- default to 'off' and left this line behind, so a project created by
                -- an older build deployed with the one mode whose behaviour depends on
                -- a light check we do not yet trust. Test 17 now compares these
                -- fallbacks against the table defaults so the pair cannot drift again.
                COALESCE((_item->>'lorawan_required')::boolean, false),
                COALESCE((_item->>'record_gps_in_images')::boolean, false),
                COALESCE((_item->>'is_archived')::boolean, false),
                COALESCE(_item->>'flash_mode', 'off'),
                COALESCE(_item->>'flash_led', 'ir'),
                (_item->>'flash_window_start_minutes_utc')::int,
                (_item->>'flash_window_minutes')::int,
                COALESCE((_item->>'photos_per_trigger')::int, 3),
                COALESCE((_item->>'photo_interval_milliseconds')::int, 1000),
                COALESCE((_item->>'detection_threshold_pct')::int, 57),
                COALESCE((_item->>'lorawan_ping_minutes')::int, 240),
                (_item->>'created_at')::timestamptz,
                (_item->>'updated_at')::timestamptz
            )
            ON CONFLICT (id) DO NOTHING;
            GET DIAGNOSTICS _affected = ROW_COUNT;
            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- PROJECTS: Updated
    IF _projects_updated IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_projects_updated)
        LOOP
            -- `CASE WHEN _item ? 'col'` throughout, NOT a bare assignment or a
            -- COALESCE to a default (#172). A bare assignment nulls any column the
            -- payload omits; a COALESCE to a default resets it, which would let an
            -- older app build wipe a website-set flash value on an unrelated edit.
            -- The `?` operator distinguishes "key absent" (keep the stored value)
            -- from "key present but null" (clear the field), which COALESCE cannot.
            --
            -- organisation_id is set on insert only, like created_by (#260). A
            -- payload's value is ignored rather than applied: the app sends whole
            -- records, and trg_projects_lock_organisation refuses a change, so
            -- applying a stale value would fail the push or revert a ww_admin's move.
            UPDATE public.projects
            SET
                name = CASE WHEN _item ? 'name' THEN _item->>'name' ELSE name END,
                description = CASE WHEN _item ? 'description' THEN _item->>'description' ELSE description END,
                modified_by = CASE WHEN _item ? 'modified_by' THEN (_item->>'modified_by')::uuid ELSE modified_by END,
                is_active = CASE WHEN _item ? 'is_active' THEN COALESCE((_item->>'is_active')::boolean, true) ELSE is_active END,
                sampling_design_id = CASE WHEN _item ? 'sampling_design_id' THEN (_item->>'sampling_design_id')::int ELSE sampling_design_id END,
                website = CASE WHEN _item ? 'website' THEN _item->>'website' ELSE website END,
                model_id = CASE WHEN _item ? 'model_id' THEN (_item->>'model_id')::uuid ELSE model_id END,
                capture_method_id = CASE WHEN _item ? 'capture_method_id' THEN (_item->>'capture_method_id')::int ELSE capture_method_id END,
                activity_detection_sensitivity_id = CASE WHEN _item ? 'activity_detection_sensitivity_id' THEN (_item->>'activity_detection_sensitivity_id')::int ELSE activity_detection_sensitivity_id END,
                timelapse_interval_seconds = CASE WHEN _item ? 'timelapse_interval_seconds' THEN (_item->>'timelapse_interval_seconds')::int ELSE timelapse_interval_seconds END,
                is_baited = CASE WHEN _item ? 'is_baited' THEN (_item->>'is_baited')::boolean ELSE is_baited END,
                is_monitoring_marked_individuals = CASE WHEN _item ? 'is_monitoring_marked_individuals' THEN (_item->>'is_monitoring_marked_individuals')::boolean ELSE is_monitoring_marked_individuals END,
                project_image = CASE WHEN _item ? 'project_image' THEN _item->>'project_image' ELSE project_image END,
                -- Added in this change (#170): previously absent from both lists, so
                -- app edits to them were dropped without an error.
                lorawan_required = CASE WHEN _item ? 'lorawan_required' THEN COALESCE((_item->>'lorawan_required')::boolean, false) ELSE lorawan_required END,
                record_gps_in_images = CASE WHEN _item ? 'record_gps_in_images' THEN COALESCE((_item->>'record_gps_in_images')::boolean, false) ELSE record_gps_in_images END,
                is_archived = CASE WHEN _item ? 'is_archived' THEN COALESCE((_item->>'is_archived')::boolean, false) ELSE is_archived END,
                -- All four flash columns COALESCE to the STORED value, so a null from a
                -- sync client can never clear them — unlike the nullable columns above,
                -- where an explicit null legitimately clears the field.
                --
                -- Why they are the exception: the flash settings are website-owned for
                -- now (ww-website #137), and the app's local schema already carries the
                -- columns. An app whose local copy predates a website change sends
                -- nulls, and clearing only the window would leave flash_mode
                -- 'time_of_day' with no window — a state the device cannot act on
                -- (op34=3 with no op35/op36). Verified: without this, a stale payload
                -- took 300+120 to null+null while leaving the mode set.
                --
                -- The website writes these through PostgREST, not push_changes, so it
                -- can still clear them. Revisit when the app owns these fields
                -- (ww-mobile-app #282).
                flash_mode = CASE WHEN _item ? 'flash_mode' THEN COALESCE(_item->>'flash_mode', flash_mode) ELSE flash_mode END,
                flash_led = CASE WHEN _item ? 'flash_led' THEN COALESCE(_item->>'flash_led', flash_led) ELSE flash_led END,
                flash_window_start_minutes_utc = CASE WHEN _item ? 'flash_window_start_minutes_utc' THEN COALESCE((_item->>'flash_window_start_minutes_utc')::int, flash_window_start_minutes_utc) ELSE flash_window_start_minutes_utc END,
                flash_window_minutes = CASE WHEN _item ? 'flash_window_minutes' THEN COALESCE((_item->>'flash_window_minutes')::int, flash_window_minutes) ELSE flash_window_minutes END,
                -- Burst capture (#218). NOT NULL, so a null keeps the stored value rather
                -- than failing the whole push.
                photos_per_trigger = CASE WHEN _item ? 'photos_per_trigger' THEN COALESCE((_item->>'photos_per_trigger')::int, photos_per_trigger) ELSE photos_per_trigger END,
                photo_interval_milliseconds = CASE WHEN _item ? 'photo_interval_milliseconds' THEN COALESCE((_item->>'photo_interval_milliseconds')::int, photo_interval_milliseconds) ELSE photo_interval_milliseconds END,
                -- #244, NOT NULL like the burst columns: a null keeps the stored value.
                detection_threshold_pct = CASE WHEN _item ? 'detection_threshold_pct' THEN COALESCE((_item->>'detection_threshold_pct')::int, detection_threshold_pct) ELSE detection_threshold_pct END,
                -- #407, NOT NULL the same way.
                lorawan_ping_minutes = CASE WHEN _item ? 'lorawan_ping_minutes' THEN COALESCE((_item->>'lorawan_ping_minutes')::int, lorawan_ping_minutes) ELSE lorawan_ping_minutes END,
                updated_at = CASE WHEN _item ? 'updated_at' THEN (_item->>'updated_at')::timestamptz ELSE updated_at END
            WHERE id = (_item->>'id')::uuid;
            GET DIAGNOSTICS _affected = ROW_COUNT;
            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- PROJECTS: Deleted (String IDs)
    IF _projects_deleted IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_projects_deleted)
        LOOP
            -- Through soft_delete_project, not an UPDATE: the SELECT policy hides the
            -- soft-deleted row, so RLS refuses a client UPDATE that sets deleted_at
            -- (#160). A refusal or unknown id is reported like any write that did not apply.
            BEGIN
                PERFORM public.soft_delete_project((_item#>>'{}'::text[])::uuid);
                _affected := 1;
            EXCEPTION WHEN insufficient_privilege OR no_data_found THEN
                _affected := 0;
            END;
            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- 2. DEVICES: Created. A DevEUI another live camera holds, in any case, would fail the
    -- whole push on devices_device_eui_live_unique_idx (#410), so the camera is registered
    -- without it and the conflict says why. Every caller who may register a camera reads
    -- every live one (can_read_device), so the check sees what the index sees.
    IF _devices_created IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_devices_created)
        LOOP
            _device_eui := _item->>'device_eui';
            IF _device_eui IS NOT NULL AND EXISTS (
                SELECT 1 FROM public.devices AS d
                WHERE pg_catalog.upper(d.device_eui) = pg_catalog.upper(_device_eui)
                  AND d.deleted_at IS NULL
                  AND d.id IS DISTINCT FROM (_item->>'id')::uuid
            ) THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', _item->>'id',
                    'reason', 'device_eui_in_use');
                _device_eui := NULL;
            END IF;
            INSERT INTO public.devices (
                id,
                bluetooth_id,
                name,
                device_eui,
                modified_by,
                created_at,
                updated_at
            )
            VALUES (
                (_item->>'id')::uuid,
                _item->>'bluetooth_id',
                _item->>'name',
                _device_eui,
                (_item->>'modified_by')::uuid,
                (_item->>'created_at')::timestamptz,
                (_item->>'updated_at')::timestamptz
            )
            ON CONFLICT (id) DO NOTHING;
            GET DIAGNOSTICS _affected = ROW_COUNT;
            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- DEVICES: Updated. The name, and a first DevEUI through fill_device_eui (#420).
    -- bluetooth_id and a DevEUI the camera already has are a ww_admin's
    -- (trg_devices_lock_columns, #327), and assigning them here would fail a stale phone's
    -- whole push. An organisation_id key from an older app is ignored (#351).
    -- A DevEUI fill_device_eui will not take adds no conflict: the app marks an update named
    -- in conflicts as refused (ww-mobile-app SupabaseSyncService). An update this account may
    -- not apply (RLS: a project_admin of a deploying project, or a ww_admin) still counts when
    -- it filled the DevEUI and its name is the stored one or absent, since nothing in it was
    -- refused. A column the payload leaves out keeps its value, as for projects (#172): the
    -- app's DevEUI fill need not send the name, and a stale phone's name cannot go back over a
    -- rename on the website (#445).
    IF _devices_updated IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_devices_updated)
        LOOP
            UPDATE public.devices
            SET
                name = CASE WHEN _item ? 'name' THEN _item->>'name' ELSE name END,
                modified_by = CASE WHEN _item ? 'modified_by' THEN (_item->>'modified_by')::uuid ELSE modified_by END,
                updated_at = CASE WHEN _item ? 'updated_at' THEN (_item->>'updated_at')::timestamptz ELSE updated_at END
            WHERE id = (_item->>'id')::uuid;
            GET DIAGNOSTICS _affected = ROW_COUNT;
            _filled := public.fill_device_eui((_item->>'id')::uuid, _item->>'device_eui');
            IF _affected = 0 AND _filled AND EXISTS (
                SELECT 1 FROM public.devices AS d
                WHERE d.id = (_item->>'id')::uuid
                  AND (NOT _item ? 'name' OR d.name IS NOT DISTINCT FROM _item->>'name')
            ) THEN
                _affected := 1;
            END IF;
            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- DEVICES: Deleted (String IDs)
    IF _devices_deleted IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_devices_deleted)
        LOOP
            -- Through soft_delete_device, not an UPDATE: the SELECT policy hides the
            -- soft-deleted row, so RLS refuses a client UPDATE that sets deleted_at
            -- (#160). A refusal or unknown id is reported like any write that did not apply.
            BEGIN
                PERFORM public.soft_delete_device((_item#>>'{}'::text[])::uuid);
                _affected := 1;
            EXCEPTION WHEN insufficient_privilege OR no_data_found THEN
                _affected := 0;
            END;
            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- 4. DEPLOYMENTS: Created
    IF _deployments_created IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_deployments_created)
        LOOP
            INSERT INTO public.deployments (
                id, 
                project_id, 
                name, 
                setup_by, 
                deployment_start, 
                deployment_end,
                ended_by,
                deployment_status_id, 
                capture_method_id, 
                location_name,
                location_description, 
                latitude, 
                longitude,
                camera_location_image_paths, 
                deployment_photos,
                device_id,
                start_deployment_comments,
                end_deployment_comments,
                camera_height,
                activity_detection_sensitivity_id,
                timelapse_interval_seconds,
                location_data,
                altitude,
                accuracy,
                camera_model,
                lorawan_network,
                device_eui,
                lorawan_registration_completed,
                lorawan_last_verified_at,
                ai_model_id,
                ble_firmware_id,
                himax_firmware_id,
                battery_level_at_start,
                sd_card_total_kb_at_start,
                sd_card_available_kb_at_start,
                lorawan_rssi_at_start,
                lorawan_snr_at_start,
                camera_tilt,
                detection_distance,
                bait_use,
                feature_type,
                habitat,
                deployment_tags,
                timezone,
                lorawan_ping_minutes,
                created_at,
                updated_at
            )
            VALUES (
                (_item->>'id')::uuid,
                (_item->>'project_id')::uuid,
                _item->>'name',
                (_item->>'setup_by')::uuid,
                (_item->>'deployment_start')::timestamptz,
                (_item->>'deployment_end')::timestamptz,
                (_item->>'ended_by')::uuid,
                (_item->>'deployment_status_id')::int,
                (_item->>'capture_method_id')::int,
                _item->>'location_name',
                COALESCE(_item->>'location_description', _item->>'camera_location_description'),
                public.safe_to_double(NULLIF(_item->>'latitude', '')),
                public.safe_to_double(NULLIF(_item->>'longitude', '')),
                CASE 
                    WHEN _item->>'camera_location_image_path' IS NOT NULL 
                    THEN pg_catalog.jsonb_build_array(_item->>'camera_location_image_path')
                    WHEN _item->>'camera_location_image_paths' IS NOT NULL
                    THEN (_item->'camera_location_image_paths')
                    ELSE NULL
                END,
                (_item->'deployment_photos'),
                (_item->>'device_id')::uuid,
                _item->>'start_deployment_comments',
                _item->>'end_deployment_comments',
                public.safe_to_numeric(NULLIF(_item->>'camera_height', '')),
                (_item->>'activity_detection_sensitivity_id')::int,
                (_item->>'timelapse_interval_seconds')::int,
                (_item->>'location')::jsonb,
                public.safe_to_double(NULLIF(_item->>'altitude', '')),
                public.safe_to_double(NULLIF(_item->>'accuracy', '')),
                _item->>'camera_model',
                _item->>'lorawan_network',
                _item->>'device_eui',
                COALESCE(NULLIF(_item->>'lorawan_registration_completed', '')::boolean, false),
                NULLIF(_item->>'lorawan_last_verified_at', '')::timestamptz,
                NULLIF(_item->>'ai_model_id', '')::uuid,
                NULLIF(_item->>'ble_firmware_id', '')::uuid,
                NULLIF(_item->>'himax_firmware_id', '')::uuid,
                NULLIF(_item->>'battery_level_at_start', '')::int,
                NULLIF(_item->>'sd_card_total_kb_at_start', '')::int,
                NULLIF(_item->>'sd_card_available_kb_at_start', '')::int,
                NULLIF(_item->>'lorawan_rssi_at_start', '')::int,
                public.safe_to_double(NULLIF(_item->>'lorawan_snr_at_start', '')),
                -- Added in this change (#170). All nullable, so an older app build's
                -- payload simply leaves them NULL.
                public.safe_to_double(NULLIF(_item->>'camera_tilt', '')),
                public.safe_to_double(NULLIF(_item->>'detection_distance', '')),
                _item->>'bait_use',
                _item->>'feature_type',
                _item->>'habitat',
                CASE WHEN pg_catalog.jsonb_typeof(_item->'deployment_tags') = 'array'
                     THEN ARRAY(SELECT pg_catalog.jsonb_array_elements_text(_item->'deployment_tags'))
                     ELSE NULL END,
                _item->>'timezone',
                NULLIF(_item->>'lorawan_ping_minutes', '')::int,
                (_item->>'created_at')::timestamptz,
                (_item->>'updated_at')::timestamptz
            )
            ON CONFLICT (id) DO NOTHING;
            GET DIAGNOSTICS _affected = ROW_COUNT;
            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- DEPLOYMENTS: Updated
    IF _deployments_updated IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_deployments_updated)
        LOOP
            -- project_id and setup_by are set on insert only (#260). The app sends
            -- the whole record on every update (mapModelToPayload), so a phone that
            -- has not pulled since a move still carries the old project. Ignoring
            -- the key keeps the move, and keeps the rest of the edit: applying it
            -- would make trg_deployments_lock_columns fail the whole push. The start
            -- snapshot is insert-only as well, see below.
            --
            -- The location (location_name, location_description, latitude, longitude,
            -- altitude, accuracy) and timezone are not in this list (#416). A phone that
            -- pulled before a correction would put the old point back with its next edit.
            -- They change only through set_deployment_location, after this UPDATE.
            UPDATE public.deployments
            SET
                name = CASE WHEN _item ? 'name' THEN _item->>'name' ELSE name END,
                deployment_start = CASE WHEN _item ? 'deployment_start' THEN (_item->>'deployment_start')::timestamptz ELSE deployment_start END,
                deployment_end = CASE WHEN _item ? 'deployment_end' THEN (_item->>'deployment_end')::timestamptz ELSE deployment_end END,
                ended_by = CASE WHEN _item ? 'ended_by' THEN (_item->>'ended_by')::uuid ELSE ended_by END,
                deployment_status_id = CASE WHEN _item ? 'deployment_status_id' THEN (_item->>'deployment_status_id')::int ELSE deployment_status_id END,
                capture_method_id = CASE WHEN _item ? 'capture_method_id' THEN (_item->>'capture_method_id')::int ELSE capture_method_id END,
                camera_location_image_paths = CASE
                    WHEN _item->>'camera_location_image_path' IS NOT NULL 
                    THEN pg_catalog.jsonb_build_array(_item->>'camera_location_image_path')
                    WHEN _item->>'camera_location_image_paths' IS NOT NULL
                    THEN (_item->'camera_location_image_paths')
                    ELSE camera_location_image_paths
                END,
                deployment_photos = CASE WHEN _item ? 'deployment_photos' THEN (_item->'deployment_photos') ELSE deployment_photos END,
                device_id = CASE WHEN _item ? 'device_id' THEN (_item->>'device_id')::uuid ELSE device_id END,
                start_deployment_comments = CASE WHEN _item ? 'start_deployment_comments' THEN _item->>'start_deployment_comments' ELSE start_deployment_comments END,
                end_deployment_comments = CASE WHEN _item ? 'end_deployment_comments' THEN _item->>'end_deployment_comments' ELSE end_deployment_comments END,
                camera_height = CASE WHEN _item ? 'camera_height' THEN public.safe_to_numeric(NULLIF(_item->>'camera_height', '')) ELSE camera_height END,
                activity_detection_sensitivity_id = CASE WHEN _item ? 'activity_detection_sensitivity_id' THEN (_item->>'activity_detection_sensitivity_id')::int ELSE activity_detection_sensitivity_id END,
                timelapse_interval_seconds = CASE WHEN _item ? 'timelapse_interval_seconds' THEN (_item->>'timelapse_interval_seconds')::int ELSE timelapse_interval_seconds END,
                -- Column and key names differ deliberately: the app sends 'location'.
                location_data = CASE WHEN _item ? 'location' THEN (_item->>'location')::jsonb ELSE location_data END,
                -- The start snapshot (camera_model through lorawan_snr_at_start) is set
                -- on insert only too (#274). The app's deployment pull drops it
                -- (ww-mobile-app#426), so a phone ending a deployment it pulled sends
                -- nulls, and lorawan_registration_completed as false. Nothing updates a
                -- snapshot legitimately: the app writes it at creation and the website
                -- edits deployments through PostgREST, not here.
                --
                -- Added in this change (#170): previously absent from both lists, so
                -- app edits to these CamtrapDP fields were dropped without an error.
                -- camera_tilt/detection_distance are double precision, so safe_to_double
                -- (as latitude/longitude/altitude in the insert), not safe_to_numeric.
                camera_tilt = CASE WHEN _item ? 'camera_tilt' THEN public.safe_to_double(NULLIF(_item->>'camera_tilt', '')) ELSE camera_tilt END,
                detection_distance = CASE WHEN _item ? 'detection_distance' THEN public.safe_to_double(NULLIF(_item->>'detection_distance', '')) ELSE detection_distance END,
                bait_use = CASE WHEN _item ? 'bait_use' THEN _item->>'bait_use' ELSE bait_use END,
                feature_type = CASE WHEN _item ? 'feature_type' THEN _item->>'feature_type' ELSE feature_type END,
                habitat = CASE WHEN _item ? 'habitat' THEN _item->>'habitat' ELSE habitat END,
                -- deployment_tags is text[], NOT jsonb: a bare (_item->'deployment_tags')
                -- fails to cast. jsonb_typeof returns NULL for an absent key, so the ELSE
                -- keeps the stored value, while an explicit JSON null clears it.
                deployment_tags = CASE
                    WHEN pg_catalog.jsonb_typeof(_item->'deployment_tags') = 'array'
                        THEN ARRAY(SELECT pg_catalog.jsonb_array_elements_text(_item->'deployment_tags'))
                    WHEN pg_catalog.jsonb_typeof(_item->'deployment_tags') = 'null'
                        THEN NULL
                    ELSE deployment_tags END,
                -- Not part of the start snapshot (#372): the period can change during a
                -- deployment, and the pull carries it, so a phone sends back what it pulled.
                lorawan_ping_minutes = CASE WHEN _item ? 'lorawan_ping_minutes' THEN NULLIF(_item->>'lorawan_ping_minutes', '')::int ELSE lorawan_ping_minutes END,
                updated_at = CASE WHEN _item ? 'updated_at' THEN (_item->>'updated_at')::timestamptz ELSE updated_at END
            WHERE id = (_item->>'id')::uuid;
            GET DIAGNOSTICS _affected = ROW_COUNT;

            -- A location correction (#416): the location keys apply only with a
            -- location_changed_at, through set_deployment_location, so any member of the
            -- project may make one and the later one wins. A key the item leaves out keeps
            -- its stored value. The app resolves no time zone, so a moved point gets NULL,
            -- which the website's fill_missing_timezones refills; an unmoved one keeps its zone.
            _corrected := false;
            IF NULLIF(_item->>'location_changed_at', '') IS NOT NULL
               AND _item ?| ARRAY['location_name', 'location_description', 'camera_location_description',
                                  'latitude', 'longitude', 'altitude', 'accuracy'] THEN
                SELECT * INTO _stored FROM public.deployments AS d WHERE d.id = (_item->>'id')::uuid;
                IF FOUND THEN
                    _latitude := CASE WHEN _item ? 'latitude'
                        THEN public.safe_to_double(NULLIF(_item->>'latitude', '')) ELSE _stored.latitude END;
                    _longitude := CASE WHEN _item ? 'longitude'
                        THEN public.safe_to_double(NULLIF(_item->>'longitude', '')) ELSE _stored.longitude END;
                    BEGIN
                        PERFORM public.set_deployment_location(
                            _stored.id,
                            CASE WHEN _item ? 'location_name' THEN _item->>'location_name' ELSE _stored.location_name END,
                            -- Two accepted keys, the second the legacy name
                            CASE WHEN _item ? 'location_description' OR _item ? 'camera_location_description'
                                THEN COALESCE(_item->>'location_description', _item->>'camera_location_description')
                                ELSE _stored.location_description END,
                            _latitude,
                            _longitude,
                            CASE WHEN _item ? 'altitude'
                                THEN public.safe_to_double(NULLIF(_item->>'altitude', '')) ELSE _stored.altitude END,
                            CASE WHEN _item ? 'accuracy'
                                THEN public.safe_to_double(NULLIF(_item->>'accuracy', '')) ELSE _stored.accuracy END,
                            CASE WHEN _latitude IS NOT DISTINCT FROM _stored.latitude
                                      AND _longitude IS NOT DISTINCT FROM _stored.longitude
                                THEN _stored.timezone ELSE NULL END,
                            (_item->>'location_changed_at')::timestamptz);
                        _corrected := true;
                    EXCEPTION WHEN insufficient_privilege OR no_data_found THEN
                        _corrected := false;
                    END;
                END IF;
            END IF;

            -- RLS refuses a member who did not start the deployment, so the UPDATE above
            -- matched nothing; an update that carried only a correction the member may make
            -- still counts, or the app would mark it refused. One that lost to a later
            -- correction counts too: the next pull brings the winner.
            IF _affected = 0 AND _corrected AND NOT EXISTS (
                SELECT 1 FROM pg_catalog.jsonb_object_keys(_item) AS k (key)
                WHERE k.key <> ALL (ARRAY['id', 'updated_at', 'location_changed_at', 'location_changed_by',
                                          'location_name', 'location_description', 'camera_location_description',
                                          'latitude', 'longitude', 'altitude', 'accuracy', 'timezone'])
            ) THEN
                _affected := 1;
            END IF;

            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    -- DEPLOYMENTS: Deleted (String IDs)
    IF _deployments_deleted IS NOT NULL THEN
        FOR _item IN SELECT * FROM pg_catalog.jsonb_array_elements(_deployments_deleted)
        LOOP
            -- Through soft_delete_deployment, not an UPDATE: the SELECT policy hides the
            -- soft-deleted row, so RLS refuses a client UPDATE that sets deleted_at
            -- (#160). A refusal or unknown id is reported like any write that did not apply.
            BEGIN
                PERFORM public.soft_delete_deployment((_item#>>'{}'::text[])::uuid);
                _affected := 1;
            EXCEPTION WHEN insufficient_privilege OR no_data_found THEN
                _affected := 0;
            END;
            IF _affected = 0 THEN
                _conflicts := _conflicts || pg_catalog.jsonb_build_object(
                    'id', COALESCE(_item->>'id', _item#>>'{}'),
                    'reason', 'not_applied');
            ELSE
                _processed_count := _processed_count + 1;
            END IF;
        END LOOP;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'processed', _processed_count,
        'conflicts', _conflicts
    );
END;
$function$;
