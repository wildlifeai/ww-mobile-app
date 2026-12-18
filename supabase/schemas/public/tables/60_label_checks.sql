-- Label checks (#360): flags the website computes from DINOv3 fingerprints after each
-- Wildlife Brain run and nightly (ww-website#448, design in ww-website#451), and what a
-- reviewer did with each. The website's recompute job writes them with the service role;
-- reviewers read them and mark them checked.
CREATE TABLE label_checks (
  id uuid PRIMARY KEY DEFAULT (gen_random_uuid()),
  observation_id uuid NOT NULL REFERENCES observations (id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('odd_one_out', 'look_alike', 'more_specific')),
  score real NOT NULL,
  other_scientific_name text,
  other_taxon_id uuid REFERENCES taxa (id) ON DELETE SET NULL,
  reference text NOT NULL CHECK (reference IN ('confirmed', 'ai')),
  embedding_run_id uuid REFERENCES embedding_runs (id) ON DELETE SET NULL,
  label_scientific_name text,
  computed_at timestamptz NOT NULL DEFAULT (now()),
  checked_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  checked_at timestamptz,
  outcome text CHECK (outcome IN ('checked', 'relabelled')),

  -- One flag of each kind per label, so a recompute upserts on it.
  CONSTRAINT uq_label_checks_observation_kind UNIQUE (observation_id, kind)
);

-- The review list: a project's open flags of a kind, strongest first.
CREATE INDEX idx_label_checks_project_filter ON label_checks (project_id, outcome, kind, score DESC);
-- Foreign keys whose parent is deleted (#350): the delete finds the rows to clear or remove
-- through these. Partial where the column is mostly empty, which the lookup's = still uses.
CREATE INDEX idx_label_checks_embedding_run_id ON label_checks (embedding_run_id) WHERE embedding_run_id IS NOT NULL;
CREATE INDEX idx_label_checks_checked_by ON label_checks (checked_by) WHERE checked_by IS NOT NULL;

COMMENT ON TABLE label_checks IS 'DINOv3 label-check flags and what a reviewer did with each (#360). Written by ww-website''s recompute job with the service role; read by whoever can read the observation; reviewers set checked_by, checked_at and outcome only.';
COMMENT ON COLUMN label_checks.observation_id IS 'The flagged label.';
COMMENT ON COLUMN label_checks.project_id IS 'The observation''s deployment''s project, for the review list. move_deployment re-points it; read access follows the observation, not this column.';
COMMENT ON COLUMN label_checks.kind IS 'odd_one_out: unlike its species; look_alike: like another species; more_specific: like a narrower taxon.';
COMMENT ON COLUMN label_checks.score IS 'Strength of the flag; higher is stronger.';
COMMENT ON COLUMN label_checks.other_scientific_name IS 'The majority other species, for look_alike and more_specific.';
COMMENT ON COLUMN label_checks.other_taxon_id IS 'That species'' taxa row, when known.';
COMMENT ON COLUMN label_checks.reference IS 'What the species'' reference fingerprints were built from: confirmed labels, or AI labels.';
COMMENT ON COLUMN label_checks.embedding_run_id IS 'The embedding run whose fingerprints the flag was computed from.';
COMMENT ON COLUMN label_checks.label_scientific_name IS 'The label at compute time, so a relabel can clear the flag.';
COMMENT ON COLUMN label_checks.checked_by IS 'Who marked it; a reviewer may set only themselves.';
COMMENT ON COLUMN label_checks.outcome IS 'checked (the label is right) or relabelled; NULL while the flag is open.';

ALTER TABLE label_checks ENABLE ROW LEVEL SECURITY;

GRANT SELECT, UPDATE ON public.label_checks TO authenticated;
GRANT ALL ON public.label_checks TO service_role;
