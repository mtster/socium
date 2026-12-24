import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Search as SearchIcon, X, User } from 'lucide-react';
import { supabase } from '@/src/lib/supabase';
import { motion, AnimatePresence } from 'motion/react';
import { Profile } from '@/src/types';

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

interface UserSearchModalProps {
  onClose: () => void;
  onUserClick: (userId: string) => void;
}

export default function UserSearchModal({ onClose, onUserClick }: UserSearchModalProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Profile[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  const offsetRef = useRef(0);
  const isFetchingMoreRef = useRef(false);
  const activeSearchIdRef = useRef(0);

  useEffect(() => {
    const safeQ = sanitizeSearchTerm(query);
    if (safeQ.length < 2) {
      activeSearchIdRef.current++;
      setResults([]);
      setLoading(false);
      setHasMore(false);
      offsetRef.current = 0;
      return;
    }

    const reqId = ++activeSearchIdRef.current;

    const searchUsers = async () => {
      setLoading(true);
      offsetRef.current = 0;
      isFetchingMoreRef.current = false;
      try {
        const { data, error } = await supabase
          .from('profiles')
          .select('id, full_name, username, avatar_url')
          .or(`username.ilike.%${safeQ}%,full_name.ilike.%${safeQ}%,email.ilike.%${safeQ}%`)
          .order('id', { ascending: true })
          .range(0, INITIAL_LIMIT - 1);

        if (reqId !== activeSearchIdRef.current) return;
        if (error) throw error;

        const list = (data || []) as Profile[];
        setResults(list);
        offsetRef.current = list.length;
        setHasMore(list.length === INITIAL_LIMIT);
      } catch (err) {
        console.error(err);
      } finally {
        if (reqId === activeSearchIdRef.current) {
          setLoading(false);
        }
      }
    };

    const debounce = setTimeout(searchUsers, 300);
    return () => clearTimeout(debounce);
  }, [query]);

  const loadMoreUsers = useCallback(async () => {
    const safeQ = sanitizeSearchTerm(query);
    if (safeQ.length < 2 || isFetchingMoreRef.current || !hasMore || loading) return;

    const reqId = activeSearchIdRef.current;
    isFetchingMoreRef.current = true;
    setLoadingMore(true);

    try {
      const from = offsetRef.current;
      const to = from + NEXT_LIMIT - 1;
      const { data, error } = await supabase
        .from('profiles')
        .select('id, full_name, username, avatar_url')
        .or(`username.ilike.%${safeQ}%,full_name.ilike.%${safeQ}%,email.ilike.%${safeQ}%`)
        .order('id', { ascending: true })
        .range(from, to);

      if (reqId !== activeSearchIdRef.current) return;
      if (error) throw error;

      const batch = (data || []) as Profile[];
      setResults(prev => {
        const seen = new Set(prev.map(u => u.id));
        return [...prev, ...batch.filter(u => !seen.has(u.id))];
      });
      offsetRef.current = from + batch.length;
      setHasMore(batch.length === NEXT_LIMIT);
    } catch (err) {
      console.error(err);
    } finally {
      isFetchingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [query, hasMore, loading]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    if (scrollHeight - scrollTop - clientHeight < 120) {
      loadMoreUsers();
    }
  };

  return createPortal(
    <motion.div 
      initial={{ opacity: 0, y: 50 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 50 }}
      className="fixed inset-0 z-[500] bg-black flex flex-col"
    >
      <div className="flex items-center px-4 h-16 pt-[env(safe-area-inset-top)] border-b border-white/10 shrink-0">
        <div className="flex-1 relative flex items-center">
          <SearchIcon size={18} className="absolute left-3 text-white/40 pointer-events-none" />
          <input 
            autoFocus
            type="text" 
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search for connections..." 
            className="w-full bg-white/5 border border-white/10 rounded-full h-10 pl-10 pr-9 text-sm focus:outline-none focus:ring-1 focus:ring-white/20 transition-all font-medium text-white"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-3 text-white/40 hover:text-white p-1"
            >
              <X size={15} />
            </button>
          )}
        </div>
        <button onClick={onClose} className="ml-4 text-white/60 active:scale-95 transition-transform p-2">
          Cancel
        </button>
      </div>

      <div className="relative flex-1 min-h-0 flex flex-col">
        <AnimatePresence>
          {loading && (
            <motion.div
              key="user-search-breathing-loader"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.2 }}
              className="absolute top-0 left-0 right-0 z-10 pointer-events-none"
            >
              <div className="feed-breathing-loader" role="status" aria-label="Searching users">
                <div className="feed-breathing-halo" />
                <div className="feed-breathing-crest" />
                <div className="feed-breathing-edge" />
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <div onScroll={handleScroll} className="flex-1 overflow-y-auto px-4 py-6">
          {!loading && query.trim().length >= 2 && results.length === 0 && (
            <div className="text-center text-white/40 text-sm py-10">No users found.</div>
          )}

          <div className="space-y-4">
          {results.map((user) => (
            <div 
              key={user.id} 
              className="flex items-center space-x-4 p-3 rounded-2xl hover:bg-white/5 active:bg-white/10 transition-colors cursor-pointer"
              onClick={() => {
                onClose();
                onUserClick(user.id);
              }}
            >
              <div className="w-12 h-12 rounded-full overflow-hidden bg-white/10 border border-white/10 shrink-0 flex items-center justify-center">
                {user.avatar_url ? (
                  <img src={user.avatar_url} alt="" className="w-full h-full object-cover" />
                ) : (
                  <User size={24} className="text-white/40" />
                )}
              </div>
              <div>
                <p className="font-bold text-sm text-white">{stripEmail(user.full_name || user.username)}</p>
              </div>
            </div>
          ))}
        </div>

          {loadingMore && (
            <div className="flex items-center justify-center py-4 gap-2 text-white/40 text-xs">
              <div className="w-4 h-4 border-2 border-white/20 border-t-white rounded-full animate-spin" />
              <span>Loading more...</span>
            </div>
          )}
        </div>
      </div>
    </motion.div>,
    document.body
  );
}
