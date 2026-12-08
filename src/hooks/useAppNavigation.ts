import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { supabase } from '../lib/supabase';
import { Profile, Post } from '../types';
import { useStore } from '../store/useStore';
import { isPostVisibleToUser } from '../lib/visibility';
import { ensureServiceWorkerRegistration } from '../lib/firebase';

export function useAppNavigation(session: any, fetchProfileData: (uid: string) => void, registerPush: (uid: string) => void) {
  const { 
    floatingAvatar, setFloatingAvatar,
  } = useStore();

  const [activeTab, setActiveTabState] = useState('feed');
  const previousTabRef = useRef('feed');
  const activeTabRef = useRef('feed');
  const zCounterRef = useRef(1);
  const [tabZIndices, setTabZIndices] = useState<Record<string, number>>({
    feed: 1,
    chat: 0,
    profile: 0,
  });
  const mainRef = useRef<HTMLElement>(null);

  if (typeof window !== 'undefined' && !(window as any).currentActiveTab) {
    (window as any).currentActiveTab = 'feed';
  }
  
  const setActiveTab = (tab: string) => {
    if (tab === activeTabRef.current) return;
    (window as any).currentActiveTab = tab;
    previousTabRef.current = activeTabRef.current;
    activeTabRef.current = tab;
    if (tab === 'feed' || tab === 'chat' || tab === 'profile') {
      const nextZ = ++zCounterRef.current;
      setTabZIndices(prev => ({ ...prev, [tab]: nextZ }));
    }
    setActiveTabState(tab);
  };
  
  const [viewingProfileId, setViewingProfileId] = useState<string | null>(null);
  const viewingProfileIdRef = useRef<string | null>(null);
  
  // Sync state to ref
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
  } | null>(null);
  const isFetchingMoreOtherRef = useRef(false);
  const [initialActiveChat, setInitialActiveChat] = useState<Profile | null>(null);
  const [isChatRoomOpen, setIsChatRoomOpen] = useState(false);
  const [isImageViewerOpen, setIsImageViewerOpen] = useState(false);
  const [showNotifPromoPopup, setShowNotifPromoPopup] = useState(false);
  const [hasSeenPromo, setHasSeenPromo] = useState(() => localStorage.getItem('first_time_chat_notif') !== null);
  const [isHeaderHidden, setIsHeaderHidden] = useState(false);
  const [isFeedInboxOpen, setIsFeedInboxOpen] = useState(false);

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
    setViewingProfileData(null); // Clear previous data so it goes back to loading state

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

    // Fetch profile, first 5 posts, connection status, and (if >7d old) the target post in parallel
    const [profileRes, postsRes, connRes, oldTargetRes] = await Promise.all([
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
      isKnownOlderThanWeek ? fetchSingleTargetPost() : Promise.resolve({ data: null })
    ]);

    const { data: pData, error } = profileRes;
    if (error || !pData) {
      console.error('Profile not found:', error);
      setViewingProfileData({ 
        profile: { id: userId, username: 'Unknown User', full_name: 'Unknown User', avatar_url: null, updated_at: new Date().toISOString() }, 
        posts: [],
        hasMorePosts: false,
        cursorCreatedAt: null,
        isConnection: false
      });
      return;
    }

    const isConnection = !!connRes?.data;
    const rawRows = postsRes.data || [];
    let cursorCreatedAt: string | null = rawRows.length > 0 ? rawRows[rawRows.length - 1].created_at : null;
    let hasMorePosts = rawRows.length === PROFILE_POSTS_PAGE_SIZE;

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

    // If all 5 initial posts were filtered out by visibility rules and more exist, pull the next page
    if (finalPosts.length === 0 && hasMorePosts && cursorCreatedAt) {
      const nextPage = await fetchFilteredProfilePostsPage(userId, currentUserId, isConnection, cursorCreatedAt);
      finalPosts = nextPage.posts;
      hasMorePosts = nextPage.hasMorePosts;
      cursorCreatedAt = nextPage.cursorCreatedAt;
    }

    // If navigating directly to a shared post not in the initial 5 posts:
    // - If older than 7 days (or beyond bounded 30-row window), pin that single post at the top cleanly
    // - If within 7 days, load down to its chronological slot (max 30 rows) and scroll to it
    if (pendingPostId && !finalPosts.some((p: any) => p.id === pendingPostId) && hasMorePosts) {
      try {
        let singleTargetRow = oldTargetRes?.data || null;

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

    setViewingProfileData({
      profile: pData,
      posts: finalPosts,
      hasMorePosts,
      cursorCreatedAt,
      isConnection,
      isLoadingMore: false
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
      setFloatingAvatar(null);
      setIsFeedInboxOpen(false);
      setInitialActiveChat({
        ...targetProfile,
        name: targetProfile.name || targetProfile.full_name || targetProfile.username || 'Chat',
      });
      setViewingProfileId(null);
      setActiveTab('chat');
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
        return; // Just close the popup, do not scroll
      }
      
      const tabId = e.detail?.tabId;
      const scrollable =
        (tabId ? mainRef.current?.querySelector(`[data-tab="${tabId}"]`) : null) ||
        mainRef.current?.querySelector('.overflow-y-auto');
      
      if (tabId === 'chat') {
        if (initialActiveChat) {
          setInitialActiveChat(null);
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
  }, [session, initialActiveChat]);

  const sessionUserIdRef = useRef<string | undefined>(session?.user?.id);
  sessionUserIdRef.current = session?.user?.id;
  const pendingSwMessageRef = useRef<any>(null);
  const navQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastNavTargetRef = useRef<{ key: string; at: number } | null>(null);
  const resumePollTimersRef = useRef<number[]>([]);

  const clearResumePollTimers = () => {
    if (typeof window === 'undefined') return;
    resumePollTimersRef.current.forEach((id) => window.clearTimeout(id));
    resumePollTimersRef.current = [];
  };

  const cleanRouteId = (val: any): string => {
    if (val === null || val === undefined) return '';
    const str = String(val).trim();
    if (!str || str === 'null' || str === 'undefined' || str === 'false') return '';
    return str;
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
        const req = indexedDB.open('socium-notif-db', 1);
        req.onupgradeneeded = (ev: any) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains('routes')) {
            db.createObjectStore('routes');
          }
        };
        req.onsuccess = (ev: any) => {
          try {
            const db = ev.target.result;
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
        const req = indexedDB.open('socium-notif-db', 1);
        req.onupgradeneeded = (ev: any) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains('routes')) {
            db.createObjectStore('routes');
          }
        };
        req.onsuccess = (ev: any) => {
          try {
            const db = ev.target.result;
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

  const openExactChatById = async (
    rawId: string,
    kindHint: 'group' | 'dm' | 'auto' = 'auto'
  ): Promise<{ opened: boolean; transientError?: boolean }> => {
    const targetId = cleanRouteId(rawId);
    if (!targetId) return { opened: false };

    const now = Date.now();
    if (
      lastNavTargetRef.current &&
      lastNavTargetRef.current.key === targetId &&
      now - lastNavTargetRef.current.at < 1500
    ) {
      return { opened: true };
    }

    let resolvedChat: any = null;
    let transientError = false;

    // Fast-path: check Zustand cached chats first so iOS wakeups don't block on network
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
          name: cachedChat.name || 'Chat',
        };
      }
    }

    if (!resolvedChat) {
      try {
        if (kindHint === 'group') {
          const { data: groupChat, error: gcErr } = await supabase
            .from('group_chats')
            .select('*')
            .eq('id', targetId)
            .maybeSingle();
          if (gcErr) transientError = true;
          if (groupChat) {
            resolvedChat = buildGroupChatObj(groupChat);
          } else {
            const { data: senderProfile, error: profErr } = await supabase
              .from('profiles')
              .select('*')
              .eq('id', targetId)
              .maybeSingle();
            if (profErr) transientError = true;
            if (senderProfile) resolvedChat = buildDmChatObj(senderProfile);
          }
        } else if (kindHint === 'dm') {
          const { data: senderProfile, error: profErr } = await supabase
            .from('profiles')
            .select('*')
            .eq('id', targetId)
            .maybeSingle();
          if (profErr) transientError = true;
          if (senderProfile) {
            resolvedChat = buildDmChatObj(senderProfile);
          } else {
            const { data: groupChat, error: gcErr } = await supabase
              .from('group_chats')
              .select('*')
              .eq('id', targetId)
              .maybeSingle();
            if (gcErr) transientError = true;
            if (groupChat) resolvedChat = buildGroupChatObj(groupChat);
          }
        } else {
          const [gcRes, profRes] = await Promise.all([
            supabase.from('group_chats').select('*').eq('id', targetId).maybeSingle(),
            supabase.from('profiles').select('*').eq('id', targetId).maybeSingle(),
          ]);
          if (gcRes.error || profRes.error) transientError = true;
          if (gcRes.data) {
            resolvedChat = buildGroupChatObj(gcRes.data);
          } else if (profRes.data) {
            resolvedChat = buildDmChatObj(profRes.data);
          }
        }
      } catch (err) {
        transientError = true;
        console.warn('Error resolving notification chat target:', err);
      }
    }

    if (!resolvedChat) {
      return { opened: false, transientError };
    }

    lastNavTargetRef.current = { key: targetId, at: Date.now() };
    const alreadyOpen = (window as any).currentChatUserId === resolvedChat.id;

    setFloatingAvatar(null);
    setIsFeedInboxOpen(false);
    setShowNotifPromoPopup(false);
    setViewingProfileId(null);
    setInitialActiveChat(resolvedChat);
    setActiveTab('chat');

    if (alreadyOpen) {
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('refreshActiveChat', { detail: { chatId: resolvedChat.id } }));
      }, 50);
    }
    return { opened: true };
  };

  const resolveNotificationPayload = async (payload: {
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
  }): Promise<{ handled: boolean; transientError?: boolean }> => {
    let callId = cleanRouteId(payload.callId);
    let autoAnswer = Boolean(payload.autoAnswer);
    let activityId = cleanRouteId(payload.activityId);
    let groupChatId = cleanRouteId(
      payload.groupChatId || payload.group_chat_id || payload.groupId || payload.group_id
    );
    let genericChatId = cleanRouteId(payload.chatId || payload.chat_id);
    let senderId = cleanRouteId(
      payload.senderId || payload.sender_id || payload.chatWith || payload.chat_with
    );

    if (payload.url) {
      try {
        const parsed = new URL(String(payload.url), window.location.origin);
        if (!callId) callId = cleanRouteId(parsed.searchParams.get('incoming_call'));
        if (!autoAnswer) autoAnswer = parsed.searchParams.get('auto_answer') === '1';
        if (!activityId) activityId = cleanRouteId(parsed.searchParams.get('activity_id'));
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
      setActiveTab('feed');
      setIsFeedInboxOpen(true);
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent('openActivityId', { detail: { activityId } }));
      }, 500);
      return { handled: true };
    }

    let anyTransient = false;
    if (groupChatId) {
      const res = await openExactChatById(groupChatId, 'group');
      if (res.opened) return { handled: true };
      if (res.transientError) anyTransient = true;
    }
    if (genericChatId) {
      const res = await openExactChatById(genericChatId, 'auto');
      if (res.opened) return { handled: true };
      if (res.transientError) anyTransient = true;
    }
    if (senderId) {
      const res = await openExactChatById(senderId, 'dm');
      if (res.opened) return { handled: true };
      if (res.transientError) anyTransient = true;
    }

    return { handled: false, transientError: anyTransient };
  };

  const processPendingRoutes = (): Promise<boolean> =>
    enqueueNavigation(async () => {
      if (typeof window === 'undefined' || !sessionUserIdRef.current) return false;

      let resolvedAny = false;

      // 1. Replay any SW / BroadcastChannel message that arrived while session was hydrating
      if (pendingSwMessageRef.current) {
        const queuedMsg = pendingSwMessageRef.current;
        const res = await resolveNotificationPayload(queuedMsg);
        if (res.handled) {
          pendingSwMessageRef.current = null;
          await clearAllStoredNotificationRoutes();
          resolvedAny = true;
        } else if (!res.transientError) {
          pendingSwMessageRef.current = null;
        }
      }

      // 2. Check current URL query parameters
      const urlParams = new URLSearchParams(window.location.search);
      const hasUrlRouteParam =
        urlParams.has('incoming_call') ||
        urlParams.has('activity_id') ||
        urlParams.has('chat_with') ||
        urlParams.has('chatWith') ||
        urlParams.has('chatId') ||
        urlParams.has('chat_id') ||
        urlParams.has('groupChatId') ||
        urlParams.has('group_chat_id') ||
        urlParams.has('groupId') ||
        urlParams.has('group_id') ||
        urlParams.has('senderId') ||
        urlParams.has('sender_id');

      if (hasUrlRouteParam) {
        const urlPayload = {
          callId: urlParams.get('incoming_call'),
          autoAnswer: urlParams.get('auto_answer') === '1',
          activityId: urlParams.get('activity_id'),
          groupChatId:
            urlParams.get('groupChatId') ||
            urlParams.get('group_chat_id') ||
            urlParams.get('groupId') ||
            urlParams.get('group_id'),
          chatId: urlParams.get('chatId') || urlParams.get('chat_id'),
          senderId:
            urlParams.get('chat_with') ||
            urlParams.get('chatWith') ||
            urlParams.get('senderId') ||
            urlParams.get('sender_id'),
          url: window.location.href,
        };
        const res = await resolveNotificationPayload(urlPayload);
        if (res.handled || !res.transientError) {
          window.history.replaceState({}, document.title, window.location.pathname);
        }
        if (res.handled) {
          await clearAllStoredNotificationRoutes();
          resolvedAny = true;
        }
      }

      // 3. Check durable Cache Storage + IndexedDB route saved by Service Worker
      let storedData: any = null;
      if ('caches' in window) {
        try {
          const cache = await caches.open('notification-route');
          const response = await cache.match('/target-route');
          if (response) {
            storedData = await response.json();
          }
        } catch (err) {
          console.warn('Error checking CacheStorage notification route:', err);
        }
      }
      if (!storedData) {
        storedData = await readRouteFromIdb();
      }

      if (storedData) {
        const isFresh = !storedData?.timestamp || Date.now() - Number(storedData.timestamp) < 10 * 60 * 1000;
        if (!isFresh) {
          await clearAllStoredNotificationRoutes();
        } else {
          const res = await resolveNotificationPayload(storedData);
          if (res.handled || !res.transientError) {
            await clearAllStoredNotificationRoutes();
          }
          if (res.handled) {
            resolvedAny = true;
          }
        }
      }

      return resolvedAny;
    }) as Promise<boolean>;

  const scheduleRouteChecksOnWakeup = () => {
    if (typeof window === 'undefined') return;
    clearResumePollTimers();
    processPendingRoutes();
    // Staged lightweight local checks bridge the iOS WebKit race where the frozen PWA
    // resumes before the Service Worker finishes writing CacheStorage/IndexedDB.
    [120, 350, 800, 1500].forEach((delay) => {
      const timerId = window.setTimeout(async () => {
        const handled = await processPendingRoutes();
        if (handled) {
          clearResumePollTimers();
        }
      }, delay);
      resumePollTimersRef.current.push(timerId);
    });
  };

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

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleFocusOrShow);
      window.addEventListener('pageshow', handleFocusOrShow);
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
      }
    };
  }, [session?.user?.id, session?.access_token]);

  useEffect(() => {
    const handleIncomingRouteMessage = (data: any) => {
      if (!data) return;

      if (data.type === 'OPEN_CHAT') {
        if (!sessionUserIdRef.current) {
          pendingSwMessageRef.current = data;
          return;
        }
        enqueueNavigation(async () => {
          const res = await resolveNotificationPayload(data);
          if (res.handled || !res.transientError) {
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
        setActiveTab('profile');
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('openRequestsUI'));
        }, 100);
      }
    };

    const handleSwMessage = (event: MessageEvent) => {
      if (event.data === 'PING_VISIBILITY' && event.ports[0]) {
        if (document.visibilityState === 'visible') {
          event.ports[0].postMessage('VISIBLE');
        }
        return;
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
  }, []);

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
