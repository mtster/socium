import { useState, useEffect, useRef, useCallback } from 'react';
import { supabase } from '@/src/lib/supabase';
import { useStore } from '@/src/store/useStore';
import { logFeedActivity } from '@/src/lib/feed';

const ADMIN_ID = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2';
const INITIAL_CONNECTIONS_LIMIT = 10;
const CONNECTIONS_PAGE_SIZE = 7;

function sanitizeSearchTerm(q: string): string {
  return q.trim().replace(/[,().%*]/g, '');
}

export interface CachedConnectionsEntry {
  items: any[];
  totalCount: number;
  hasMore: boolean;
  offset: number;
  connectionStatus?: string | null;
  connectionId?: string | null;
  pendingRequests?: any[];
  time: number;
}

export interface PreloadedConnectionsInput {
  items: any[];
  totalCount: number;
  hasMore: boolean;
  offset: number;
  connectionStatus: string | null;
  connectionId: string | null;
}

let profileConnectionsCache: Record<string, CachedConnectionsEntry> = {};

function getCacheKey(profileId?: string, viewerId?: string): string {
  return `${viewerId || 'anon'}:${profileId || ''}`;
}

export function primeProfileConnectionsCache(
  profileId: string,
  viewerId: string | undefined,
  data: PreloadedConnectionsInput
) {
  if (!profileId) return;
  const key = getCacheKey(profileId, viewerId);
  profileConnectionsCache[key] = {
    items: data.items,
    totalCount: data.totalCount,
    hasMore: data.hasMore,
    offset: data.offset,
    connectionStatus: data.connectionStatus,
    connectionId: data.connectionId,
    time: Date.now(),
  };
}

export function clearProfileConnectionsCache() {
  profileConnectionsCache = {};
}

export function useConnections(
  profile: any,
  isOwnProfile: boolean,
  currentUserId?: string,
  preloaded?: PreloadedConnectionsInput
) {
  const cacheKey = getCacheKey(profile?.id, currentUserId);
  const cached = profile?.id ? profileConnectionsCache[cacheKey] : undefined;
  const initialData = preloaded || cached;

  const [connections, setConnections] = useState<any[]>(initialData?.items || []);
  const [connectionsTotalCount, setConnectionsTotalCount] = useState<number>(initialData?.totalCount || 0);
  const [hasMoreConnections, setHasMoreConnections] = useState<boolean>(initialData?.hasMore ?? false);
  const [isLoadingMoreConnections, setIsLoadingMoreConnections] = useState(false);

  const [pendingRequests, setPendingRequests] = useState<any[]>(cached?.pendingRequests || []);
  const [connectionStatus, setConnectionStatus] = useState<string | null>(
    preloaded ? preloaded.connectionStatus : (cached?.connectionStatus ?? null)
  );
  const [connectionId, setConnectionId] = useState<string | null>(
    preloaded ? preloaded.connectionId : (cached?.connectionId ?? null)
  );

  const offsetRef = useRef<number>(initialData?.offset || 0);
  const isFetchingMoreRef = useRef(false);

  const fetchConnections = useCallback(async () => {
    if (!currentUserId || !profile?.id) return;

    const key = getCacheKey(profile.id, currentUserId);

    const connsQuery = supabase
      .from('connections')
      .select('connection_id, profiles!connection_id(id, full_name, username, avatar_url)', { count: 'exact' })
      .eq('user_id', profile.id)
      .neq('connection_id', profile.id)
      .order('created_at', { ascending: false })
      .range(0, INITIAL_CONNECTIONS_LIMIT - 1);

    if (isOwnProfile) {
      const [
        { data: userConns, count, error: userConnsErr },
        { data: pending, error: pendingErr }
      ] = await Promise.all([
        connsQuery,
        supabase
          .from('connection_requests')
          .select('*, profiles!requester_id(id, full_name, username, avatar_url)')
          .eq('receiver_id', profile.id)
          .eq('status', 'pending')
      ]);

      let nextList = connections;
      let nextTotal = connectionsTotalCount;
      let nextMore = hasMoreConnections;
      let nextOffset = offsetRef.current;

      if (userConnsErr) {
        console.error('[useConnections] error fetching connections:', userConnsErr);
      } else {
        nextList = (userConns || []).map((c: any) => c.profiles).filter(Boolean);
        nextTotal = typeof count === 'number' ? count : nextList.length;
        nextOffset = userConns?.length || 0;
        nextMore = (userConns?.length || 0) === INITIAL_CONNECTIONS_LIMIT && nextOffset < nextTotal;

        offsetRef.current = nextOffset;
        setConnections(nextList);
        setConnectionsTotalCount(nextTotal);
        setHasMoreConnections(nextMore);
      }

      let nextPending = pendingRequests;
      if (pendingErr) {
        console.error('[useConnections] error fetching pending requests:', pendingErr);
      } else {
        nextPending = pending || [];
        setPendingRequests(nextPending);

        if (profile.id === currentUserId) {
          const hasUnseen = nextPending.some(r => r.is_seen === false) || false;
          if (useStore.getState().setPendingRequestsCount) {
            useStore.getState().setPendingRequestsCount(nextPending.length);
          }
          if (useStore.getState().setHasUnseenRequest) {
            useStore.getState().setHasUnseenRequest(hasUnseen);
          }
        }
      }

      if (!userConnsErr) {
        profileConnectionsCache[key] = {
          items: nextList,
          totalCount: nextTotal,
          hasMore: nextMore,
          offset: nextOffset,
          pendingRequests: nextPending,
          time: Date.now(),
        };
      }
    } else {
      const [
        { data: rel, error: relErr },
        { data: userConns, count, error: userConnsErr }
      ] = await Promise.all([
        supabase
          .from('connection_requests')
          .select('*')
          .or(`and(requester_id.eq.${currentUserId},receiver_id.eq.${profile.id}),and(requester_id.eq.${profile.id},receiver_id.eq.${currentUserId})`)
          .maybeSingle(),
        connsQuery
      ]);

      let nextStatus: string | null = connectionStatus;
      let nextConnId: string | null = connectionId;

      if (relErr) {
        console.error('[useConnections] error fetching relationship:', relErr);
      } else if (profile.id === ADMIN_ID) {
        nextStatus = 'accepted';
        nextConnId = null;
      } else if (!rel) {
        nextStatus = 'none';
        nextConnId = null;
      } else {
        nextConnId = rel.id;
        if (rel.status === 'accepted') {
          nextStatus = 'accepted';
        } else if (rel.status === 'pending') {
          nextStatus = rel.requester_id === currentUserId ? 'pending_sent' : 'pending_received';
        } else {
          nextStatus = 'none';
        }
      }
      setConnectionStatus(nextStatus);
      setConnectionId(nextConnId);

      if (userConnsErr) {
        console.error('[useConnections] error fetching other connections:', userConnsErr);
      } else {
        const list = (userConns || []).map((c: any) => c.profiles).filter(Boolean);
        const total = typeof count === 'number' ? count : list.length;
        const nextOffset = userConns?.length || 0;
        const more = (userConns?.length || 0) === INITIAL_CONNECTIONS_LIMIT && nextOffset < total;

        offsetRef.current = nextOffset;
        setConnections(list);
        setConnectionsTotalCount(total);
        setHasMoreConnections(more);

        profileConnectionsCache[key] = {
          items: list,
          totalCount: total,
          hasMore: more,
          offset: nextOffset,
          connectionStatus: nextStatus,
          connectionId: nextConnId,
          time: Date.now(),
        };
      }
    }
  }, [profile?.id, isOwnProfile, currentUserId]);

  const loadMoreConnections = useCallback(async () => {
    if (!profile?.id || isFetchingMoreRef.current || !hasMoreConnections) return;
    isFetchingMoreRef.current = true;
    setIsLoadingMoreConnections(true);

    try {
      const key = getCacheKey(profile.id, currentUserId);
      const from = offsetRef.current;
      const to = from + CONNECTIONS_PAGE_SIZE - 1;
      const { data, error } = await supabase
        .from('connections')
        .select('connection_id, profiles!connection_id(id, full_name, username, avatar_url)')
        .eq('user_id', profile.id)
        .neq('connection_id', profile.id)
        .order('created_at', { ascending: false })
        .range(from, to);

      if (error) {
        console.error('[useConnections] error loading more connections:', error);
        return;
      }

      const nextBatch = (data || []).map((c: any) => c.profiles).filter(Boolean);
      const nextOffset = from + (data?.length || 0);
      const more = (data?.length || 0) === CONNECTIONS_PAGE_SIZE;

      offsetRef.current = nextOffset;
      setHasMoreConnections(more);

      setConnections(prev => {
        const existingIds = new Set(prev.map(p => p.id));
        const merged = [...prev, ...nextBatch.filter(p => !existingIds.has(p.id))];
        const existingCache = profileConnectionsCache[key];
        profileConnectionsCache[key] = {
          items: merged,
          totalCount: existingCache?.totalCount ?? merged.length,
          hasMore: more,
          offset: nextOffset,
          connectionStatus: existingCache?.connectionStatus,
          connectionId: existingCache?.connectionId,
          pendingRequests: existingCache?.pendingRequests,
          time: Date.now(),
        };
        return merged;
      });
    } catch (err) {
      console.error('[useConnections] loadMoreConnections exception:', err);
    } finally {
      isFetchingMoreRef.current = false;
      setIsLoadingMoreConnections(false);
    }
  }, [profile?.id, currentUserId, hasMoreConnections]);

  const fetchBrowseConnectionsPage = useCallback(async (offset: number, limit: number) => {
    if (!profile?.id) return { items: [] as any[], hasMore: false, fetchedCount: 0 };
    const { data, error } = await supabase
      .from('connections')
      .select('connection_id, profiles!connection_id(id, full_name, username, avatar_url)')
      .eq('user_id', profile.id)
      .neq('connection_id', profile.id)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error('[useConnections] fetchBrowseConnectionsPage error:', error);
      return { items: [] as any[], hasMore: false, fetchedCount: 0 };
    }

    const items = (data || []).map((c: any) => c.profiles).filter(Boolean);
    const fetchedCount = data?.length || 0;
    return {
      items,
      hasMore: fetchedCount === limit,
      fetchedCount,
    };
  }, [profile?.id]);

  const searchConnectionsPage = useCallback(async (queryText: string, offset: number, limit: number) => {
    if (!profile?.id) return { items: [] as any[], hasMore: false, fetchedCount: 0 };
    const safeQ = sanitizeSearchTerm(queryText);
    if (!safeQ) return { items: [] as any[], hasMore: false, fetchedCount: 0 };

    const { data, error } = await supabase
      .from('connections')
      .select('connection_id, profiles!connection_id!inner(id, full_name, username, avatar_url)')
      .eq('user_id', profile.id)
      .neq('connection_id', profile.id)
      .or(`full_name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`, { referencedTable: 'profiles' })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error('[useConnections] searchConnectionsPage error:', error);
      return { items: [] as any[], hasMore: false, fetchedCount: 0 };
    }

    const items = (data || []).map((c: any) => c.profiles).filter(Boolean);
    const fetchedCount = data?.length || 0;
    return {
      items,
      hasMore: fetchedCount === limit,
      fetchedCount,
    };
  }, [profile?.id]);

  useEffect(() => {
    if (!profile?.id) return;
    const key = getCacheKey(profile.id, currentUserId);
    const entry = profileConnectionsCache[key];

    if (preloaded && (!entry || Date.now() - entry.time > 60000)) {
      primeProfileConnectionsCache(profile.id, currentUserId, preloaded);
      offsetRef.current = preloaded.offset;
      setConnections(preloaded.items);
      setConnectionsTotalCount(preloaded.totalCount);
      setHasMoreConnections(preloaded.hasMore);
      setConnectionStatus(preloaded.connectionStatus);
      setConnectionId(preloaded.connectionId);
      return;
    }

    if (entry && Date.now() - entry.time <= 60000) {
      offsetRef.current = entry.offset;
      setConnections(entry.items);
      setConnectionsTotalCount(entry.totalCount);
      setHasMoreConnections(entry.hasMore);
      if (!isOwnProfile && entry.connectionStatus !== undefined) {
        setConnectionStatus(entry.connectionStatus);
        setConnectionId(entry.connectionId ?? null);
      }
      if (isOwnProfile && entry.pendingRequests) {
        setPendingRequests(entry.pendingRequests);
      }
      if (isOwnProfile && !entry.pendingRequests) {
        fetchConnections();
      }
    } else {
      fetchConnections();
    }
  }, [profile?.id, currentUserId, isOwnProfile, preloaded, fetchConnections]);

  useEffect(() => {
    const handleConnectionsChanged = () => {
      profileConnectionsCache = {};
      offsetRef.current = 0;
      fetchConnections();
    };
    window.addEventListener('connectionsChanged', handleConnectionsChanged);
    return () => {
      window.removeEventListener('connectionsChanged', handleConnectionsChanged);
    };
  }, [fetchConnections]);

  const handleRequestConnection = async () => {
    try {
      const { data, error } = await supabase.from('connection_requests').insert({
        requester_id: currentUserId,
        receiver_id: profile.id,
        status: 'pending'
      }).select().single();
      
      if (error) throw error;
      
      if (data) {
        await logFeedActivity({
          activityType: 'connection_request',
          initiatorId: currentUserId!,
          connectionRequestId: data.id,
        });
      }
      
      profileConnectionsCache = {};
      offsetRef.current = 0;
      window.dispatchEvent(new CustomEvent('connectionsChanged'));
      
      setConnectionStatus('pending_sent');
      setConnectionId(data.id);

      try {
        const { data: senderInfo } = await supabase.from('profiles').select('full_name, username').eq('id', currentUserId).maybeSingle();
        const { data: pushRecs } = await supabase.from('push_subscriptions').select('endpoint').eq('user_id', profile.id);
        
        if (pushRecs && pushRecs.length > 0) {
          const tokens = pushRecs.map(r => r.endpoint);
          const senderName = senderInfo ? (senderInfo.full_name || senderInfo.username) : 'Someone';
          const workerUrl = import.meta.env.VITE_CLOUDFLARE_REQUEST_WORKER_URL || 'https://socium-request-notifications.brare-black.workers.dev/';
          
          fetch(workerUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sender_id: currentUserId,
              sender_name: senderName,
              receiver_id: profile.id,
              recipient_tokens: [{ userId: profile.id, tokens }]
            })
          }).catch(e => console.error("Cloudflare requests worker post error:", e));
        }
      } catch (e) {
        console.error("Failed to send connection request notification trigger:", e);
      }
    } catch (e: any) {
      alert(e.message);
    }
  };

  const handleAcceptConnection = async (id: string, requesterUserId?: string) => {
    try {
      let rId = requesterUserId;
      if (!rId) {
        const { data: reqData } = await supabase.from('connection_requests').select('requester_id').eq('id', id).maybeSingle();
        rId = reqData?.requester_id;
      }
      if (!rId) throw new Error("Could not identify requester ID");

      const { error: updateErr } = await supabase.from('connection_requests').update({ status: 'accepted' }).eq('id', id);
      if (updateErr) throw updateErr;

      const { error: insertOwnErr } = await supabase.from('connections').upsert({
        user_id: currentUserId,
        connection_id: rId
      }, { onConflict: 'user_id,connection_id' });
      if (insertOwnErr) {
        console.warn('[useConnections] error inserting own connection row:', insertOwnErr);
      }

      const { error: insertPeerErr } = await supabase.from('connections').upsert({
        user_id: rId,
        connection_id: currentUserId
      }, { onConflict: 'user_id,connection_id' });
      if (insertPeerErr) {
        console.warn('[useConnections] notice inserting peer connection row:', insertPeerErr);
      }
      
      profileConnectionsCache = {};
      offsetRef.current = 0;
      window.dispatchEvent(new CustomEvent('connectionsChanged'));
      window.dispatchEvent(new CustomEvent('refreshChatList'));

      if (isOwnProfile) {
        fetchConnections();
      } else {
        setConnectionStatus('accepted');
        fetchConnections();
      }
    } catch (e: any) {
      alert(e.message);
    }
  };

  const handleRemoveConnection = async (id: string, connectionProfileId?: string) => {
    try {
      profileConnectionsCache = {};
      offsetRef.current = 0;
      window.dispatchEvent(new CustomEvent('connectionsChanged'));

      const targetId = connectionProfileId || profile.id;
      if (targetId) {
        await supabase.from('connections')
          .delete()
          .or(`and(user_id.eq.${currentUserId},connection_id.eq.${targetId}),and(user_id.eq.${targetId},connection_id.eq.${currentUserId})`);
        
        await supabase.from('connection_requests')
          .delete()
          .or(`and(requester_id.eq.${currentUserId},receiver_id.eq.${targetId}),and(requester_id.eq.${targetId},receiver_id.eq.${currentUserId})`);
      }
      
      if (!isOwnProfile) {
        setConnectionStatus('none');
        setConnectionId(null);
      }
      fetchConnections();
    } catch (e: any) {
      alert(e.message);
    }
  };

  return {
    connections,
    connectionsTotalCount,
    hasMoreConnections,
    isLoadingMoreConnections,
    loadMoreConnections,
    fetchBrowseConnectionsPage,
    searchConnectionsPage,
    pendingRequests,
    connectionStatus,
    connectionId,
    fetchConnections,
    handleRequestConnection,
    handleAcceptConnection,
    handleRemoveConnection,
  };
}
