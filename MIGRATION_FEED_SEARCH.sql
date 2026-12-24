-- ============================================================================
-- Socium Feed Search Migration (Users + Posts with Tight Fuzzy Matching)
-- Safe & Idempotent: Run once in Supabase SQL Editor.
-- Zero embeddings/vectors required; uses PostgreSQL pg_trgm + strict
-- word-boundary subsequence fallback (e.g. "mrNin" -> "Monday Morning").
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

-- 1. Partial GIN trigram index on post captions
CREATE INDEX IF NOT EXISTS idx_posts_caption_trgm
  ON public.posts USING GIN (caption extensions.gin_trgm_ops)
  WHERE caption IS NOT NULL AND caption <> '';

-- 2. GIN trigram indexes on user profile names & usernames
CREATE INDEX IF NOT EXISTS idx_profiles_full_name_trgm
  ON public.profiles USING GIN (full_name extensions.gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_profiles_username_trgm
  ON public.profiles USING GIN (username extensions.gin_trgm_ops);

-- 3. Helper: escape ILIKE metacharacters so user input is treated literally
CREATE OR REPLACE FUNCTION public.socium_escape_like(p_text TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
STRICT
AS $$
  SELECT replace(replace(replace(p_text, '\', '\\'), '%', '\%'), '_', '\_');
$$;

-- 4. Helper: build a strict word-boundary subsequence regex
--    e.g. "mrNin" -> "\mm.{0,8}r.{0,8}n.{0,8}i.{0,8}n"
--    Matches "Monday Morning" cleanly while avoiding scattered false hits like "jdha".
CREATE OR REPLACE FUNCTION public.socium_subsequence_regex(p_query TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
  v_clean TEXT;
  v_len INT;
  v_parts TEXT[] := '{}';
  v_i INT;
BEGIN
  v_clean := regexp_replace(lower(p_query), '[^a-z0-9]', '', 'g');
  v_len := char_length(v_clean);

  -- Require at least 4 chars so short random combos don't match unrelated captions
  IF v_len < 4 OR v_len > 14 THEN
    RETURN NULL;
  END IF;

  FOR v_i IN 1..v_len LOOP
    v_parts := array_append(v_parts, substr(v_clean, v_i, 1));
  END LOOP;

  -- Anchor to a word boundary (\m) and cap gaps tightly (max 8 chars)
  RETURN '\m' || array_to_string(v_parts, '[^\n]{0,8}');
END;
$$;

-- 5. Unified Feed Search RPC (Users + Posts)
--    Strictly enforces Socium's post visibility rules from src/lib/visibility.ts:
--      - Author sees own posts
--      - Admin sees all posts
--      - Humor Bot posts are visible to all authenticated users
--      - allowed_list: caller must be in posts.audience
--      - except_list: caller must be connected to author and NOT in posts.audience
--      - all_connections (or NULL): caller must be connected to author
CREATE OR REPLACE FUNCTION public.search_feed(
  p_query TEXT,
  p_limit INT DEFAULT 12,
  p_offset INT DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_admin_id CONSTANT UUID := '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2';
  v_humor_bot_id CONSTANT UUID := '00000000-0000-0000-0000-000000000001';
  v_q TEXT;
  v_q_lower TEXT;
  v_q_len INT;
  v_like TEXT;
  v_subseq TEXT;
  v_limit INT;
  v_offset INT;
  v_users JSONB := '[]'::jsonb;
  v_posts JSONB := '[]'::jsonb;
  v_has_more BOOLEAN := false;
  v_total_fetched INT := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  v_q := left(btrim(COALESCE(p_query, '')), 80);
  v_q_len := char_length(v_q);
  IF v_q_len < 2 THEN
    RETURN jsonb_build_object(
      'users', '[]'::jsonb,
      'posts', '[]'::jsonb,
      'has_more', false
    );
  END IF;

  v_q_lower := lower(v_q);
  v_like := public.socium_escape_like(v_q);
  v_subseq := public.socium_subsequence_regex(v_q);
  v_limit := LEAST(GREATEST(COALESCE(p_limit, 12), 1), 25);
  v_offset := LEAST(GREATEST(COALESCE(p_offset, 0), 0), 500);

  -- A. Matching People (strict similarity so "luksasdfha" drops "Luka" immediately)
  IF v_offset = 0 THEN
    WITH user_candidates AS (
      SELECT
        pr.id,
        pr.full_name,
        pr.username,
        pr.avatar_url,
        (
          CASE WHEN lower(COALESCE(pr.full_name, '')) LIKE v_q_lower || '%' THEN 5.0 ELSE 0.0 END +
          CASE WHEN lower(COALESCE(pr.username, '')) LIKE v_q_lower || '%' THEN 4.5 ELSE 0.0 END +
          CASE WHEN COALESCE(pr.full_name, '') ILIKE '%' || v_like || '%' ESCAPE '\' THEN 2.6 ELSE 0.0 END +
          CASE WHEN COALESCE(pr.username, '') ILIKE '%' || v_like || '%' ESCAPE '\' THEN 2.2 ELSE 0.0 END +
          GREATEST(
            extensions.similarity(v_q_lower, lower(COALESCE(pr.full_name, ''))),
            extensions.similarity(v_q_lower, lower(COALESCE(split_part(COALESCE(pr.username, ''), '@', 1), '')))
          ) * 3.0
        ) AS score
      FROM public.profiles pr
      WHERE
        -- Exact substring match on name or non-email part of username
        COALESCE(pr.full_name, '') ILIKE '%' || v_like || '%' ESCAPE '\'
        OR COALESCE(split_part(COALESCE(pr.username, ''), '@', 1), '') ILIKE '%' || v_like || '%' ESCAPE '\'
        -- Tight full-string trigram similarity (drops matches once extra garbage chars appear)
        OR (
          v_q_len >= 3
          AND (
            extensions.similarity(v_q_lower, lower(COALESCE(pr.full_name, ''))) >= 0.36
            OR extensions.similarity(v_q_lower, lower(COALESCE(split_part(COALESCE(pr.username, ''), '@', 1), ''))) >= 0.40
            -- Allow typo tolerance against individual words of a full name (e.g. "lka" / "luka")
            -- ONLY when query length is close to that word's length
            OR (
              extensions.word_similarity(v_q_lower, lower(COALESCE(pr.full_name, ''))) >= 0.55
              AND EXISTS (
                SELECT 1
                FROM regexp_split_to_table(lower(COALESCE(pr.full_name, '')), '\s+') AS w
                WHERE extensions.similarity(v_q_lower, w) >= 0.42
              )
            )
          )
        )
      ORDER BY score DESC, pr.full_name ASC NULLS LAST
      LIMIT 8
    )
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', uc.id,
          'full_name', uc.full_name,
          'username', uc.username,
          'avatar_url', uc.avatar_url
        )
        ORDER BY uc.score DESC, uc.full_name ASC NULLS LAST
      ),
      '[]'::jsonb
    )
    INTO v_users
    FROM user_candidates uc;
  END IF;

  -- B. Matching Visible Posts (tight trigram + word-level check + strict word-boundary subsequence)
  WITH visible_posts AS (
    SELECT p.*
    FROM public.posts p
    WHERE
      p.caption IS NOT NULL
      AND p.caption <> ''
      AND (
        p.user_id = v_uid
        OR v_uid = v_admin_id
        OR p.user_id = v_humor_bot_id
        OR (
          p.visibility_mode = 'allowed_list'
          AND v_uid = ANY(COALESCE(p.audience, '{}'::uuid[]))
        )
        OR (
          p.visibility_mode = 'except_list'
          AND EXISTS (
            SELECT 1 FROM public.connections c
            WHERE c.user_id = p.user_id AND c.connection_id = v_uid
          )
          AND NOT (v_uid = ANY(COALESCE(p.audience, '{}'::uuid[])))
        )
        OR (
          (p.visibility_mode = 'all_connections' OR p.visibility_mode IS NULL)
          AND EXISTS (
            SELECT 1 FROM public.connections c
            WHERE c.user_id = p.user_id AND c.connection_id = v_uid
          )
        )
      )
  ),
  matched_trgm AS (
    SELECT
      vp.id,
      vp.user_id,
      vp.image_url,
      vp.caption,
      vp.visibility_mode,
      vp.audience,
      vp.is_profile_picture_update,
      vp.created_at,
      vp.updated_at,
      (
        CASE WHEN lower(vp.caption) LIKE v_q_lower || '%' THEN 5.0 ELSE 0.0 END +
        CASE WHEN vp.caption ILIKE '%' || v_like || '%' ESCAPE '\' THEN 3.0 ELSE 0.0 END +
        extensions.word_similarity(v_q_lower, lower(vp.caption)) * 2.5
      ) AS score
    FROM visible_posts vp
    WHERE
      vp.caption ILIKE '%' || v_like || '%' ESCAPE '\'
      OR (
        v_q_len >= 3
        AND extensions.word_similarity(v_q_lower, lower(vp.caption)) >= 0.44
        AND EXISTS (
          SELECT 1
          FROM regexp_split_to_table(lower(vp.caption), '[^a-z0-9]+') AS w
          WHERE char_length(w) >= 2
            AND extensions.similarity(v_q_lower, w) >= 0.38
        )
      )
  ),
  matched_subseq AS (
    SELECT
      vp.id,
      vp.user_id,
      vp.image_url,
      vp.caption,
      vp.visibility_mode,
      vp.audience,
      vp.is_profile_picture_update,
      vp.created_at,
      vp.updated_at,
      (0.55 + extensions.word_similarity(v_q_lower, lower(vp.caption))) AS score
    FROM (
      SELECT *
      FROM visible_posts
      ORDER BY created_at DESC
      LIMIT 1500
    ) vp
    WHERE
      v_subseq IS NOT NULL
      AND vp.caption ~* v_subseq
      AND NOT EXISTS (SELECT 1 FROM matched_trgm mt WHERE mt.id = vp.id)
  ),
  combined AS (
    SELECT * FROM matched_trgm
    UNION ALL
    SELECT * FROM matched_subseq
  ),
  paged AS (
    SELECT *
    FROM combined
    ORDER BY score DESC, created_at DESC
    LIMIT (v_limit + 1)
    OFFSET v_offset
  ),
  final_slice AS (
    SELECT *
    FROM paged
    ORDER BY score DESC, created_at DESC
    LIMIT v_limit
  )
  SELECT
    (SELECT count(*) FROM paged),
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', fs.id,
            'user_id', fs.user_id,
            'image_url', fs.image_url,
            'caption', fs.caption,
            'visibility_mode', fs.visibility_mode,
            'audience', fs.audience,
            'is_profile_picture_update', fs.is_profile_picture_update,
            'created_at', fs.created_at,
            'updated_at', fs.updated_at,
            'likes_count', (SELECT count(*)::int FROM public.likes l WHERE l.post_id = fs.id),
            'comments_count', (SELECT count(*)::int FROM public.comments cm WHERE cm.post_id = fs.id),
            'has_liked', EXISTS (
              SELECT 1 FROM public.likes l
              WHERE l.post_id = fs.id AND l.user_id = v_uid
            ),
            'profiles', jsonb_build_object(
              'id', pr.id,
              'full_name', pr.full_name,
              'username', pr.username,
              'avatar_url', pr.avatar_url
            )
          )
          ORDER BY fs.score DESC, fs.created_at DESC
        )
        FROM final_slice fs
        LEFT JOIN public.profiles pr ON pr.id = fs.user_id
      ),
      '[]'::jsonb
    )
  INTO v_total_fetched, v_posts;

  v_has_more := v_total_fetched > v_limit;

  RETURN jsonb_build_object(
    'users', v_users,
    'posts', v_posts,
    'has_more', v_has_more
  );
END;
$$;

REVOKE ALL ON FUNCTION public.search_feed(TEXT, INT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_feed(TEXT, INT, INT) TO authenticated;
