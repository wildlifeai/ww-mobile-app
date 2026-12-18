-- The counts of the website's GBF contribution report (#362), so GET /api/reports/gbf
-- receives totals instead of reading every photo of the selection in 1,000-row pages.
--
-- The rules are ported from ww-website backend/app/domain/gbf_report.py, with the photo verdict
-- from photo_verdict (backend/app/domain/public_api.py) and photoVerdict
-- (frontend/src/lib/observations.ts). Change them together with those files.
--
-- Access is the observations read rule, applied once per deployment as in
-- functions/51_website_counts.sql: the deployment not deleted, and project_viewer or above on
-- its project. A caller with no auth.uid(), the service role included, counts nothing.
--
-- - Area (#442): p_area 'protected' counts only the deployments whose location a
--   protected_areas boundary covers (Target 3), 'restoration' only those of projects with
--   restoration_site (Target 2), NULL every deployment. A deployment with no location is in no
--   protected area. Any other value raises 22023.
-- - Period: [p_from, p_to) on media.timestamp; a photo with no timestamp is in none.
-- - Live: media.deleted_at and observations.deleted_at NULL. A photo's observations are in the
--   order written: created_at, then id.
-- - iNaturalist community identifications (source_type 'inaturalist') are read nowhere: they
--   are never a verdict, an AI or reviewed photo, a reviewer or a species (#435). The website
--   leaves them out of its photo verdict in the same release (ww-website#123 part 3).
-- - Human reviewed: review_status human_reviewed, expert_reviewed or consensus_approved, or no
--   review_status and a human classification_method or source_type.
-- - Human row: source_type 'human', or no source_type and classification_method 'human'.
-- - Verdict: among the human-reviewed rows the first human row, else the first that is not
--   consensus, else the first. Without one, a consensus row decides: blank is empty, anything
--   else takes the first row that is not consensus, not blank and named. Otherwise the first
--   row. A photo counts as a species when that row has a scientific_name.
-- - Flagged taxon: taxa with invasive_status, or conservation_status Vulnerable, Endangered or
--   Critically Endangered, found by the label's taxon_id when it has one, else by
--   lower(trim(scientific_name)); two flagged taxa with that name take the lower id.
-- - Species key: the flagged taxon's name, else the label's, lowered and trimmed.
-- - Detection: per deployment and species key, photos in time order; more than 30 minutes
--   after the previous photo starts a new one. Its time is its first photo's.
-- - A detection is flagged when its species key is that of a photo in the period found as a
--   flagged taxon, as gbf_report.py maps a species to its taxon.
-- - AI photo: one with a row of source_type ai or consensus, classification_method machine or
--   review_status ai_reviewed. Reviewed photo: one with a human-reviewed row. Reviewers: the
--   distinct coalesce(reviewer_id, annotator_id) of those rows.
-- - Reviewed detections: detections counted over the reviewed photos alone, per project.
-- - seen_before: a live photo at the deployment before p_from whose verdict has the same
--   species key. Only photos with a row that could carry a flagged key are read.
-- - Effort (#453): a deployment's camera-nights in a window are the days, fractional, by which
--   [deployment_start, coalesce(deployment_end, now())) overlaps it, as camera_nights in
--   gbf_report.py. camera_nights sums them over [p_from, p_to) for every deployment counted,
--   with a photo or not; camera_nights_by_month per UTC calendar month clipped to the period
--   (gbf_report.py months), every month of the period listed, none left out at zero. Neither is
--   rounded: the website rounds. deployments lists the ids of the deployments counted.
-- - month (YYYY-MM) and first_detection_at (ISO 8601, Z) are UTC. The other lists hold non-zero
--   entries only, ordered by their ids.
--
-- plpgsql, not SQL: functions load before the tables, and a SQL body is checked at creation.
CREATE OR REPLACE FUNCTION public.gbf_report_counts(
  p_project_ids uuid [],
  p_from timestamptz,
  p_to timestamptz,
  p_area text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
BEGIN
  IF p_area IS NOT NULL AND p_area NOT IN ('protected', 'restoration') THEN
    RAISE EXCEPTION 'p_area must be protected, restoration or NULL, not %', p_area
      USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH readable AS (
      SELECT d.id, d.project_id, d.deployment_start, COALESCE(d.deployment_end, now()) AS deployment_end
      FROM public.deployments AS d
      WHERE d.project_id = ANY (p_project_ids)
        AND d.deleted_at IS NULL
        AND public.has_project_role((SELECT auth.uid()), d.project_id, 'project_viewer')
        AND (
          p_area IS NULL
          OR (
            p_area = 'protected'
            AND EXISTS (
              SELECT 1
              FROM public.protected_areas AS pa
              WHERE public.st_covers(pa.boundary, d.location)
            )
          )
          OR (
            p_area = 'restoration'
            AND EXISTS (
              SELECT 1
              FROM public.projects AS pr
              WHERE pr.id = d.project_id AND pr.restoration_site
            )
          )
        )
    ),

    flagged_taxa AS (
      SELECT t.id, pg_catalog.lower(TRIM(t.scientific_name)) AS species_key
      FROM public.taxa AS t
      WHERE t.invasive_status
        OR t.conservation_status IN ('Vulnerable', 'Endangered', 'Critically Endangered')
    ),

    flagged_by_name AS (
      SELECT DISTINCT ON (ft.species_key) ft.species_key, ft.id
      FROM flagged_taxa AS ft
      ORDER BY ft.species_key ASC, ft.id ASC
    ),

    photo AS (
      SELECT m.id, m.deployment_id, m.timestamp AS taken
      FROM readable AS r
      INNER JOIN public.media AS m ON m.deployment_id = r.id
      WHERE m.deleted_at IS NULL
        AND m.timestamp >= p_from
        AND m.timestamp < p_to
    ),

    period_obs AS (
      SELECT
        p.id AS media_id, p.deployment_id, p.taken, true AS in_period, o.id, o.created_at,
        o.scientific_name, o.observation_type, o.taxon_id, o.source_type, o.review_status,
        o.classification_method, COALESCE(o.reviewer_id, o.annotator_id) AS reviewer
      FROM photo AS p
      INNER JOIN public.observations AS o ON o.media_id = p.id
      WHERE o.deleted_at IS NULL
        AND o.source_type IS DISTINCT FROM 'inaturalist'
    ),

    -- Deployments where a period photo has a row that could carry a flagged species key.
    look_back AS (
      SELECT DISTINCT po.deployment_id
      FROM period_obs AS po
      WHERE po.taxon_id IN (SELECT ft.id FROM flagged_taxa AS ft)
        OR pg_catalog.lower(TRIM(po.scientific_name)) IN (SELECT ft.species_key FROM flagged_taxa AS ft)
    ),

    earlier_obs AS (
      SELECT
        m.id AS media_id, m.deployment_id, m.timestamp AS taken, false AS in_period, o.id, o.created_at,
        o.scientific_name, o.observation_type, o.taxon_id, o.source_type, o.review_status,
        o.classification_method, COALESCE(o.reviewer_id, o.annotator_id) AS reviewer
      FROM look_back AS lb
      INNER JOIN public.media AS m ON m.deployment_id = lb.deployment_id
      INNER JOIN public.observations AS o ON o.media_id = m.id
      WHERE m.deleted_at IS NULL
        AND m.timestamp < p_from
        AND o.deleted_at IS NULL
        AND o.source_type IS DISTINCT FROM 'inaturalist'
        AND EXISTS (
          SELECT 1
          FROM public.observations AS f
          WHERE f.media_id = m.id
            AND f.deleted_at IS NULL
            AND f.source_type IS DISTINCT FROM 'inaturalist'
            AND (
              f.taxon_id IN (SELECT ft.id FROM flagged_taxa AS ft)
              OR pg_catalog.lower(TRIM(f.scientific_name)) IN (SELECT ft.species_key FROM flagged_taxa AS ft)
            )
        )
    ),

    obs AS (
      SELECT
        u.media_id, u.deployment_id, u.taken, u.in_period, u.scientific_name, u.observation_type,
        u.taxon_id, u.source_type, u.reviewer,
        pg_catalog.row_number() OVER (PARTITION BY u.media_id ORDER BY u.created_at ASC, u.id ASC) AS pos,
        (
          u.review_status IN ('human_reviewed', 'expert_reviewed', 'consensus_approved')
          OR (COALESCE(u.review_status, '') = '' AND (u.classification_method = 'human' OR u.source_type = 'human'))
        ) IS TRUE AS reviewed,
        (
          u.source_type = 'human' OR (u.source_type IS NULL AND u.classification_method = 'human')
        ) IS TRUE AS human_row,
        (
          u.source_type IN ('ai', 'consensus') OR u.classification_method = 'machine' OR u.review_status = 'ai_reviewed'
        ) IS TRUE AS ai
      FROM (
        SELECT
          po.media_id, po.deployment_id, po.taken, po.in_period, po.id, po.created_at, po.scientific_name,
          po.observation_type, po.taxon_id, po.source_type, po.review_status, po.classification_method, po.reviewer
        FROM period_obs AS po
        UNION ALL
        SELECT
          eo.media_id, eo.deployment_id, eo.taken, eo.in_period, eo.id, eo.created_at, eo.scientific_name,
          eo.observation_type, eo.taxon_id, eo.source_type, eo.review_status, eo.classification_method, eo.reviewer
        FROM earlier_obs AS eo
      ) AS u
    ),

    verdict AS (
      SELECT
        o.media_id, o.deployment_id, o.taken, o.in_period,
        pg_catalog.bool_or(o.ai) AS ai,
        pg_catalog.bool_or(o.reviewed) AS reviewed,
        COALESCE(
          pg_catalog.min(o.pos) FILTER (WHERE o.reviewed AND o.human_row),
          pg_catalog.min(o.pos) FILTER (WHERE o.reviewed AND o.source_type IS DISTINCT FROM 'consensus'),
          pg_catalog.min(o.pos) FILTER (WHERE o.reviewed)
        ) AS human_pos,
        pg_catalog.min(o.pos) FILTER (WHERE o.source_type = 'consensus') AS consensus_pos,
        pg_catalog.min(o.pos) FILTER (
          WHERE o.source_type IS DISTINCT FROM 'consensus'
            AND o.observation_type IS DISTINCT FROM 'blank'
            AND o.scientific_name <> ''
        ) AS named_pos,
        pg_catalog.array_agg(o.observation_type ORDER BY o.pos) AS types,
        pg_catalog.array_agg(o.scientific_name ORDER BY o.pos) AS names,
        pg_catalog.array_agg(o.taxon_id ORDER BY o.pos) AS taxon_ids
      FROM obs AS o
      GROUP BY o.media_id, o.deployment_id, o.taken, o.in_period
    ),

    label AS (
      SELECT
        v.deployment_id, v.taken, v.in_period, v.reviewed,
        v.names[x.pos] AS scientific_name,
        v.taxon_ids[x.pos] AS taxon_id
      FROM verdict AS v
      CROSS JOIN LATERAL (
        SELECT CASE
          WHEN v.human_pos IS NOT NULL THEN v.human_pos
          WHEN v.consensus_pos IS NOT NULL
            THEN CASE WHEN v.types[v.consensus_pos] = 'blank' THEN NULL ELSE v.named_pos END
          ELSE 1
        END AS pos
      ) AS x
    ),

    -- Photos that count as a species: the label named.
    keyed AS (
      SELECT
        l.deployment_id, l.taken, l.in_period, l.reviewed,
        COALESCE(ti.id, tn.id) AS taxon_id,
        NULLIF(COALESCE(ti.species_key, pg_catalog.lower(TRIM(l.scientific_name))), '') AS species_key
      FROM label AS l
      LEFT JOIN flagged_taxa AS ti ON ti.id = l.taxon_id
      LEFT JOIN flagged_by_name AS tn
        ON l.taxon_id IS NULL AND tn.species_key = pg_catalog.lower(TRIM(l.scientific_name))
      WHERE l.scientific_name <> ''
    ),

    step AS (
      SELECT
        k.deployment_id, k.species_key, k.taken, k.reviewed,
        k.taken - pg_catalog.lag(k.taken) OVER (
          PARTITION BY k.deployment_id, k.species_key ORDER BY k.taken
        ) AS gap,
        k.taken - pg_catalog.lag(k.taken) OVER (
          PARTITION BY k.deployment_id, k.species_key, k.reviewed ORDER BY k.taken
        ) AS reviewed_gap
      FROM keyed AS k
      WHERE k.in_period AND k.species_key IS NOT NULL
    ),

    detection AS (
      SELECT s.deployment_id, s.species_key, s.taken AS started
      FROM step AS s
      WHERE s.gap IS NULL OR s.gap > INTERVAL '30 minutes'
    ),

    taxon_of AS (
      SELECT DISTINCT ON (k.species_key) k.species_key, k.taxon_id
      FROM keyed AS k
      WHERE k.in_period AND k.species_key IS NOT NULL AND k.taxon_id IS NOT NULL
      ORDER BY k.species_key ASC, k.taxon_id ASC
    ),

    flagged_detection AS (
      SELECT t.taxon_id, d.deployment_id, d.species_key, d.started
      FROM detection AS d
      INNER JOIN taxon_of AS t ON t.species_key = d.species_key
    ),

    flagged_month AS (
      SELECT
        f.taxon_id, f.deployment_id,
        pg_catalog.to_char(f.started AT TIME ZONE 'UTC', 'YYYY-MM') AS month,
        pg_catalog.count(*) AS detections
      FROM flagged_detection AS f
      GROUP BY f.taxon_id, f.deployment_id, pg_catalog.to_char(f.started AT TIME ZONE 'UTC', 'YYYY-MM')
    ),

    flagged_first AS (
      SELECT
        f.taxon_id, f.deployment_id,
        pg_catalog.min(f.started) AS first_detection_at,
        EXISTS (
          SELECT 1
          FROM keyed AS e
          WHERE NOT e.in_period
            AND e.deployment_id = f.deployment_id
            AND e.species_key = f.species_key
        ) AS seen_before
      FROM flagged_detection AS f
      GROUP BY f.taxon_id, f.deployment_id, f.species_key
    ),

    -- Each UTC calendar month of the period, clipped to it.
    period_month AS (
      SELECT
        pg_catalog.to_char(ms.month_start, 'YYYY-MM') AS month,
        GREATEST(ms.month_start AT TIME ZONE 'UTC', p_from) AS window_start,
        LEAST((ms.month_start + INTERVAL '1 month') AT TIME ZONE 'UTC', p_to) AS window_end
      FROM pg_catalog.generate_series(
        pg_catalog.date_trunc('month', p_from AT TIME ZONE 'UTC'),
        p_to AT TIME ZONE 'UTC',
        INTERVAL '1 month'
      ) AS ms (month_start)
      WHERE ms.month_start AT TIME ZONE 'UTC' < p_to
    ),

    -- A subquery, not a join: LEAST and GREATEST skip NULLs, so an outer join's empty row
    -- would count the whole month.
    month_nights AS (
      SELECT
        pm.month,
        COALESCE(
          (
            SELECT
              pg_catalog.sum(
                GREATEST(
                  0,
                  EXTRACT(EPOCH FROM LEAST(r.deployment_end, pm.window_end) - GREATEST(r.deployment_start, pm.window_start))
                  / 86400
                )
              )
            FROM readable AS r
          ),
          0
        ) AS camera_nights
      FROM period_month AS pm
    ),

    reviewed_detection AS (
      SELECT r.project_id, pg_catalog.count(*) AS detections
      FROM step AS s
      INNER JOIN readable AS r ON r.id = s.deployment_id
      WHERE s.reviewed AND (s.reviewed_gap IS NULL OR s.reviewed_gap > INTERVAL '30 minutes')
      GROUP BY r.project_id
    )

    SELECT pg_catalog.jsonb_build_object(
      'deployments', COALESCE(
        (SELECT pg_catalog.jsonb_agg(r.id ORDER BY r.id) FROM readable AS r),
        '[]'::jsonb
      ),
      'camera_nights', COALESCE(
        (
          SELECT
            pg_catalog.sum(
              GREATEST(
                0,
                EXTRACT(EPOCH FROM LEAST(r.deployment_end, p_to) - GREATEST(r.deployment_start, p_from)) / 86400
              )
            )
          FROM readable AS r
        ),
        0
      ),
      'camera_nights_by_month', COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object('month', mn.month, 'camera_nights', mn.camera_nights)
            ORDER BY mn.month
          )
          FROM month_nights AS mn
        ),
        '[]'::jsonb
      ),
      'photos', (SELECT pg_catalog.count(*) FROM photo),
      'photos_with_ai', (SELECT pg_catalog.count(*) FROM verdict AS v WHERE v.in_period AND v.ai),
      'photos_reviewed', (SELECT pg_catalog.count(*) FROM verdict AS v WHERE v.in_period AND v.reviewed),
      'reviewers', (
        SELECT pg_catalog.count(DISTINCT o.reviewer) FROM obs AS o WHERE o.in_period AND o.reviewed
      ),
      'deployments_with_photos', COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(w.deployment_id ORDER BY w.deployment_id)
          FROM (SELECT DISTINCT p.deployment_id FROM photo AS p) AS w
        ),
        '[]'::jsonb
      ),
      'flagged', COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'taxon_id', fm.taxon_id, 'deployment_id', fm.deployment_id,
              'month', fm.month, 'detections', fm.detections
            ) ORDER BY fm.taxon_id, fm.deployment_id, fm.month
          )
          FROM flagged_month AS fm
        ),
        '[]'::jsonb
      ),
      'flagged_first', COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'taxon_id', ff.taxon_id, 'deployment_id', ff.deployment_id,
              'first_detection_at',
              pg_catalog.to_char(ff.first_detection_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
              'seen_before', ff.seen_before
            ) ORDER BY ff.taxon_id, ff.deployment_id
          )
          FROM flagged_first AS ff
        ),
        '[]'::jsonb
      ),
      'reviewed_detections', COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object('project_id', rd.project_id, 'detections', rd.detections)
            ORDER BY rd.project_id
          )
          FROM reviewed_detection AS rd
        ),
        '[]'::jsonb
      )
    )
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.gbf_report_counts(uuid [], timestamptz, timestamptz, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.gbf_report_counts(uuid [], timestamptz, timestamptz, text) TO authenticated;
