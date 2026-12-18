-- *** notifications RLS Policies ***
-- A notification belongs to exactly one recipient. Users may read and mark read ONLY
-- their own rows, and only those with web among their channels: an email-only row is the
-- website's to send, never in the feed or the unread count (#433). Rows are created by the
-- backend with the service role (no INSERT policy / grant for authenticated).

CREATE POLICY "Users can view their own notifications"
  ON notifications
  FOR SELECT
  TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND 'web' = ANY(channels)
  );

CREATE POLICY "Users can mark their own notifications read"
  ON notifications
  FOR UPDATE
  TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND 'web' = ANY(channels)
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND 'web' = ANY(channels)
  );
