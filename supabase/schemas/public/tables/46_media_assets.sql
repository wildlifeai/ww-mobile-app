CREATE TABLE media_assets (
  media_id uuid PRIMARY KEY REFERENCES media (id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT (now()),
  updated_at timestamptz DEFAULT (now()),

  -- Not set (#418): media.file_path says where the original is, and the *_url columns
  -- below are the renditions. The CHECK keeps the values of the setup before AWS.
  storage_provider text
    CHECK (storage_provider IS NULL OR storage_provider IN ('google_drive', 'azure_blob', 'supabase_storage')),
  storage_key text,

  -- Renditions the website makes, in its S3 bucket behind CloudFront (#428).
  thumbnail_url text,    -- ~300px JPEG (grid)
  preview_url text,      -- ~800px JPEG (detail panel)
  animal_crop_url text,  -- best-detection bbox crop, DINOv3 input

  -- Source image dimensions / size.
  file_size_bytes bigint CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  original_width int CHECK (original_width IS NULL OR original_width > 0),
  original_height int CHECK (original_height IS NULL OR original_height > 0),

  -- Dimensions are known as a pair or not at all.
  CONSTRAINT chk_dimensions_complete CHECK (
    (original_width IS NULL AND original_height IS NULL)
    OR (original_width IS NOT NULL AND original_height IS NOT NULL)
  ),

  -- A storage location is described by provider + key together, or neither.
  CONSTRAINT chk_storage_complete CHECK (
    (storage_provider IS NULL AND storage_key IS NULL)
    OR (storage_provider IS NOT NULL AND storage_key IS NOT NULL)
  )
);

COMMENT ON TABLE media_assets IS 'Website/AI-derived storage metadata and CDN renditions for a media row, one row per media, kept apart from media itself.';
COMMENT ON COLUMN media_assets.storage_provider IS 'Not set: media.file_path says where the original is, and thumbnail_url, preview_url and animal_crop_url are the renditions (#418). google_drive and azure_blob are from the setup before the website moved to AWS on 2026-11-29.';
COMMENT ON COLUMN media_assets.file_size_bytes IS 'Size of the original in bytes, as the website stored it (the uploaded file, not a rendition). The usage functions count it as storage held (#417).';
COMMENT ON COLUMN media_assets.storage_key IS 'Not set; set together with storage_provider (chk_storage_complete).';
COMMENT ON COLUMN media_assets.thumbnail_url IS '~300px JPEG in the website''s S3 bucket, served through CloudFront; primary source for the image grid.';
COMMENT ON COLUMN media_assets.preview_url IS '~800px JPEG in the website''s S3 bucket, served through CloudFront; used in the detail panel.';
COMMENT ON COLUMN media_assets.animal_crop_url IS 'Best-detection bounding-box crop in the website''s S3 bucket, served through CloudFront; consumed as DINOv3 input.';

ALTER TABLE media_assets ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.media_assets TO authenticated;

GRANT ALL ON public.media_assets TO service_role;
