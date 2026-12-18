CREATE TABLE annotation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deployment_id uuid NOT NULL REFERENCES deployments (id) ON DELETE CASCADE,
  run_type text NOT NULL CHECK (run_type IN ('ai_inference', 'human_review', 'event_aggregation')),
  model_id uuid REFERENCES ai_models (id) ON DELETE SET NULL,
  config jsonb,
  started_at timestamptz DEFAULT now(),
  completed_at timestamptz CHECK (completed_at IS NULL OR completed_at >= started_at),
  observation_count int DEFAULT 0 CHECK (observation_count >= 0),
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  gpu_seconds double precision CHECK (gpu_seconds IS NULL OR gpu_seconds >= 0),
  CONSTRAINT chk_annotation_run_provenance CHECK (
    (run_type <> 'ai_inference' OR model_id IS NOT NULL)
    AND (run_type <> 'human_review' OR created_by IS NOT NULL)
  )
);

-- Per-user compute aggregation (admin_user_usage / my_upload_usage / project usage, #417).
CREATE INDEX idx_annotation_runs_created_by ON annotation_runs (created_by);
-- Foreign keys whose parent is deleted (#350): the delete finds the rows to clear or remove
-- through these. Partial where the column is mostly empty, which the lookup's = still uses.
CREATE INDEX idx_annotation_runs_deployment_id ON annotation_runs (deployment_id);
CREATE INDEX idx_annotation_runs_model_id ON annotation_runs (model_id) WHERE model_id IS NOT NULL;

COMMENT ON TABLE annotation_runs IS 'Tracks history, provenance, and configuration of model inferences, human labeling, and clustering jobs.';
COMMENT ON COLUMN annotation_runs.deployment_id IS 'Deployment of interest.';
COMMENT ON COLUMN annotation_runs.run_type IS 'Category of job: ai_inference, human_review, or event_aggregation.';
COMMENT ON COLUMN annotation_runs.model_id IS 'AI model version run (null for human review).';
COMMENT ON COLUMN annotation_runs.config IS 'Key parameters used during execution (e.g. confidence threshold, temporal gap).';
COMMENT ON COLUMN annotation_runs.gpu_seconds IS 'GPU time the cluster measured for the photos of this run, in seconds; NULL for a run not done on a GPU. Set by the website''s worker; the usage functions split the GPU bill by it (#417).';

ALTER TABLE annotation_runs ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.annotation_runs TO authenticated;

GRANT ALL ON public.annotation_runs TO service_role;
