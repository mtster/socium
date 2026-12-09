import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X, Search, Send } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { supabase } from '../lib/supabase';
import { useStore } from '../store/useStore';
import { checkRecipientPresenceAndNotify } from '../lib/presence';
import { renderClickableAndMentionText } from '../lib/utils';

const INITIAL_LIMIT = 12;
const NEXT_LIMIT = 8;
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

interface ShareTarget {
  id: string; // Profile ID for 1-on-1, or Group Chat ID for group
  name: string;
  avatar_url: string | null;
  isGroup: boolean;
}

export default function SharePostModal() {
  const { sharePost, setSharePost, profile } = useStore();
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [targets, setTargets] = useState<ShareTarget[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [sendingMap, setSendingMap] = useState<Record<string, boolean>>({});
  const [sentMap, setSentMap] = useState<Record<string, boolean>>({});

  const offsetRef = useRef(0);
  const connFallbackOffsetRef = useRef(0);
  const groupFallbackOffsetRef = useRef(0);
  const rpcAvailableRef = useRef<boolean | null>(null);
  const isFetchingMoreRef = useRef(false);
  const activeSearchIdRef = useRef(0);

  const fetchViaRpcPage = async (currentUserId: string, limit: number, offset: number): Promise<ShareTarget[] | null> => {
    try {
      const { data, error } = await supabase.rpc('get_user_chats', {
        p_user_id: currentUserId,
        p_limit: limit,
        p_offset: offset,
      });

      if (!error && Array.isArray(data)) {
        rpcAvailableRef.current = true;
        return (data as any[]).map((item) => ({
          id: item.id,
          name: stripEmail(item.name || item.profile?.full_name || item.profile?.username) || (item.isGroup ? 'Group Chat' : 'Unknown'),
          avatar_url: item.avatar_url || null,
          isGroup: Boolean(item.isGroup),
        }));
      }
      if (error) {
        console.warn('[SharePostModal] RPC get_user_chats notice:', error.message);
        rpcAvailableRef.current = false;
      }
    } catch (err) {
      console.warn('[SharePostModal] RPC call failed, falling back:', err);
      rpcAvailableRef.current = false;
    }
    return null;
  };

  const fetchFallbackBrowsePage = async (currentUserId: string, limit: number, isInitial: boolean): Promise<{ items: ShareTarget[]; maybeMore: boolean }> => {
    const connFrom = connFallbackOffsetRef.current;
    const grpFrom = groupFallbackOffsetRef.current;

    const [
      { data: userConns, error: connErr },
      { data: groupParts, error: grpErr },
      adminRes,
    ] = await Promise.all([
      supabase
        .from('connections')
        .select('connection_id, profiles!connection_id(id, full_name, username, avatar_url)')
        .eq('user_id', currentUserId)
        .order('created_at', { ascending: false })
        .range(connFrom, connFrom + limit - 1),
      supabase
        .from('group_chat_participants')
        .select('chat_id, group_chats(id, name, avatar_url)')
        .eq('user_id', currentUserId)
        .order('joined_at', { ascending: false })
        .range(grpFrom, grpFrom + limit - 1),
      isInitial && currentUserId !== ADMIN_ID
        ? supabase
            .from('profiles')
            .select('id, full_name, username, avatar_url')
            .eq('id', ADMIN_ID)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    if (connErr) console.error('[SharePostModal] failed to fetch connections:', connErr);
    if (grpErr) console.error('[SharePostModal] failed to fetch group chats:', grpErr);

    const connBatch = (userConns || []).map((c: any) => c.profiles).filter(Boolean);
    const grpBatch = (groupParts || []).map((g: any) => g.group_chats).filter(Boolean);

    connFallbackOffsetRef.current = connFrom + (userConns?.length || 0);
    groupFallbackOffsetRef.current = grpFrom + (groupParts?.length || 0);

    const items: ShareTarget[] = [];
    const seen = new Set<string>();

    if (adminRes?.data) {
      const a = adminRes.data;
      seen.add(a.id);
      items.push({
        id: a.id,
        name: stripEmail(a.full_name || a.username) || 'Socium',
        avatar_url: a.avatar_url || null,
        isGroup: false,
      });
    }

    for (const p of connBatch) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        items.push({
          id: p.id,
          name: stripEmail(p.full_name || p.username) || 'Unknown',
          avatar_url: p.avatar_url || null,
          isGroup: false,
        });
      }
    }

    for (const g of grpBatch) {
      if (!seen.has(g.id)) {
        seen.add(g.id);
        items.push({
          id: g.id,
          name: g.name || 'Group Chat',
          avatar_url: g.avatar_url || null,
          isGroup: true,
        });
      }
    }

    const maybeMore = (userConns?.length || 0) === limit || (groupParts?.length || 0) === limit;
    return { items: items.slice(0, limit), maybeMore };
  };

  const fetchSearchPage = async (currentUserId: string, rawQuery: string, limit: number, isInitial: boolean): Promise<{ items: ShareTarget[]; maybeMore: boolean }> => {
    const safeQ = sanitizeSearchTerm(rawQuery);
    if (!safeQ) {
      return { items: [], maybeMore: false };
    }

    const connFrom = connFallbackOffsetRef.current;
    const grpFrom = groupFallbackOffsetRef.current;

    const [
      { data: userConns, error: connErr },
      { data: groupParts, error: grpErr },
      adminRes,
    ] = await Promise.all([
      supabase
        .from('connections')
        .select('connection_id, profiles!connection_id!inner(id, full_name, username, avatar_url)')
        .eq('user_id', currentUserId)
        .or(`full_name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`, { referencedTable: 'profiles' })
        .order('created_at', { ascending: false })
        .range(connFrom, connFrom + limit - 1),
      supabase
        .from('group_chat_participants')
        .select('chat_id, group_chats!inner(id, name, avatar_url)')
        .eq('user_id', currentUserId)
        .ilike('group_chats.name', `%${safeQ}%`)
        .order('joined_at', { ascending: false })
        .range(grpFrom, grpFrom + limit - 1),
      isInitial && currentUserId !== ADMIN_ID
        ? supabase
            .from('profiles')
            .select('id, full_name, username, avatar_url')
            .eq('id', ADMIN_ID)
            .or(`full_name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    if (connErr) console.error('[SharePostModal] search connections error:', connErr);
    if (grpErr) console.error('[SharePostModal] search groups error:', grpErr);

    connFallbackOffsetRef.current = connFrom + (userConns?.length || 0);
    groupFallbackOffsetRef.current = grpFrom + (groupParts?.length || 0);

    const items: ShareTarget[] = [];
    const seen = new Set<string>();

    if (adminRes?.data) {
      const a = adminRes.data;
      seen.add(a.id);
      items.push({
        id: a.id,
        name: stripEmail(a.full_name || a.username) || 'Socium',
        avatar_url: a.avatar_url || null,
        isGroup: false,
      });
    }

    for (const row of (userConns || [])) {
      const p: any = row.profiles;
      if (p && !seen.has(p.id)) {
        seen.add(p.id);
        items.push({
          id: p.id,
          name: stripEmail(p.full_name || p.username) || 'Unknown',
          avatar_url: p.avatar_url || null,
          isGroup: false,
        });
      }
    }

    for (const row of (groupParts || [])) {
      const g: any = row.group_chats;
      if (g && !seen.has(g.id)) {
        seen.add(g.id);
        items.push({
          id: g.id,
          name: g.name || 'Group Chat',
          avatar_url: g.avatar_url || null,
          isGroup: true,
        });
      }
    }

    const maybeMore = (userConns?.length || 0) === limit || (groupParts?.length || 0) === limit;
    return { items, maybeMore };
  };

  const loadInitialTargets = useCallback(async (queryText: string) => {
    if (!profile?.id) return;
    const requestId = ++activeSearchIdRef.current;
    const currentUserId = profile.id;

    setLoading(true);
    setHasMore(true);
    offsetRef.current = 0;
    connFallbackOffsetRef.current = 0;
    groupFallbackOffsetRef.current = 0;
    isFetchingMoreRef.current = false;

    try {
      const trimmed = queryText.trim();
      if (trimmed) {
        const { items, maybeMore } = await fetchSearchPage(currentUserId, trimmed, INITIAL_LIMIT, true);
        if (requestId !== activeSearchIdRef.current) return;
        setTargets(items);
        setHasMore(maybeMore);
      } else {
        let items: ShareTarget[] | null = null;
        if (rpcAvailableRef.current !== false) {
          items = await fetchViaRpcPage(currentUserId, INITIAL_LIMIT, 0);
        }
        if (requestId !== activeSearchIdRef.current) return;

        if (items !== null) {
          setTargets(items);
          offsetRef.current = items.length;
          setHasMore(items.length === INITIAL_LIMIT);
        } else {
          const fallback = await fetchFallbackBrowsePage(currentUserId, INITIAL_LIMIT, true);
          if (requestId !== activeSearchIdRef.current) return;
          setTargets(fallback.items);
          setHasMore(fallback.maybeMore);
        }
      }
    } catch (err) {
      console.error('Error loading share targets:', err);
    } finally {
      if (requestId === activeSearchIdRef.current) {
        setLoading(false);
      }
    }
  }, [profile?.id]);

  const loadMoreTargets = useCallback(async () => {
    if (!profile?.id || isFetchingMoreRef.current || !hasMore || loading) return;
    const currentUserId = profile.id;
    const requestId = activeSearchIdRef.current;

    isFetchingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const trimmed = searchQuery.trim();
      if (trimmed) {
        const { items, maybeMore } = await fetchSearchPage(currentUserId, trimmed, NEXT_LIMIT, false);
        if (requestId !== activeSearchIdRef.current) return;
        setTargets((prev) => {
          const seen = new Set(prev.map((t) => t.id));
          return [...prev, ...items.filter((item) => !seen.has(item.id))];
        });
        setHasMore(maybeMore);
      } else if (rpcAvailableRef.current) {
        const nextOffset = offsetRef.current;
        const items = await fetchViaRpcPage(currentUserId, NEXT_LIMIT, nextOffset);
        if (requestId !== activeSearchIdRef.current) return;
        if (items !== null) {
          setTargets((prev) => {
            const seen = new Set(prev.map((t) => t.id));
            return [...prev, ...items.filter((item) => !seen.has(item.id))];
          });
          offsetRef.current = nextOffset + items.length;
          setHasMore(items.length === NEXT_LIMIT);
        } else {
          setHasMore(false);
        }
      } else {
        const fallback = await fetchFallbackBrowsePage(currentUserId, NEXT_LIMIT, false);
        if (requestId !== activeSearchIdRef.current) return;
        setTargets((prev) => {
          const seen = new Set(prev.map((t) => t.id));
          return [...prev, ...fallback.items.filter((item) => !seen.has(item.id))];
        });
        setHasMore(fallback.maybeMore);
      }
    } catch (err) {
      console.error('Error loading more share targets:', err);
    } finally {
      isFetchingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [profile?.id, hasMore, loading, searchQuery]);

  // Reset and load initial 12 when modal opens
  useEffect(() => {
    if (!sharePost || !profile?.id) return;
    setSearchQuery('');
    setSendingMap({});
    setSentMap({});
    loadInitialTargets('');
  }, [sharePost, profile?.id, loadInitialTargets]);

  // Debounced server-side paginated search
  useEffect(() => {
    if (!sharePost || !profile?.id) return;
    if (searchQuery === '') return;

    const timer = setTimeout(() => {
      loadInitialTargets(searchQuery);
    }, 250);

    return () => clearTimeout(timer);
  }, [searchQuery, sharePost, profile?.id, loadInitialTargets]);

  const handleSearchChange = (val: string) => {
    setSearchQuery(val);
    if (val === '' && sharePost && profile?.id) {
      loadInitialTargets('');
    }
  };

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    if (scrollHeight - scrollTop - clientHeight < 120) {
      loadMoreTargets();
    }
  };

  const handleClose = () => {
    setSharePost(null);
  };

  const handleSend = async (target: ShareTarget) => {
    if (sendingMap[target.id] || sentMap[target.id]) return;

    setSendingMap((prev) => ({ ...prev, [target.id]: true }));

    try {
      const currentUserId = profile!.id;

      // Insert message into the database.
      // Guard: We store 'Shared a post' rather than the post caption in messages.content.
      // If a recipient does not have permission to view the post, storing caption in
      // messages.content would leak the private post data both in the DB and push notifications.
      const { data: insertedMsg, error } = await supabase
        .from('messages')
        .insert({
          sender_id: currentUserId,
          receiver_id: target.isGroup ? null : target.id,
          group_chat_id: target.isGroup ? target.id : null,
          content: 'Shared a post',
          media_type: 'shared_post',
          metadata: {
            shared_post_id: sharePost?.id,
          },
        })
        .select()
        .single();

      if (error) throw error;

      // Update map to show "Sent" state
      setSentMap((prev) => ({ ...prev, [target.id]: true }));

      // If it's a 1-on-1 chat, manually trigger FCM and presence check
      if (!target.isGroup) {
        checkRecipientPresenceAndNotify(currentUserId, target.id, currentUserId, insertedMsg);
      }
    } catch (err) {
      console.error('Failed to send shared post:', err);
    } finally {
      setSendingMap((prev) => ({ ...prev, [target.id]: false }));
    }
  };

  const images = sharePost?.image_url?.split(',').filter(Boolean) || [];
  const hasImage = images.length > 0;

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {sharePost && profile?.id && (
        <motion.div 
          id="share-post-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.25 }}
          className="fixed inset-0 bg-black/80 backdrop-blur-md z-[999] flex items-center justify-center p-0 sm:p-4 md:p-6"
        >
          <motion.div 
            id="share-post-modal"
            initial={{ y: '100%', scale: 0.95 }}
            animate={{ y: 0, scale: 1 }}
            exit={{ y: '100%', scale: 0.95 }}
            transition={{ type: 'spring', damping: 30, stiffness: 280 }}
            className="w-full max-w-lg sm:h-[80vh] md:max-h-[80vh] h-full sm:border sm:border-white/10 sm:rounded-[28px] bg-black bg-gradient-to-b from-[#0e0e0e] to-black flex flex-col p-6 pt-[calc(1.5rem+env(safe-area-inset-top))] pb-[calc(1.5rem+env(safe-area-inset-bottom))] shadow-2xl overflow-hidden"
          >
            {/* Header */}
            <div className="flex items-center justify-between pb-4 border-b border-white/[0.08] mb-5">
              <h2 className="text-xs font-bold uppercase tracking-[0.2em] text-white/90">Share Post</h2>
              <button 
                onClick={handleClose}
                className="p-2 rounded-full text-white/50 hover:text-white hover:bg-white/5 transition-colors active:scale-95"
              >
                <X size={18} />
              </button>
            </div>

            {/* Mini Post Card Preview */}
            <div className="bg-white/[0.02] border border-white/[0.06] p-4 rounded-xl flex items-center gap-4 mb-5 select-none">
              {hasImage ? (
                <img 
                  src={images[0]} 
                  className="w-12 h-12 rounded-lg object-cover shrink-0 border border-white/10" 
                  alt="" 
                />
              ) : (
                <div className="w-12 h-12 bg-white/5 border border-white/[0.06] rounded-lg flex items-center justify-center shrink-0">
                  <Send size={18} className="text-white/30" />
                </div>
              )}
              <div className="flex-1 min-w-0">
                <p className="text-xs font-bold text-white/85 tracking-normal truncate">
                  {stripEmail(sharePost.profiles?.full_name || sharePost.profiles?.username) || 'Author'}
                </p>
                <div className="text-xs text-white/45 truncate mt-0.5 leading-normal">
                  {renderClickableAndMentionText(sharePost.caption || 'No caption text')}
                </div>
              </div>
            </div>

            {/* Search */}
            <div className="relative mb-5">
              <Search size={14} className="absolute left-4 top-1/2 -translate-y-1/2 text-white/30 pointer-events-none" />
              <input
                type="text"
                placeholder="Search conversations..."
                value={searchQuery}
                onChange={(e) => handleSearchChange(e.target.value)}
                className="w-full text-xs font-medium bg-white/[0.03] border border-white/[0.06] rounded-full py-2.5 pl-10 pr-9 text-white placeholder:text-white/20 focus:outline-none focus:border-white/20 focus:bg-white/[0.05] transition-all"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => handleSearchChange('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-white/40 hover:text-white p-1"
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {/* Chats List */}
            <div
              onScroll={handleScroll}
              className="flex-1 overflow-y-auto pr-1 space-y-2.5 custom-scrollbar scroll-smooth"
            >
              {loading ? (
                <div className="flex flex-col items-center justify-center py-20 gap-3">
                  <div className="w-6 h-6 border-2 border-white/10 border-t-white rounded-full animate-spin" />
                  <span className="text-xs text-white/30 font-medium">Loading conversations...</span>
                </div>
              ) : targets.length === 0 ? (
                <div className="text-center py-20 text-white/20 text-xs uppercase tracking-wider">
                  No conversations found
                </div>
              ) : (
                <>
                  {targets.map((target) => {
                    const sending = sendingMap[target.id];
                    const sent = sentMap[target.id];

                    return (
                      <div 
                        key={target.id} 
                        className="flex items-center justify-between py-2.5 px-3.5 hover:bg-white/[0.02] border border-white/[0.04] bg-white/[0.01] rounded-xl transition-all duration-200"
                      >
                        <div className="flex items-center gap-3.5 min-w-0">
                          <div className="w-10 h-10 rounded-full overflow-hidden bg-white/5 flex items-center justify-center shrink-0 border border-white/[0.08]">
                            {target.avatar_url ? (
                              <img 
                                src={target.avatar_url} 
                                className="w-full h-full object-cover" 
                                alt="" 
                              />
                            ) : (
                              <span className="text-xs text-white/45 font-bold uppercase p-1">
                                {target.name.charAt(0)}
                              </span>
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-white/90 tracking-tight truncate">
                              {target.name}
                            </p>
                            <p className="text-[10px] text-white/40 truncate mt-0.5">
                              {target.isGroup ? 'Group Chat' : 'Direct Message'}
                            </p>
                          </div>
                        </div>

                        {/* Send Button */}
                        <button
                          disabled={sending || sent}
                          onClick={() => handleSend(target)}
                          className={`h-8 min-w-[72px] px-3 rounded-lg text-[10px] font-bold tracking-wider uppercase active:scale-[0.97] border select-none flex items-center justify-center transition-all duration-300 ease-in-out ${
                            sent
                              ? 'bg-black text-white/40 border-white/10'
                              : sending
                                ? 'bg-white/5 text-white/20 border-transparent cursor-not-allowed'
                                : 'bg-white text-black border-transparent hover:bg-white/90 font-bold active:scale-95'
                          }`}
                        >
                          {sent ? (
                            'Sent'
                          ) : sending ? (
                            <span className="w-3.5 h-3.5 border-2 border-white/20 border-t-white rounded-full animate-spin" />
                          ) : (
                            'Send'
                          )}
                        </button>
                      </div>
                    );
                  })}
                  {loadingMore && (
                    <div className="flex items-center justify-center py-4 gap-2 text-white/40 text-xs">
                      <div className="w-4 h-4 border-2 border-white/10 border-t-white rounded-full animate-spin" />
                      <span>Loading more...</span>
                    </div>
                  )}
                </>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}
