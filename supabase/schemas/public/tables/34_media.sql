CREATE TABLE media (
  id uuid PRIMARY KEY NOT NULL DEFAULT (gen_random_uuid()),
  created_at timestamptz DEFAULT (now()),
  updated_at timestamptz DEFAULT (now()),
  deleted_at timestamptz,

  -- Deployment link
  deployment_id uuid NOT NULL REFERENCES deployments (id) ON DELETE CASCADE,

  -- CamtrapDP core fields
  file_path text NOT NULL,
  file_name text,
  file_mediatype text NOT NULL DEFAULT 'image/jpeg',
  timestamp timestamptz,
  capture_method_id int REFERENCES capture_methods (id),
  exif_metadata jsonb,
  file_public boolean NOT NULL DEFAULT false,
  favorite boolean NOT NULL DEFAULT false,
  media_comments text,

  -- Provenance / deduplication
  file_hash text,
  uploaded_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,

  -- Capture hour in the deployment's time zone, for the website's day/night filter (#335).
  -- Kept by trg_media_local_hour and trg_deployments_refresh_media_local_hour
  -- (functions/52_media_local_hour.sql); a client's own value is overwritten.
  local_hour smallint CHECK (local_hour >= 0 AND local_hour <= 23)
);

-- Unique constraint to support composite FK from observations/observation_events
ALTER TABLE media ADD CONSTRAINT uq_media_id_deployment UNIQUE (id, deployment_id);

-- Indexes
-- A deployment's photos by hour, for the day/night filter (#335); it also serves lookups by
-- deployment_id alone, which had their own index until then.
CREATE INDEX idx_media_deployment_local_hour ON media (deployment_id, local_hour);
CREATE INDEX idx_media_timestamp ON media (timestamp);
CREATE INDEX idx_media_file_hash ON media (file_hash);
CREATE INDEX idx_media_deleted_at ON media (deleted_at);
-- Per-user upload aggregation (admin_user_usage / my_upload_usage).
CREATE INDEX idx_media_uploaded_by ON media (uploaded_by) WHERE deleted_at IS null;
-- A deployment's live photos, which the website's GPU lease counts for each job through
-- PostgREST (#439): an index-only scan, where idx_media_deployment_local_hour reads every
-- row to check deleted_at. The count timed out in production on 4 Dec 2026 (ww-website#670).
CREATE INDEX idx_media_live_deployment ON media (deployment_id) WHERE deleted_at IS null;
-- The website's review grid (#489): one deployment's live photos newest first, a page at a time
-- (ORDER BY timestamp DESC NULLS LAST, id LIMIT 100). Without it each page read and sorted every
-- photo of the deployment, and timed out in production on 17 Dec 2026.
CREATE INDEX idx_media_live_deployment_newest ON media (deployment_id, timestamp DESC NULLS LAST, id) WHERE deleted_at IS null;
-- The website's pipeline reads all of a deployment's photos in pages by id (#489):
-- deployment_id = ? AND id > ? ORDER BY id LIMIT 1000, so a page reads its own rows only.
CREATE INDEX idx_media_deployment_id ON media (deployment_id, id);
-- The website's upload asks which of a batch's paths a deployment already holds (#489):
-- deployment_id = ? AND file_path IN (...). idx_media_file_hash serves the same ask by hash.
CREATE INDEX idx_media_deployment_file_path ON media (deployment_id, file_path);

COMMENT ON TABLE media IS 'Image and video records captured by camera trap deployments. Equivalent to the CamtrapDP media table.';
COMMENT ON COLUMN media.deployment_id IS 'Deployment that produced this media file.';
COMMENT ON COLUMN media.file_path IS 'Where the original photo is, read only by ww-website: s3://<bucket>/originals/<project_id>/<deployment_id>/<file_hash>.<ext>, the website''s S3 bucket. Before the move to AWS on 2026-11-29 it was a Google Drive path (gdrive://); those originals were copied to S3 on 2026-12-04 (ww-website#465).';
COMMENT ON COLUMN media.file_name IS 'Original filename from the camera or SD card.';
COMMENT ON COLUMN media.file_mediatype IS 'MIME type of the file (CamtrapDP fileMediatype).';
COMMENT ON COLUMN media.timestamp IS 'Capture timestamp extracted from EXIF (CamtrapDP timestamp).';
COMMENT ON COLUMN media.capture_method_id IS 'How the image was triggered: activity detection or timelapse (CamtrapDP captureMethod).';
COMMENT ON COLUMN media.exif_metadata IS 'Raw EXIF metadata extracted from the file on ingest.';
COMMENT ON COLUMN media.file_public IS 'Whether this file may be publicly shared (CamtrapDP filePublic).';
COMMENT ON COLUMN media.favorite IS 'User-flagged favourite image (CamtrapDP favorite).';
COMMENT ON COLUMN media.file_hash IS 'SHA-256 hash of file contents used for deduplication on upload.';
COMMENT ON COLUMN media.uploaded_by IS 'User who uploaded this file via the web interface.';
COMMENT ON COLUMN media.local_hour IS 'Hour (0-23) of timestamp in the deployment''s time zone, UTC when it has none or it is unknown; NULL without a timestamp. Kept by triggers; the website decides which hours are night.';
COMMENT ON COLUMN media.deleted_at IS 'Soft delete timestamp — NULL means active.';

ALTER TABLE media ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.media TO authenticated;

GRANT ALL ON public.media TO service_role;
