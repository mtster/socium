-- ==============================================================================
-- Socium Artifacts Hybrid Tile Cache + Dynamic Clustering + Delta Sync Migration
-- Safe & idempotent: run in Supabase SQL Editor AFTER MIGRATION_ARTIFACTS.sql.
-- Single-table architecture: keeps everything in public.artifacts (no tombstone table).
-- ==============================================================================

-- 1. Add sync & spatial-tile columns directly to public.artifacts
ALTER TABLE public.artifacts
  ADD COLUMN IF NOT EXISTS tile_code BIGINT,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS visibility_updated_at TIMESTAMPTZ;

-- Allow soft-deleted rows to have content & image_url scrubbed to NULL
-- while still enforcing non-empty payload for all active artifacts.
ALTER TABLE public.artifacts
  DROP CONSTRAINT IF EXISTS artifacts_has_payload;

ALTER TABLE public.artifacts
  ADD CONSTRAINT artifacts_has_payload CHECK (
    deleted_at IS NOT NULL
    OR NULLIF(btrim(COALESCE(content, '')), '') IS NOT NULL
    OR NULLIF(btrim(COALESCE(image_url, '')), '') IS NOT NULL
  );

-- 2. Deterministic Web-Mercator Z16 Morton (Z-order) tile math
-- Any quadtree tile (z, x, y) for z in [0..16] maps to a SINGLE contiguous
-- BIGINT range [lo, hi] for exact, border-safe B-tree scans with zero overlap.
CREATE OR REPLACE FUNCTION public.compute_artifact_tile_code(
  p_lat DOUBLE PRECISION,
  p_lng DOUBLE PRECISION
)
RETURNS BIGINT
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = public
AS $$
DECLARE
  v_lat DOUBLE PRECISION := GREATEST(-85.05112878, LEAST(85.05112878, p_lat));
  v_lng DOUBLE PRECISION := GREATEST(-180.0, LEAST(180.0, p_lng));
  v_n BIGINT := 65536; -- 2^16
  v_x BIGINT;
  v_y BIGINT;
  v_lat_rad DOUBLE PRECISION;
  v_code BIGINT := 0;
  v_i INT;
BEGIN
  v_x := FLOOR(((v_lng + 180.0) / 360.0) * v_n)::BIGINT;
  v_x := GREATEST(0, LEAST(v_n - 1, v_x));

  v_lat_rad := RADIANS(v_lat);
  v_y := FLOOR(((1.0 - LN(TAN(v_lat_rad) + (1.0 / COS(v_lat_rad))) / PI()) / 2.0) * v_n)::BIGINT;
  v_y := GREATEST(0, LEAST(v_n - 1, v_y));

  -- Interleave 16 bits of x (even positions) and 16 bits of y (odd positions)
  FOR v_i IN 0..15 LOOP
    v_code := v_code
      | (((v_x >> v_i) & 1) << (2 * v_i))
      | (((v_y >> v_i) & 1) << (2 * v_i + 1));
  END LOOP;

  RETURN v_code;
END;
$$;

CREATE OR REPLACE FUNCTION public.artifact_tile_range(
  p_z INT,
  p_x INT,
  p_y INT,
  OUT lo BIGINT,
  OUT hi BIGINT
)
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = public
AS $$
DECLARE
  v_z INT := GREATEST(0, LEAST(16, p_z));
  v_max_coord INT := (1 << v_z) - 1;
  v_x BIGINT := GREATEST(0, LEAST(v_max_coord, p_x))::BIGINT;
  v_y BIGINT := GREATEST(0, LEAST(v_max_coord, p_y))::BIGINT;
  v_shift INT := 16 - v_z;
  v_prefix BIGINT := 0;
  v_i INT;
  v_span BIGINT;
BEGIN
  FOR v_i IN 0..(v_z - 1) LOOP
    v_prefix := v_prefix
      | (((v_x >> v_i) & 1) << (2 * v_i))
      | (((v_y >> v_i) & 1) << (2 * v_i + 1));
  END LOOP;

  lo := v_prefix << (2 * v_shift);
  v_span := (1::BIGINT << (2 * v_shift)) - 1;
  hi := lo | v_span;
END;
$$;

-- Backfill tile_code for all existing rows
UPDATE public.artifacts
SET tile_code = public.compute_artifact_tile_code(lat, lng)
WHERE tile_code IS NULL;

ALTER TABLE public.artifacts
  ALTER COLUMN tile_code SET NOT NULL;

-- 3. Trigger: keep geometry, tile_code (immutable on UPDATE), updated_at,
-- and visibility_updated_at strictly in sync server-side.
CREATE OR REPLACE FUNCTION public.sync_artifact_geometry_and_timestamp()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.location := ST_SetSRID(ST_MakePoint(NEW.lng, NEW.lat), 4326);
    NEW.tile_code := public.compute_artifact_tile_code(NEW.lat, NEW.lng);
    NEW.created_at := COALESCE(NEW.created_at, NOW());
    NEW.updated_at := COALESCE(NEW.updated_at, NEW.created_at);
  ELSE
    -- Artifacts are permanently bound to their placement coordinates.
    NEW.lat := OLD.lat;
    NEW.lng := OLD.lng;
    NEW.location := OLD.location;
    NEW.tile_code := OLD.tile_code;
    NEW.updated_at := NOW();

    IF (NEW.visibility_mode IS DISTINCT FROM OLD.visibility_mode)
       OR (NEW.audience IS DISTINCT FROM OLD.audience) THEN
      NEW.visibility_updated_at := NOW();
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_artifacts_sync_geometry ON public.artifacts;
CREATE TRIGGER trg_artifacts_sync_geometry
  BEFORE INSERT OR UPDATE OF lat, lng, content, image_url, visibility_mode, audience, is_geo_locked, unlock_radius_meters, deleted_at
  ON public.artifacts
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_artifact_geometry_and_timestamp();

-- 4. Indexes tailored for quadtree tile reads + delta sync checks
CREATE INDEX IF NOT EXISTS idx_artifacts_tile_code_active
  ON public.artifacts (tile_code)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_artifacts_tile_code_updated_at
  ON public.artifacts (tile_code, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_artifacts_tile_code_deleted_at
  ON public.artifacts (tile_code, deleted_at DESC)
  WHERE deleted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_artifacts_tile_code_vis_updated_at
  ON public.artifacts (tile_code, visibility_updated_at DESC)
  WHERE deleted_at IS NULL AND visibility_updated_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_artifacts_deleted_at_gc
  ON public.artifacts (deleted_at)
  WHERE deleted_at IS NOT NULL;

-- Ensure reverse connections index exists for index-only conn_hash scans
CREATE INDEX IF NOT EXISTS idx_connections_connection_id_user_id
  ON public.connections (connection_id, user_id);

-- 5. Update RLS policies so soft-deleted rows are invisible to direct REST calls
DROP POLICY IF EXISTS "Artifacts viewable by authorized audience" ON public.artifacts;
CREATE POLICY "Artifacts viewable by authorized audience"
  ON public.artifacts
  FOR SELECT
  TO authenticated
  USING (
    deleted_at IS NULL
    AND (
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
    )
  );

DROP POLICY IF EXISTS "Users can update own artifacts" ON public.artifacts;
CREATE POLICY "Users can update own artifacts"
  ON public.artifacts
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id AND deleted_at IS NULL)
  WITH CHECK (auth.uid() = user_id);

-- 6. Helper: compact visibility check + viewer connection hash
CREATE OR REPLACE FUNCTION public.artifact_visibility_code(p_mode TEXT)
RETURNS INT
LANGUAGE sql
IMMUTABLE
STRICT
AS $$
  SELECT CASE p_mode
    WHEN 'public' THEN 0
    WHEN 'all_connections' THEN 1
    WHEN 'allowed_list' THEN 2
    WHEN 'except_list' THEN 3
    ELSE 1
  END;
$$;

CREATE OR REPLACE FUNCTION public.get_viewer_connections_hash(p_viewer_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT md5(COALESCE(string_agg(c.user_id::TEXT, ',' ORDER BY c.user_id), ''))
  FROM public.connections c
  WHERE c.connection_id = p_viewer_id;
$$;

REVOKE ALL ON FUNCTION public.get_viewer_connections_hash(UUID) FROM PUBLIC, anon, authenticated;

-- 7. RPC: soft_delete_artifact
-- Scrubs payload columns immediately while keeping id/tile_code/deleted_at for 30 days
-- so returning clients drop the pin reliably without a separate tombstones table.
CREATE OR REPLACE FUNCTION public.soft_delete_artifact(p_artifact_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_viewer_id UUID := auth.uid();
  v_admin_id UUID := '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID;
  v_deleted_at TIMESTAMPTZ;
  v_id UUID;
BEGIN
  IF v_viewer_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'unauthorized');
  END IF;

  UPDATE public.artifacts
  SET
    deleted_at = NOW(),
    updated_at = NOW(),
    content    = NULL,
    image_url  = NULL,
    audience   = NULL
  WHERE id = p_artifact_id
    AND (user_id = v_viewer_id OR v_viewer_id = v_admin_id)
    AND deleted_at IS NULL
  RETURNING id, deleted_at INTO v_id, v_deleted_at;

  IF v_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_found');
  END IF;

  RETURN jsonb_build_object('ok', true, 'id', v_id, 'deleted_at', v_deleted_at);
END;
$$;

REVOKE ALL ON FUNCTION public.soft_delete_artifact(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.soft_delete_artifact(UUID) TO authenticated;

-- 8. Update get_artifact_detail to respect deleted_at IS NULL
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
  WHERE id = p_artifact_id
    AND deleted_at IS NULL;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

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

-- Keep legacy get_artifacts_in_bounds respecting deleted_at IS NULL as safe fallback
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
  v_cell_lng := 360.0 / (POWER(2.0, v_zoom) * 5.8);
  v_cell_lat := GREATEST(0.0001, v_cell_lng * GREATEST(0.25, COS(RADIANS(v_mid_lat))));

  WITH bbox_candidates AS (
    SELECT
      a.id, a.user_id, a.lat, a.lng, a.location, a.visibility_mode,
      a.audience, a.is_geo_locked, a.unlock_radius_meters, a.created_at
    FROM public.artifacts a
    WHERE a.deleted_at IS NULL
      AND (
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
    SELECT b.*
    FROM bbox_candidates b
    WHERE (v_filter = 'mine' AND b.user_id = v_viewer_id)
    OR (
      v_filter = 'connections'
      AND b.user_id <> v_viewer_id
      AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = b.user_id AND c.connection_id = v_viewer_id)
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
          AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = b.user_id AND c.connection_id = v_viewer_id)
        )
        OR (
          b.visibility_mode = 'all_connections'
          AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = b.user_id AND c.connection_id = v_viewer_id)
        )
      )
    )
  ),
  gridded AS (
    SELECT
      a.*,
      CASE
        WHEN v_cluster_enabled THEN
          floor(a.lat / v_cell_lat)::BIGINT::TEXT || ':' || floor(a.lng / v_cell_lng)::BIGINT::TEXT
        ELSE a.id::TEXT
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
        'distance_meters', CASE WHEN v_has_user_loc THEN ROUND(ST_Distance(a.location::geography, v_user_geog))::INT ELSE NULL END,
        'is_unlocked', (
          NOT a.is_geo_locked OR a.user_id = v_viewer_id OR v_viewer_id = v_admin_id
          OR (v_has_user_loc AND ST_DWithin(a.location::geography, v_user_geog, a.unlock_radius_meters))
        ),
        'author', jsonb_build_object(
          'id', p.id, 'full_name', p.full_name, 'username', p.username, 'avatar_url', p.avatar_url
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

-- 9. RPC: get_artifacts_in_tiles (Hybrid Dynamic Server-Side / Client-Side Clustering)
-- Input: p_tiles = JSONB array of [z, x, y] tuples (max 32 per call).
-- Per tile:
--   count == 0                      -> { z, x, y, m: 'e' } (empty, cached)
--   count <= 16 (or z=16 & <= 120)  -> { z, x, y, m: 'p', cap, pins: [...] } (complete leaf, 0 RPCs on zoom-in!)
--   count > 16 and z < 16           -> { z, x, y, m: 'c', c, lat, lng, minLat, minLng, maxLat, maxLng, hl }
-- NEVER leaks content, image_url, or audience for geo-locked artifacts.
-- Author objects are deduplicated once per response inside `a`.
-- Pin tuple layout:
--   [id, user_id, lat, lng, vis_code, is_locked, unlock_radius_m, is_conn, created_at, updated_at]
CREATE OR REPLACE FUNCTION public.get_artifacts_in_tiles(
  p_tiles JSONB,
  p_filter TEXT DEFAULT 'global'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_viewer_id UUID := auth.uid();
  v_admin_id UUID := '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID;
  v_filter TEXT := CASE
    WHEN p_filter IN ('global', 'connections', 'mine', 'locked') THEN p_filter
    ELSE 'global'
  END;
  v_pin_threshold CONSTANT INT := 16;
  v_max_z16_pins CONSTANT INT := 120;
  v_cursor TIMESTAMPTZ := NOW() - INTERVAL '3 seconds';
  v_conn_hash TEXT;
  v_tile JSONB;
  v_z INT;
  v_x INT;
  v_y INT;
  v_lo BIGINT;
  v_hi BIGINT;
  v_cnt INT;
  v_tiles_out JSONB := '[]'::jsonb;
  v_authors JSONB := '{}'::jsonb;
  v_tile_authors JSONB;
  v_pins JSONB;
  v_cluster JSONB;
  v_processed INT := 0;
BEGIN
  IF v_viewer_id IS NULL THEN
    RETURN jsonb_build_object('cursor', v_cursor, 'ch', '', 't', '[]'::jsonb, 'a', '{}'::jsonb);
  END IF;

  IF p_tiles IS NULL OR jsonb_typeof(p_tiles) <> 'array' THEN
    RETURN jsonb_build_object('cursor', v_cursor, 'ch', public.get_viewer_connections_hash(v_viewer_id), 't', '[]'::jsonb, 'a', '{}'::jsonb);
  END IF;

  v_conn_hash := public.get_viewer_connections_hash(v_viewer_id);

  FOR v_tile IN SELECT * FROM jsonb_array_elements(p_tiles) LOOP
    EXIT WHEN v_processed >= 32;
    v_processed := v_processed + 1;

    v_z := GREATEST(0, LEAST(16, COALESCE((v_tile->>0)::INT, 0)));
    v_x := COALESCE((v_tile->>1)::INT, 0);
    v_y := COALESCE((v_tile->>2)::INT, 0);

    SELECT r.lo, r.hi INTO v_lo, v_hi
    FROM public.artifact_tile_range(v_z, v_x, v_y) r;

    -- Count visible artifacts in this exact Morton range
    SELECT COUNT(*)::INT
    INTO v_cnt
    FROM public.artifacts a
    WHERE a.deleted_at IS NULL
      AND a.tile_code BETWEEN v_lo AND v_hi
      AND (v_filter <> 'mine' OR a.user_id = v_viewer_id)
      AND (v_filter <> 'locked' OR a.is_geo_locked = TRUE)
      AND (
        (v_filter = 'mine' AND a.user_id = v_viewer_id)
        OR (
          v_filter = 'connections'
          AND a.user_id <> v_viewer_id
          AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
          AND (
            a.visibility_mode IN ('public', 'all_connections')
            OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
            OR (a.visibility_mode = 'except_list' AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id])))
          )
        )
        OR (
          v_filter IN ('global', 'locked')
          AND (
            a.user_id = v_viewer_id
            OR v_viewer_id = v_admin_id
            OR a.visibility_mode = 'public'
            OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
            OR (
              a.visibility_mode = 'except_list'
              AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id]))
              AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
            )
            OR (
              a.visibility_mode = 'all_connections'
              AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
            )
          )
        )
      );

    IF v_cnt = 0 THEN
      v_tiles_out := v_tiles_out || jsonb_build_array(
        jsonb_build_object('z', v_z, 'x', v_x, 'y', v_y, 'm', 'e')
      );
    ELSIF v_cnt <= v_pin_threshold OR v_z >= 16 THEN
      -- Return compact pins + deduplicated authors so zooming deeper needs 0 RPCs
      WITH tile_pins AS (
        SELECT
          a.id,
          a.user_id,
          a.lat,
          a.lng,
          a.visibility_mode,
          a.is_geo_locked,
          a.unlock_radius_meters,
          a.created_at,
          a.updated_at,
          (a.user_id <> v_viewer_id AND EXISTS (
            SELECT 1 FROM public.connections c
            WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id
          )) AS is_conn
        FROM public.artifacts a
        WHERE a.deleted_at IS NULL
          AND a.tile_code BETWEEN v_lo AND v_hi
          AND (v_filter <> 'mine' OR a.user_id = v_viewer_id)
          AND (v_filter <> 'locked' OR a.is_geo_locked = TRUE)
          AND (
            (v_filter = 'mine' AND a.user_id = v_viewer_id)
            OR (
              v_filter = 'connections'
              AND a.user_id <> v_viewer_id
              AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
              AND (
                a.visibility_mode IN ('public', 'all_connections')
                OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
                OR (a.visibility_mode = 'except_list' AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id])))
              )
            )
            OR (
              v_filter IN ('global', 'locked')
              AND (
                a.user_id = v_viewer_id
                OR v_viewer_id = v_admin_id
                OR a.visibility_mode = 'public'
                OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
                OR (
                  a.visibility_mode = 'except_list'
                  AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id]))
                  AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
                )
                OR (
                  a.visibility_mode = 'all_connections'
                  AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
                )
              )
            )
          )
        ORDER BY a.created_at DESC
        LIMIT v_max_z16_pins
      )
      SELECT
        COALESCE(jsonb_agg(jsonb_build_array(
          tp.id,
          tp.user_id,
          tp.lat,
          tp.lng,
          public.artifact_visibility_code(tp.visibility_mode),
          CASE WHEN tp.is_geo_locked THEN 1 ELSE 0 END,
          tp.unlock_radius_meters,
          CASE WHEN tp.is_conn THEN 1 ELSE 0 END,
          tp.created_at,
          tp.updated_at
        )), '[]'::jsonb),
        COALESCE((
          SELECT jsonb_object_agg(
            p.id::TEXT,
            jsonb_build_array(p.full_name, p.username, p.avatar_url)
          )
          FROM public.profiles p
          WHERE p.id IN (SELECT DISTINCT user_id FROM tile_pins)
        ), '{}'::jsonb)
      INTO v_pins, v_tile_authors
      FROM tile_pins tp;

      v_authors := v_authors || v_tile_authors;
      v_tiles_out := v_tiles_out || jsonb_build_array(
        jsonb_build_object(
          'z', v_z,
          'x', v_x,
          'y', v_y,
          'm', 'p',
          'cap', (v_cnt > v_max_z16_pins),
          'pins', v_pins
        )
      );
    ELSE
      -- Dense tile: return ONE compact cluster summary (huge egress savings!)
      SELECT jsonb_build_object(
        'z', v_z,
        'x', v_x,
        'y', v_y,
        'm', 'c',
        'c', COUNT(*)::INT,
        'lat', AVG(a.lat),
        'lng', AVG(a.lng),
        'minLat', MIN(a.lat),
        'minLng', MIN(a.lng),
        'maxLat', MAX(a.lat),
        'maxLng', MAX(a.lng),
        'hl', BOOL_OR(a.is_geo_locked)
      )
      INTO v_cluster
      FROM public.artifacts a
      WHERE a.deleted_at IS NULL
        AND a.tile_code BETWEEN v_lo AND v_hi
        AND (v_filter <> 'mine' OR a.user_id = v_viewer_id)
        AND (v_filter <> 'locked' OR a.is_geo_locked = TRUE)
        AND (
          (v_filter = 'mine' AND a.user_id = v_viewer_id)
          OR (
            v_filter = 'connections'
            AND a.user_id <> v_viewer_id
            AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
            AND (
              a.visibility_mode IN ('public', 'all_connections')
              OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
              OR (a.visibility_mode = 'except_list' AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id])))
            )
          )
          OR (
            v_filter IN ('global', 'locked')
            AND (
              a.user_id = v_viewer_id
              OR v_viewer_id = v_admin_id
              OR a.visibility_mode = 'public'
              OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
              OR (
                a.visibility_mode = 'except_list'
                AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id]))
                AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
              )
              OR (
                a.visibility_mode = 'all_connections'
                AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
              )
            )
          )
        );

      v_tiles_out := v_tiles_out || jsonb_build_array(v_cluster);
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'cursor', v_cursor,
    'ch', v_conn_hash,
    't', v_tiles_out,
    'a', v_authors
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_artifacts_in_tiles(JSONB, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_artifacts_in_tiles(JSONB, TEXT) TO authenticated;

-- 10. RPC: sync_artifacts_delta (Tiny Delta Check on Tab Return / Foreground)
-- Returns ~75 bytes when nothing changed inside the user's irregular explored tiles.
-- If p_since is older than 29 days (safety margin before 30-day GC cron), returns mode='resync'.
CREATE OR REPLACE FUNCTION public.sync_artifacts_delta(
  p_since TIMESTAMPTZ,
  p_conn_hash TEXT DEFAULT '',
  p_pin_tiles JSONB DEFAULT '[]'::jsonb,
  p_cluster_tiles JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_viewer_id UUID := auth.uid();
  v_admin_id UUID := '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID;
  v_pin_threshold CONSTANT INT := 16;
  v_max_z16_pins CONSTANT INT := 120;
  v_retention_cutoff CONSTANT TIMESTAMPTZ := NOW() - INTERVAL '29 days';
  v_cursor TIMESTAMPTZ := NOW() - INTERVAL '3 seconds';
  v_conn_hash TEXT;
  v_conn_changed BOOLEAN := FALSE;
  v_tile JSONB;
  v_z INT;
  v_x INT;
  v_y INT;
  v_lo BIGINT;
  v_hi BIGINT;
  v_upserts JSONB := '[]'::jsonb;
  v_tile_upserts JSONB;
  v_tile_authors JSONB;
  v_authors JSONB := '{}'::jsonb;
  v_deletes JSONB := '[]'::jsonb;
  v_tile_deletes JSONB;
  v_revokes JSONB;
  v_clusters JSONB := '[]'::jsonb;
  v_has_change BOOLEAN;
  v_cnt INT;
  v_cluster JSONB;
  v_pins JSONB;
  v_processed INT := 0;
BEGIN
  IF v_viewer_id IS NULL THEN
    RETURN jsonb_build_object('mode', 'delta', 'cursor', v_cursor, 'ch', '', 'cc', false, 'u', '[]'::jsonb, 'd', '[]'::jsonb, 'c', '[]'::jsonb, 'a', '{}'::jsonb);
  END IF;

  v_conn_hash := public.get_viewer_connections_hash(v_viewer_id);
  v_conn_changed := (COALESCE(p_conn_hash, '') <> '' AND COALESCE(p_conn_hash, '') <> v_conn_hash);

  -- Retention guarantee: if client was away longer than tombstone retention window,
  -- force a clean resync of only the currently visible viewport tiles (zero ghost pins ever).
  IF p_since IS NULL OR p_since < v_retention_cutoff THEN
    RETURN jsonb_build_object(
      'mode', 'resync',
      'cursor', v_cursor,
      'ch', v_conn_hash,
      'cc', v_conn_changed
    );
  END IF;

  -- A) Check irregular explored PIN & EMPTY tiles for creates, edits, deletes, visibility revokes
  IF p_pin_tiles IS NOT NULL AND jsonb_typeof(p_pin_tiles) = 'array' THEN
    FOR v_tile IN SELECT * FROM jsonb_array_elements(p_pin_tiles) LOOP
      EXIT WHEN v_processed >= 180;
      v_processed := v_processed + 1;

      v_z := GREATEST(0, LEAST(16, COALESCE((v_tile->>0)::INT, 0)));
      v_x := COALESCE((v_tile->>1)::INT, 0);
      v_y := COALESCE((v_tile->>2)::INT, 0);

      SELECT r.lo, r.hi INTO v_lo, v_hi
      FROM public.artifact_tile_range(v_z, v_x, v_y) r;

      -- 1. Soft-deleted artifacts inside this tile since p_since
      SELECT jsonb_agg(a.id)
      INTO v_tile_deletes
      FROM public.artifacts a
      WHERE a.tile_code BETWEEN v_lo AND v_hi
        AND a.deleted_at IS NOT NULL
        AND a.deleted_at > p_since;

      IF v_tile_deletes IS NOT NULL THEN
        v_deletes := v_deletes || v_tile_deletes;
      END IF;

      -- 2. Artifacts whose visibility changed since p_since and are NO LONGER visible to viewer
      SELECT jsonb_agg(a.id)
      INTO v_revokes
      FROM public.artifacts a
      WHERE a.tile_code BETWEEN v_lo AND v_hi
        AND a.deleted_at IS NULL
        AND a.visibility_updated_at IS NOT NULL
        AND a.visibility_updated_at > p_since
        AND NOT (
          a.user_id = v_viewer_id
          OR v_viewer_id = v_admin_id
          OR a.visibility_mode = 'public'
          OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
          OR (
            a.visibility_mode = 'except_list'
            AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id]))
            AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
          )
          OR (
            a.visibility_mode = 'all_connections'
            AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
          )
        );

      IF v_revokes IS NOT NULL THEN
        v_deletes := v_deletes || v_revokes;
      END IF;

      -- 3. Created / edited visible artifacts inside this tile since p_since
      WITH changed_pins AS (
        SELECT
          a.id,
          a.user_id,
          a.lat,
          a.lng,
          a.visibility_mode,
          a.is_geo_locked,
          a.unlock_radius_meters,
          a.created_at,
          a.updated_at,
          (a.user_id <> v_viewer_id AND EXISTS (
            SELECT 1 FROM public.connections c
            WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id
          )) AS is_conn
        FROM public.artifacts a
        WHERE a.tile_code BETWEEN v_lo AND v_hi
          AND a.deleted_at IS NULL
          AND a.updated_at > p_since
          AND (
            a.user_id = v_viewer_id
            OR v_viewer_id = v_admin_id
            OR a.visibility_mode = 'public'
            OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
            OR (
              a.visibility_mode = 'except_list'
              AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id]))
              AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
            )
            OR (
              a.visibility_mode = 'all_connections'
              AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
            )
          )
      )
      SELECT
        jsonb_agg(jsonb_build_array(
          cp.id,
          cp.user_id,
          cp.lat,
          cp.lng,
          public.artifact_visibility_code(cp.visibility_mode),
          CASE WHEN cp.is_geo_locked THEN 1 ELSE 0 END,
          cp.unlock_radius_meters,
          CASE WHEN cp.is_conn THEN 1 ELSE 0 END,
          cp.created_at,
          cp.updated_at
        )),
        (
          SELECT jsonb_object_agg(
            p.id::TEXT,
            jsonb_build_array(p.full_name, p.username, p.avatar_url)
          )
          FROM public.profiles p
          WHERE p.id IN (SELECT DISTINCT user_id FROM changed_pins)
        )
      INTO v_tile_upserts, v_tile_authors
      FROM changed_pins cp;

      IF v_tile_upserts IS NOT NULL THEN
        v_upserts := v_upserts || v_tile_upserts;
        IF v_tile_authors IS NOT NULL THEN
          v_authors := v_authors || v_tile_authors;
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- B) Check cached dense SERVER CLUSTER tiles: emit update ONLY if something changed inside them
  v_processed := 0;
  IF p_cluster_tiles IS NOT NULL AND jsonb_typeof(p_cluster_tiles) = 'array' THEN
    FOR v_tile IN SELECT * FROM jsonb_array_elements(p_cluster_tiles) LOOP
      EXIT WHEN v_processed >= 64;
      v_processed := v_processed + 1;

      v_z := GREATEST(0, LEAST(16, COALESCE((v_tile->>0)::INT, 0)));
      v_x := COALESCE((v_tile->>1)::INT, 0);
      v_y := COALESCE((v_tile->>2)::INT, 0);

      SELECT r.lo, r.hi INTO v_lo, v_hi
      FROM public.artifact_tile_range(v_z, v_x, v_y) r;

      SELECT EXISTS (
        SELECT 1
        FROM public.artifacts a
        WHERE a.tile_code BETWEEN v_lo AND v_hi
          AND (
            (a.deleted_at IS NULL AND a.updated_at > p_since)
            OR (a.deleted_at IS NOT NULL AND a.deleted_at > p_since)
          )
      ) INTO v_has_change;

      IF v_has_change OR v_conn_changed THEN
        SELECT COUNT(*)::INT
        INTO v_cnt
        FROM public.artifacts a
        WHERE a.deleted_at IS NULL
          AND a.tile_code BETWEEN v_lo AND v_hi
          AND (
            a.user_id = v_viewer_id
            OR v_viewer_id = v_admin_id
            OR a.visibility_mode = 'public'
            OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
            OR (
              a.visibility_mode = 'except_list'
              AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id]))
              AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
            )
            OR (
              a.visibility_mode = 'all_connections'
              AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
            )
          );

        IF v_cnt = 0 THEN
          v_clusters := v_clusters || jsonb_build_array(
            jsonb_build_object('z', v_z, 'x', v_x, 'y', v_y, 'm', 'e')
          );
        ELSIF v_cnt <= v_pin_threshold OR v_z >= 16 THEN
          -- Cluster shrank below threshold: promote straight into cached local pins!
          WITH tile_pins AS (
            SELECT
              a.id, a.user_id, a.lat, a.lng, a.visibility_mode,
              a.is_geo_locked, a.unlock_radius_meters, a.created_at, a.updated_at,
              (a.user_id <> v_viewer_id AND EXISTS (
                SELECT 1 FROM public.connections c
                WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id
              )) AS is_conn
            FROM public.artifacts a
            WHERE a.deleted_at IS NULL
              AND a.tile_code BETWEEN v_lo AND v_hi
              AND (
                a.user_id = v_viewer_id
                OR v_viewer_id = v_admin_id
                OR a.visibility_mode = 'public'
                OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
                OR (
                  a.visibility_mode = 'except_list'
                  AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id]))
                  AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
                )
                OR (
                  a.visibility_mode = 'all_connections'
                  AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
                )
              )
            ORDER BY a.created_at DESC
            LIMIT v_max_z16_pins
          )
          SELECT
            COALESCE(jsonb_agg(jsonb_build_array(
              tp.id, tp.user_id, tp.lat, tp.lng,
              public.artifact_visibility_code(tp.visibility_mode),
              CASE WHEN tp.is_geo_locked THEN 1 ELSE 0 END,
              tp.unlock_radius_meters,
              CASE WHEN tp.is_conn THEN 1 ELSE 0 END,
              tp.created_at, tp.updated_at
            )), '[]'::jsonb),
            COALESCE((
              SELECT jsonb_object_agg(
                p.id::TEXT,
                jsonb_build_array(p.full_name, p.username, p.avatar_url)
              )
              FROM public.profiles p
              WHERE p.id IN (SELECT DISTINCT user_id FROM tile_pins)
            ), '{}'::jsonb)
          INTO v_pins, v_tile_authors
          FROM tile_pins tp;

          v_authors := v_authors || v_tile_authors;
          v_clusters := v_clusters || jsonb_build_array(
            jsonb_build_object(
              'z', v_z, 'x', v_x, 'y', v_y, 'm', 'p',
              'cap', (v_cnt > v_max_z16_pins), 'pins', v_pins
            )
          );
        ELSE
          SELECT jsonb_build_object(
            'z', v_z, 'x', v_x, 'y', v_y, 'm', 'c',
            'c', COUNT(*)::INT,
            'lat', AVG(a.lat), 'lng', AVG(a.lng),
            'minLat', MIN(a.lat), 'minLng', MIN(a.lng),
            'maxLat', MAX(a.lat), 'maxLng', MAX(a.lng),
            'hl', BOOL_OR(a.is_geo_locked)
          )
          INTO v_cluster
          FROM public.artifacts a
          WHERE a.deleted_at IS NULL
            AND a.tile_code BETWEEN v_lo AND v_hi
            AND (
              a.user_id = v_viewer_id
              OR v_viewer_id = v_admin_id
              OR a.visibility_mode = 'public'
              OR (a.visibility_mode = 'allowed_list' AND a.audience IS NOT NULL AND a.audience @> ARRAY[v_viewer_id])
              OR (
                a.visibility_mode = 'except_list'
                AND (a.audience IS NULL OR NOT (a.audience @> ARRAY[v_viewer_id]))
                AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
              )
              OR (
                a.visibility_mode = 'all_connections'
                AND EXISTS (SELECT 1 FROM public.connections c WHERE c.user_id = a.user_id AND c.connection_id = v_viewer_id)
              )
            );

          v_clusters := v_clusters || jsonb_build_array(v_cluster);
        END IF;
      END IF;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'mode', 'delta',
    'cursor', v_cursor,
    'ch', v_conn_hash,
    'cc', v_conn_changed,
    'u', v_upserts,
    'd', v_deletes,
    'c', v_clusters,
    'a', v_authors
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_artifacts_delta(TIMESTAMPTZ, TEXT, JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_artifacts_delta(TIMESTAMPTZ, TEXT, JSONB, JSONB) TO authenticated;

-- 11. Optional daily GC job (run once manually or enable pg_cron in Supabase):
-- Deletes ONLY scrubbed tombstones strictly older than 30 days (safe vs 29-day cutoff).
--
-- SELECT cron.schedule(
--   'purge-old-artifact-tombstones',
--   '15 3 * * *',
--   $$
--     DELETE FROM public.artifacts
--     WHERE deleted_at IS NOT NULL
--       AND deleted_at < NOW() - INTERVAL '30 days';
--   $$
-- );
