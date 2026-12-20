-- Socium Database Schema (Safe Version)

-- Profiles table (Creates only if missing)
CREATE TABLE IF NOT EXISTS profiles (
  id UUID REFERENCES auth.users ON DELETE CASCADE PRIMARY KEY,
  username TEXT UNIQUE,
  full_name TEXT,
  avatar_url TEXT,
  bio TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Safely add columns in case the 'profiles' table already existed but was missing them
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS username TEXT UNIQUE;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS avatar_hd_url TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS bio TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW();
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW();

-- Backfill created_at from auth.users for existing profiles
UPDATE public.profiles p
SET created_at = u.created_at
FROM auth.users u
WHERE p.id = u.id AND (p.created_at IS NULL);

-- Posts table
CREATE TABLE IF NOT EXISTS posts (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  image_url TEXT, -- Made optional for text-only posts
  caption TEXT,
  visibility_mode TEXT DEFAULT 'all_connections' CHECK (visibility_mode IN ('all_connections', 'allowed_list', 'except_list')),
  audience UUID[], -- Selected users UUIDs based on visibility_mode
  is_profile_picture_update BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Safely alter columns if table already exists
DO $$ 
BEGIN 
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='posts' AND column_name='visibility_mode') THEN 
    ALTER TABLE posts ADD COLUMN visibility_mode TEXT DEFAULT 'all_connections' CHECK (visibility_mode IN ('all_connections', 'allowed_list', 'except_list'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='posts' AND column_name='audience') THEN 
    ALTER TABLE posts ADD COLUMN audience UUID[];
  END IF;
  -- Safely migrate legacy visible_to if it existed
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='posts' AND column_name='visible_to') THEN 
    UPDATE posts SET audience = visible_to, visibility_mode = 'allowed_list' WHERE visible_to IS NOT NULL AND array_length(visible_to, 1) > 0;
    ALTER TABLE posts DROP COLUMN visible_to CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='posts' AND column_name='is_profile_picture_update') THEN 
    ALTER TABLE posts ADD COLUMN is_profile_picture_update BOOLEAN DEFAULT FALSE;
  END IF;
  ALTER TABLE posts ALTER COLUMN image_url DROP NOT NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_posts_visibility_mode ON public.posts (visibility_mode);
CREATE INDEX IF NOT EXISTS idx_posts_audience_gin ON public.posts USING GIN (audience);

-- Likes table
CREATE TABLE IF NOT EXISTS likes (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  post_id UUID REFERENCES posts(id) ON DELETE CASCADE NOT NULL,
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(post_id, user_id)
);

-- Comments table
CREATE TABLE IF NOT EXISTS comments (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  post_id UUID REFERENCES posts(id) ON DELETE CASCADE NOT NULL,
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  content TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Safely migrate connections table to connection_requests if it contains old columns
DO $$
BEGIN
  -- If table 'connections' exists, and has column 'requester_id', we know it is the old table
  IF EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'connections' AND column_name = 'requester_id'
  ) THEN
    -- Rename old table connections to connection_requests
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'connection_requests') THEN
      ALTER TABLE public.connections RENAME TO connection_requests;
      
      -- Rename constraints if they exist
      IF EXISTS (
        SELECT 1 FROM pg_constraint 
        WHERE conname = 'connections_pkey' 
        AND conrelid = 'public.connection_requests'::regclass
      ) THEN
        ALTER TABLE public.connection_requests RENAME CONSTRAINT connections_pkey TO connection_requests_pkey;
      END IF;

      IF EXISTS (
        SELECT 1 FROM pg_constraint 
        WHERE conname = 'connections_requester_id_receiver_id_key' 
        AND conrelid = 'public.connection_requests'::regclass
      ) THEN
        ALTER TABLE public.connection_requests RENAME CONSTRAINT connections_requester_id_receiver_id_key TO connection_requests_requester_id_receiver_id_key;
      END IF;
    END IF;
  END IF;
END $$;

-- Connection Requests
CREATE TABLE IF NOT EXISTS connection_requests (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  requester_id UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  receiver_id UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'accepted')),
  is_seen BOOLEAN DEFAULT false,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(requester_id, receiver_id)
);

-- Connections (Bidirectional entries for accepted friendships)
CREATE TABLE IF NOT EXISTS connections (
  user_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  is_activity_muted BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT connections_pkey PRIMARY KEY (user_id, connection_id)
);

-- RLS Policies Setup
CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  sender_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  receiver_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  content TEXT,
  media_url TEXT,
  media_type TEXT,
  metadata JSONB,
  created_at TIMESTAMPTZ DEFAULT now(),
  read_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  auth_key TEXT NOT NULL,
  p256dh_key TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(user_id, endpoint)
);

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE likes ENABLE ROW LEVEL SECURITY;
ALTER TABLE comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE connection_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE connections ENABLE ROW LEVEL SECURITY;

-- Profiles Policies
DROP POLICY IF EXISTS "Public profiles are viewable by everyone" ON profiles;
CREATE POLICY "Public profiles are viewable by everyone" ON profiles FOR SELECT USING (true);

DROP POLICY IF EXISTS "Users can insert own profile" ON profiles;
CREATE POLICY "Users can insert own profile" ON profiles FOR INSERT WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "Users can update own profile" ON profiles;
CREATE POLICY "Users can update own profile" ON profiles FOR UPDATE USING (
  auth.uid() = id OR 
  (auth.uid() = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2' AND id = '00000000-0000-0000-0000-000000000001')
) WITH CHECK (
  auth.uid() = id OR 
  (auth.uid() = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2' AND id = '00000000-0000-0000-0000-000000000001')
);

-- Posts Policies
DROP POLICY IF EXISTS "Posts are viewable by everyone" ON posts;
DROP POLICY IF EXISTS "Posts are viewable by authorized audience" ON posts;
CREATE POLICY "Posts are viewable by authorized audience" ON posts FOR SELECT USING (
  auth.uid() = user_id OR 
  auth.uid() = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID OR
  user_id = '00000000-0000-0000-0000-000000000001'::UUID OR
  (
    visibility_mode = 'allowed_list' AND
    audience IS NOT NULL AND
    auth.uid() = ANY(audience)
  ) OR
  (
    visibility_mode = 'except_list' AND
    (audience IS NULL OR NOT (auth.uid() = ANY(audience))) AND
    EXISTS (
      SELECT 1 FROM public.connections c 
      WHERE c.user_id = posts.user_id AND c.connection_id = auth.uid()
    )
  ) OR
  (
    (visibility_mode IS NULL OR visibility_mode = 'all_connections') AND
    EXISTS (
      SELECT 1 FROM public.connections c 
      WHERE c.user_id = posts.user_id AND c.connection_id = auth.uid()
    )
  )
);

DROP POLICY IF EXISTS "Users can insert own posts" ON posts;
CREATE POLICY "Users can insert own posts" ON posts FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own posts" ON posts;
CREATE POLICY "Users can update own posts" ON posts FOR UPDATE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own posts" ON posts;
CREATE POLICY "Users can delete own posts" ON posts FOR DELETE USING (auth.uid() = user_id);

-- Likes Policies
DROP POLICY IF EXISTS "Likes are viewable by everyone" ON likes;
CREATE POLICY "Likes are viewable by everyone" ON likes FOR SELECT USING (true);

DROP POLICY IF EXISTS "Users can insert own likes" ON likes;
CREATE POLICY "Users can insert own likes" ON likes FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own likes" ON likes;
CREATE POLICY "Users can delete own likes" ON likes FOR DELETE USING (auth.uid() = user_id);

-- Comments Policies
DROP POLICY IF EXISTS "Comments are viewable by everyone" ON comments;
CREATE POLICY "Comments are viewable by everyone" ON comments FOR SELECT USING (true);

DROP POLICY IF EXISTS "Users can insert own comments" ON comments;
CREATE POLICY "Users can insert own comments" ON comments FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own comments" ON comments;
CREATE POLICY "Users can delete own comments" ON comments FOR DELETE USING (auth.uid() = user_id);

-- Connection Requests Policies
DROP POLICY IF EXISTS "Connection requests viewable by parties" ON connection_requests;
CREATE POLICY "Connection requests viewable by parties" ON connection_requests FOR SELECT USING (true);

DROP POLICY IF EXISTS "Users can request connection" ON connection_requests;
CREATE POLICY "Users can request connection" ON connection_requests FOR INSERT WITH CHECK (auth.uid() = requester_id);

DROP POLICY IF EXISTS "Users can update connection status" ON connection_requests;
CREATE POLICY "Users can update connection status" ON connection_requests FOR UPDATE USING (auth.uid() = receiver_id);

DROP POLICY IF EXISTS "Users can delete their connection requests" ON connection_requests;
CREATE POLICY "Users can delete their connection requests" ON connection_requests FOR DELETE USING (auth.uid() = requester_id OR auth.uid() = receiver_id);

-- Messages policies
DO $$ 
BEGIN 
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='messages' AND column_name='media_url') THEN 
    ALTER TABLE messages ADD COLUMN media_url TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='messages' AND column_name='media_type') THEN 
    ALTER TABLE messages ADD COLUMN media_type TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='messages' AND column_name='metadata') THEN 
    ALTER TABLE messages ADD COLUMN metadata JSONB;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='messages' AND column_name='group_chat_id') THEN 
    ALTER TABLE messages ADD COLUMN group_chat_id UUID;
  END IF;
  ALTER TABLE messages ALTER COLUMN content DROP NOT NULL;
  ALTER TABLE messages ALTER COLUMN sender_id DROP NOT NULL;
  ALTER TABLE messages ALTER COLUMN receiver_id DROP NOT NULL;
  ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_media_type_check;
END $$;

DO $$ 
BEGIN 
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='connections' AND column_name='is_seen') THEN 
    ALTER TABLE connections ADD COLUMN is_seen BOOLEAN DEFAULT false;
  END IF;
END $$;

-- Group Chats Table
CREATE TABLE IF NOT EXISTS group_chats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT,
  avatar_url TEXT,
  admin_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  allow_member_edit BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Group Chat Participants
CREATE TABLE IF NOT EXISTS group_chat_participants (
  chat_id UUID REFERENCES group_chats(id) ON DELETE CASCADE,
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  is_muted BOOLEAN DEFAULT false,
  last_read_at TIMESTAMPTZ DEFAULT now(),
  joined_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY(chat_id, user_id)
);

DO $$ 
BEGIN 
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='group_chat_participants' AND column_name='is_muted') THEN 
    ALTER TABLE group_chat_participants ADD COLUMN is_muted BOOLEAN DEFAULT false;
  END IF;
END $$;

-- Foreign Key for messages->group_chat_id (delayed to avoid cross-dependency if we re-order, but fine here)
DO $$ 
BEGIN 
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints 
    WHERE constraint_name='messages_group_chat_id_fkey'
  ) THEN 
    ALTER TABLE messages ADD CONSTRAINT messages_group_chat_id_fkey FOREIGN KEY (group_chat_id) REFERENCES group_chats(id) ON DELETE CASCADE;
  END IF;
END $$;

ALTER TABLE group_chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_chat_participants ENABLE ROW LEVEL SECURITY;

-- Group chats policies
DROP POLICY IF EXISTS "Participants can view group chats" ON group_chats;
CREATE POLICY "Participants can view group chats" ON group_chats FOR SELECT USING (
  -- Using a subquery instead of a direct self-referencing check or simply relying on admin_id
  auth.uid() = admin_id OR 
  id IN (SELECT chat_id FROM group_chat_participants WHERE user_id = auth.uid())
);

DROP POLICY IF EXISTS "Users can create group chats" ON group_chats;
CREATE POLICY "Users can create group chats" ON group_chats FOR INSERT WITH CHECK (auth.uid() = admin_id);

DROP POLICY IF EXISTS "Admin or permitted members can update group chats" ON group_chats;
CREATE POLICY "Admin or permitted members can update group chats" ON group_chats FOR UPDATE USING (
  auth.uid() = admin_id OR 
  (allow_member_edit = true AND id IN (SELECT chat_id FROM group_chat_participants WHERE user_id = auth.uid()))
) WITH CHECK (
  auth.uid() = admin_id OR 
  (allow_member_edit = true AND id IN (SELECT chat_id FROM group_chat_participants WHERE user_id = auth.uid()))
);

DROP POLICY IF EXISTS "Admin can delete group chats" ON group_chats;
CREATE POLICY "Admin can delete group chats" ON group_chats FOR DELETE USING (auth.uid() = admin_id);

-- Group chat participants policies
-- NOTE: We use true here for simplicity to avoid infinite recursion, since chat_id is unguessable (UUID)
DROP POLICY IF EXISTS "Participants can view other participants" ON group_chat_participants;
CREATE POLICY "Participants can view other participants" ON group_chat_participants FOR SELECT USING (true);

-- Helper to check if group admin (bypasses RLS to avoid infinite recursion)
CREATE OR REPLACE FUNCTION public.is_group_admin(check_chat_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.group_chats WHERE id = check_chat_id AND admin_id = auth.uid()
  );
$$;

DROP POLICY IF EXISTS "Users can insert participants" ON group_chat_participants;
CREATE POLICY "Users can insert participants" ON group_chat_participants FOR INSERT WITH CHECK (
  public.is_group_admin(chat_id) OR
  user_id = auth.uid() -- A user can insert themselves (creating chat) or admin can insert
);

DROP POLICY IF EXISTS "Users can update own participant record" ON group_chat_participants;
CREATE POLICY "Users can update own participant record" ON group_chat_participants FOR UPDATE USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Admin or self can delete participant" ON group_chat_participants;
CREATE POLICY "Admin or self can delete participant" ON group_chat_participants FOR DELETE USING (
  user_id = auth.uid() OR
  public.is_group_admin(chat_id)
);

ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read their messages" ON messages;
CREATE POLICY "Users can read their messages" ON messages FOR SELECT USING (
  auth.uid() = sender_id OR 
  auth.uid() = receiver_id OR 
  EXISTS (SELECT 1 FROM group_chat_participants WHERE chat_id = messages.group_chat_id AND user_id = auth.uid())
);

DROP POLICY IF EXISTS "Users can send messages" ON messages;
CREATE POLICY "Users can send messages" ON messages FOR INSERT WITH CHECK (auth.uid() = sender_id);

DROP POLICY IF EXISTS "Users can update their messages" ON messages;
CREATE POLICY "Users can update their messages" ON messages FOR UPDATE USING (auth.uid() = receiver_id); -- For read receipts (only DMs)

DROP POLICY IF EXISTS "Users can delete their messages" ON messages;
CREATE POLICY "Users can delete their messages" ON messages FOR DELETE USING (auth.uid() = sender_id);

-- Cloudflare Worker Webhook Setup
CREATE OR REPLACE FUNCTION public.notify_cloudflare_worker()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  cf_worker_url TEXT := 'https://socium-group-notifications.brare-black.workers.dev/';
  payload JSONB;
  recipients UUID[];
  fcm_tokens JSONB;
  sender_info RECORD;
  group_info RECORD;
BEGIN
  IF NEW.group_chat_id IS NOT NULL THEN
    SELECT array_agg(user_id) INTO recipients 
    FROM public.group_chat_participants 
    WHERE chat_id = NEW.group_chat_id AND user_id != NEW.sender_id AND COALESCE(is_muted, false) = false;
    
    IF recipients IS NOT NULL AND array_length(recipients, 1) > 0 THEN
      -- Fetch FCM tokens for all recipients (if subscriber exists, left join, otherwise empty array)
      WITH user_tokens AS (
        SELECT user_id, array_agg(DISTINCT endpoint) FILTER (WHERE endpoint IS NOT NULL) as tokens
        FROM public.push_subscriptions
        WHERE user_id = ANY(recipients)
        GROUP BY user_id
      )
      SELECT jsonb_agg(
        jsonb_build_object(
          'userId', r.id,
          'tokens', COALESCE(ut.tokens, ARRAY[]::TEXT[])
        )
      ) INTO fcm_tokens
      FROM unnest(recipients) as r(id)
      LEFT JOIN user_tokens ut ON ut.user_id = r.id;

      -- Fetch profile info
      SELECT full_name, username INTO sender_info FROM public.profiles WHERE id = NEW.sender_id;
      
      -- Fetch Group info
      SELECT name INTO group_info FROM public.group_chats WHERE id = NEW.group_chat_id;

      payload := jsonb_build_object(
        'message_id', NEW.id,
        'sender_id', NEW.sender_id,
        'sender_name', COALESCE(sender_info.full_name, sender_info.username, 'Someone'),
        'group_chat_id', NEW.group_chat_id,
        'group_name', COALESCE(group_info.name, 'Group Chat'),
        'content', NEW.content,
        'media_type', NEW.media_type,
        'recipient_tokens', fcm_tokens
      );
      
      -- Make the outward HTTP POST
      PERFORM net.http_post(
          url := cf_worker_url,
          body := payload
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_notify_cloudflare_worker ON public.messages;
CREATE TRIGGER trigger_notify_cloudflare_worker
AFTER INSERT ON public.messages
FOR EACH ROW
WHEN (NEW.group_chat_id IS NOT NULL)
EXECUTE FUNCTION public.notify_cloudflare_worker();

-- Push subscriptions policies
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage their subscriptions" ON push_subscriptions;
CREATE POLICY "Users can manage their subscriptions" ON push_subscriptions FOR ALL USING (auth.uid() = user_id);

-- Realtime Setup
-- ==========================================
-- BEGIN REALTIME CONFIGURATION
-- We need to ensure that the logical replication publication "supabase_realtime" exists and has "messages" in it.
do $$ 
begin 
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then 
    create publication supabase_realtime; 
  end if; 
  
  -- Prevent "already member of publication" error
  if not exists (
    select 1 from pg_publication_tables 
    where pubname = 'supabase_realtime' 
    and schemaname = 'public' 
    and tablename = 'messages'
  ) then
    alter publication supabase_realtime add table messages;
  end if;
end $$;

-- ==========================================
-- SUPABASE STORAGE SETUP
-- ==========================================
-- 1. Create the 'avatars' bucket if it doesn't exist
INSERT INTO storage.buckets (id, name, public) 
VALUES ('avatars', 'avatars', true) 
ON CONFLICT (id) DO NOTHING;

-- 2. Storage Policies
DROP POLICY IF EXISTS "Avatar images are publicly accessible" ON storage.objects;
CREATE POLICY "Avatar images are publicly accessible"
ON storage.objects FOR SELECT
USING ( bucket_id = 'avatars' );

DROP POLICY IF EXISTS "Users can upload their own avatars" ON storage.objects;
CREATE POLICY "Users can upload their own avatars"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'avatars' AND
  (storage.foldername(name))[1] = auth.uid()::text
);

DROP POLICY IF EXISTS "Users can update their own avatars" ON storage.objects;
CREATE POLICY "Users can update their own avatars"
ON storage.objects FOR UPDATE
TO authenticated
USING (
  bucket_id = 'avatars' AND
  (storage.foldername(name))[1] = auth.uid()::text
);


-- ==========================================
-- CHAT VAULT SYSTEM
-- ==========================================
-- Vault Messages Table
CREATE TABLE IF NOT EXISTS public.vault_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID REFERENCES public.messages(id) ON DELETE CASCADE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  added_by UUID REFERENCES public.profiles(id) ON DELETE CASCADE NOT NULL,
  UNIQUE(message_id)
);

ALTER TABLE public.vault_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can read vault messages in their chats" ON public.vault_messages;
CREATE POLICY "Users can read vault messages in their chats" ON public.vault_messages FOR SELECT USING (
  EXISTS (
    SELECT 1 FROM public.messages m 
    WHERE m.id = vault_messages.message_id 
    AND (
      m.sender_id = auth.uid() 
      OR m.receiver_id = auth.uid() 
      OR m.group_chat_id IN (
        SELECT chat_id FROM public.group_chat_participants WHERE user_id = auth.uid()
      )
    )
  )
);

DROP POLICY IF EXISTS "Users can add vault messages in their chats" ON public.vault_messages;
CREATE POLICY "Users can add vault messages in their chats" ON public.vault_messages FOR INSERT WITH CHECK (
  auth.uid() = added_by AND
  EXISTS (
    SELECT 1 FROM public.messages m 
    WHERE m.id = message_id 
    AND (
      m.sender_id = auth.uid() 
      OR m.receiver_id = auth.uid() 
      OR m.group_chat_id IN (
        SELECT chat_id FROM public.group_chat_participants WHERE user_id = auth.uid()
      )
    )
  )
);

DROP POLICY IF EXISTS "Users can delete vault messages in their chats" ON public.vault_messages;
CREATE POLICY "Users can delete vault messages in their chats" ON public.vault_messages FOR DELETE USING (
  EXISTS (
    SELECT 1 FROM public.messages m 
    WHERE m.id = vault_messages.message_id 
    AND (
      m.sender_id = auth.uid() 
      OR m.receiver_id = auth.uid() 
      OR m.group_chat_id IN (
        SELECT chat_id FROM public.group_chat_participants WHERE user_id = auth.uid()
      )
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_vault_message_id ON public.vault_messages(message_id);

-- ==========================================
-- REALTIME FOR VAULT
-- ==========================================
do $$
begin
  if not exists (
    select 1 from pg_publication_tables 
    where pubname = 'supabase_realtime' 
    and schemaname = 'public' 
    and tablename = 'vault_messages'
  ) then
    alter publication supabase_realtime add table vault_messages;
  end if;
end $$;


-- ==========================================
-- FEED INBOX SYSTEM
-- ==========================================

CREATE TABLE IF NOT EXISTS public.feed_activity (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  activity_type TEXT CHECK (activity_type IN ('post', 'like', 'comment', 'connection_request', 'profile_picture')) NOT NULL,
  initiator_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE NOT NULL,
  post_id UUID REFERENCES public.posts(id) ON DELETE CASCADE,
  comment_id UUID REFERENCES public.comments(id) ON DELETE CASCADE,
  connection_request_id UUID REFERENCES public.connection_requests(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT NOW() NOT NULL,
  tagged_user_ids UUID[] DEFAULT ARRAY[]::UUID[]
);

-- Safely allow 'profile_picture' in feed_activity constraint if table already exists
DO $$ 
BEGIN 
  ALTER TABLE public.feed_activity DROP CONSTRAINT IF EXISTS feed_activity_activity_type_check;
  ALTER TABLE public.feed_activity ADD CONSTRAINT feed_activity_activity_type_check 
    CHECK (activity_type IN ('post', 'like', 'comment', 'connection_request', 'profile_picture'));
EXCEPTION
  WHEN OTHERS THEN NULL;
END $$;

-- Safely add tagged_user_ids to feed_activity in case table already exists
ALTER TABLE public.feed_activity ADD COLUMN IF NOT EXISTS tagged_user_ids UUID[] DEFAULT ARRAY[]::UUID[];

CREATE TABLE IF NOT EXISTS public.seen_activities (
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE NOT NULL,
  activity_id UUID REFERENCES public.feed_activity(id) ON DELETE CASCADE NOT NULL,
  CONSTRAINT seen_activities_pkey PRIMARY KEY (user_id, activity_id)
);

-- Ensure profiles is enhanced
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS base_timestamp TIMESTAMPTZ DEFAULT NOW();

ALTER TABLE public.connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feed_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seen_activities ENABLE ROW LEVEL SECURITY;

-- Setup RLS Policies for Feed Inbox
DROP POLICY IF EXISTS "Connections viewable by everyone" ON public.connections;
CREATE POLICY "Connections viewable by everyone" ON public.connections FOR SELECT USING (true);

DROP POLICY IF EXISTS "Users can insert own connections" ON public.connections;
DROP POLICY IF EXISTS "Users can insert connections" ON public.connections;
CREATE POLICY "Users can insert connections" ON public.connections FOR INSERT WITH CHECK (auth.uid() = user_id OR auth.uid() = connection_id);

DROP POLICY IF EXISTS "Users can update own connections" ON public.connections;
CREATE POLICY "Users can update own connections" ON public.connections FOR UPDATE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own connections" ON public.connections;
CREATE POLICY "Users can delete own connections" ON public.connections FOR DELETE USING (auth.uid() = user_id OR auth.uid() = connection_id);

DROP POLICY IF EXISTS "Feed activities are viewable by authenticated users" ON public.feed_activity;
DROP POLICY IF EXISTS "Feed activities are viewable by authorized users" ON public.feed_activity;
CREATE POLICY "Feed activities are viewable by authorized users" ON public.feed_activity FOR SELECT TO authenticated USING (
  initiator_id = auth.uid() OR
  post_id IS NULL OR
  EXISTS (
    SELECT 1 FROM public.posts p 
    WHERE p.id = feed_activity.post_id
  )
);

DROP POLICY IF EXISTS "Anyone can insert feed activities" ON public.feed_activity;
CREATE POLICY "Anyone can insert feed activities" ON public.feed_activity FOR INSERT WITH CHECK (true);

DROP POLICY IF EXISTS "Anyone can delete feed activities" ON public.feed_activity;
CREATE POLICY "Anyone can delete feed activities" ON public.feed_activity FOR DELETE USING (true);

DROP POLICY IF EXISTS "Users can view own seen_activities" ON public.seen_activities;
CREATE POLICY "Users can view own seen_activities" ON public.seen_activities FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own seen_activities" ON public.seen_activities;
CREATE POLICY "Users can insert own seen_activities" ON public.seen_activities FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own seen_activities" ON public.seen_activities;
CREATE POLICY "Users can delete own seen_activities" ON public.seen_activities FOR DELETE USING (auth.uid() = user_id);

-- Ensure pg_net extension is enabled for asynchronous HTTP calls to Cloudflare Worker
CREATE EXTENSION IF NOT EXISTS pg_net;

-- Ensure connections default is_activity_muted to false and update existing NULL values
ALTER TABLE public.connections ALTER COLUMN is_activity_muted SET DEFAULT false;
UPDATE public.connections SET is_activity_muted = false WHERE is_activity_muted IS NULL;

-- Trigger to automatically create bidirectional connection rows when connection_request is accepted
CREATE OR REPLACE FUNCTION public.handle_connection_accepted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF NEW.status = 'accepted' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'accepted') THEN
    INSERT INTO public.connections (user_id, connection_id, created_at)
    VALUES 
      (NEW.requester_id, NEW.receiver_id, NOW()),
      (NEW.receiver_id, NEW.requester_id, NOW())
    ON CONFLICT (user_id, connection_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_on_connection_accepted ON public.connection_requests;
CREATE TRIGGER trigger_on_connection_accepted
AFTER INSERT OR UPDATE OF status ON public.connection_requests
FOR EACH ROW
EXECUTE FUNCTION public.handle_connection_accepted();

-- Hook Postgres trigger to Cloudflare Feed Worker
CREATE OR REPLACE FUNCTION public.notify_feed_worker()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  cf_worker_url TEXT := 'https://socium-feed-notifications.brare-black.workers.dev/';
  webhook_secret TEXT;
  payload JSONB;
  target_user_id UUID;
  initiator_name TEXT;
  v_visibility_mode TEXT := 'all_connections';
  v_audience UUID[] := NULL;
BEGIN
  -- Retrieve secret from Supabase Vault
  SELECT decrypted_secret INTO webhook_secret
  FROM vault.decrypted_secrets
  WHERE name = 'WEBHOOK_SECRET_TOKEN'
  LIMIT 1;

  IF NEW.activity_type = 'connection_request' THEN
    SELECT receiver_id INTO target_user_id FROM public.connection_requests WHERE id = NEW.connection_request_id;
  ELSIF NEW.activity_type = 'like' THEN
    SELECT user_id INTO target_user_id FROM public.posts WHERE id = NEW.post_id;
  ELSIF NEW.activity_type = 'comment' THEN
    SELECT user_id INTO target_user_id FROM public.posts WHERE id = NEW.post_id;
  END IF;

  -- Fetch post visibility rules if linked to a post
  IF NEW.post_id IS NOT NULL THEN
    SELECT COALESCE(visibility_mode, 'all_connections'), audience 
    INTO v_visibility_mode, v_audience
    FROM public.posts WHERE id = NEW.post_id;
  END IF;

  -- Don't send if it's the user's own action (e.g. liking own post)
  IF target_user_id IS NOT NULL AND target_user_id = NEW.initiator_id THEN
    RETURN NEW;
  END IF;

  -- Fetch initiator name
  SELECT COALESCE(full_name, username, 'Someone') INTO initiator_name 
  FROM public.profiles 
  WHERE id = NEW.initiator_id;

  payload := jsonb_build_object(
    'id', NEW.id,
    'activity_type', NEW.activity_type,
    'initiator_id', NEW.initiator_id,
    'initiator_name', initiator_name,
    'post_id', NEW.post_id,
    'comment_id', NEW.comment_id,
    'connection_request_id', NEW.connection_request_id,
    'created_at', NEW.created_at,
    'target_user_id', target_user_id,
    'tagged_user_ids', NEW.tagged_user_ids,
    'visibility_mode', v_visibility_mode,
    'audience', v_audience
  );

  PERFORM net.http_post(
      url := cf_worker_url,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || webhook_secret
      ),
      body := payload
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_notify_feed_worker ON public.feed_activity;
CREATE TRIGGER trigger_notify_feed_worker
AFTER INSERT ON public.feed_activity
FOR EACH ROW
EXECUTE FUNCTION public.notify_feed_worker();

-- ==========================================
-- PROFILE PICTURE UPDATE TRIGGER
-- Creates a post and notifies connections via feed_activity
-- ==========================================

CREATE OR REPLACE FUNCTION public.handle_profile_picture_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  new_post_id UUID;
BEGIN
  -- Trigger when avatar_hd_url is newly updated to a non-null value (Cloudinary high-res image)
  IF NEW.avatar_hd_url IS NOT NULL 
     AND (OLD.avatar_hd_url IS DISTINCT FROM NEW.avatar_hd_url) THEN

    -- Create post marking it as a profile picture update
    INSERT INTO public.posts (
      user_id,
      image_url,
      caption,
      is_profile_picture_update,
      created_at,
      updated_at
    ) VALUES (
      NEW.id,
      NEW.avatar_hd_url,
      NULL,
      true,
      NOW(),
      NOW()
    ) RETURNING id INTO new_post_id;

    -- Insert into feed_activity so connection inboxes receive the activity
    -- trigger_notify_feed_worker will fire and send push notifications to connections
    INSERT INTO public.feed_activity (
      activity_type,
      initiator_id,
      post_id,
      created_at
    ) VALUES (
      'profile_picture',
      NEW.id,
      new_post_id,
      NOW()
    );
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trigger_on_avatar_hd_updated ON public.profiles;
CREATE TRIGGER trigger_on_avatar_hd_updated
AFTER UPDATE OF avatar_hd_url ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.handle_profile_picture_update();

-- ==============================================================================
-- Feed Performance Indexes
-- Optimized for instantaneous paginated cursor-based feed queries & relational joins
-- ==============================================================================
CREATE INDEX IF NOT EXISTS idx_posts_user_id_created_at_desc ON public.posts (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_created_at_desc ON public.posts (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_likes_post_id ON public.likes (post_id);
CREATE INDEX IF NOT EXISTS idx_comments_post_id ON public.comments (post_id);
CREATE INDEX IF NOT EXISTS idx_connections_user_id ON public.connections (user_id);
CREATE INDEX IF NOT EXISTS idx_feed_activity_created_at_desc ON public.feed_activity (created_at DESC);

-- ==============================================================================
-- Feed Inbox Performance Indexes
-- Optimized for instantaneous paginated queries across post likes, comments, tagged mentions & updates
-- ==============================================================================
CREATE INDEX IF NOT EXISTS idx_feed_activity_post_id_created_at ON public.feed_activity (post_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feed_activity_initiator_id_created_at ON public.feed_activity (initiator_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feed_activity_conn_req_created_at ON public.feed_activity (connection_request_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feed_activity_tagged_users ON public.feed_activity USING GIN (tagged_user_ids);
CREATE INDEX IF NOT EXISTS idx_seen_activities_user_id ON public.seen_activities (user_id);
CREATE INDEX IF NOT EXISTS idx_connection_requests_receiver_id ON public.connection_requests (receiver_id);

-- ==============================================================================
-- Chat System Performance Indexes
-- Optimized for instantaneous retrieval of 1-on-1 chats, group chats, unread counts & latest messages
-- ==============================================================================
CREATE INDEX IF NOT EXISTS idx_messages_direct_conversation ON public.messages (sender_id, receiver_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_receiver_created_at ON public.messages (receiver_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_unread_dms ON public.messages (receiver_id, sender_id) WHERE read_at IS NULL AND group_chat_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_group_chat_created_at ON public.messages (group_chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_group_chat_unread ON public.messages (group_chat_id, created_at DESC, sender_id);
CREATE INDEX IF NOT EXISTS idx_group_chat_participants_user_id ON public.group_chat_participants (user_id);
CREATE INDEX IF NOT EXISTS idx_group_chat_participants_chat_id ON public.group_chat_participants (chat_id);
CREATE INDEX IF NOT EXISTS idx_group_chat_participants_user_chat ON public.group_chat_participants (user_id, chat_id);
CREATE INDEX IF NOT EXISTS idx_connections_user_id ON public.connections (user_id);
CREATE INDEX IF NOT EXISTS idx_connections_connection_id ON public.connections (connection_id);
CREATE INDEX IF NOT EXISTS idx_connections_user_conn ON public.connections (user_id, connection_id);

-- ==============================================================================
-- Single High-Performance RPC: get_user_chats
-- Replaces 50+ individual HTTP network requests with ONE atomic PostgreSQL query
-- Utilizes LEFT JOIN LATERAL for sub-millisecond latest message and unread count lookups
-- Supports pagination (default: 12 initial, 5 per scroll)
-- ==============================================================================
CREATE OR REPLACE FUNCTION public.get_user_chats(
    p_user_id UUID,
    p_limit INT DEFAULT 12,
    p_offset INT DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_admin_id UUID := '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2'::UUID;
    v_result JSONB;
BEGIN
    WITH all_user_chats AS (
        -- 1. Direct 1-on-1 Chats (Connections + Admin)
        SELECT 
            p.id AS chat_id,
            false AS is_group,
            COALESCE(p.full_name, p.username, 'Unknown') AS name,
            p.avatar_url AS avatar_url,
            latest_msg.msg AS last_message,
            COALESCE(unread.cnt, 0) AS unread_count,
            to_jsonb(p.*) AS profile_data,
            NULL::jsonb AS group_data,
            NULL::jsonb AS participants_data,
            COALESCE((latest_msg.msg->>'created_at')::timestamptz, '1970-01-01 00:00:00+00'::timestamptz) AS sort_time
        FROM (
            SELECT connection_id AS peer_id FROM public.connections WHERE user_id = p_user_id
            UNION
            SELECT requester_id AS peer_id FROM public.connection_requests WHERE receiver_id = p_user_id AND status = 'accepted'
            UNION
            SELECT receiver_id AS peer_id FROM public.connection_requests WHERE requester_id = p_user_id AND status = 'accepted'
            UNION
            SELECT v_admin_id WHERE p_user_id <> v_admin_id
        ) peers
        JOIN public.profiles p ON p.id = peers.peer_id
        -- LATERAL join for latest direct message
        LEFT JOIN LATERAL (
            SELECT to_jsonb(m.*) AS msg
            FROM public.messages m
            WHERE m.group_chat_id IS NULL
              AND ((m.sender_id = p_user_id AND m.receiver_id = p.id)
                OR (m.sender_id = p.id AND m.receiver_id = p_user_id))
            ORDER BY m.created_at DESC
            LIMIT 1
        ) latest_msg ON true
        -- LATERAL join for unread direct messages count
        LEFT JOIN LATERAL (
            SELECT COUNT(*)::INT AS cnt
            FROM public.messages m
            WHERE m.group_chat_id IS NULL
              AND m.sender_id = p.id
              AND m.receiver_id = p_user_id
              AND m.read_at IS NULL
        ) unread ON true
        WHERE p.id <> p_user_id

        UNION ALL

        -- 2. Group Chats
        SELECT 
            gc.id AS chat_id,
            true AS is_group,
            COALESCE(gc.name, 'Group Chat') AS name,
            gc.avatar_url AS avatar_url,
            latest_group_msg.msg AS last_message,
            COALESCE(group_unread.cnt, 0) AS unread_count,
            NULL::jsonb AS profile_data,
            to_jsonb(gc.*) AS group_data,
            group_members.members AS participants_data,
            COALESCE((latest_group_msg.msg->>'created_at')::timestamptz, '1970-01-01 00:00:00+00'::timestamptz) AS sort_time
        FROM public.group_chat_participants gcp
        JOIN public.group_chats gc ON gc.id = gcp.chat_id
        -- LATERAL join for latest group message
        LEFT JOIN LATERAL (
            SELECT to_jsonb(m.*) AS msg
            FROM public.messages m
            WHERE m.group_chat_id = gc.id
            ORDER BY m.created_at DESC
            LIMIT 1
        ) latest_group_msg ON true
        -- LATERAL join for unread group messages count
        LEFT JOIN LATERAL (
            SELECT COUNT(*)::INT AS cnt
            FROM public.messages m
            WHERE m.group_chat_id = gc.id
              AND m.sender_id <> p_user_id
              AND (gcp.last_read_at IS NULL OR m.created_at > gcp.last_read_at)
        ) group_unread ON true
        -- LATERAL join for group participant profiles
        LEFT JOIN LATERAL (
            SELECT jsonb_agg(to_jsonb(mp.*)) AS members
            FROM public.group_chat_participants p_sub
            JOIN public.profiles mp ON mp.id = p_sub.user_id
            WHERE p_sub.chat_id = gc.id
        ) group_members ON true
        WHERE gcp.user_id = p_user_id
    )
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', chat_id,
            'isGroup', is_group,
            'name', name,
            'avatar_url', avatar_url,
            'lastMessage', last_message,
            'unreadCount', unread_count,
            'profile', profile_data,
            'groupChat', group_data,
            'participants', participants_data
        )
    ), '[]'::jsonb)
    INTO v_result
    FROM (
        SELECT *
        FROM all_user_chats
        ORDER BY sort_time DESC
        LIMIT p_limit
        OFFSET p_offset
    ) paginated_chats;

    RETURN v_result;
END;
$$;

-- Trigger to automatically create profile on signup with exact auth creation timestamp
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  INSERT INTO public.profiles (id, username, full_name, avatar_url, email, created_at, updated_at)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'username', split_part(NEW.email, '@', 1)),
    COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email, '@', 1)),
    NEW.raw_user_meta_data->>'avatar_url',
    NEW.email,
    NEW.created_at,
    NEW.created_at
  )
  ON CONFLICT (id) DO UPDATE SET
    created_at = COALESCE(profiles.created_at, EXCLUDED.created_at);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ==============================================================================
-- Single High-Performance RPC: get_profile_bundle
-- Consolidates profile, posts, connection status, relationship, and top 10 connections
-- into ONE atomic PostgreSQL request (mirrors get_user_chats).
-- ==============================================================================
CREATE INDEX IF NOT EXISTS idx_posts_user_id_created_at_desc ON public.posts (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_connections_user_id_created_at_desc ON public.connections (user_id, created_at DESC);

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

-- ==============================================================================
-- ARTIFACTS FEATURE (PostGIS + UUID[] Visibility + RLS + DB-Side Clustering)
-- ==============================================================================
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA extensions;

CREATE INDEX IF NOT EXISTS idx_connections_connection_id_user_id
  ON public.connections (connection_id, user_id);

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
  audience UUID[],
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

ALTER TABLE public.artifacts ENABLE ROW LEVEL SECURITY;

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
    'visibility_mode', v_artifact.visibility_mode,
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










