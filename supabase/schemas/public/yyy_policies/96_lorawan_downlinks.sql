-- *** LoRaWAN downlink requests (#403) ***
--
-- Read like lorawan_messages: the deployment's project (project_viewer and up, which includes
-- the organisation's managers) and ww_admin, the deployments rule once per statement through
-- readable_deployment_ids (#349). No client writes: request_lorawan_downlink and the
-- lorawan-downlink function write as the service role (98_authenticated_write_grants.sql).
CREATE POLICY "lorawan_downlinks_select_policy"
  ON lorawan_downlinks
  FOR SELECT
  TO authenticated
  USING (lorawan_downlinks.deployment_id IN (SELECT public.readable_deployment_ids()));

COMMENT ON POLICY "lorawan_downlinks_select_policy" ON lorawan_downlinks
IS 'The deployment''s project and ww_admins read a camera''s settings requests (#403)';
