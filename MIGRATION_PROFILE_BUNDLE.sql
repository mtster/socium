-- ==============================================================================
-- Single High-Performance RPC: get_profile_bundle
-- Consolidates the 5 separate profile page queries into ONE atomic request:
--   1. Target user profile
--   2. First page of authorized/visible posts (with author profile, likes, comments)
--   3. Viewer-to-target connection check
--   4. Pending/accepted connection_requests status between viewer & target
--   5. Initial 10 connections + exact total connections count
--   6. Optional target post fallback for shared-post deep links
-- ==============================================================================

-- Supporting indexes for fast single-roundtrip lookup
CREATE INDEX IF NOT EXISTS idx_posts_user_id_created_at_desc
  ON public.posts (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_connections_user_id_created_at_desc
  ON public.connections (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.get_profile_bundle(
    p_profile_id UUID,
    p_viewer_id UUID DEFAULT NULL,
    p_posts_limit INT DEFAULT 5,
    p_conns_limit INT DEFAULT 10,
    p_target_post_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
    v_admin_id UUID := '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID;
    v_humor_bot_id UUID := '00000000-0000-0000-0000-000000000001'::UUID;
    v_viewer_id UUID := COALESCE(auth.uid(), p_viewer_id);
    v_posts_limit INT := GREATEST(1, LEAST(COALESCE(p_posts_limit, 5), 50));
    v_conns_limit INT := GREATEST(1, LEAST(COALESCE(p_conns_limit, 10), 50));
    v_profile JSONB;
    v_is_connection BOOLEAN := FALSE;
    v_relationship JSONB := NULL;
    v_connections_total INT := 0;
    v_connections JSONB := '[]'::jsonb;
    v_posts JSONB := '[]'::jsonb;
    v_has_more_posts BOOLEAN := FALSE;
    v_posts_cursor TIMESTAMPTZ := NULL;
    v_target_post JSONB := NULL;
BEGIN
    -- 1. Target profile
    SELECT to_jsonb(p.*)
    INTO v_profile
    FROM public.profiles p
    WHERE p.id = p_profile_id;

    IF v_profile IS NULL THEN
        RETURN jsonb_build_object(
            'profile', NULL,
            'posts', '[]'::jsonb,
            'has_more_posts', false,
            'cursor_created_at', NULL,
            'is_connection', false,
            'relationship', NULL,
            'connections', '[]'::jsonb,
            'connections_total_count', 0,
            'target_post', NULL
        );
    END IF;

    -- 2. Check whether viewer is directly connected to target profile
    IF v_viewer_id IS NULL
       OR v_viewer_id = p_profile_id
       OR v_viewer_id = v_admin_id
       OR p_profile_id = v_humor_bot_id THEN
        v_is_connection := TRUE;
    ELSE
        SELECT EXISTS (
            SELECT 1
            FROM public.connections c
            WHERE c.user_id = p_profile_id
              AND c.connection_id = v_viewer_id
        )
        INTO v_is_connection;
    END IF;

    -- 3. Relationship state from connection_requests
    IF v_viewer_id IS NOT NULL
       AND v_viewer_id <> p_profile_id
       AND p_profile_id <> v_humor_bot_id
       AND p_profile_id <> v_admin_id THEN
        SELECT to_jsonb(cr.*)
        INTO v_relationship
        FROM public.connection_requests cr
        WHERE (cr.requester_id = v_viewer_id AND cr.receiver_id = p_profile_id)
           OR (cr.requester_id = p_profile_id AND cr.receiver_id = v_viewer_id)
        LIMIT 1;
    END IF;

    -- 4. Exact connections count + top N connections (excluding self-row)
    IF p_profile_id <> v_humor_bot_id THEN
        SELECT COUNT(*)::INT
        INTO v_connections_total
        FROM public.connections c
        WHERE c.user_id = p_profile_id
          AND c.connection_id <> p_profile_id;

        SELECT COALESCE(
            jsonb_agg(sub.prof ORDER BY sub.conn_created_at DESC),
            '[]'::jsonb
        )
        INTO v_connections
        FROM (
            SELECT
                c.created_at AS conn_created_at,
                jsonb_build_object(
                    'id', pr.id,
                    'full_name', pr.full_name,
                    'username', pr.username,
                    'avatar_url', pr.avatar_url
                ) AS prof
            FROM public.connections c
            JOIN public.profiles pr ON pr.id = c.connection_id
            WHERE c.user_id = p_profile_id
              AND c.connection_id <> p_profile_id
            ORDER BY c.created_at DESC
            LIMIT v_conns_limit
        ) sub;
    END IF;

    -- 5. Top N visible posts + accurate has_more_posts + cursor
    WITH raw_posts AS (
        SELECT
            p.*,
            ROW_NUMBER() OVER (ORDER BY p.created_at DESC) AS rn
        FROM public.posts p
        WHERE p.user_id = p_profile_id
          AND (v_viewer_id = v_admin_id OR p.created_at <= NOW())
        ORDER BY p.created_at DESC
        LIMIT v_posts_limit + 1
    ),
    bounded_posts AS (
        SELECT * FROM raw_posts WHERE rn <= v_posts_limit
    )
    SELECT
        COALESCE(
            jsonb_agg(
                (to_jsonb(bp.*) - 'rn') || jsonb_build_object(
                    'profiles', v_profile,
                    'likes', COALESCE((
                        SELECT jsonb_agg(jsonb_build_object('user_id', l.user_id))
                        FROM public.likes l
                        WHERE l.post_id = bp.id
                    ), '[]'::jsonb),
                    'comments', COALESCE((
                        SELECT jsonb_agg(jsonb_build_object('id', cm.id))
                        FROM public.comments cm
                        WHERE cm.post_id = bp.id
                    ), '[]'::jsonb)
                )
                ORDER BY bp.created_at DESC
            ),
            '[]'::jsonb
        ),
        EXISTS (SELECT 1 FROM raw_posts WHERE rn > v_posts_limit),
        (SELECT bp2.created_at FROM bounded_posts bp2 ORDER BY bp2.created_at ASC LIMIT 1)
    INTO v_posts, v_has_more_posts, v_posts_cursor
    FROM bounded_posts bp;

    -- 6. Optional target post if deep-linked and not in top N
    IF p_target_post_id IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_posts) elem
        WHERE (elem->>'id')::UUID = p_target_post_id
    ) THEN
        SELECT
            to_jsonb(tp.*) || jsonb_build_object(
                'profiles', v_profile,
                'likes', COALESCE((
                    SELECT jsonb_agg(jsonb_build_object('user_id', l.user_id))
                    FROM public.likes l
                    WHERE l.post_id = tp.id
                ), '[]'::jsonb),
                'comments', COALESCE((
                    SELECT jsonb_agg(jsonb_build_object('id', cm.id))
                    FROM public.comments cm
                    WHERE cm.post_id = tp.id
                ), '[]'::jsonb)
            )
        INTO v_target_post
        FROM public.posts tp
        WHERE tp.id = p_target_post_id
          AND tp.user_id = p_profile_id
          AND (v_viewer_id = v_admin_id OR tp.created_at <= NOW())
        LIMIT 1;
    END IF;

    RETURN jsonb_build_object(
        'profile', v_profile,
        'posts', v_posts,
        'has_more_posts', COALESCE(v_has_more_posts, false),
        'cursor_created_at', v_posts_cursor,
        'is_connection', COALESCE(v_is_connection, false),
        'relationship', v_relationship,
        'connections', COALESCE(v_connections, '[]'::jsonb),
        'connections_total_count', COALESCE(v_connections_total, 0),
        'target_post', v_target_post
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_profile_bundle(UUID, UUID, INT, INT, UUID) TO authenticated, anon;
