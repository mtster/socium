import { useState, useCallback, useEffect, useRef } from 'react';
import { supabase } from '@/src/lib/supabase';
import { Profile } from '@/src/types';
import { ChatListItemType } from '@/src/types/chat';
import { useStore } from '../../store/useStore';

const INITIAL_LIMIT = 12;
const PAGE_SIZE = 5;
const ADMIN_ID = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2';

function stripEmail(val: string | null | undefined): string {
  if (!val) return '';
  if (val.includes('@')) {
    const parts = val.split('@');
    if (parts[1] && parts[1].includes('.')) {
      return parts[0];
    }
  }
  return val;
}

function sanitizeSearchTerm(q: string): string {
  return q.trim().replace(/[,().%*]/g, '');
}

export interface SearchChatsPageResult {
  items: ChatListItemType[];
  nextConnOffset: number;
  nextGrpOffset: number;
  hasMore: boolean;
}

export async function searchChatsPage(params: {
  currentUserId: string;
  rawQuery: string;
  connOffset: number;
  grpOffset: number;
  limit: number;
  isInitial: boolean;
  cachedChats?: ChatListItemType[];
}): Promise<SearchChatsPageResult> {
  const { currentUserId, rawQuery, connOffset, grpOffset, limit, isInitial, cachedChats = [] } = params;
  const safeQ = sanitizeSearchTerm(rawQuery);
  if (!currentUserId || !safeQ) {
    return { items: [], nextConnOffset: connOffset, nextGrpOffset: grpOffset, hasMore: false };
  }

  const cachedMap = new Map<string, ChatListItemType>();
  for (const c of cachedChats) {
    cachedMap.set(c.id, c);
  }

  const [
    { data: userConns, error: connErr },
    { data: groupParts, error: grpErr },
    adminRes,
  ] = await Promise.all([
    supabase
      .from('connections')
      .select('connection_id, profiles!connection_id!inner(id, full_name, username, avatar_url, bio, is_private, is_verified, last_seen, created_at, updated_at)')
      .eq('user_id', currentUserId)
      .or(`full_name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`, { referencedTable: 'profiles' })
      .order('created_at', { ascending: false })
      .range(connOffset, connOffset + limit - 1),
    supabase
      .from('group_chat_participants')
      .select('chat_id, last_read_at, group_chats!inner(*)')
      .eq('user_id', currentUserId)
      .ilike('group_chats.name', `%${safeQ}%`)
      .order('joined_at', { ascending: false })
      .range(grpOffset, grpOffset + limit - 1),
    isInitial && currentUserId !== ADMIN_ID
      ? supabase
          .from('profiles')
          .select('id, full_name, username, avatar_url, bio, is_private, is_verified, last_seen, created_at, updated_at')
          .eq('id', ADMIN_ID)
          .or(`full_name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  if (connErr) console.error('[searchChatsPage] connections error:', connErr);
  if (grpErr) console.error('[searchChatsPage] groups error:', grpErr);

  const connRows = userConns || [];
  const grpRows = groupParts || [];

  const selectedItems: ChatListItemType[] = [];
  const seen = new Set<string>();
  let usedConnRows = 0;
  let usedGrpRows = 0;

  if (adminRes?.data && selectedItems.length < limit) {
    const a = adminRes.data as Profile;
    const cached = cachedMap.get(a.id);
    seen.add(a.id);
    selectedItems.push(cached ? { ...cached, name: stripEmail(cached.name) || 'Socium' } : {
      id: a.id,
      isGroup: false,
      name: stripEmail(a.full_name || a.username) || 'Socium',
      avatar_url: a.avatar_url || null,
      lastMessage: null,
      unreadCount: 0,
      profile: a,
    });
  }

  for (const row of connRows) {
    if (selectedItems.length >= limit) break;
    usedConnRows++;
    const rawProf: any = row.profiles;
    const p = (Array.isArray(rawProf) ? rawProf[0] : rawProf) as Profile | undefined;
    if (p && !seen.has(p.id)) {
      seen.add(p.id);
      const cached = cachedMap.get(p.id);
      selectedItems.push(cached ? { ...cached, name: stripEmail(cached.name) || 'Unknown' } : {
        id: p.id,
        isGroup: false,
        name: stripEmail(p.full_name || p.username) || 'Unknown',
        avatar_url: p.avatar_url || null,
        lastMessage: null,
        unreadCount: 0,
        profile: p,
      });
    }
  }

  const groupLastReadMap = new Map<string, string | null>();
  for (const row of grpRows) {
    if (selectedItems.length >= limit) break;
    usedGrpRows++;
    const rawGrp: any = row.group_chats;
    const g = Array.isArray(rawGrp) ? rawGrp[0] : rawGrp;
    if (g && !seen.has(g.id)) {
      seen.add(g.id);
      groupLastReadMap.set(g.id, row.last_read_at || null);
      const cached = cachedMap.get(g.id);
      selectedItems.push(cached || {
        id: g.id,
        isGroup: true,
        name: g.name || 'Group Chat',
        avatar_url: g.avatar_url || null,
        lastMessage: null,
        unreadCount: 0,
        groupChat: g,
        participants: [],
      });
    }
  }

  // Hydrate metadata only for items not already present in cachedMap (max `limit` items)
  const missingDmIds = selectedItems.filter(it => !it.isGroup && !cachedMap.has(it.id)).map(it => it.id);
  const missingGrpIds = selectedItems.filter(it => it.isGroup && !cachedMap.has(it.id)).map(it => it.id);

  if (missingDmIds.length > 0 || missingGrpIds.length > 0) {
    const [
      outgoingDmRes,
      incomingDmRes,
      grpMembersRes,
      grpMsgsRes,
    ] = await Promise.all([
      missingDmIds.length > 0
        ? supabase
            .from('messages')
            .select('*')
            .is('group_chat_id', null)
            .eq('sender_id', currentUserId)
            .in('receiver_id', missingDmIds)
            .order('created_at', { ascending: false })
            .limit(missingDmIds.length * 4)
        : Promise.resolve({ data: [] as any[] }),
      missingDmIds.length > 0
        ? supabase
            .from('messages')
            .select('*')
            .is('group_chat_id', null)
            .eq('receiver_id', currentUserId)
            .in('sender_id', missingDmIds)
            .order('created_at', { ascending: false })
            .limit(missingDmIds.length * 6)
        : Promise.resolve({ data: [] as any[] }),
      missingGrpIds.length > 0
        ? supabase
            .from('group_chat_participants')
            .select('chat_id, user_id')
            .in('chat_id', missingGrpIds)
        : Promise.resolve({ data: [] as any[] }),
      missingGrpIds.length > 0
        ? supabase
            .from('messages')
            .select('*')
            .in('group_chat_id', missingGrpIds)
            .order('created_at', { ascending: false })
            .limit(missingGrpIds.length * 6)
        : Promise.resolve({ data: [] as any[] }),
    ]);

    const dmLatestMap = new Map<string, any>();
    const dmUnreadMap = new Map<string, number>();

    for (const msg of (outgoingDmRes.data || [])) {
      const peerId = msg.receiver_id;
      if (!peerId) continue;
      const existing = dmLatestMap.get(peerId);
      if (!existing || new Date(msg.created_at) > new Date(existing.created_at)) {
        dmLatestMap.set(peerId, msg);
      }
    }
    for (const msg of (incomingDmRes.data || [])) {
      const peerId = msg.sender_id;
      if (!peerId) continue;
      const existing = dmLatestMap.get(peerId);
      if (!existing || new Date(msg.created_at) > new Date(existing.created_at)) {
        dmLatestMap.set(peerId, msg);
      }
      if (msg.read_at === null) {
        dmUnreadMap.set(peerId, (dmUnreadMap.get(peerId) || 0) + 1);
      }
    }

    const grpLatestMap = new Map<string, any>();
    const grpUnreadMap = new Map<string, number>();
    for (const msg of (grpMsgsRes.data || [])) {
      const gid = msg.group_chat_id;
      if (!gid) continue;
      if (!grpLatestMap.has(gid)) {
        grpLatestMap.set(gid, msg);
      }
      const lastRead = groupLastReadMap.get(gid);
      if (msg.sender_id !== currentUserId && (!lastRead || new Date(msg.created_at) > new Date(lastRead))) {
        grpUnreadMap.set(gid, (grpUnreadMap.get(gid) || 0) + 1);
      }
    }

    const grpParticipantUids = Array.from(new Set((grpMembersRes.data || []).map((p: any) => p.user_id).filter(Boolean)));
    let grpProfilesMap = new Map<string, Profile>();
    if (grpParticipantUids.length > 0) {
      const { data: grpProfiles } = await supabase
        .from('profiles')
        .select('id, full_name, username, avatar_url, bio, is_private, is_verified, last_seen, created_at, updated_at')
        .in('id', grpParticipantUids);
      for (const prof of (grpProfiles || [])) {
        grpProfilesMap.set(prof.id, prof as Profile);
      }
    }

    for (let i = 0; i < selectedItems.length; i++) {
      const item = selectedItems[i];
      if (cachedMap.has(item.id)) continue;
      if (!item.isGroup) {
        selectedItems[i] = {
          ...item,
          lastMessage: dmLatestMap.get(item.id) || null,
          unreadCount: dmUnreadMap.get(item.id) || 0,
        };
      } else {
        const members = (grpMembersRes.data || [])
          .filter((p: any) => p.chat_id === item.id)
          .map((p: any) => grpProfilesMap.get(p.user_id))
          .filter(Boolean) as Profile[];
        selectedItems[i] = {
          ...item,
          lastMessage: grpLatestMap.get(item.id) || null,
          unreadCount: grpUnreadMap.get(item.id) || 0,
          participants: members,
          groupChat: item.groupChat,
        };
      }
    }
  }

  const nextConnOffset = connOffset + usedConnRows;
  const nextGrpOffset = grpOffset + usedGrpRows;
  const hasMore =
    connRows.length > usedConnRows ||
    grpRows.length > usedGrpRows ||
    connRows.length === limit ||
    grpRows.length === limit;

  return {
    items: selectedItems,
    nextConnOffset,
    nextGrpOffset,
    hasMore,
  };
}

// 1. Single atomic PostgreSQL RPC using LEFT JOIN LATERAL
async function fetchChatsViaRpc(userId: string, limit: number, offset: number): Promise<ChatListItemType[] | null> {
  try {
    const { data, error } = await supabase.rpc('get_user_chats', {
      p_user_id: userId,
      p_limit: limit,
      p_offset: offset
    });

    if (!error && Array.isArray(data)) {
      return (data as any[]).map(item => ({
        ...item,
        unreadCount: Number(item.unreadCount ?? item.unread_count ?? 0)
      })) as ChatListItemType[];
    }
    if (error) {
      console.warn('[useChatList] RPC get_user_chats notice:', error.message);
    }
  } catch (err) {
    console.warn('[useChatList] RPC call failed, falling back:', err);
  }
  return null;
}

// 2. High-performance fallback if RPC is not yet registered in database
async function fetchChatsFallback(userId: string, limit: number, offset: number): Promise<ChatListItemType[]> {
  try {
    const ADMIN_ID = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2';

    // 1. Fetch connections, accepted requests, group memberships, admin profile, and recent direct messages in parallel
    const [
      { data: userConns },
      { data: acceptedReqs },
      { data: groupParticipants },
      { data: adminProf },
      { data: recentDmMessages }
    ] = await Promise.all([
      supabase.from('connections').select('*, profiles!connection_id(*)').eq('user_id', userId),
      supabase
        .from('connection_requests')
        .select('id, requester_id, receiver_id, requester:profiles!requester_id(*), receiver:profiles!receiver_id(*)')
        .or(`requester_id.eq.${userId},receiver_id.eq.${userId}`)
        .eq('status', 'accepted'),
      supabase.from('group_chat_participants').select('chat_id, last_read_at').eq('user_id', userId),
      supabase.from('profiles').select('*').eq('id', ADMIN_ID).maybeSingle(),
      supabase
        .from('messages')
        .select('*')
        .is('group_chat_id', null)
        .or(`sender_id.eq.${userId},receiver_id.eq.${userId}`)
        .order('created_at', { ascending: false })
        .limit(500)
    ]);

    const directProfs = (userConns?.map(c => c.profiles) || []).filter(Boolean) as Profile[];
    const acceptedPeers: Profile[] = [];
    const missingSelfHealInserts: any[] = [];

    if (acceptedReqs) {
      for (const req of acceptedReqs) {
        const rawProf = req.requester_id === userId ? req.receiver : req.requester;
        const peerProf = (Array.isArray(rawProf) ? rawProf[0] : rawProf) as Profile | undefined;
        const peerId = req.requester_id === userId ? req.receiver_id : req.requester_id;
        if (peerProf && peerId && peerId !== userId) {
          acceptedPeers.push(peerProf);
          if (!directProfs.some(c => c.id === peerId)) {
            missingSelfHealInserts.push({ user_id: userId, connection_id: peerId });
          }
        }
      }
    }

    if (missingSelfHealInserts.length > 0) {
      supabase.from('connections').upsert(missingSelfHealInserts, { onConflict: 'user_id,connection_id' }).then(() => {}, (err) => console.warn(err));
    }

    const combinedProfs = [...directProfs, ...acceptedPeers];
    if (adminProf && !combinedProfs.some(c => c.id === ADMIN_ID) && userId !== ADMIN_ID) {
      combinedProfs.push(adminProf);
    }
    const deduplicatedProfs = Array.from(new Map(combinedProfs.map(item => [item.id, item])).values());
    const groupChatIds = (groupParticipants?.map(p => p.chat_id) || []).filter(Boolean);

    // 2. Fetch group metadata and group messages in parallel if groupChatIds exist
    let groupChatsWithDetails: any[] = [];
    let recentGroupMessages: any[] = [];

    if (groupChatIds.length > 0) {
      const [
        { data: groups },
        { data: allParticipants },
        { data: grpMsgs }
      ] = await Promise.all([
        supabase.from('group_chats').select('*').in('id', groupChatIds),
        supabase.from('group_chat_participants').select('chat_id, user_id').in('chat_id', groupChatIds),
        supabase
          .from('messages')
          .select('*')
          .in('group_chat_id', groupChatIds)
          .order('created_at', { ascending: false })
          .limit(300)
      ]);

      recentGroupMessages = grpMsgs || [];
      const participantUids = allParticipants?.map(p => p.user_id) || [];
      const { data: allProfilesData } = await supabase.from('profiles').select('*').in('id', participantUids);

      groupChatsWithDetails = (groups || []).map(group => {
        const joinedInfo = groupParticipants?.find(p => p.chat_id === group.id);
        const members = allParticipants
          ?.filter(p => p.chat_id === group.id)
          .map(p => allProfilesData?.find(prof => prof.id === p.user_id))
          .filter(Boolean) as Profile[] || [];
        return {
          ...group,
          my_last_read_at: joinedInfo?.last_read_at,
          participants: members
        };
      });
    }

    // 3. Map latest messages and unread counts for all chats
    const latestMessageMap = new Map<string, any>();
    const unreadCountMap = new Map<string, number>();

    // Process direct messages
    for (const msg of (recentDmMessages || [])) {
      const peerId = msg.sender_id === userId ? msg.receiver_id : msg.sender_id;
      if (peerId) {
        if (!latestMessageMap.has(peerId)) {
          latestMessageMap.set(peerId, msg);
        }
        if (msg.receiver_id === userId && msg.read_at === null) {
          unreadCountMap.set(peerId, (unreadCountMap.get(peerId) || 0) + 1);
        }
      }
    }

    // Process group messages
    const groupLastReadMap = new Map<string, string | null>();
    groupChatsWithDetails.forEach(g => groupLastReadMap.set(g.id, g.my_last_read_at || null));

    for (const msg of (recentGroupMessages || [])) {
      const gid = msg.group_chat_id;
      if (gid) {
        if (!latestMessageMap.has(gid)) {
          latestMessageMap.set(gid, msg);
        }
        const lastRead = groupLastReadMap.get(gid);
        if (msg.sender_id !== userId && (!lastRead || new Date(msg.created_at) > new Date(lastRead))) {
          unreadCountMap.set(gid, (unreadCountMap.get(gid) || 0) + 1);
        }
      }
    }

    // 4. Construct all items
    const allItems: ChatListItemType[] = [
      ...deduplicatedProfs.map(prof => ({
        id: prof.id,
        isGroup: false,
        name: prof.full_name || prof.username || 'Unknown',
        avatar_url: prof.avatar_url || null,
        lastMessage: latestMessageMap.get(prof.id) || null,
        unreadCount: unreadCountMap.get(prof.id) || 0,
        profile: prof
      })),
      ...groupChatsWithDetails.map(group => ({
        id: group.id,
        isGroup: true,
        name: group.name || group.participants.slice(0, 3).map((p: any) => p.full_name?.split(' ')[0] || p.username).join(', ') + (group.participants.length > 3 ? '...' : ''),
        avatar_url: group.avatar_url,
        lastMessage: latestMessageMap.get(group.id) || null,
        unreadCount: unreadCountMap.get(group.id) || 0,
        groupChat: group,
        participants: group.participants
      }))
    ];

    // 5. SORT ALL CHATS BY LATEST MESSAGE DESCENDING (Newest chat ALWAYS at top)
    allItems.sort((a, b) => {
      const timeA = a.lastMessage?.created_at ? new Date(a.lastMessage.created_at).getTime() : 0;
      const timeB = b.lastMessage?.created_at ? new Date(b.lastMessage.created_at).getTime() : 0;
      if (timeB !== timeA) return timeB - timeA;
      return (a.name || '').localeCompare(b.name || '');
    });

    // 6. Paginate sorted items
    return allItems.slice(offset, offset + limit);
  } catch (err) {
    console.error('[useChatList] fallback error:', err);
    return [];
  }
}

// 3. RTDB unread sync helper (non-destructive)
async function syncRtdbInboxes(userId: string, chatItems: ChatListItemType[]) {
  try {
    const { rtdb } = await import('@/src/lib/firebase');
    if (!rtdb) return;
    const { ref, get, update } = await import('firebase/database');
    const inboxRef = ref(rtdb, `inboxes/${userId}`);
    const snapshot = await get(inboxRef);
    const inboxes = snapshot.exists() ? snapshot.val() : {};

    const updates: Record<string, boolean> = {};
    let needsUpdate = false;

    // ONLY populate missing unread flags if database reports unread messages and RTDB has no record.
    // NEVER overwrite currentVal === false back to true simply because the chat list was queried!
    // A chat must ONLY be marked as seen when the user explicitly opens that conversation.
    for (const chat of chatItems) {
      const currentVal = inboxes[chat.id];
      if ((chat.unreadCount || 0) > 0 && currentVal === undefined) {
        updates[chat.id] = false;
        needsUpdate = true;
      }
    }

    if (needsUpdate) {
      await update(inboxRef, updates);
    }
  } catch (e) {
    console.warn('RTDB Inbox update failed:', e);
  }
}

export function useChatList(currentUserId: string) {
  const chats = useStore(state => state.chats);
  const hasMore = useStore(state => state.hasMoreChats);
  const inboxStates = useStore(state => state.inboxStates);
  const setChats = useStore(state => state.setChats);
  const setHasMore = useStore(state => state.setHasMoreChats);
  const setInboxStates = useStore(state => state.setInboxStates);
  const updateInboxState = useStore(state => state.updateInboxState);
  
  const [loading, setLoading] = useState(chats.length === 0);
  const [loadingMore, setLoadingMore] = useState(false);
  const chatsRef = useRef<ChatListItemType[]>(chats);
  chatsRef.current = chats;
  const inFlightFetchRef = useRef<Promise<void> | null>(null);
  const lastFetchAtRef = useRef<number>(0);
  const pendingRefreshOnRoomCloseRef = useRef<boolean>(false);

  const fetchChats = useCallback(async (silent = false, force = false) => {
    if (!currentUserId) return;
    if (inFlightFetchRef.current) {
      return inFlightFetchRef.current;
    }
    if (!force && silent && Date.now() - lastFetchAtRef.current < 1500) {
      return;
    }

    const task = (async () => {
      try {
        if (!silent && chatsRef.current.length === 0) {
          setLoading(true);
        }

        // Single database request via RPC get_user_chats with LEFT JOIN LATERAL
        let chatItems = await fetchChatsViaRpc(currentUserId, INITIAL_LIMIT, 0);
        if (!chatItems) {
          chatItems = await fetchChatsFallback(currentUserId, INITIAL_LIMIT, 0);
        }

        chatItems.sort((a, b) => {
          const timeA = a.lastMessage?.created_at ? new Date(a.lastMessage.created_at).getTime() : 0;
          const timeB = b.lastMessage?.created_at ? new Date(b.lastMessage.created_at).getTime() : 0;
          if (timeB !== timeA) return timeB - timeA;
          return (a.name || '').localeCompare(b.name || '');
        });

        setChats(chatItems);
        setHasMore(chatItems.length >= INITIAL_LIMIT);
        lastFetchAtRef.current = Date.now();
        pendingRefreshOnRoomCloseRef.current = false;

        // Synchronize RTDB inboxes
        syncRtdbInboxes(currentUserId, chatItems);
      } catch (e) {
        console.error('[useChatList] Error loading chats:', e);
      } finally {
        setLoading(false);
        inFlightFetchRef.current = null;
      }
    })();

    inFlightFetchRef.current = task;
    return task;
  }, [currentUserId, setChats, setHasMore]);

  const fetchMoreChats = useCallback(async () => {
    if (loadingMore || !hasMore || !currentUserId) return;

    try {
      setLoadingMore(true);
      const currentOffset = chatsRef.current.length;

      let newItems = await fetchChatsViaRpc(currentUserId, PAGE_SIZE, currentOffset);
      if (!newItems) {
        newItems = await fetchChatsFallback(currentUserId, PAGE_SIZE, currentOffset);
      }

      const existingIds = new Set(chatsRef.current.map(c => c.id));
      const deduplicatedNew = newItems.filter(item => !existingIds.has(item.id));

      if (deduplicatedNew.length > 0) {
        const updated = [...chatsRef.current, ...deduplicatedNew];
        setChats(updated);
        setHasMore(newItems.length >= PAGE_SIZE);
      } else {
        setHasMore(false);
      }
    } catch (e) {
      console.error('[useChatList] Error fetching more chats:', e);
    } finally {
      setLoadingMore(false);
    }
  }, [currentUserId, hasMore, loadingMore, setChats, setHasMore]);

  // Real-time listener for RTDB inboxes
  useEffect(() => {
    if (!currentUserId) return;
    let unsubscribe: (() => void) | undefined;
    let isMounted = true;
    
    import('@/src/lib/firebase').then(({ rtdb }) => {
      if (!rtdb) return;
      import('firebase/database').then(({ ref, onValue }) => {
        if (!isMounted) return;
        const inboxRef = ref(rtdb, `inboxes/${currentUserId}`);
        unsubscribe = onValue(inboxRef, (snapshot) => {
          if (snapshot.exists()) {
            setInboxStates(snapshot.val() || {});
          } else {
            setInboxStates({});
          }
        });
      });
    });
    
    return () => {
      isMounted = false;
      if (unsubscribe) unsubscribe();
    };
  }, [currentUserId, setInboxStates]);

  // Optimistic main page updates and clearing sticky unreads
  const markChatAsSeenOptimistically = useCallback((chatId: string) => {
    updateInboxState(chatId, true);
    setChats(chatsRef.current.map(c => c.id === chatId ? { ...c, unreadCount: 0 } : c));

    import('@/src/lib/firebase').then(({ rtdb }) => {
      if (!rtdb) return;
      import('firebase/database').then(({ ref, set }) => {
        set(ref(rtdb, `inboxes/${currentUserId}/${chatId}`), true).catch(console.warn);
      });
    });
  }, [currentUserId, setChats, updateInboxState]);

  const flushPendingRefresh = useCallback(() => {
    if (pendingRefreshOnRoomCloseRef.current) {
      pendingRefreshOnRoomCloseRef.current = false;
      fetchChats(true, true);
    }
  }, [fetchChats]);

  useEffect(() => {
    if (chats.length === 0) {
      fetchChats();
    }

    let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        if ((window as any).currentChatUserId) {
          // User resumed directly inside an open ChatRoom; defer list RPC until they exit to chat list
          pendingRefreshOnRoomCloseRef.current = true;
          return;
        }
        fetchChats(true);
      }
    };
    
    const handleRefresh = () => {
      if ((window as any).currentChatUserId) {
        pendingRefreshOnRoomCloseRef.current = true;
        return;
      }
      if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer);
      refreshDebounceTimer = setTimeout(() => {
        refreshDebounceTimer = null;
        fetchChats(true, true);
      }, 250);
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('refreshChatList', handleRefresh);
    
    return () => {
      if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('refreshChatList', handleRefresh);
    };
  }, [fetchChats, chats.length]);

  const updateChatList = useCallback((updater: (prev: ChatListItemType[]) => ChatListItemType[] = (prev) => prev) => {
    const result = updater(chatsRef.current);
    result.sort((a, b) => {
      const timeA = a.lastMessage?.created_at ? new Date(a.lastMessage.created_at).getTime() : 0;
      const timeB = b.lastMessage?.created_at ? new Date(b.lastMessage.created_at).getTime() : 0;
      if (timeB !== timeA) return timeB - timeA;
      return (a.name || '').localeCompare(b.name || '');
    });
    setChats(result);
  }, [setChats]);

  return { 
    chats, 
    loading, 
    loadingMore, 
    hasMore, 
    fetchChats, 
    fetchMoreChats, 
    flushPendingRefresh,
    updateChatList, 
    inboxStates, 
    markChatAsSeenOptimistically 
  };
}
