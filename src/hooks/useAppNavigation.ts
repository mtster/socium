import React, { useState, useEffect, useRef, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { Profile, Post } from '../types';
import { useStore } from '../store/useStore';
import { isPostVisibleToUser } from '../lib/visibility';
import { ensureServiceWorkerRegistration } from '../lib/firebase';
import { primeProfileConnectionsCache, PreloadedConnectionsInput } from '../components/profile/useConnections';

let profileBundleRpcUnavailable = false;

const cleanRouteId = (val: any): string => {
  if (val === null || val === undefined) return '';
  const str = String(val).trim();
  if (!str || str === 'null' || str === 'undefined' || str === 'false') return '';
  return str;
};

interface ParsedLocationRoute {
  tab: 'feed' | 'artifacts' | 'create' | 'chat' | 'profile';
  chatId: string;
  chatKindHint: 'group' | 'dm' | 'auto';
  profileUserId: string;
  feedInbox: boolean;
  callId: string;
  autoAnswer: boolean;
  activityId: string;
  hasNotificationQuery: boolean;
}

function parseLocationRoute(): ParsedLocationRoute {
  if (typeof window === 'undefined') {
    return {
      tab: 'feed',
      chatId: '',
      chatKindHint: 'auto',
      profileUserId: '',
      feedInbox: false,
      callId: '',
      autoAnswer: false,
      activityId: '',
      hasNotificationQuery: false,
    };
  }

  const url = new URL(window.location.href);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const sp = url.searchParams;

  const callId = cleanRouteId(sp.get('incoming_call'));
  const autoAnswer = sp.get('auto_answer') === '1';
  const activityId = cleanRouteId(sp.get('activity_id'));

  let groupChatId = cleanRouteId(
    sp.get('groupChatId') || sp.get('group_chat_id') || sp.get('groupId') || sp.get('group_id')
  );
  let genericChatId = cleanRouteId(sp.get('chatId') || sp.get('chat_id'));
  let senderId = cleanRouteId(
    sp.get('chat_with') || sp.get('chatWith') || sp.get('senderId') || sp.get('sender_id')
  );
  const queryTab = cleanRouteId(sp.get('tab'));

  const hasNotificationQuery = Boolean(
    callId || activityId || groupChatId || genericChatId || senderId || queryTab
  );

  // Path-based route parsing (/chat/:id, /chat, /artifacts, /profile, /user/:id, /create, /feed/inbox)
  let pathTab: 'feed' | 'artifacts' | 'create' | 'chat' | 'profile' = 'feed';
  let pathChatId = '';
  let pathChatKind: 'group' | 'dm' | 'auto' = 'auto';
  let profileUserId = '';
  let feedInbox = false;

  const chatMatch = path.match(/^\/chat\/([^/]+)$/);
  const userMatch = path.match(/^\/user\/([^/]+)$/);

  if (chatMatch && chatMatch[1]) {
    pathTab = 'chat';
    pathChatId = cleanRouteId(decodeURIComponent(chatMatch[1]));
    const typeHint = cleanRouteId(sp.get('type'));
    if (typeHint === 'group') pathChatKind = 'group';
    else if (typeHint === 'dm') pathChatKind = 'dm';
  } else if (path === '/chat') {
    pathTab = 'chat';
  } else if (path === '/artifacts') {
    pathTab = 'artifacts';
  } else if (path === '/profile') {
    pathTab = 'profile';
  } else if (path === '/create') {
    pathTab = 'create';
  } else if (path === '/feed/inbox') {
    pathTab = 'feed';
    feedInbox = true;
  } else if (userMatch && userMatch[1]) {
    profileUserId = cleanRouteId(decodeURIComponent(userMatch[1]));
  }

  let resolvedTab = pathTab;
  if (queryTab === 'profile' || queryTab === 'chat' || queryTab === 'feed' || queryTab === 'artifacts' || queryTab === 'create') {
    resolvedTab = queryTab;
  }

  let chatId = '';
  let chatKindHint: 'group' | 'dm' | 'auto' = 'auto';

  if (groupChatId) {
    chatId = groupChatId;
    chatKindHint = 'group';
    resolvedTab = 'chat';
  } else if (genericChatId) {
    chatId = genericChatId;
    chatKindHint = 'auto';
    resolvedTab = 'chat';
  } else if (senderId) {
    chatId = senderId;
    chatKindHint = 'dm';
    resolvedTab = 'chat';
  } else if (pathChatId) {
    chatId = pathChatId;
    chatKindHint = pathChatKind;
    resolvedTab = 'chat';
  }

  if (activityId) {
    resolvedTab = 'feed';
    feedInbox = true;
  }

  return {
    tab: resolvedTab,
    chatId,
    chatKindHint,
    profileUserId,
    feedInbox,
    callId,
    autoAnswer,
    activityId,
    hasNotificationQuery,
  };
}

function getPathForTab(tab: string): string {
  switch (tab) {
    case 'artifacts':
      return '/artifacts';
    case 'chat':
      return '/chat';
    case 'profile':
      return '/profile';
    case 'create':
      return '/create';
    case 'feed':
    default:
      return '/';
  }
}

export function useAppNavigation(session: any, fetchProfileData: (uid: string) => void, registerPush: (uid: string) => void) {
  const {
    floatingAvatar, setFloatingAvatar,
  } = useStore();

  const initialRouteRef = useRef<ParsedLocationRoute | null>(null);
  if (initialRouteRef.current === null) {
    initialRouteRef.current = parseLocationRoute();
  }
  const initialTab = initialRouteRef.current.tab;

  const [activeTab, setActiveTabState] = useState<string>(initialTab);
  const previousTabRef = useRef<string>(initialTab);
  const activeTabRef = useRef<string>(initialTab);
  const zCounterRef = useRef(1);
  const [tabZIndices, setTabZIndices] = useState<Record<string, number>>({
    feed: initialTab === 'feed' ? 1 : 0,
    artifacts: initialTab === 'artifacts' ? 1 : 0,
    chat: initialTab === 'chat' ? 1 : 0,
    profile: initialTab === 'profile' ? 1 : 0,
  });
  const mainRef = useRef<HTMLElement>(null);

  if (typeof window !== 'undefined' && !(window as any).currentActiveTab) {
    (window as any).currentActiveTab = initialTab;
  }

  const updateBrowserUrl = useCallback((targetPath: string, mode: 'push' | 'replace' = 'replace') => {
    if (typeof window === 'undefined') return;
    try {
      const currentFull = window.location.pathname + window.location.search;
      if (currentFull === targetPath) return;
      if (mode === 'push') {
        window.history.pushState({ sociumPath: targetPath }, '', targetPath);
      } else {
        window.history.replaceState({ sociumPath: targetPath }, '', targetPath);
      }
    } catch (_) {}
  }, []);

  const setActiveTab = useCallback((tab: string, opts?: { syncUrl?: boolean; urlMode?: 'push' | 'replace' }) => {
    const syncUrl = opts?.syncUrl !== false;
    if (syncUrl && !initialActiveChatRef.current) {
      updateBrowserUrl(getPathForTab(tab), opts?.urlMode || 'replace');
    }
    if (tab === activeTabRef.current) return;
    (window as any).currentActiveTab = tab;
    previousTabRef.current = activeTabRef.current;
    activeTabRef.current = tab;
    if (tab === 'feed' || tab === 'artifacts' || tab === 'chat' || tab === 'profile') {
      const nextZ = ++zCounterRef.current;
      setTabZIndices(prev => ({ ...prev, [tab]: nextZ }));
    }
    setActiveTabState(tab);
  }, [updateBrowserUrl]);

  const [viewingProfileId, setViewingProfileId] = useState<string | null>(null);
  const viewingProfileIdRef = useRef<string | null>(null);

  useEffect(() => {
    viewingProfileIdRef.current = viewingProfileId;
  }, [viewingProfileId]);

  const [viewingProfileData, setViewingProfileData] = useState<{
    profile: Profile;
    posts: Post[];
    hasMorePosts: boolean;
    cursorCreatedAt: string | null;
    isConnection: boolean;
    isLoadingMore?: boolean;
    preloadedConnections?: PreloadedConnectionsInput;
  } | null>(null);
  const isFetchingMoreOtherRef = useRef(false);
  const [initialActiveChat, setInitialActiveChatState] = useState<any | null>(null);
  const initialActiveChatRef = useRef<any | null>(null);

  const setInitialActiveChat = useCallback((chat: any | null) => {
    initialActiveChatRef.current = chat;
    setInitialActiveChatState(chat);
  }, []);

  const syncChatUrl = useCallback((chat: { id: string; isGroup?: boolean } | null, mode: 'push' | 'replace' = 'push') => {
    if (chat?.id) {
      const chatUrl = `/chat/${encodeURIComponent(chat.id)}${chat.isGroup ? '?type=group' : ''}`;
      const alreadyInChatPath = typeof window !== 'undefined' && window.location.pathname.startsWith('/chat/');
      updateBrowserUrl(chatUrl, alreadyInChatPath ? 'replace' : mode);
    } else if (activeTabRef.current === 'chat') {
      updateBrowserUrl('/chat', 'replace');
    }
  }, [updateBrowserUrl]);

  const [isChatRoomOpen, setIsChatRoomOpen] = useState(false);
  const [isImageViewerOpen, setIsImageViewerOpen] = useState(false);
  const [showNotifPromoPopup, setShowNotifPromoPopup] = useState(false);
  const [hasSeenPromo, setHasSeenPromo] = useState(() => localStorage.getItem('first_time_chat_notif') !== null);
  const [isHeaderHidden, setIsHeaderHidden] = useState(false);
  const [isFeedInboxOpen, setIsFeedInboxOpenState] = useState(false);

  const setIsFeedInboxOpen = useCallback((open: boolean) => {
    setIsFeedInboxOpenState(open);
    if (open && activeTabRef.current === 'feed') {
      updateBrowserUrl('/feed/inbox', 'push');
    } else if (!open && typeof window !== 'undefined' && window.location.pathname === '/feed/inbox') {
      updateBrowserUrl('/', 'replace');
    }
  }, [updateBrowserUrl]);

  const PROFILE_POSTS_PAGE_SIZE = 5;

  const fetchFilteredProfilePostsPage = async (
    userId: string,
    currentUserId: string | undefined,
    isConnection: boolean,
    initialCursor: string | null = null
  ): Promise<{ posts: Post[]; hasMorePosts: boolean; cursorCreatedAt: string | null }> => {
    const ADMIN_ID = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2';
    const collected: Post[] = [];
    let cursor = initialCursor;
    let hasMorePosts = false;
    let guard = 0;

    while (guard < 4) {
      guard++;
      let query = supabase
        .from('posts')
        .select('*, profiles(*), likes(user_id), comments(id)')
        .eq('user_id', userId);

      if (currentUserId !== ADMIN_ID) {
        query = query.lte('created_at', new Date().toISOString());
      }
      if (cursor) {
        query = query.lt('created_at', cursor);
      }

      const { data: postsData } = await query
        .order('created_at', { ascending: false })
        .limit(PROFILE_POSTS_PAGE_SIZE);

      const rows = postsData || [];
      cursor = rows.length > 0 ? rows[rows.length - 1].created_at : cursor;
      hasMorePosts = rows.length === PROFILE_POSTS_PAGE_SIZE;

      let mapped = rows.map((p: any) => ({
        ...p,
        likes_count: p.likes?.length || 0,
        has_liked: p.likes?.some((l: any) => l.user_id === currentUserId),
        comments_count: p.comments?.length || 0
      }));

      if (currentUserId && currentUserId !== userId && currentUserId !== ADMIN_ID && userId !== '00000000-0000-0000-0000-000000000001') {
        mapped = mapped.filter((post: any) => isPostVisibleToUser(post, currentUserId, isConnection));
      }

      collected.push(...mapped);
      if (collected.length > 0 || !hasMorePosts) {
        break;
      }
    }

    return { posts: collected, hasMorePosts, cursorCreatedAt: cursor };
  };

  const handleUserClick = async (
    userId: string,
    forcePopup = false,
    targetPostId?: string,
    targetPostCreatedAt?: string
  ) => {
    if (!session) return;
    if (userId === session.user.id && !forcePopup) {
      setViewingProfileId(null);
      setActiveTab('profile');
      mainRef.current?.querySelector('[data-tab="profile"]')?.scrollTo(0, 0);
      return;
    }

    setViewingProfileId(userId);
    setViewingProfileData(null);

    const ADMIN_ID = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2';
    const currentUserId = session?.user?.id;
    const needsConnCheck = !!(
      currentUserId &&
      currentUserId !== userId &&
      currentUserId !== ADMIN_ID &&
      userId !== '00000000-0000-0000-0000-000000000001'
    );

    let initialQuery = supabase
      .from('posts')
      .select('*, profiles(*), likes(user_id), comments(id)')
      .eq('user_id', userId);
    if (currentUserId !== ADMIN_ID) {
      initialQuery = initialQuery.lte('created_at', new Date().toISOString());
    }

    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    const pendingPostId =
      targetPostId || (typeof window !== 'undefined' ? sessionStorage.getItem('scroll_to_post_id') : null);
    let resolvedCreatedAt =
      targetPostCreatedAt ||
      (typeof window !== 'undefined' ? sessionStorage.getItem('scroll_to_post_created_at') : null);

    const isKnownOlderThanWeek = Boolean(
      pendingPostId &&
      resolvedCreatedAt &&
      Date.now() - new Date(resolvedCreatedAt).getTime() > SEVEN_DAYS_MS
    );

    const fetchSingleTargetPost = () =>
      supabase
        .from('posts')
        .select('*, profiles(*), likes(user_id), comments(id)')
        .eq('id', pendingPostId!)
        .eq('user_id', userId)
        .maybeSingle();

    const INITIAL_CONNS_LIMIT = 10;
    const isHumorBotProfile = userId === '00000000-0000-0000-0000-000000000001';
    const isRelApplicable = Boolean(currentUserId && currentUserId !== userId && !isHumorBotProfile);

    let pData: Profile | null = null;
    let isConnection = false;
    let rawRows: any[] = [];
    let hasMorePosts = false;
    let cursorCreatedAt: string | null = null;
    let relData: any = null;
    let connList: any[] = [];
    let connTotal = 0;
    let connOffset = 0;
    let oldTargetRow: any = null;
    let usedSingleRpc = false;

    if (!profileBundleRpcUnavailable) {
      try {
        const rpcRes = await supabase.rpc('get_profile_bundle', {
          p_profile_id: userId,
          p_viewer_id: currentUserId || null,
          p_posts_limit: PROFILE_POSTS_PAGE_SIZE,
          p_conns_limit: INITIAL_CONNS_LIMIT,
          p_target_post_id: pendingPostId || null,
        });

        if (viewingProfileIdRef.current !== userId) return;

        if (!rpcRes.error && rpcRes.data && typeof rpcRes.data === 'object') {
          const bundle: any = rpcRes.data;
          usedSingleRpc = true;
          pData = bundle.profile || null;
          isConnection = Boolean(bundle.is_connection);
          rawRows = Array.isArray(bundle.posts) ? bundle.posts : [];
          cursorCreatedAt =
            bundle.cursor_created_at ||
            (rawRows.length > 0 ? rawRows[rawRows.length - 1].created_at : null);
          hasMorePosts = Boolean(bundle.has_more_posts);
          relData = bundle.relationship || null;
          connList = Array.isArray(bundle.connections) ? bundle.connections : [];
          connTotal =
            typeof bundle.connections_total_count === 'number'
              ? bundle.connections_total_count
              : connList.length;
          connOffset = connList.length;
          oldTargetRow = bundle.target_post || null;
        } else if (rpcRes.error) {
          const msg = rpcRes.error.message || '';
          if (
            rpcRes.error.code === 'PGRST202' ||
            rpcRes.error.code === '42883' ||
            /get_profile_bundle|does not exist|Could not find the function/i.test(msg)
          ) {
            profileBundleRpcUnavailable = true;
          }
          console.warn('[useAppNavigation] get_profile_bundle RPC fallback:', msg);
        }
      } catch (rpcErr) {
        console.warn('[useAppNavigation] get_profile_bundle exception, falling back:', rpcErr);
      }
    }

    if (!usedSingleRpc) {
      const [profileRes, postsRes, connRes, relRes, connsPreviewRes, oldTargetRes] = await Promise.all([
        supabase.from('profiles').select('*').eq('id', userId).single(),
        initialQuery.order('created_at', { ascending: false }).limit(PROFILE_POSTS_PAGE_SIZE),
        needsConnCheck
          ? supabase
              .from('connections')
              .select('connection_id')
              .eq('user_id', userId)
              .eq('connection_id', currentUserId)
              .maybeSingle()
          : Promise.resolve({ data: { connection_id: userId } }),
        isRelApplicable && userId !== ADMIN_ID
          ? supabase
              .from('connection_requests')
              .select('*')
              .or(`and(requester_id.eq.${currentUserId},receiver_id.eq.${userId}),and(requester_id.eq.${userId},receiver_id.eq.${currentUserId})`)
              .maybeSingle()
          : Promise.resolve({ data: null }),
        !isHumorBotProfile
          ? supabase
              .from('connections')
              .select('connection_id, profiles!connection_id(id, full_name, username, avatar_url)', { count: 'exact' })
              .eq('user_id', userId)
              .neq('connection_id', userId)
              .order('created_at', { ascending: false })
              .range(0, INITIAL_CONNS_LIMIT - 1)
          : Promise.resolve({ data: [], count: 0 }),
        isKnownOlderThanWeek ? fetchSingleTargetPost() : Promise.resolve({ data: null })
      ]);

      if (viewingProfileIdRef.current !== userId) return;

      if (profileRes.error || !profileRes.data) {
        console.error('Profile not found:', profileRes.error);
        setViewingProfileData({
          profile: { id: userId, username: 'Unknown User', full_name: 'Unknown User', avatar_url: null, bio: null, updated_at: new Date().toISOString() },
          posts: [],
          hasMorePosts: false,
          cursorCreatedAt: null,
          isConnection: false
        });
        return;
      }

      pData = profileRes.data;
      isConnection = !!connRes?.data;
      rawRows = postsRes.data || [];
      cursorCreatedAt = rawRows.length > 0 ? rawRows[rawRows.length - 1].created_at : null;
      hasMorePosts = rawRows.length === PROFILE_POSTS_PAGE_SIZE;
      relData = relRes?.data || null;

      const rawConns = connsPreviewRes?.data || [];
      connList = rawConns.map((c: any) => c.profiles).filter(Boolean);
      connTotal = typeof (connsPreviewRes as any)?.count === 'number'
        ? (connsPreviewRes as any).count
        : connList.length;
      connOffset = rawConns.length;
      oldTargetRow = oldTargetRes?.data || null;
    }

    if (!pData) {
      setViewingProfileData({
        profile: { id: userId, username: 'Unknown User', full_name: 'Unknown User', avatar_url: null, bio: null, updated_at: new Date().toISOString() },
        posts: [],
        hasMorePosts: false,
        cursorCreatedAt: null,
        isConnection: false
      });
      return;
    }

    const mapPostRow = (p: any) => ({
      ...p,
      likes_count: p.likes?.length || 0,
      has_liked: p.likes?.some((l: any) => l.user_id === currentUserId),
      comments_count: p.comments?.length || 0
    });

    let finalPosts = rawRows.map(mapPostRow);

    if (needsConnCheck) {
      finalPosts = finalPosts.filter((post: any) => isPostVisibleToUser(post, currentUserId, isConnection));
    }

    if (finalPosts.length === 0 && hasMorePosts && cursorCreatedAt) {
      const nextPage = await fetchFilteredProfilePostsPage(userId, currentUserId, isConnection, cursorCreatedAt);
      if (viewingProfileIdRef.current !== userId) return;
      finalPosts = nextPage.posts;
      hasMorePosts = nextPage.hasMorePosts;
      cursorCreatedAt = nextPage.cursorCreatedAt;
    }

    if (pendingPostId && !finalPosts.some((p: any) => p.id === pendingPostId) && hasMorePosts) {
      try {
        let singleTargetRow = oldTargetRow || null;

        if (!resolvedCreatedAt && !singleTargetRow) {
          const { data: targetMeta } = await fetchSingleTargetPost();
          if (targetMeta) {
            singleTargetRow = targetMeta;
            resolvedCreatedAt = targetMeta.created_at || null;
          }
        }

        const isOlderThanWeek = Boolean(
          resolvedCreatedAt && Date.now() - new Date(resolvedCreatedAt).getTime() > SEVEN_DAYS_MS
        );

        let placedInChronology = false;

        if (!isOlderThanWeek && resolvedCreatedAt && cursorCreatedAt) {
          let extraQuery = supabase
            .from('posts')
            .select('*, profiles(*), likes(user_id), comments(id)')
            .eq('user_id', userId)
            .lt('created_at', cursorCreatedAt)
            .gte('created_at', resolvedCreatedAt);
          if (currentUserId !== ADMIN_ID) {
            extraQuery = extraQuery.lte('created_at', new Date().toISOString());
          }
          const { data: extraRows } = await extraQuery
            .order('created_at', { ascending: false })
            .limit(30);

          if (extraRows && extraRows.length > 0 && extraRows.some((p: any) => p.id === pendingPostId)) {
            let mappedExtra = extraRows.map(mapPostRow);
            if (needsConnCheck) {
              mappedExtra = mappedExtra.filter((post: any) => isPostVisibleToUser(post, currentUserId, isConnection));
            }
            const existingIds = new Set(finalPosts.map((p: any) => p.id));
            const uniqueExtra = mappedExtra.filter((p: any) => !existingIds.has(p.id));
            finalPosts = [...finalPosts, ...uniqueExtra];
            cursorCreatedAt = extraRows[extraRows.length - 1].created_at;
            placedInChronology = true;
          }
        }

        if (!placedInChronology) {
          if (!singleTargetRow) {
            const { data: fetchedRow } = await fetchSingleTargetPost();
            singleTargetRow = fetchedRow;
          }
          if (singleTargetRow) {
            const mappedTarget = mapPostRow(singleTargetRow);
            if (!needsConnCheck || isPostVisibleToUser(mappedTarget, currentUserId, isConnection)) {
              if (!finalPosts.some((p: any) => p.id === mappedTarget.id)) {
                finalPosts = [mappedTarget, ...finalPosts];
              }
            }
          }
        }
      } catch (err) {
        console.warn('Error loading target shared post:', err);
      }
    }

    if (viewingProfileIdRef.current !== userId) return;

    // Resolve connectionStatus & initial 10 connections from the single request / parallel wave
    let resolvedConnStatus: string | null = null;
    let resolvedConnId: string | null = null;
    if (isRelApplicable) {
      const rel = relData;
      if (userId === ADMIN_ID) {
        resolvedConnStatus = 'accepted';
      } else if (!rel) {
        resolvedConnStatus = 'none';
      } else {
        resolvedConnId = rel.id;
        if (rel.status === 'accepted') {
          resolvedConnStatus = 'accepted';
        } else if (rel.status === 'pending') {
          resolvedConnStatus = rel.requester_id === currentUserId ? 'pending_sent' : 'pending_received';
        } else {
          resolvedConnStatus = 'none';
        }
      }
    }

    const connHasMore = connOffset === INITIAL_CONNS_LIMIT && connOffset < connTotal;

    const preloadedConnections: PreloadedConnectionsInput = {
      items: connList,
      totalCount: connTotal,
      hasMore: connHasMore,
      offset: connOffset,
      connectionStatus: resolvedConnStatus,
      connectionId: resolvedConnId,
    };

    primeProfileConnectionsCache(userId, currentUserId, preloadedConnections);

    setViewingProfileData({
      profile: pData,
      posts: finalPosts,
      hasMorePosts,
      cursorCreatedAt,
      isConnection,
      isLoadingMore: false,
      preloadedConnections,
    });
  };

  const loadMoreOtherProfilePosts = async () => {
    if (!viewingProfileData || !viewingProfileData.hasMorePosts || isFetchingMoreOtherRef.current) return;
    if (!viewingProfileData.cursorCreatedAt) return;

    const targetProfileId = viewingProfileData.profile.id;
    isFetchingMoreOtherRef.current = true;
    setViewingProfileData(prev => prev ? { ...prev, isLoadingMore: true } : prev);

    try {
      const nextPage = await fetchFilteredProfilePostsPage(
        targetProfileId,
        session?.user?.id,
        viewingProfileData.isConnection,
        viewingProfileData.cursorCreatedAt
      );

      setViewingProfileData(prev => {
        if (!prev || prev.profile.id !== targetProfileId) return prev;
        const existingIds = new Set(prev.posts.map(p => p.id));
        const uniqueNew = nextPage.posts.filter(p => !existingIds.has(p.id));
        return {
          ...prev,
          posts: [...prev.posts, ...uniqueNew],
          hasMorePosts: nextPage.hasMorePosts,
          cursorCreatedAt: nextPage.cursorCreatedAt,
          isLoadingMore: false
        };
      });
    } catch (e) {
      console.error('Error loading more profile posts:', e);
      setViewingProfileData(prev => prev ? { ...prev, isLoadingMore: false } : prev);
    } finally {
      isFetchingMoreOtherRef.current = false;
    }
  };

  // Custom events and listeners
  useEffect(() => {
    const handleOpenChat = (e: any) => {
      const targetProfile = e.detail?.profile;
      if (!targetProfile?.id) return;
      const targetChatId = targetProfile.id;
      const alreadyOpen = (window as any).currentChatUserId === targetChatId;
      const chatObj = {
        ...targetProfile,
        name: targetProfile.name || targetProfile.full_name || targetProfile.username || 'Chat',
      };
      setFloatingAvatar(null);
      setIsFeedInboxOpenState(false);
      setInitialActiveChat(chatObj);
      setViewingProfileId(null);
      setActiveTab('chat', { syncUrl: false });
      syncChatUrl(chatObj, 'push');
      if (alreadyOpen) {
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('refreshActiveChat', { detail: { chatId: targetChatId } }));
        }, 50);
      }
    };

    const handleOpenProfile = (e: any) => {
      const targetUserId = e.detail?.userId;
      const forcePopup = e.detail?.forcePopup || false;
      const postId = e.detail?.postId;
      const createdAt = e.detail?.createdAt;
      if (session?.user?.id && targetUserId === session.user.id && !forcePopup) {
        setInitialActiveChat(null);
      }
      handleUserClick(targetUserId, forcePopup, postId, createdAt);
    };

    const handleOpenOwnProfileAndScroll = (e: any) => {
      const postId = e.detail?.postId;
      const createdAt = e.detail?.createdAt;
      if (postId) {
        sessionStorage.setItem("scroll_to_post_id", postId);
        if (createdAt) {
          sessionStorage.setItem("scroll_to_post_created_at", createdAt);
        }
        if (session?.user?.id) {
          useStore.getState().ensureUserPostLoaded(session.user.id, postId, createdAt);
        }
      }
      setInitialActiveChat(null);
      setViewingProfileId(null);
      setActiveTab('profile');
    };

    const handleViewerState = (e: any) => {
      setIsImageViewerOpen(e.detail.isOpen);
    };

    const handleResetTab = (e: any) => {
      if (viewingProfileIdRef.current !== null) {
        setViewingProfileId(null);
        return;
      }

      const tabId = e.detail?.tabId;
      const scrollable =
        (tabId ? mainRef.current?.querySelector(`[data-tab="${tabId}"]`) : null) ||
        mainRef.current?.querySelector('.overflow-y-auto');

      if (tabId === 'chat') {
        if (initialActiveChatRef.current) {
          setInitialActiveChat(null);
          syncChatUrl(null);
        } else {
          scrollable?.scrollTo({ top: 0, behavior: 'smooth' });
        }
      } else {
        scrollable?.scrollTo({ top: 0, behavior: 'smooth' });
      }
    };

    const handleSetHeaderHidden = (e: any) => {
      setIsHeaderHidden(!!e.detail);
    };

    window.addEventListener('openChat', handleOpenChat);
    window.addEventListener('openProfile', handleOpenProfile);
    window.addEventListener('openOwnProfileAndScroll', handleOpenOwnProfileAndScroll);
    window.addEventListener('viewerState', handleViewerState);
    window.addEventListener('resetTab', handleResetTab);
    window.addEventListener('set-header-hidden', handleSetHeaderHidden);

    return () => {
      window.removeEventListener('openChat', handleOpenChat);
      window.removeEventListener('openProfile', handleOpenProfile);
      window.removeEventListener('openOwnProfileAndScroll', handleOpenOwnProfileAndScroll);
      window.removeEventListener('viewerState', handleViewerState);
      window.removeEventListener('resetTab', handleResetTab);
      window.removeEventListener('set-header-hidden', handleSetHeaderHidden);
    };
  }, [session, setActiveTab, setFloatingAvatar, setInitialActiveChat, syncChatUrl]);

  const sessionUserIdRef = useRef<string | undefined>(session?.user?.id);
  sessionUserIdRef.current = session?.user?.id;
  const pendingSwMessageRef = useRef<any>(null);
  const navQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastNavTargetRef = useRef<{ key: string; at: number; eventTs?: number } | null>(null);
  const resumePollTimersRef = useRef<number[]>([]);

  const clearResumePollTimers = () => {
    if (typeof window === 'undefined') return;
    resumePollTimersRef.current.forEach((id) => window.clearTimeout(id));
    resumePollTimersRef.current = [];
  };

  const enqueueNavigation = <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = navQueueRef.current.then(() => fn(), () => fn());
    navQueueRef.current = next.then(() => undefined, () => undefined);
    return next;
  };

  const buildGroupChatObj = (groupChat: any) => ({
    id: groupChat.id,
    name: groupChat.name || 'Group',
    username: groupChat.name || 'Group',
    full_name: groupChat.name || 'Group',
    avatar_url: groupChat.avatar_url || null,
    isGroup: true,
    groupChat,
  });

  const buildDmChatObj = (senderProfile: any) => ({
    ...senderProfile,
    name: senderProfile.full_name || senderProfile.username || 'Chat',
  });

  const readRouteFromIdb = (): Promise<any | null> => {
    return new Promise((resolve) => {
      try {
        if (typeof indexedDB === 'undefined') {
          resolve(null);
          return;
        }
        // Open without hardcoded version so v1/v2/future SW schema upgrades never throw VersionError
        const req = indexedDB.open('socium-notif-db');
        req.onsuccess = (ev: any) => {
          const db = ev.target.result;
          try {
            if (!db.objectStoreNames.contains('routes')) {
              try { db.close(); } catch (_) {}
              resolve(null);
              return;
            }
            const tx = db.transaction('routes', 'readonly');
            const getReq = tx.objectStore('routes').get('target-route');
            getReq.onsuccess = () => {
              const val = getReq.result || null;
              try { db.close(); } catch (_) {}
              resolve(val);
            };
            getReq.onerror = () => {
              try { db.close(); } catch (_) {}
              resolve(null);
            };
          } catch (_) {
            try { db.close(); } catch (__) {}
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
        setTimeout(() => resolve(null), 500);
      } catch (_) {
        resolve(null);
      }
    });
  };

  const clearRouteFromIdb = (): Promise<void> => {
    return new Promise((resolve) => {
      try {
        if (typeof indexedDB === 'undefined') {
          resolve();
          return;
        }
        // Open without hardcoded version so v1/v2/future SW schema upgrades never throw VersionError
        const req = indexedDB.open('socium-notif-db');
        req.onsuccess = (ev: any) => {
          const db = ev.target.result;
          try {
            if (!db.objectStoreNames.contains('routes')) {
              try { db.close(); } catch (_) {}
              resolve();
              return;
            }
            const tx = db.transaction('routes', 'readwrite');
            tx.objectStore('routes').delete('target-route');
            tx.oncomplete = () => {
              try { db.close(); } catch (_) {}
              resolve();
            };
            tx.onerror = () => {
              try { db.close(); } catch (_) {}
              resolve();
            };
          } catch (_) {
            try { db.close(); } catch (__) {}
            resolve();
          }
        };
        req.onerror = () => resolve();
        setTimeout(resolve, 400);
      } catch (_) {
        resolve();
      }
    });
  };

  const clearAllStoredNotificationRoutes = async () => {
    const tasks: Promise<any>[] = [clearRouteFromIdb()];
    if (typeof window !== 'undefined' && 'caches' in window) {
      tasks.push(
        caches.open('notification-route').then((c) => c.delete('/target-route')).catch(() => {})
      );
    }
    await Promise.all(tasks);
  };

  const applyResolvedChatNavigation = (resolvedChat: any, historyMode: 'push' | 'replace' = 'push') => {
    const alreadyOpen = (window as any).currentChatUserId === resolvedChat.id;

    setFloatingAvatar(null);
    setIsFeedInboxOpenState(false);
    setShowNotifPromoPopup(false);
    setViewingProfileId(null);
    setInitialActiveChat(resolvedChat);
    setActiveTab('chat', { syncUrl: false });
    syncChatUrl(resolvedChat, historyMode);

    if (alreadyOpen) {
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('refreshActiveChat', { detail: { chatId: resolvedChat.id } }));
      }, 50);
    }
  };

  const fetchChatRecordFromSupabase = async (
    targetId: string,
    kindHint: 'group' | 'dm' | 'auto'
  ): Promise<{ chat: any | null; retryable: boolean }> => {
    let retryable = false;
    try {
      if (kindHint === 'group') {
        const { data: groupChat, error: gcErr } = await supabase
          .from('group_chats')
          .select('*')
          .eq('id', targetId)
          .maybeSingle();
        if (gcErr) retryable = true;
        if (groupChat) return { chat: buildGroupChatObj(groupChat), retryable };

        const { data: senderProfile, error: profErr } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', targetId)
          .maybeSingle();
        if (profErr) retryable = true;
        if (senderProfile) return { chat: buildDmChatObj(senderProfile), retryable };
      } else if (kindHint === 'dm') {
        const { data: senderProfile, error: profErr } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', targetId)
          .maybeSingle();
        if (profErr) retryable = true;
        if (senderProfile) return { chat: buildDmChatObj(senderProfile), retryable };

        const { data: groupChat, error: gcErr } = await supabase
          .from('group_chats')
          .select('*')
          .eq('id', targetId)
          .maybeSingle();
        if (gcErr) retryable = true;
        if (groupChat) return { chat: buildGroupChatObj(groupChat), retryable };
      } else {
        const [gcRes, profRes] = await Promise.all([
          supabase.from('group_chats').select('*').eq('id', targetId).maybeSingle(),
          supabase.from('profiles').select('*').eq('id', targetId).maybeSingle(),
        ]);
        if (gcRes.error || profRes.error) retryable = true;
        if (gcRes.data) return { chat: buildGroupChatObj(gcRes.data), retryable };
        if (profRes.data) return { chat: buildDmChatObj(profRes.data), retryable };
      }

      // On iOS resume, an expired Supabase JWT can return { data: null, error: null } under RLS
      // before autoRefreshToken completes — treat null as retryable if offline or session refreshed.
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        retryable = true;
      }
    } catch (err) {
      retryable = true;
      console.warn('Error resolving notification chat target:', err);
    }
    return { chat: null, retryable };
  };

  const openExactChatById = async (
    rawId: string,
    kindHint: 'group' | 'dm' | 'auto' = 'auto',
    opts?: { titleHint?: string; eventTimestamp?: number; historyMode?: 'push' | 'replace' }
  ): Promise<{ opened: boolean; transientError?: boolean }> => {
    const targetId = cleanRouteId(rawId);
    if (!targetId) return { opened: false };

    const now = Date.now();
    const isSameRecentTarget =
      lastNavTargetRef.current &&
      lastNavTargetRef.current.key === targetId &&
      now - lastNavTargetRef.current.at < 1500 &&
      (!opts?.eventTimestamp || lastNavTargetRef.current.eventTs === opts.eventTimestamp);

    if (isSameRecentTarget && initialActiveChatRef.current?.id === targetId && activeTabRef.current === 'chat') {
      return { opened: true };
    }

    let resolvedChat: any = null;

    // 1. Fast-path: check Zustand cached chats first so iOS wakeups open with 0ms delay
    const cachedChat = useStore.getState().chats.find((c) => c.id === targetId);
    if (cachedChat) {
      if (cachedChat.isGroup) {
        resolvedChat = {
          ...cachedChat,
          id: cachedChat.id,
          name: cachedChat.name || cachedChat.groupChat?.name || 'Group',
          username: cachedChat.name || cachedChat.groupChat?.name || 'Group',
          full_name: cachedChat.name || cachedChat.groupChat?.name || 'Group',
          avatar_url: cachedChat.avatar_url || cachedChat.groupChat?.avatar_url || null,
          isGroup: true,
        };
      } else if (cachedChat.profile) {
        resolvedChat = buildDmChatObj(cachedChat.profile);
      } else {
        resolvedChat = {
          ...cachedChat,
          isGroup: Boolean(cachedChat.isGroup),
          name: cachedChat.name || 'Chat',
        };
      }
    }

    if (resolvedChat) {
      lastNavTargetRef.current = { key: targetId, at: Date.now(), eventTs: opts?.eventTimestamp };
      applyResolvedChatNavigation(resolvedChat, opts?.historyMode || 'push');
      return { opened: true };
    }

    // 2. Optimistic zero-delay open when chat type ('dm' or 'group') is known from notification/URL:
    // prevents iOS wake-up socket delays from ever blocking navigation into the exact chatroom!
    if (kindHint === 'dm' || kindHint === 'group') {
      const optimisticChat = {
        id: targetId,
        name: cleanRouteId(opts?.titleHint) || (kindHint === 'group' ? 'Group' : 'Chat'),
        username: cleanRouteId(opts?.titleHint) || (kindHint === 'group' ? 'Group' : 'Chat'),
        full_name: cleanRouteId(opts?.titleHint) || (kindHint === 'group' ? 'Group' : 'Chat'),
        avatar_url: null,
        isGroup: kindHint === 'group',
      };
      lastNavTargetRef.current = { key: targetId, at: Date.now(), eventTs: opts?.eventTimestamp };
      applyResolvedChatNavigation(optimisticChat, opts?.historyMode || 'push');

      // Hydrate full profile/group details silently in background
      fetchChatRecordFromSupabase(targetId, kindHint).then(({ chat: hydrated }) => {
        if (hydrated && initialActiveChatRef.current?.id === targetId) {
          setInitialActiveChat(hydrated);
        }
      });

      return { opened: true };
    }

    // 3. Unknown kindHint ('auto'): query Supabase to determine DM vs Group
    const { chat, retryable } = await fetchChatRecordFromSupabase(targetId, 'auto');
    if (!chat) {
      return { opened: false, transientError: retryable };
    }

    lastNavTargetRef.current = { key: targetId, at: Date.now(), eventTs: opts?.eventTimestamp };
    applyResolvedChatNavigation(chat, opts?.historyMode || 'push');
    return { opened: true };
  };

  const resolveNotificationPayload = async (payload: {
    type?: any;
    category?: any;
    chatKind?: any;
    callId?: any;
    autoAnswer?: boolean;
    senderId?: any;
    sender_id?: any;
    groupChatId?: any;
    group_chat_id?: any;
    groupId?: any;
    group_id?: any;
    chatId?: any;
    chat_id?: any;
    chatWith?: any;
    chat_with?: any;
    url?: any;
    activityId?: any;
    activity_id?: any;
    tab?: any;
    requesterId?: any;
    titleHint?: any;
    title?: any;
    timestamp?: any;
  }, historyMode: 'push' | 'replace' = 'push'): Promise<{ handled: boolean; transientError?: boolean }> => {
    let callId = cleanRouteId(payload.callId);
    let autoAnswer = Boolean(payload.autoAnswer);
    let activityId = cleanRouteId(payload.activityId || payload.activity_id);
    let groupChatId = cleanRouteId(
      payload.groupChatId || payload.group_chat_id || payload.groupId || payload.group_id
    );
    let genericChatId = cleanRouteId(payload.chatId || payload.chat_id);
    let senderId = cleanRouteId(
      payload.senderId || payload.sender_id || payload.chatWith || payload.chat_with
    );
    let tab = cleanRouteId(payload.tab);
    let requesterId = cleanRouteId(payload.requesterId);
    const explicitType = cleanRouteId(payload.type).toLowerCase();
    const explicitCategory = cleanRouteId(payload.category).toLowerCase();
    let chatKind = cleanRouteId(payload.chatKind).toLowerCase();
    const titleHint = cleanRouteId(payload.titleHint || payload.title);
    const eventTimestamp = payload.timestamp ? Number(payload.timestamp) : undefined;

    if (payload.url) {
      try {
        const parsed = new URL(String(payload.url), window.location.origin);
        const pathMatch = parsed.pathname.match(/^\/chat\/([^/?#]+)$/);
        if (pathMatch && pathMatch[1]) {
          const pathId = cleanRouteId(decodeURIComponent(pathMatch[1]));
          const pType = cleanRouteId(parsed.searchParams.get('type')).toLowerCase();
          if (pType === 'group' && !groupChatId) {
            groupChatId = pathId;
            if (!chatKind) chatKind = 'group';
          } else if (pType === 'dm' && !senderId) {
            senderId = pathId;
            if (!chatKind) chatKind = 'dm';
          } else if (!genericChatId && !groupChatId && !senderId) {
            genericChatId = pathId;
          }
        }
        if (!callId) callId = cleanRouteId(parsed.searchParams.get('incoming_call'));
        if (!autoAnswer) autoAnswer = parsed.searchParams.get('auto_answer') === '1';
        if (!activityId) activityId = cleanRouteId(parsed.searchParams.get('activity_id'));
        if (!tab) tab = cleanRouteId(parsed.searchParams.get('tab'));
        if (!groupChatId) {
          groupChatId = cleanRouteId(
            parsed.searchParams.get('groupChatId') ||
            parsed.searchParams.get('group_chat_id') ||
            parsed.searchParams.get('groupId') ||
            parsed.searchParams.get('group_id')
          );
        }
        if (!genericChatId) {
          genericChatId = cleanRouteId(
            parsed.searchParams.get('chatId') ||
            parsed.searchParams.get('chat_id')
          );
        }
        if (!senderId) {
          senderId = cleanRouteId(
            parsed.searchParams.get('chat_with') ||
            parsed.searchParams.get('chatWith') ||
            parsed.searchParams.get('senderId') ||
            parsed.searchParams.get('sender_id')
          );
        }
      } catch (_) {}
    }

    if (callId) {
      window.dispatchEvent(new CustomEvent('openIncomingCall', { detail: { callId, autoAnswer } }));
      return { handled: true };
    }

    if (activityId) {
      setViewingProfileId(null);
      setActiveTab('feed', { syncUrl: false });
      setIsFeedInboxOpen(true);
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('openActivityId', { detail: { activityId } }));
      }, 400);
      return { handled: true };
    }

    const isExplicitGroup =
      Boolean(groupChatId) || chatKind === 'group' || explicitCategory === 'group' || explicitType === 'group';
    const isExplicitDm =
      !isExplicitGroup && (chatKind === 'dm' || explicitCategory === 'dm' || explicitType === 'chat');

    if (isExplicitGroup) {
      const targetGroupId = groupChatId || genericChatId || senderId;
      if (targetGroupId) {
        const res = await openExactChatById(targetGroupId, 'group', { titleHint, eventTimestamp, historyMode });
        if (res.opened) return { handled: true };
        if (res.transientError) return { handled: false, transientError: true };
      }
    }
    if (isExplicitDm) {
      const targetPeerId = senderId || genericChatId;
      if (targetPeerId) {
        const res = await openExactChatById(targetPeerId, 'dm', { titleHint, eventTimestamp, historyMode });
        if (res.opened) return { handled: true };
        if (res.transientError) return { handled: false, transientError: true };
      }
    }
    if (genericChatId) {
      const res = await openExactChatById(genericChatId, 'auto', { titleHint, eventTimestamp, historyMode });
      if (res.opened) return { handled: true };
      if (res.transientError) return { handled: false, transientError: true };
    }
    if (senderId) {
      const res = await openExactChatById(senderId, 'dm', { titleHint, eventTimestamp, historyMode });
      if (res.opened) return { handled: true };
      if (res.transientError) return { handled: false, transientError: true };
    }

    if (payload.type === 'OPEN_REQUESTS' || tab === 'profile' || requesterId) {
      setInitialActiveChat(null);
      setViewingProfileId(null);
      setActiveTab('profile');
      if (payload.type === 'OPEN_REQUESTS' || requesterId) {
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('openRequestsUI'));
        }, 120);
      }
      return { handled: true };
    }

    return { handled: false, transientError: false };
  };

  const processPendingRoutes = (): Promise<boolean> =>
    enqueueNavigation(async () => {
      if (typeof window === 'undefined' || !sessionUserIdRef.current) return false;

      let resolvedAny = false;

      // 1. Replay any SW / BroadcastChannel message that arrived while session was hydrating
      if (pendingSwMessageRef.current) {
        const queuedMsg = pendingSwMessageRef.current;
        const res = await resolveNotificationPayload(queuedMsg, 'push');
        if (res.handled) {
          pendingSwMessageRef.current = null;
          await clearAllStoredNotificationRoutes();
          resolvedAny = true;
        } else if (!res.transientError) {
          pendingSwMessageRef.current = null;
        }
      }

      // 2. Read durable CacheStorage AND IndexedDB routes, picking whichever has the newest timestamp
      let cacheData: any = null;
      if ('caches' in window) {
        try {
          const cache = await caches.open('notification-route');
          const response = await cache.match('/target-route');
          if (response) {
            cacheData = await response.json();
          }
        } catch (err) {
          console.warn('Error checking CacheStorage notification route:', err);
        }
      }
      const idbData = await readRouteFromIdb();
      const cacheTs = Number(cacheData?.timestamp || 0);
      const idbTs = Number(idbData?.timestamp || 0);
      let storedData: any = null;
      if (cacheData && idbData) {
        storedData = idbTs > cacheTs ? idbData : cacheData;
      } else {
        storedData = cacheData || idbData;
      }

      const storedIsFresh = Boolean(
        storedData && (!storedData?.timestamp || Date.now() - Number(storedData.timestamp) < 10 * 60 * 1000)
      );
      if (storedData && !storedIsFresh) {
        await clearAllStoredNotificationRoutes();
        storedData = null;
      }

      const currentRoute = parseLocationRoute();

      // Prioritize a fresh explicit notification tap (storedData) over a plain restored URL path
      // (e.g. iOS reopening /chat/A after the user clicked a push for /chat/B).
      if (storedData && !currentRoute.hasNotificationQuery) {
        const res = await resolveNotificationPayload(storedData, 'push');
        if (res.handled) {
          await clearAllStoredNotificationRoutes();
          return true;
        } else if (!res.transientError && !storedData?.chatId && !storedData?.groupChatId && !storedData?.senderId) {
          await clearAllStoredNotificationRoutes();
        }
      }

      // 3. Check current URL (both /chat/:id path routes and ?chat_with= / ?chatId= / ?incoming_call= query routes)
      if (
        currentRoute.callId ||
        currentRoute.activityId ||
        currentRoute.chatId ||
        currentRoute.hasNotificationQuery
      ) {
        const res = await resolveNotificationPayload({
          callId: currentRoute.callId,
          autoAnswer: currentRoute.autoAnswer,
          activityId: currentRoute.activityId,
          chatId: currentRoute.chatKindHint === 'auto' ? currentRoute.chatId : undefined,
          groupChatId: currentRoute.chatKindHint === 'group' ? currentRoute.chatId : undefined,
          senderId: currentRoute.chatKindHint === 'dm' ? currentRoute.chatId : undefined,
          chatKind: currentRoute.chatKindHint !== 'auto' ? currentRoute.chatKindHint : undefined,
          tab: currentRoute.tab,
          url: window.location.href,
        }, 'replace');

        if (res.handled) {
          if (currentRoute.callId || currentRoute.activityId) {
            // Strip transient trigger query params while keeping / or /feed/inbox clean
            updateBrowserUrl(currentRoute.activityId ? '/feed/inbox' : '/', 'replace');
          }
          await clearAllStoredNotificationRoutes();
          resolvedAny = true;
        }
      } else if (currentRoute.profileUserId) {
        handleUserClick(currentRoute.profileUserId, true);
        resolvedAny = true;
      }

      // 4. Fallback to stored route if URL check didn't handle it
      if (!resolvedAny && storedData) {
        const res = await resolveNotificationPayload(storedData, 'push');
        if (res.handled) {
          await clearAllStoredNotificationRoutes();
          resolvedAny = true;
        } else if (!res.transientError && !storedData?.chatId && !storedData?.groupChatId && !storedData?.senderId) {
          await clearAllStoredNotificationRoutes();
        }
      }

      return resolvedAny;
    }) as Promise<boolean>;

  const scheduleRouteChecksOnWakeup = () => {
    if (typeof window === 'undefined') return;
    clearResumePollTimers();
    processPendingRoutes();
    [120, 350, 800, 1600, 3000].forEach((delay) => {
      const timerId = window.setTimeout(async () => {
        const handled = await processPendingRoutes();
        if (handled) {
          clearResumePollTimers();
        }
      }, delay);
      resumePollTimersRef.current.push(timerId);
    });
  };

  // Sync browser back/forward (popstate) with React SPA state
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      const route = parseLocationRoute();
      if (route.profileUserId) {
        if (sessionUserIdRef.current) {
          handleUserClick(route.profileUserId, true);
        }
        return;
      }

      setViewingProfileId(null);

      if (route.chatId) {
        if (sessionUserIdRef.current) {
          enqueueNavigation(() =>
            openExactChatById(route.chatId, route.chatKindHint, { historyMode: 'replace' })
          );
        }
        return;
      }

      setInitialActiveChat(null);
      setIsFeedInboxOpenState(route.feedInbox);
      setActiveTab(route.tab, { syncUrl: false });
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [setActiveTab, setInitialActiveChat]);

  useEffect(() => {
    ensureServiceWorkerRegistration();

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        ensureServiceWorkerRegistration();
        scheduleRouteChecksOnWakeup();
      }
    };
    const handleFocusOrShow = () => {
      scheduleRouteChecksOnWakeup();
    };
    const handleOnline = () => {
      scheduleRouteChecksOnWakeup();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleFocusOrShow);
      window.addEventListener('pageshow', handleFocusOrShow);
      window.addEventListener('online', handleOnline);
    }
    if (session?.user?.id) {
      scheduleRouteChecksOnWakeup();
    }
    return () => {
      clearResumePollTimers();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleFocusOrShow);
        window.removeEventListener('pageshow', handleFocusOrShow);
        window.removeEventListener('online', handleOnline);
      }
    };
  }, [session?.user?.id, session?.access_token]);

  useEffect(() => {
    const handleIncomingRouteMessage = (data: any) => {
      if (!data) return;

      if (data.type === 'OPEN_CHAT' || data.type === 'OPEN_ACTIVITY') {
        if (!sessionUserIdRef.current) {
          pendingSwMessageRef.current = data;
          return;
        }
        enqueueNavigation(async () => {
          const res = await resolveNotificationPayload(data, 'push');
          if (res.handled) {
            await clearAllStoredNotificationRoutes();
            clearResumePollTimers();
          }
        });
        return;
      }

      if (data.type === 'OPEN_CALL') {
        clearAllStoredNotificationRoutes().catch(() => {});
        clearResumePollTimers();
        if (data.callId) {
          window.dispatchEvent(new CustomEvent('openIncomingCall', {
            detail: { callId: data.callId, autoAnswer: Boolean(data.autoAnswer) }
          }));
        }
        return;
      }

      if (data.type === 'DECLINE_CALL') {
        if (data.callId) {
          window.dispatchEvent(new CustomEvent('declineIncomingCall', {
            detail: { callId: data.callId }
          }));
        }
        return;
      }

      if (data.type === 'OPEN_REQUESTS') {
        clearAllStoredNotificationRoutes().catch(() => {});
        clearResumePollTimers();
        setInitialActiveChat(null);
        setViewingProfileId(null);
        setActiveTab('profile');
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('openRequestsUI'));
        }, 120);
      }
    };

    const handleSwMessage = (event: MessageEvent) => {
      if (event.data === 'PING_VISIBILITY' && event.ports[0]) {
        if (document.visibilityState === 'visible') {
          event.ports[0].postMessage('VISIBLE');
        }
        return;
      }

      // Immediately ACK MessageChannel synchronously BEFORE async navigation so the SW
      // knows the live PWA client is awake and will handle routing in-place without reloading.
      if (event.ports && event.ports[0] && event.data && typeof event.data === 'object' && event.data.type) {
        try {
          event.ports[0].postMessage({ ack: true });
        } catch (_) {}
      }

      handleIncomingRouteMessage(event.data);
    };

    let bc: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        bc = new BroadcastChannel('socium-notif-route');
        bc.onmessage = (event) => {
          handleIncomingRouteMessage(event.data);
        };
      } catch (_) {}
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }

    return () => {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
      if (bc) {
        try { bc.close(); } catch (_) {}
      }
    };
  }, [setActiveTab, setInitialActiveChat]);

  useEffect(() => {
    if (activeTab === 'chat' && !hasSeenPromo && session?.user) {
      setHasSeenPromo(true);
      setShowNotifPromoPopup(true);
      localStorage.setItem('first_time_chat_notif', 'true');
    }
  }, [activeTab, session?.user, hasSeenPromo]);

  return {
    activeTab,
    setActiveTab,
    previousTabRef,
    activeTabRef,
    tabZIndices,
    mainRef,
    viewingProfileId,
    setViewingProfileId,
    viewingProfileData,
    setViewingProfileData,
    initialActiveChat,
    setInitialActiveChat,
    syncChatUrl,
    isChatRoomOpen,
    setIsChatRoomOpen,
    isImageViewerOpen,
    setIsImageViewerOpen,
    showNotifPromoPopup,
    setShowNotifPromoPopup,
    hasSeenPromo,
    setHasSeenPromo,
    isHeaderHidden,
    setIsHeaderHidden,
    isFeedInboxOpen,
    setIsFeedInboxOpen,
    handleUserClick,
    loadMoreOtherProfilePosts
  };
}
