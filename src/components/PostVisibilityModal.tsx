import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X, Search, Loader2 } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { Profile, PostVisibilityMode } from '@/src/types';
import { supabase } from '@/src/lib/supabase';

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

type VisibilityOptionMode = PostVisibilityMode | 'public';

interface PostVisibilityModalProps {
  isOpen: boolean;
  onClose: () => void;
  userId: string;
  initialMode: VisibilityOptionMode;
  initialAudience: string[];
  onSave: (mode: any, audience: string[]) => void;
  allowPublic?: boolean;
  contained?: boolean;
  itemLabel?: string;
}

export default function PostVisibilityModal({
  isOpen,
  onClose,
  userId,
  initialMode,
  initialAudience,
  onSave,
  allowPublic = false,
  contained = false,
  itemLabel = 'post',
}: PostVisibilityModalProps) {
  // iPhone-style tab switcher: optional 'public' + 'allow' (who can see) vs 'restrict' (who cannot see)
  const [activeTab, setActiveTab] = useState<'public' | 'allow' | 'restrict'>(
    allowPublic && initialMode === 'public'
      ? 'public'
      : initialMode === 'except_list'
      ? 'restrict'
      : 'allow'
  );

  const [allowedIds, setAllowedIds] = useState<string[]>(
    initialMode === 'allowed_list' ? initialAudience : []
  );
  const [restrictedIds, setRestrictedIds] = useState<string[]>(
    initialMode === 'except_list' ? initialAudience : []
  );

  const [searchQuery, setSearchQuery] = useState('');
  const [connections, setConnections] = useState<Profile[]>([]);
  const [hasMore, setHasMore] = useState(true);
  const [isLoadingInitial, setIsLoadingInitial] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const offsetRef = useRef(0);
  const isFetchingMoreRef = useRef(false);
  const activeRequestIdRef = useRef(0);

  // Sync state whenever modal opens or props change
  useEffect(() => {
    if (isOpen) {
      const mode = initialMode || 'all_connections';
      setActiveTab(
        allowPublic && mode === 'public'
          ? 'public'
          : mode === 'except_list'
          ? 'restrict'
          : 'allow'
      );
      setAllowedIds(mode === 'allowed_list' ? initialAudience : []);
      setRestrictedIds(mode === 'except_list' ? initialAudience : []);
      setSearchQuery('');
      offsetRef.current = 0;
      setHasMore(true);
      fetchInitialConnections('');
    }
  }, [isOpen, userId]);

  // Initial fetch: Limit 12 connections (browse or search)
  const fetchInitialConnections = useCallback(async (queryText: string) => {
    if (!userId) return;
    const reqId = ++activeRequestIdRef.current;
    setIsLoadingInitial(true);
    offsetRef.current = 0;
    isFetchingMoreRef.current = false;

    try {
      const safeQ = sanitizeSearchTerm(queryText);

      if (safeQ) {
        const { data, error } = await supabase
          .from('connections')
          .select('connection_id, profiles!connection_id!inner(id, full_name, username, avatar_url)')
          .eq('user_id', userId)
          .or(`full_name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`, { referencedTable: 'profiles' })
          .order('created_at', { ascending: false })
          .range(0, INITIAL_LIMIT - 1);

        if (reqId !== activeRequestIdRef.current) return;
        if (error) {
          console.error('Error searching connections:', error);
          return;
        }

        const loaded = (data || []).map((c: any) => c.profiles).filter(Boolean) as Profile[];
        setConnections(loaded);
        offsetRef.current = data?.length || 0;
        setHasMore((data?.length || 0) === INITIAL_LIMIT);
      } else {
        const { data, error } = await supabase
          .from('connections')
          .select('connection_id, profiles!connection_id(id, full_name, username, avatar_url)')
          .eq('user_id', userId)
          .order('created_at', { ascending: false })
          .range(0, INITIAL_LIMIT - 1);

        if (reqId !== activeRequestIdRef.current) return;
        if (error) {
          console.error('Error fetching initial connections:', error);
          return;
        }

        let loaded = (data || []).map((c: any) => c.profiles).filter(Boolean) as Profile[];

        // If there are initial audience IDs not yet in the first 12, fetch their profile info
        // so they display accurately in the selected list
        const missingIds = (initialAudience || []).filter(
          id => !loaded.some(p => p.id === id)
        );

        if (missingIds.length > 0) {
          const { data: missingProfiles } = await supabase
            .from('profiles')
            .select('id, full_name, username, avatar_url')
            .in('id', missingIds);

          if (reqId !== activeRequestIdRef.current) return;
          if (missingProfiles) {
            loaded = [...(missingProfiles as Profile[]), ...loaded];
          }
        }

        setConnections(loaded);
        offsetRef.current = data?.length || 0;
        setHasMore((data?.length || 0) === INITIAL_LIMIT);
      }
    } catch (err) {
      console.error('Failed to fetch initial connections:', err);
    } finally {
      if (reqId === activeRequestIdRef.current) {
        setIsLoadingInitial(false);
      }
    }
  }, [userId, initialAudience]);

  // Subsequent fetch: 8 connections per scrolldown gesture
  const fetchMoreConnections = useCallback(async () => {
    if (isFetchingMoreRef.current || !hasMore || isLoadingInitial || !userId) return;

    const reqId = activeRequestIdRef.current;
    isFetchingMoreRef.current = true;
    setIsLoadingMore(true);

    try {
      const nextOffset = offsetRef.current;
      const safeQ = sanitizeSearchTerm(searchQuery);

      const query = safeQ
        ? supabase
            .from('connections')
            .select('connection_id, profiles!connection_id!inner(id, full_name, username, avatar_url)')
            .eq('user_id', userId)
            .or(`full_name.ilike.%${safeQ}%,username.ilike.%${safeQ}%`, { referencedTable: 'profiles' })
            .order('created_at', { ascending: false })
            .range(nextOffset, nextOffset + NEXT_LIMIT - 1)
        : supabase
            .from('connections')
            .select('connection_id, profiles!connection_id(id, full_name, username, avatar_url)')
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .range(nextOffset, nextOffset + NEXT_LIMIT - 1);

      const { data, error } = await query;

      if (reqId !== activeRequestIdRef.current) return;
      if (error) {
        console.error('Error fetching more connections:', error);
        return;
      }

      const nextBatch = (data || []).map((c: any) => c.profiles).filter(Boolean) as Profile[];

      setConnections(prev => {
        const existingIds = new Set(prev.map(p => p.id));
        const unique = nextBatch.filter(p => !existingIds.has(p.id));
        return [...prev, ...unique];
      });

      offsetRef.current = nextOffset + (data?.length || 0);
      setHasMore((data?.length || 0) === NEXT_LIMIT);
    } catch (err) {
      console.error('Failed to load more connections:', err);
    } finally {
      isFetchingMoreRef.current = false;
      setIsLoadingMore(false);
    }
  }, [hasMore, isLoadingInitial, userId, searchQuery]);

  // Debounced server-side paginated search
  useEffect(() => {
    if (!isOpen || !userId) return;
    if (searchQuery === '') return;

    const timer = setTimeout(() => {
      fetchInitialConnections(searchQuery);
    }, 250);

    return () => clearTimeout(timer);
  }, [searchQuery, isOpen, userId, fetchInitialConnections]);

  const handleSearchChange = (val: string) => {
    setSearchQuery(val);
    if (val === '' && isOpen) {
      fetchInitialConnections('');
    }
  };

  // Infinite scroll trigger on scrolldown
  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    if (scrollHeight - scrollTop - clientHeight < 120) {
      fetchMoreConnections();
    }
  };

  const handleDone = () => {
    if (allowPublic && activeTab === 'public') {
      onSave('public', []);
    } else if (activeTab === 'allow') {
      if (allowedIds.length === 0) {
        onSave('all_connections', []);
      } else {
        onSave('allowed_list', allowedIds);
      }
    } else {
      // activeTab === 'restrict'
      if (restrictedIds.length === 0) {
        onSave('all_connections', []);
      } else {
        onSave('except_list', restrictedIds);
      }
    }
    onClose();
  };

  const toggleConnection = (id: string) => {
    if (activeTab === 'allow') {
      setAllowedIds(prev =>
        prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
      );
    } else {
      setRestrictedIds(prev =>
        prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
      );
    }
  };

  const isSelected = (id: string) => {
    return activeTab === 'allow'
      ? allowedIds.includes(id)
      : restrictedIds.includes(id);
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', damping: 26, stiffness: 220 }}
          className={contained ? "absolute inset-0 bg-black z-40 flex flex-col" : "fixed inset-0 bg-black z-[110] flex flex-col"}
        >
          {/* Header */}
          <div className={contained ? "flex items-center justify-between px-4 h-14 border-b border-white/10 shrink-0" : "flex items-center justify-between px-4 h-16 border-b border-white/10 shrink-0"}>
            <button
              type="button"
              onClick={onClose}
              className="text-white/60 active:scale-95 transition-transform p-1"
            >
              <X size={24} />
            </button>
            <h2 className="text-sm font-bold uppercase tracking-widest text-white/90">
              Select Audience
            </h2>
            <button
              type="button"
              onClick={handleDone}
              className="text-white font-bold text-sm active:scale-95 transition-transform px-2 py-1"
            >
              Done
            </button>
          </div>

          {/* iPhone-Style Tab Switcher */}
          <div className="px-4 pt-3 pb-2 shrink-0">
            <div className="p-1 bg-white/[0.08] rounded-2xl flex items-center border border-white/5 relative">
              {allowPublic && (
                <button
                  type="button"
                  onClick={() => setActiveTab('public')}
                  className={`flex-1 py-2 px-3 text-xs font-bold rounded-xl transition-all duration-200 text-center ${
                    activeTab === 'public'
                      ? 'bg-white text-black shadow-md'
                      : 'text-white/60 hover:text-white'
                  }`}
                >
                  Public
                </button>
              )}
              <button
                type="button"
                onClick={() => setActiveTab('allow')}
                className={`flex-1 py-2 px-3 text-xs font-bold rounded-xl transition-all duration-200 text-center ${
                  activeTab === 'allow'
                    ? 'bg-white text-black shadow-md'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                Allow
                {allowedIds.length > 0 && activeTab === 'allow' && (
                  <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-black/10 text-[10px]">
                    {allowedIds.length}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('restrict')}
                className={`flex-1 py-2 px-3 text-xs font-bold rounded-xl transition-all duration-200 text-center ${
                  activeTab === 'restrict'
                    ? 'bg-white text-black shadow-md'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                Restrict
                {restrictedIds.length > 0 && activeTab === 'restrict' && (
                  <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-black/10 text-[10px]">
                    {restrictedIds.length}
                  </span>
                )}
              </button>
            </div>
            <p className="text-[11px] text-white/40 px-1 mt-2 font-medium">
              {activeTab === 'public'
                ? `Anyone on Socium will be able to discover and view this ${itemLabel}.`
                : activeTab === 'allow'
                ? `Only selected connections will be able to view this ${itemLabel}.`
                : `All connections except the selected ones will be able to view this ${itemLabel}.`}
            </p>
          </div>

          {activeTab === 'public' ? (
            <div className="flex-1 flex flex-col items-center justify-center px-8 text-center">
              <div className="w-14 h-14 rounded-full bg-white/[0.06] border border-white/10 flex items-center justify-center mb-4">
                <div className="w-3 h-3 rounded-full bg-white" />
              </div>
              <p className="text-sm font-semibold text-white/90">Public on Socium</p>
              <p className="text-xs text-white/45 mt-1.5 max-w-[260px] leading-relaxed">
                Everyone exploring this area can see this {itemLabel} on the map. Tap Done to apply.
              </p>
            </div>
          ) : (
            <>
          {/* Search Bar (Uniform with Chat search bar) */}
          <div className="p-4 border-b border-white/10 shrink-0">
            <div className="relative">
              <Search
                size={18}
                className="absolute left-4 top-1/2 -translate-y-1/2 text-white/40 pointer-events-none"
              />
              <input
                type="text"
                placeholder="Search connections..."
                value={searchQuery}
                onChange={e => handleSearchChange(e.target.value)}
                className="w-full bg-white/5 border border-white/10 text-white placeholder:text-white/40 rounded-xl pl-12 pr-10 py-3 focus:outline-none focus:border-white/30 text-sm transition-all"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => handleSearchChange('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-white/40 hover:text-white p-1"
                >
                  <X size={16} />
                </button>
              )}
            </div>
          </div>

          {/* Connections List with Infinite Scroll (12 initial, 8 on scrolldown) */}
          <div
            onScroll={handleScroll}
            className="flex-1 overflow-y-auto p-4 space-y-2 no-scrollbar"
          >
            {/* Top All-Connections button (hidden while actively filtering via search) */}
            {!searchQuery.trim() && (activeTab === 'allow' ? (
              <button
                type="button"
                onClick={() => setAllowedIds([])}
                className="w-full flex items-center justify-between p-3 rounded-xl bg-white/5 active:bg-white/10 transition-colors"
              >
                <span className="font-bold text-white text-sm">All Connections</span>
                {allowedIds.length === 0 && (
                  <div className="w-3 h-3 rounded-full bg-white" />
                )}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setRestrictedIds([])}
                className="w-full flex items-center justify-between p-3 rounded-xl bg-white/5 active:bg-white/10 transition-colors"
              >
                <span className="font-bold text-white text-sm">All Connections</span>
                {restrictedIds.length === 0 && (
                  <div className="w-3 h-3 rounded-full bg-white" />
                )}
              </button>
            ))}

            {/* List of Connections */}
            {connections.map(c => {
              const selected = isSelected(c.id);
              const displayName = stripEmail(c.full_name || c.username) || 'Unknown';
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => toggleConnection(c.id)}
                  className="w-full flex items-center justify-between p-3 rounded-xl bg-white/5 active:bg-white/10 transition-colors text-left"
                >
                  <div className="flex items-center space-x-3 min-w-0">
                    <div className="w-8 h-8 rounded-full overflow-hidden bg-white/10 border border-white/10 shrink-0 flex items-center justify-center">
                      {c.avatar_url ? (
                        <img
                          src={c.avatar_url}
                          alt=""
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <span className="text-[10px] text-white/50 font-bold uppercase">
                          {displayName.charAt(0) || '?'}
                        </span>
                      )}
                    </div>
                    <span className="font-bold text-white/80 text-sm truncate">
                      {displayName}
                    </span>
                  </div>
                  {selected && (
                    <div className="w-3 h-3 rounded-full bg-white shrink-0 ml-3" />
                  )}
                </button>
              );
            })}

            {/* Empty state */}
            {!isLoadingInitial && connections.length === 0 && (
              <div className="text-center py-8 text-white/40 text-xs font-medium">
                {searchQuery.trim() ? 'No connections match your search.' : 'No connections found.'}
              </div>
            )}

            {/* Loading indicators */}
            {(isLoadingInitial || isLoadingMore) && (
              <div className="flex items-center justify-center py-4 space-x-2 text-white/50 text-xs">
                <Loader2 size={16} className="animate-spin" />
                <span>Loading connections...</span>
              </div>
            )}
          </div>
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
