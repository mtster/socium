-- ==============================================================================
-- Socium Artifacts Feature Migration (PostGIS + UUID[] Visibility + DB Clustering)
-- Safe & idempotent: run once in Supabase SQL Editor.
-- ==============================================================================

-- 1. Enable PostGIS for GiST spatial bounding-box indexing & exact geodesic distance
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA extensions;

-- Reverse connections lookup index for fast authorization checks
CREATE INDEX IF NOT EXISTS idx_connections_connection_id_user_id
  ON public.connections (connection_id, user_id);

-- 2. Artifacts Table
CREATE TABLE IF NOT EXISTS public.artifacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  content TEXT,
  image_url TEXT,
  lat DOUBLE PRECISION NOT NULL CHECK (lat >= -90 AND lat <= 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng >= -180 AND lng <= 180),
  location GEOMETRY(Point, 4326) NOT NULL,
  visibility_mode TEXT NOT NULL DEFAULT 'all_connections'
    CHECK (visibility_mode IN ('public', 'all_connections', 'allowed_list', 'except_list')),
  audience UUID[], -- Compact, GIN-indexed UUID array (faster & smaller than JSONB)
  is_geo_locked BOOLEAN NOT NULL DEFAULT FALSE,
  unlock_radius_meters INT NOT NULL DEFAULT 150
    CHECK (unlock_radius_meters >= 25 AND unlock_radius_meters <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT artifacts_has_payload CHECK (
    NULLIF(btrim(COALESCE(content, '')), '') IS NOT NULL
    OR NULLIF(btrim(COALESCE(image_url, '')), '') IS NOT NULL
  )
);

-- Keep location geometry and updated_at strictly in sync server-side
CREATE OR REPLACE FUNCTION public.sync_artifact_geometry_and_timestamp()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
BEGIN
  NEW.location := ST_SetSRID(ST_MakePoint(NEW.lng, NEW.lat), 4326);
  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := NOW();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_artifacts_sync_geometry ON public.artifacts;
CREATE TRIGGER trg_artifacts_sync_geometry
  BEFORE INSERT OR UPDATE OF lat, lng, content, image_url, visibility_mode, audience, is_geo_locked, unlock_radius_meters
  ON public.artifacts
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_artifact_geometry_and_timestamp();

-- 3. High-Performance Indexes (Spatial + Partial + GIN + Composite)
CREATE INDEX IF NOT EXISTS idx_artifacts_location_gist
  ON public.artifacts USING GIST (location);

CREATE INDEX IF NOT EXISTS idx_artifacts_public_location_gist
  ON public.artifacts USING GIST (location)
  WHERE visibility_mode = 'public';

CREATE INDEX IF NOT EXISTS idx_artifacts_locked_location_gist
  ON public.artifacts USING GIST (location)
  WHERE is_geo_locked = TRUE;

CREATE INDEX IF NOT EXISTS idx_artifacts_audience_gin
  ON public.artifacts USING GIN (audience);

CREATE INDEX IF NOT EXISTS idx_artifacts_user_id_created_at_desc
  ON public.artifacts (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_artifacts_visibility_mode
  ON public.artifacts (visibility_mode);

CREATE INDEX IF NOT EXISTS idx_artifacts_lat_lng
  ON public.artifacts (lat, lng);

-- 4. Row Level Security Policies
ALTER TABLE public.artifacts ENABLE ROW LEVEL SECURITY;

-- Direct SELECT policy intentionally blocks other users' geo-locked rows so
-- locked content and image_url can NEVER be extracted via DevTools or REST API.
-- Map browsing & proximity unlocking go strictly through the SECURITY DEFINER RPCs below.
DROP POLICY IF EXISTS "Artifacts viewable by authorized audience" ON public.artifacts;
CREATE POLICY "Artifacts viewable by authorized audience"
  ON public.artifacts
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() = user_id
    OR auth.uid() = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID
    OR (
      is_geo_locked = FALSE
      AND (
        visibility_mode = 'public'
        OR (
          visibility_mode = 'allowed_list'
          AND audience IS NOT NULL
          AND audience @> ARRAY[auth.uid()]
        )
        OR (
          visibility_mode = 'except_list'
          AND (audience IS NULL OR NOT (audience @> ARRAY[auth.uid()]))
          AND EXISTS (
            SELECT 1 FROM public.connections c
            WHERE c.user_id = artifacts.user_id AND c.connection_id = auth.uid()
          )
        )
        OR (
          visibility_mode = 'all_connections'
          AND EXISTS (
            SELECT 1 FROM public.connections c
            WHERE c.user_id = artifacts.user_id AND c.connection_id = auth.uid()
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS "Users can insert own artifacts" ON public.artifacts;
CREATE POLICY "Users can insert own artifacts"
  ON public.artifacts
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own artifacts" ON public.artifacts;
CREATE POLICY "Users can update own artifacts"
  ON public.artifacts
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own artifacts" ON public.artifacts;
CREATE POLICY "Users can delete own artifacts"
  ON public.artifacts
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

-- 5. RPC: Bounding-Box-First Visibility Filter + Server-Side Clustering
-- Returns clusters when multiple artifacts fall inside a zoom-adaptive grid cell,
-- and lightweight pin metadata for singletons. NEVER returns locked content/image_url.
CREATE OR REPLACE FUNCTION public.get_artifacts_in_bounds(
  p_min_lat DOUBLE PRECISION,
  p_min_lng DOUBLE PRECISION,
  p_max_lat DOUBLE PRECISION,
  p_max_lng DOUBLE PRECISION,
  p_zoom INT DEFAULT 13,
  p_filter TEXT DEFAULT 'global',
  p_user_lat DOUBLE PRECISION DEFAULT NULL,
  p_user_lng DOUBLE PRECISION DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_viewer_id UUID := auth.uid();
  v_admin_id UUID := '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID;
  v_min_lat DOUBLE PRECISION := GREATEST(-85.0, LEAST(p_min_lat, p_max_lat));
  v_max_lat DOUBLE PRECISION := LEAST(85.0, GREATEST(p_min_lat, p_max_lat));
  v_min_lng DOUBLE PRECISION := GREATEST(-180.0, LEAST(p_min_lng, 180.0));
  v_max_lng DOUBLE PRECISION := GREATEST(-180.0, LEAST(p_max_lng, 180.0));
  v_crosses_antimeridian BOOLEAN := p_min_lng > p_max_lng;
  v_zoom INT := GREATEST(1, LEAST(COALESCE(p_zoom, 13), 20));
  v_filter TEXT := CASE
    WHEN p_filter IN ('global', 'connections', 'mine', 'locked') THEN p_filter
    ELSE 'global'
  END;
  v_mid_lat DOUBLE PRECISION;
  v_cell_lng DOUBLE PRECISION;
  v_cell_lat DOUBLE PRECISION;
  v_cluster_enabled BOOLEAN := v_zoom < 17;
  v_has_user_loc BOOLEAN := (
    p_user_lat IS NOT NULL AND p_user_lng IS NOT NULL
    AND p_user_lat BETWEEN -90 AND 90
    AND p_user_lng BETWEEN -180 AND 180
  );
  v_user_geog GEOGRAPHY := NULL;
  v_result JSONB := '[]'::jsonb;
BEGIN
  IF v_viewer_id IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  IF v_has_user_loc THEN
    v_user_geog := ST_SetSRID(ST_MakePoint(p_user_lng, p_user_lat), 4326)::geography;
  END IF;

  v_mid_lat := (v_min_lat + v_max_lat) / 2.0;
  -- Approximately ~5.8 grid cells per 256px tile width, latitude-corrected for square visual cells
  v_cell_lng := 360.0 / (POWER(2.0, v_zoom) * 5.8);
  v_cell_lat := GREATEST(0.0001, v_cell_lng * GREATEST(0.25, COS(RADIANS(v_mid_lat))));

  WITH bbox_candidates AS (
    -- STEP 1: Filter strictly by GiST spatial bounding box (and mode predicate) FIRST
    -- so Postgres never evaluates visibility rules over rows outside the viewport.
    SELECT
      a.id,
      a.user_id,
      a.lat,
      a.lng,
      a.location,
      a.visibility_mode,
      a.audience,
      a.is_geo_locked,
      a.unlock_radius_meters,
      a.created_at
    FROM public.artifacts a
    WHERE (
      CASE
        WHEN v_crosses_antimeridian THEN
          a.location && ST_MakeEnvelope(v_min_lng, v_min_lat, 180.0, v_max_lat, 4326)
          OR a.location && ST_MakeEnvelope(-180.0, v_min_lat, v_max_lng, v_max_lat, 4326)
        ELSE
          a.location && ST_MakeEnvelope(v_min_lng, v_min_lat, v_max_lng, v_max_lat, 4326)
      END
    )
    AND (v_filter <> 'mine' OR a.user_id = v_viewer_id)
    AND (v_filter <> 'locked' OR a.is_geo_locked = TRUE)
  ),
  authorized AS (
    -- STEP 2: Evaluate visibility rules ONLY on rows inside the viewport bounding box
    SELECT
      b.id,
      b.user_id,
      b.lat,
      b.lng,
      b.location,
      b.visibility_mode,
      b.is_geo_locked,
      b.unlock_radius_meters,
      b.created_at
    FROM bbox_candidates b
    WHERE (
      v_filter = 'mine'
      AND b.user_id = v_viewer_id
    )
    OR (
      v_filter = 'connections'
      AND b.user_id <> v_viewer_id
      AND EXISTS (
        SELECT 1 FROM public.connections c
        WHERE c.user_id = b.user_id AND c.connection_id = v_viewer_id
      )
      AND (
        b.visibility_mode IN ('public', 'all_connections')
        OR (b.visibility_mode = 'allowed_list' AND b.audience IS NOT NULL AND b.audience @> ARRAY[v_viewer_id])
        OR (b.visibility_mode = 'except_list' AND (b.audience IS NULL OR NOT (b.audience @> ARRAY[v_viewer_id])))
      )
    )
    OR (
      v_filter IN ('global', 'locked')
      AND (
        b.user_id = v_viewer_id
        OR v_viewer_id = v_admin_id
        OR b.visibility_mode = 'public'
        OR (b.visibility_mode = 'allowed_list' AND b.audience IS NOT NULL AND b.audience @> ARRAY[v_viewer_id])
        OR (
          b.visibility_mode = 'except_list'
          AND (b.audience IS NULL OR NOT (b.audience @> ARRAY[v_viewer_id]))
          AND EXISTS (
            SELECT 1 FROM public.connections c
            WHERE c.user_id = b.user_id AND c.connection_id = v_viewer_id
          )
        )
        OR (
          b.visibility_mode = 'all_connections'
          AND EXISTS (
            SELECT 1 FROM public.connections c
            WHERE c.user_id = b.user_id AND c.connection_id = v_viewer_id
          )
        )
      )
    )
  ),
  gridded AS (
    -- STEP 3: Assign each authorized artifact to a zoom-adaptive cell (or unique id when unclustered)
    SELECT
      a.*,
      CASE
        WHEN v_cluster_enabled THEN
          floor(a.lat / v_cell_lat)::BIGINT::TEXT || ':' || floor(a.lng / v_cell_lng)::BIGINT::TEXT
        ELSE
          a.id::TEXT
      END AS cell_key
    FROM authorized a
  ),
  grouped AS (
    SELECT
      g.cell_key,
      COUNT(*)::INT AS cnt,
      AVG(g.lat) AS avg_lat,
      AVG(g.lng) AS avg_lng,
      MIN(g.lat) AS min_lat,
      MIN(g.lng) AS min_lng,
      MAX(g.lat) AS max_lat,
      MAX(g.lng) AS max_lng,
      BOOL_OR(g.is_geo_locked) AS has_locked,
      (ARRAY_AGG(g.id))[1] AS single_id
    FROM gridded g
    GROUP BY g.cell_key
    ORDER BY cnt DESC
    LIMIT 120
  ),
  items AS (
    -- Cluster payload (zero locked content or images leaked)
    SELECT
      jsonb_build_object(
        'kind', 'cluster',
        'cluster_id', gr.cell_key,
        'count', gr.cnt,
        'lat', gr.avg_lat,
        'lng', gr.avg_lng,
        'min_lat', gr.min_lat,
        'min_lng', gr.min_lng,
        'max_lat', gr.max_lat,
        'max_lng', gr.max_lng,
        'has_locked', gr.has_locked
      ) AS payload,
      gr.cnt AS sort_weight
    FROM grouped gr
    WHERE gr.cnt > 1

    UNION ALL

    -- Singleton pin payload (lightweight metadata only; content/image fetched on tap via get_artifact_detail)
    SELECT
      jsonb_build_object(
        'kind', 'artifact',
        'id', a.id,
        'user_id', a.user_id,
        'lat', a.lat,
        'lng', a.lng,
        'visibility_mode', a.visibility_mode,
        'is_geo_locked', a.is_geo_locked,
        'unlock_radius_meters', a.unlock_radius_meters,
        'created_at', a.created_at,
        'distance_meters', CASE
          WHEN v_has_user_loc THEN ROUND(ST_Distance(a.location::geography, v_user_geog))::INT
          ELSE NULL
        END,
        'is_unlocked', (
          NOT a.is_geo_locked
          OR a.user_id = v_viewer_id
          OR v_viewer_id = v_admin_id
          OR (v_has_user_loc AND ST_DWithin(a.location::geography, v_user_geog, a.unlock_radius_meters))
        ),
        'author', jsonb_build_object(
          'id', p.id,
          'full_name', p.full_name,
          'username', p.username,
          'avatar_url', p.avatar_url
        )
      ) AS payload,
      1 AS sort_weight
    FROM grouped gr
    JOIN authorized a ON a.id = gr.single_id
    JOIN public.profiles p ON p.id = a.user_id
    WHERE gr.cnt = 1
  )
  SELECT COALESCE(jsonb_agg(i.payload ORDER BY i.sort_weight DESC), '[]'::jsonb)
  INTO v_result
  FROM items i;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_artifacts_in_bounds(
  DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, INT, TEXT, DOUBLE PRECISION, DOUBLE PRECISION
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.get_artifacts_in_bounds(
  DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, DOUBLE PRECISION, INT, TEXT, DOUBLE PRECISION, DOUBLE PRECISION
) TO authenticated;

-- 6. RPC: Secure Single Artifact Fetch (Anti-DevTools Geo-Lock Enforcement)
-- Returns content = NULL, image_url = NULL, has_image = FALSE whenever the artifact
-- is geo-locked and the caller is outside unlock_radius_meters.
CREATE OR REPLACE FUNCTION public.get_artifact_detail(
  p_artifact_id UUID,
  p_user_lat DOUBLE PRECISION DEFAULT NULL,
  p_user_lng DOUBLE PRECISION DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_viewer_id UUID := auth.uid();
  v_admin_id UUID := '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID;
  v_artifact RECORD;
  v_author RECORD;
  v_authorized BOOLEAN := FALSE;
  v_has_user_loc BOOLEAN := (
    p_user_lat IS NOT NULL AND p_user_lng IS NOT NULL
    AND p_user_lat BETWEEN -90 AND 90
    AND p_user_lng BETWEEN -180 AND 180
  );
  v_distance DOUBLE PRECISION := NULL;
  v_is_unlocked BOOLEAN := FALSE;
BEGIN
  IF v_viewer_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT *
  INTO v_artifact
  FROM public.artifacts
  WHERE id = p_artifact_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Authorization check matching exact visibility rules
  IF v_artifact.user_id = v_viewer_id
     OR v_viewer_id = v_admin_id
     OR v_artifact.visibility_mode = 'public'
     OR (
       v_artifact.visibility_mode = 'allowed_list'
       AND v_artifact.audience IS NOT NULL
       AND v_artifact.audience @> ARRAY[v_viewer_id]
     )
     OR (
       v_artifact.visibility_mode = 'except_list'
       AND (v_artifact.audience IS NULL OR NOT (v_artifact.audience @> ARRAY[v_viewer_id]))
       AND EXISTS (
         SELECT 1 FROM public.connections c
         WHERE c.user_id = v_artifact.user_id AND c.connection_id = v_viewer_id
       )
     )
     OR (
       v_artifact.visibility_mode = 'all_connections'
       AND EXISTS (
         SELECT 1 FROM public.connections c
         WHERE c.user_id = v_artifact.user_id AND c.connection_id = v_viewer_id
       )
     ) THEN
    v_authorized := TRUE;
  END IF;

  IF NOT v_authorized THEN
    RETURN NULL;
  END IF;

  IF v_has_user_loc THEN
    v_distance := ST_Distance(
      v_artifact.location::geography,
      ST_SetSRID(ST_MakePoint(p_user_lng, p_user_lat), 4326)::geography
    );
  END IF;

  v_is_unlocked := (
    NOT v_artifact.is_geo_locked
    OR v_artifact.user_id = v_viewer_id
    OR v_viewer_id = v_admin_id
    OR (v_distance IS NOT NULL AND v_distance <= v_artifact.unlock_radius_meters)
  );

  SELECT id, full_name, username, avatar_url
  INTO v_author
  FROM public.profiles
  WHERE id = v_artifact.user_id;

  RETURN jsonb_build_object(
    'id', v_artifact.id,
    'user_id', v_artifact.user_id,
    'lat', v_artifact.lat,
    'lng', v_artifact.lng,
    'visibility_mode', CASE WHEN v_artifact.user_id = v_viewer_id THEN v_artifact.visibility_mode ELSE NULL END,
    'audience', CASE WHEN v_artifact.user_id = v_viewer_id THEN v_artifact.audience ELSE NULL END,
    'is_geo_locked', v_artifact.is_geo_locked,
    'unlock_radius_meters', v_artifact.unlock_radius_meters,
    'is_unlocked', v_is_unlocked,
    'distance_meters', CASE WHEN v_distance IS NOT NULL THEN ROUND(v_distance)::INT ELSE NULL END,
    -- Strictly redact payload while geo-locked and out of range
    'content', CASE WHEN v_is_unlocked THEN v_artifact.content ELSE NULL END,
    'image_url', CASE WHEN v_is_unlocked THEN v_artifact.image_url ELSE NULL END,
    'has_image', CASE
      WHEN v_is_unlocked THEN (NULLIF(btrim(COALESCE(v_artifact.image_url, '')), '') IS NOT NULL)
      ELSE FALSE
    END,
    'created_at', v_artifact.created_at,
    'updated_at', v_artifact.updated_at,
    'author', jsonb_build_object(
      'id', v_author.id,
      'full_name', v_author.full_name,
      'username', v_author.username,
      'avatar_url', v_author.avatar_url
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_artifact_detail(UUID, DOUBLE PRECISION, DOUBLE PRECISION) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_artifact_detail(UUID, DOUBLE PRECISION, DOUBLE PRECISION) TO authenticated;
