-- Protected areas a deployment can stand in, for the GBF report's Target 3 (#442): a deployment
-- is inside when one of the polygons covers deployments.location (gbf_report_counts, p_area
-- 'protected'). Public open data in the database rather than looked up by the website, because
-- the app creates deployments directly and only the database sees every one.
--
-- Loaded by the "Load protected areas" workflow (scripts/load-protected-areas.js), run by hand
-- per environment, which replaces a source's rows. No client writes them
-- (98_authenticated_write_grants.sql).
--
-- Sources:
-- - doc_pcl: the Department of Conservation's Public Conservation Land, CC BY 4.0, attribution
--   "Department of Conservation". Simplified to about 10 m when loaded.
CREATE TABLE protected_areas (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('doc_pcl')),
  source_id text NOT NULL,
  name text NOT NULL,
  designation text NOT NULL,
  boundary GEOGRAPHY (MULTIPOLYGON, 4326) NOT NULL,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, source_id)
);

CREATE INDEX protected_areas_boundary_idx ON protected_areas USING gist (boundary);

COMMENT ON TABLE protected_areas IS 'Protected areas from public open data, for the GBF report''s Target 3 (#442): a deployment is inside when a boundary covers its location. Loaded by the Load protected areas workflow, which replaces a source''s rows; no client writes them.';
COMMENT ON COLUMN protected_areas.source IS 'Where the row comes from: doc_pcl, the Department of Conservation''s Public Conservation Land (CC BY 4.0, attribution "Department of Conservation").';
COMMENT ON COLUMN protected_areas.source_id IS 'The source''s own id: NaPALIS_ID for doc_pcl. The loader matches rows on it.';
COMMENT ON COLUMN protected_areas.name IS 'The name the source gives, e.g. Tongariro National Park.';
COMMENT ON COLUMN protected_areas.designation IS 'The source''s kind of area, as it spells it: for doc_pcl NATIONAL_PARK, CONSERVATION_AREA, RESERVE, MARGINAL_STRIP or WILDLIFE_AREA.';
COMMENT ON COLUMN protected_areas.boundary IS 'The area, WGS 84, simplified by the loader to about 10 m.';
COMMENT ON COLUMN protected_areas.loaded_at IS 'When the load that last wrote the row started; a load deletes its source''s rows it did not write.';

ALTER TABLE protected_areas ENABLE ROW LEVEL SECURITY;

-- Signed-in users read, through the policy (yyy_policies/97b_protected_areas.sql).
GRANT SELECT ON public.protected_areas TO authenticated;
GRANT ALL ON public.protected_areas TO service_role;
