-- *************************************
-- 4. Triggers using functions
-- *************************************
-- Trigger for deployments
CREATE TRIGGER trg_deployments_updated_at
BEFORE UPDATE ON deployments
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- Trigger for capture_methods
CREATE TRIGGER trg_capture_methods_updated_at
BEFORE UPDATE ON capture_methods
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- Trigger for deployment_statuses
CREATE TRIGGER trg_deployment_statuses_updated_at
BEFORE UPDATE ON deployment_statuses
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- Trigger for devices
CREATE TRIGGER trg_devices_updated_at
BEFORE UPDATE ON devices
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- Skip users (managed by Supabase Auth)

-- Trigger for projects
CREATE TRIGGER trg_projects_updated_at
BEFORE UPDATE ON projects
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- Trigger for log_levels
CREATE TRIGGER trg_log_levels_updated_at
BEFORE UPDATE ON log_levels
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- Trigger for api_logs (T-002 enhancement)
CREATE TRIGGER trg_api_logs_updated_at
BEFORE UPDATE ON api_logs
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- NEW: Triggers for MVP2 tables
-- Trigger for organisations
CREATE TRIGGER trg_organisations_updated_at
BEFORE UPDATE ON organisations
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- Trigger for user_roles
CREATE TRIGGER trg_user_roles_updated_at
BEFORE UPDATE ON user_roles
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

-- ai_model_organisation, lorawan_messages and lorawan_parsed_messages have no updated_at, so
-- they have no set_updated_at trigger: theirs failed every UPDATE until #358 (test 57 guards
-- the rule).

-- trigger to derive lat/long from location
CREATE TRIGGER sync_geolocation_trigger
BEFORE INSERT OR UPDATE ON public.deployments
FOR EACH ROW
EXECUTE FUNCTION public.sync_geolocation();

-- No client update moves a deployment or rewrites its creator (#260), or who corrected
-- its location last (#416). UPDATE OF fires only when one of these columns is in the SET
-- list; the function then refuses a real change, so a PATCH repeating the stored values
-- still passes.
CREATE TRIGGER trg_deployments_lock_columns
BEFORE UPDATE OF project_id, setup_by, location_changed_at, location_changed_by ON public.deployments
FOR EACH ROW
EXECUTE FUNCTION public.lock_deployment_columns();

-- A deployment's device_eui is its device's, whatever the client sends (#323). UPDATE OF
-- fires when either column is in the SET list; the function copies only on a change.
CREATE TRIGGER trg_deployments_copy_device_eui
BEFORE INSERT OR UPDATE OF device_id, device_eui ON public.deployments
FOR EACH ROW
EXECUTE FUNCTION public.copy_deployment_device_eui();

-- A deployment written to a merged camera row goes to the camera's kept row (#478). It also
-- sets device_eui from the kept row, so it does not matter whether it fires before or after
-- trg_deployments_copy_device_eui.
CREATE TRIGGER trg_deployments_redirect_merged_device
BEFORE INSERT OR UPDATE OF device_id ON public.deployments
FOR EACH ROW
EXECUTE FUNCTION public.redirect_merged_device();

-- Links the camera's LoRaWAN messages that arrived before the deployment reached the server
-- (#406). AFTER, so the deployment exists for the messages to point at.
CREATE TRIGGER trg_deployments_link_early_lorawan
AFTER INSERT OR UPDATE OF device_id, deployment_start, deployment_end ON public.deployments
FOR EACH ROW
EXECUTE FUNCTION public.link_early_lorawan_messages();

-- No client update moves a project to another organisation, except a ww_admin's (#260).
-- Only a ww_admin changes a camera's Bluetooth id or EUI (#327, #323); a first EUI comes
-- through fill_device_eui (#420). merged_into is the migrations' (#478).
CREATE TRIGGER trg_devices_lock_columns
BEFORE UPDATE OF bluetooth_id, device_eui, merged_into ON public.devices
FOR EACH ROW
EXECUTE FUNCTION public.lock_device_columns();

-- A camera's new DevEUI links the messages it sent before, for its live deployments (#431).
-- AFTER, so link_lorawan_messages reads the new DevEUI.
CREATE TRIGGER trg_devices_link_lorawan
AFTER UPDATE OF device_eui ON public.devices
FOR EACH ROW
WHEN (new.device_eui IS DISTINCT FROM old.device_eui AND new.device_eui <> '')
EXECUTE FUNCTION public.link_device_lorawan_messages();

CREATE TRIGGER trg_projects_lock_organisation
BEFORE UPDATE OF organisation_id ON public.projects
FOR EACH ROW
EXECUTE FUNCTION public.lock_project_organisation();

-- No client update moves media to another deployment or rewrites its uploader (#267).
CREATE TRIGGER trg_media_lock_columns
BEFORE UPDATE OF deployment_id, uploaded_by ON public.media
FOR EACH ROW
EXECUTE FUNCTION public.lock_media_columns();

-- A photo's local_hour, from its timestamp and its deployment's time zone (#335). UPDATE OF
-- local_hour too, so a client's own value is recomputed rather than kept.
CREATE TRIGGER trg_media_local_hour
BEFORE INSERT OR UPDATE OF "timestamp", deployment_id, local_hour ON public.media
FOR EACH ROW
EXECUTE FUNCTION public.set_media_local_hour();

-- A deployment's new time zone reaches its photos' local_hour (#335). The WHEN keeps a
-- push_changes update that resends the same zone from touching every photo.
CREATE TRIGGER trg_deployments_refresh_media_local_hour
AFTER UPDATE OF timezone ON public.deployments
FOR EACH ROW
WHEN (old.timezone IS DISTINCT FROM new.timezone)
EXECUTE FUNCTION public.refresh_media_local_hour();

-- A LoRaWAN message's RSSI, SNR and gateway count, from its own rx_metadata (#414). Insert
-- only: lorawan-ingest never updates a stored message.
CREATE TRIGGER trg_lorawan_messages_signal
BEFORE INSERT ON public.lorawan_messages
FOR EACH ROW
EXECUTE FUNCTION public.set_lorawan_signal();

-- A parsed WW500 message's detections and analyses, the rise in its positive and total counts
-- since the deployment's previous ones (#358, #415). Insert only: lorawan-ingest never updates
-- a parsed row.
CREATE TRIGGER trg_lorawan_parsed_nn_detections
BEFORE INSERT ON public.lorawan_parsed_messages
FOR EACH ROW
EXECUTE FUNCTION public.set_lorawan_nn_detections();

-- Tells camera_fault recipients when a message moves the camera into a worse health state
-- (#359). AFTER, so the state it computes includes the new row.
CREATE TRIGGER trg_lorawan_parsed_camera_fault
AFTER INSERT ON public.lorawan_parsed_messages
FOR EACH ROW
EXECUTE FUNCTION public.notify_camera_fault();

-- Matches a camera's settings reply to its downlink request, and follows a new check-in period
-- into lorawan_ping_minutes (#403).
CREATE TRIGGER trg_lorawan_parsed_downlink_reply
AFTER INSERT ON public.lorawan_parsed_messages
FOR EACH ROW
WHEN (new.kind IN ('op_get', 'op_set'))
EXECUTE FUNCTION public.match_lorawan_downlink_reply();

-- Trigger for project_invitations (moved from table file)
CREATE TRIGGER update_project_invitations_updated_at
  BEFORE UPDATE ON project_invitations
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Trigger for api_jobs
CREATE TRIGGER trg_api_jobs_updated_at
  BEFORE UPDATE ON api_jobs
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Trigger for media
CREATE TRIGGER trg_media_updated_at
  BEFORE UPDATE ON media
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Trigger for observations
CREATE TRIGGER trg_observations_updated_at
  BEFORE UPDATE ON observations
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- NOTE: detections has no updated_at trigger — it is an append-only archive table.

-- ── v4 Wildlife Brain tables ──────────────────────────────────────────
-- NOTE: embedding_runs (created_at/completed_at) intentionally has no updated_at trigger.

-- Trigger for media_assets
CREATE TRIGGER trg_media_assets_updated_at
  BEFORE UPDATE ON media_assets
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Trigger for media_embeddings
CREATE TRIGGER trg_media_embeddings_updated_at
  BEFORE UPDATE ON media_embeddings
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Trigger for cluster_assignments
CREATE TRIGGER trg_cluster_assignments_updated_at
  BEFORE UPDATE ON cluster_assignments
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Trigger for notification_rules (notifications is insert-then-mark-read only and
-- has no updated_at column, so it intentionally has no trigger).
CREATE TRIGGER trg_notification_rules_updated_at
  BEFORE UPDATE ON notification_rules
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Trigger for upload_quotas (keep updated_at fresh on edits).
CREATE TRIGGER trg_upload_quotas_updated_at
  BEFORE UPDATE ON upload_quotas
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Trigger for cost_months (#417): the amount's last edit, and by whom.
CREATE TRIGGER trg_cost_months_updated_at
  BEFORE UPDATE ON cost_months
  FOR EACH ROW
  EXECUTE FUNCTION set_cost_month_updated();

-- Trigger for device_alert_rules
CREATE TRIGGER trg_device_alert_rules_updated_at
  BEFORE UPDATE ON device_alert_rules
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();
