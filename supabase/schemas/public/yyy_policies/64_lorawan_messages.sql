-- *** LoRaWAN Messages RLS Policies ***
--
-- Access control for raw LoRaWAN messages from camera devices
-- - The deployment's project and ww_admin read a message
-- - System processes (via service role) can insert messages
-- - Only system admins can delete messages
--

-- SELECT: a message is its deployment's project's data (#323). Any project may deploy a
-- camera (#320), so the camera's organisation no longer reads its messages, and a
-- message with no deployment is for ww_admin only. has_project_role counts an
-- organisation manager as a viewer of every project in the organisation (#162).
CREATE POLICY "lorawan_messages_select_policy"
  ON lorawan_messages
  FOR SELECT
  TO authenticated
  USING (
    -- The deployments SELECT rule, once per statement through readable_deployment_ids (#349):
    -- row by row it cost 1.35 s to count 50,000 observations.
    -- ww_admin also reads a message with no deployment; wrapped so it too runs once.
    (SELECT has_system_role((SELECT auth.uid()), 'ww_admin'))
    OR lorawan_messages.deployment_id IN (SELECT public.readable_deployment_ids())
  );

-- INSERT: System processes can insert messages (typically via service role)
-- Note: This policy allows authenticated users, but in practice, messages are inserted
-- by backend services using the service role key which bypasses RLS
CREATE POLICY "lorawan_messages_insert_policy"
  ON lorawan_messages
  FOR INSERT
  TO authenticated
  WITH CHECK (
    -- WW Admins can insert messages (for testing/debugging)
    has_system_role((SELECT auth.uid()), 'ww_admin')
  );

-- UPDATE: Only system admins can update messages (e.g., mark as processed)
CREATE POLICY "lorawan_messages_update_policy"
  ON lorawan_messages
  FOR UPDATE
  TO authenticated
  USING (
    has_system_role((SELECT auth.uid()), 'ww_admin')
  )
  WITH CHECK (
    has_system_role((SELECT auth.uid()), 'ww_admin')
  );

-- DELETE: Only system admins can delete messages
CREATE POLICY "lorawan_messages_delete_policy"
  ON lorawan_messages
  FOR DELETE
  TO authenticated
  USING (
    has_system_role((SELECT auth.uid()), 'ww_admin')
  );

COMMENT ON POLICY "lorawan_messages_select_policy" ON lorawan_messages
IS 'The deployment''s project members and ww_admins can view a LoRaWAN message (#323)';

COMMENT ON POLICY "lorawan_messages_insert_policy" ON lorawan_messages
IS 'Only ww_admins can insert messages (backend services use service role which bypasses RLS)';

COMMENT ON POLICY "lorawan_messages_update_policy" ON lorawan_messages
IS 'Only ww_admins can update messages (e.g., mark as processed)';

COMMENT ON POLICY "lorawan_messages_delete_policy" ON lorawan_messages
IS 'Only ww_admins can delete messages';
