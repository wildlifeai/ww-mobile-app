CREATE TABLE notifications (
  id uuid PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  created_at timestamptz DEFAULT (now()),

  -- Recipient. One row per user per event; fan-out to subscribers happens in the
  -- backend emitter, so each notification belongs to exactly one user.
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,

  -- Optional context for filtering + deep-linking from the UI. NULL for account-level.
  project_id uuid REFERENCES projects (id) ON DELETE CASCADE,
  deployment_id uuid REFERENCES deployments (id) ON DELETE CASCADE,

  type text NOT NULL CHECK (type IN (
    'species_detection',  -- a watched species was detected during AI processing
    'camera_silent',      -- an open deployment's camera sent nothing for 3 ping periods (#359)
    'upload_complete',    -- an upload + AI run finished
    'system',             -- account/system message
    'camera_fault'        -- a camera's health turned to Fault or Warning (#359)
  )),
  title text NOT NULL,
  body text,
  data jsonb,           -- type-specific payload (species, counts, link target)
  read_at timestamptz,  -- NULL = unread
  -- The channels the row goes out on (#433): web shows it in the recipient's feed, email has the
  -- website email it. Copied from the rule when the row is made.
  -- sqlfluff misreads array-type brackets as spacing errors; suppressed on both lines
  channels text[] NOT NULL DEFAULT ARRAY['web']::text[] -- noqa: LT01
    CHECK (channels <@ ARRAY['web', 'email']::text[] AND cardinality(channels) > 0), -- noqa: LT01
  emailed_at timestamptz -- set by the website once it has emailed the row; NULL = not yet
);

-- Recipient feed (newest first) + a partial index for the unread badge count.
CREATE INDEX idx_notifications_user ON notifications (user_id, created_at DESC);
CREATE INDEX idx_notifications_user_unread ON notifications (user_id) WHERE read_at IS NULL;

-- FK indexes so ON DELETE CASCADE from projects/deployments doesn't scan the
-- whole (high-growth) table.
CREATE INDEX idx_notifications_project ON notifications (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_notifications_deployment ON notifications (deployment_id) WHERE deployment_id IS NOT NULL;
-- The rows the website's email job has still to send (#433).
CREATE INDEX idx_notifications_email_pending ON notifications (created_at)
WHERE 'email' = any(channels) AND emailed_at IS NULL;

COMMENT ON TABLE notifications IS 'Per-user notifications (species detections, camera silent, camera fault, upload complete, system). One row per recipient: the website''s backend (service role) or the database''s camera alerts (#359) fan an event out to the users whose rules ask for it, on the channels in channels. Recipients read their own web rows and mark them read via RLS; clients never insert.';
COMMENT ON COLUMN notifications.user_id IS 'Recipient. Each notification belongs to exactly one user.';
COMMENT ON COLUMN notifications.project_id IS 'Project the notification concerns; NULL for account-level messages.';
COMMENT ON COLUMN notifications.deployment_id IS 'Deployment the notification concerns; NULL for project/account-level messages.';
COMMENT ON COLUMN notifications.data IS 'Type-specific payload, e.g. {"scientific_name":"Rattus rattus","count":3,"deployment_id":"...","link":"/annotations?..."}.';
COMMENT ON COLUMN notifications.read_at IS 'When the recipient marked it read; NULL = unread (drives the avatar badge).';
COMMENT ON COLUMN notifications.channels IS 'Where the row goes out (#433): web = the recipient''s feed, which shows only rows with web; email = the website emails it. A non-empty subset of {web,email}, copied from the rule.';
COMMENT ON COLUMN notifications.emailed_at IS 'When the website emailed the row; NULL until then. Set with the service role; the recipient cannot (#433).';

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

-- Recipients read their own feed and mark rows read. The UPDATE grant is column-level
-- (read_at only) so recipients cannot rewrite notification content; inserts are performed
-- by the backend with the service role (no INSERT grant to authenticated).
GRANT SELECT ON public.notifications TO authenticated;
GRANT UPDATE (read_at) ON public.notifications TO authenticated;

GRANT ALL ON public.notifications TO service_role;
