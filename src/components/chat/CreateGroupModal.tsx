import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion } from 'motion/react';
import { X, Search, Check, Users } from 'lucide-react';
import { Profile } from '@/src/types';
import { supabase } from '@/src/lib/supabase';
import { ChatListItemType } from '@/src/types/chat';
import { toast } from 'react-hot-toast';

const INITIAL_LIMIT = 12;
const NEXT_LIMIT = 8;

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

interface CreateGroupModalProps {
  currentUserId: string;
  connections: ChatListItemType[];
  onClose: () => void;
  onGroupCreated: (chat: ChatListItemType) => void;
}

export function CreateGroupModal({ currentUserId, connections: _cachedConnections, onClose, onGroupCreated }: CreateGroupModalProps) {
  const [search, setSearch] = useState('');
  const [connectionsList, setConnectionsList] = useState<Profile[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [loadingList, setLoadingList] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [creating, setCreating] = useState(false);

  const offsetRef = useRef(0);
  const isFetchingMoreRef = useRef(false);
  const activeRequestIdRef = useRef(0);
  const selectedProfilesMapRef = useRef<Map<string, Profile>>(new Map());
  const scrollRef = useRef<HTMLDivElement>(null);

  const fetchConnectionsPage = useCallback(async (from: number, limit: number, queryText: string): Promise<Profile[]> => {
    const safeQ = sanitizeSearchTerm(queryText);

    let query = supabase
      .from('connections')
      .select('connection_id, profiles!connection_id!inner(id, full_name, username, avatar_url, bio, is_private, is_verified, last_seen, created_at, updated_at)')
      .eq('user_id', currentUserId)
      .neq('connection_id', currentUserId);

    if (safeQ) {
      query = query.or(`full_name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`, { referencedTable: 'profiles' });
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .range(from, from + limit - 1);

    if (error) {
      console.error('[CreateGroupModal] fetch connections error:', error);
      return [];
    }

    const profiles: Profile[] = [];
    const seen = new Set<string>();
    for (const row of (data || [])) {
      const rawProf: any = row.profiles;
      const p = (Array.isArray(rawProf) ? rawProf[0] : rawProf) as Profile | undefined;
      if (p && p.id !== currentUserId && !seen.has(p.id)) {
        seen.add(p.id);
        profiles.push(p);
      }
    }
    return profiles;
  }, [currentUserId]);

  // Debounced initial load for both browse (12) and search (12)
  useEffect(() => {
    if (!currentUserId) return;
    const reqId = ++activeRequestIdRef.current;
    const trimmed = search.trim();

    setLoadingList(true);
    setHasMore(true);
    offsetRef.current = 0;
    isFetchingMoreRef.current = false;

    const timer = setTimeout(async () => {
      try {
        const items = await fetchConnectionsPage(0, INITIAL_LIMIT, trimmed);
        if (activeRequestIdRef.current !== reqId) return;
        setConnectionsList(items);
        offsetRef.current = items.length;
        setHasMore(items.length === INITIAL_LIMIT);
        if (scrollRef.current) {
          scrollRef.current.scrollTop = 0;
        }
      } catch (err) {
        console.error('[CreateGroupModal] initial load error:', err);
        if (activeRequestIdRef.current === reqId) {
          setConnectionsList([]);
          setHasMore(false);
        }
      } finally {
        if (activeRequestIdRef.current === reqId) {
          setLoadingList(false);
        }
      }
    }, trimmed ? 250 : 0);

    return () => clearTimeout(timer);
  }, [search, currentUserId, fetchConnectionsPage]);

  const loadMoreConnections = useCallback(async () => {
    if (!currentUserId || isFetchingMoreRef.current || !hasMore || loadingList) {
      return;
    }

    const reqId = activeRequestIdRef.current;
    isFetchingMoreRef.current = true;
    setLoadingMore(true);

    try {
      const from = offsetRef.current;
      const items = await fetchConnectionsPage(from, NEXT_LIMIT, search.trim());
      if (activeRequestIdRef.current !== reqId) return;

      offsetRef.current = from + items.length;
      setConnectionsList(prev => {
        const existingIds = new Set(prev.map(p => p.id));
        const uniqueNew = items.filter(p => !existingIds.has(p.id));
        return [...prev, ...uniqueNew];
      });
      setHasMore(items.length === NEXT_LIMIT);
    } catch (err) {
      console.error('[CreateGroupModal] load more error:', err);
    } finally {
      isFetchingMoreRef.current = false;
      if (activeRequestIdRef.current === reqId) {
        setLoadingMore(false);
      }
    }
  }, [currentUserId, hasMore, loadingList, search, fetchConnectionsPage]);

  const handleListScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 220) {
      if (hasMore && !loadingMore && !loadingList) {
        loadMoreConnections();
      }
    }
  };

  const toggleSelect = (profileItem: Profile) => {
    const newSet = new Set(selectedIds);
    if (newSet.has(profileItem.id)) {
      newSet.delete(profileItem.id);
      selectedProfilesMapRef.current.delete(profileItem.id);
    } else {
      newSet.add(profileItem.id);
      selectedProfilesMapRef.current.set(profileItem.id, profileItem);
    }
    setSelectedIds(newSet);
  };

  const handleCreate = async () => {
    if (selectedIds.size === 0 || creating) return;
    setCreating(true);
    try {
      const { data: groupChat, error: groupError } = await supabase
        .from('group_chats')
        .insert({ admin_id: currentUserId, allow_member_edit: false })
        .select()
        .single();

      if (groupError) throw groupError;

      const participants = Array.from(selectedIds);
      participants.push(currentUserId);

      const partsInserts = participants.map(uid => ({
        chat_id: groupChat.id,
        user_id: uid,
      }));

      const { error: partError } = await supabase
        .from('group_chat_participants')
        .insert(partsInserts);

      if (partError) throw partError;

      const selectedProfiles = Array.from(selectedIds)
        .map(id => selectedProfilesMapRef.current.get(id) || connectionsList.find(c => c.id === id))
        .filter(Boolean) as Profile[];

      const groupTitle = selectedProfiles.length > 0
        ? selectedProfiles
            .slice(0, 3)
            .map(p => (stripEmail(p.full_name)?.split(' ')[0] || stripEmail(p.username) || 'Member'))
            .join(', ') + (selectedProfiles.length > 3 ? '...' : '')
        : 'Group Chat';

      const newGroupInfo: ChatListItemType = {
        id: groupChat.id,
        isGroup: true,
        name: groupTitle,
        avatar_url: null,
        unreadCount: 0,
        groupChat,
        participants: [...selectedProfiles, { id: currentUserId } as Profile],
      };

      onGroupCreated(newGroupInfo);
    } catch (e: any) {
      console.error('CreateGroup Error:', e);
      toast.error('Failed to create group: ' + (e.message || 'Unknown error'));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[40] bg-black pt-[calc(4rem+env(safe-area-inset-top))] pb-[calc(4.5rem+env(safe-area-inset-bottom))] flex flex-col justify-end sm:justify-center px-0 sm:px-4">
      <motion.div
        initial={{ y: '100%' }}
        animate={{ y: 0 }}
        exit={{ y: '100%' }}
        transition={{ type: 'spring', stiffness: 300, damping: 30 }}
        className="w-full sm:max-w-md bg-black sm:rounded-3xl overflow-hidden flex flex-col h-full border-t border-white/10 sm:border-white/10 mx-auto"
      >
        <div className="p-4 border-b border-white/10 flex items-center justify-between shrink-0">
          <h2 className="text-white font-bold text-lg flex items-center gap-2">
            <Users size={20} /> New Group Chat
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-2 bg-white/10 text-white rounded-full active:scale-95 transition-transform"
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>

        <div className="p-4 shrink-0">
          <div className="relative">
            <Search size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-white/40" />
            <input
              type="text"
              placeholder="Search connections..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              className={`w-full bg-white/5 border border-white/10 text-white placeholder:text-white/40 rounded-xl pl-12 py-3 focus:outline-none focus:border-white/30 transition-all text-sm ${
                search ? 'pr-10' : 'pr-4'
              }`}
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-white/40 hover:text-white transition-colors"
                aria-label="Clear search"
              >
                <X size={16} />
              </button>
            )}
          </div>
        </div>

        <div
          ref={scrollRef}
          onScroll={handleListScroll}
          className="flex-1 overflow-y-auto p-2 no-scrollbar [-webkit-overflow-scrolling:touch]"
        >
          {loadingList ? (
            <div className="flex justify-center py-10">
              <div className="w-5 h-5 border-2 border-white/20 border-t-white rounded-full animate-spin" />
            </div>
          ) : connectionsList.length === 0 ? (
            <div className="text-center text-white/40 mt-10 text-sm">No connections found</div>
          ) : (
            <>
              {connectionsList.map(c => {
                const displayName = stripEmail(c.full_name || c.username) || 'Unknown';
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => toggleSelect(c)}
                    className="w-full p-3 flex items-center gap-4 hover:bg-white/5 active:bg-white/5 rounded-xl transition-colors text-left"
                  >
                    <div className="w-12 h-12 rounded-full overflow-hidden bg-white/10 border border-white/10 shrink-0 relative">
                      {c.avatar_url ? (
                        <img src={c.avatar_url} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-sm font-medium text-white/50">
                          {(displayName.charAt(0) || '?').toUpperCase()}
                        </div>
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-bold text-white/90 truncate text-sm">{displayName}</p>
                    </div>
                    <div className="shrink-0 flex items-center justify-center w-6 h-6 rounded-full border border-white/30 transition-colors duration-200">
                      {selectedIds.has(c.id) && (
                        <div className="w-full h-full bg-white rounded-full flex items-center justify-center">
                          <Check size={14} className="text-black stroke-[3px]" />
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}

              {loadingMore && (
                <div className="py-4 flex justify-center">
                  <div className="w-5 h-5 border-2 border-white/20 border-t-white rounded-full animate-spin" />
                </div>
              )}
            </>
          )}
        </div>

        <div className="p-4 border-t border-white/10 shrink-0 bg-black">
          <button
            type="button"
            disabled={selectedIds.size === 0 || creating}
            onClick={handleCreate}
            className="w-full bg-white text-black font-bold rounded-xl py-3.5 flex items-center justify-center gap-2 disabled:opacity-50 transition-opacity"
          >
            {creating ? (
              <div className="w-5 h-5 border-2 border-black/20 border-t-black rounded-full animate-spin" />
            ) : (
              'Create Group'
            )}
          </button>
        </div>
      </motion.div>
    </div>
  );
}
