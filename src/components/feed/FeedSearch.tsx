import React, { useState, useEffect, useRef, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { ArrowLeft, Search, X } from 'lucide-react';
import { supabase } from '@/src/lib/supabase';
import { Post } from '@/src/types';
import { logFeedActivity } from '@/src/lib/feed';
import { useStore } from '@/src/store/useStore';
import PostCard from '@/src/components/PostCard';

interface SearchUser {
  id: string;
  full_name: string | null;
  username: string | null;
  avatar_url: string | null;
}

interface SearchCacheEntry {
  users: SearchUser[];
  posts: Post[];
  hasMore: boolean;
}

interface FeedSearchProps {
  currentUserId: string;
  onClose: () => void;
  onUserClick: (userId: string) => void;
}

const PAGE_SIZE = 12;
const MAX_CACHE_ENTRIES = 30;
const DEBOUNCE_MS = 280;

export default function FeedSearch({ currentUserId, onClose, onUserClick }: FeedSearchProps) {
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState<SearchUser[]>([]);
  const [posts, setPosts] = useState<Post[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [hasSearchedOnce, setHasSearchedOnce] = useState(false);
  const [migrationMissing, setMigrationMissing] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const requestIdRef = useRef(0);
  const cacheRef = useRef<Map<string, SearchCacheEntry>>(new Map());
  const activeQueryRef = useRef('');

  // Auto-focus after pill expands cleanly
  useEffect(() => {
    const t = window.setTimeout(() => {
      inputRef.current?.focus({ preventScroll: true });
    }, 120);
    return () => window.clearTimeout(t);
  }, []);

  // Close on Escape key (desktop convenience)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const setCacheEntry = useCallback((key: string, entry: SearchCacheEntry) => {
    const cache = cacheRef.current;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, entry);
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
  }, []);

  const runSearch = useCallback(
    async (rawQuery: string, offset = 0, append = false) => {
      const trimmed = rawQuery.trim();
      const cacheKey = trimmed.toLowerCase();

      if (trimmed.length < 2) {
        requestIdRef.current += 1;
        activeQueryRef.current = '';
        setIsSearching(false);
        setIsLoadingMore(false);
        setHasSearchedOnce(false);
        setMigrationMissing(false);
        setSearchError(null);
        setUsers([]);
        setPosts([]);
        setHasMore(false);
        return;
      }

      if (!append) {
        const cached = cacheRef.current.get(cacheKey);
        if (cached) {
          requestIdRef.current += 1;
          activeQueryRef.current = trimmed;
          setUsers(cached.users);
          setPosts(cached.posts);
          setHasMore(cached.hasMore);
          setIsSearching(false);
          setHasSearchedOnce(true);
          setMigrationMissing(false);
          setSearchError(null);
          return;
        }
      }

      const myReqId = ++requestIdRef.current;
      activeQueryRef.current = trimmed;
      if (append) {
        setIsLoadingMore(true);
      } else {
        setIsSearching(true);
      }
      setSearchError(null);

      try {
        const { data, error } = await supabase.rpc('search_feed', {
          p_query: trimmed,
          p_limit: PAGE_SIZE,
          p_offset: offset,
        });

        if (myReqId !== requestIdRef.current) return;

        if (error) {
          const code = (error as any)?.code;
          const msg = error.message || '';
          if (code === '42883' || code === 'PGRST202' || msg.includes('search_feed')) {
            setMigrationMissing(true);
            setUsers([]);
            setPosts([]);
            setHasMore(false);
            setHasSearchedOnce(true);
            return;
          }
          throw error;
        }

        setMigrationMissing(false);
        const nextUsers: SearchUser[] = Array.isArray(data?.users) ? data.users : [];
        const nextPosts: Post[] = Array.isArray(data?.posts) ? data.posts : [];
        const nextHasMore = Boolean(data?.has_more);

        if (append) {
          setPosts((prev) => {
            const seen = new Set(prev.map((p) => p.id));
            const merged = [...prev, ...nextPosts.filter((p) => !seen.has(p.id))];
            setCacheEntry(cacheKey, {
              users,
              posts: merged,
              hasMore: nextHasMore,
            });
            return merged;
          });
        } else {
          setUsers(nextUsers);
          setPosts(nextPosts);
          setCacheEntry(cacheKey, {
            users: nextUsers,
            posts: nextPosts,
            hasMore: nextHasMore,
          });
          if (scrollRef.current) scrollRef.current.scrollTop = 0;
        }
        setHasMore(nextHasMore);
        setHasSearchedOnce(true);
      } catch (err: any) {
        if (myReqId !== requestIdRef.current) return;
        setSearchError(err?.message || 'Unable to search right now.');
        setHasSearchedOnce(true);
      } finally {
        if (myReqId === requestIdRef.current) {
          setIsSearching(false);
          setIsLoadingMore(false);
        }
      }
    },
    [setCacheEntry, users]
  );

  // Debounced search on query changes
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      requestIdRef.current += 1;
      activeQueryRef.current = '';
      setIsSearching(false);
      setIsLoadingMore(false);
      setHasSearchedOnce(false);
      setMigrationMissing(false);
      setSearchError(null);
      setUsers([]);
      setPosts([]);
      setHasMore(false);
      return;
    }

    // Serve cached result immediately with zero flicker
    const cached = cacheRef.current.get(trimmed.toLowerCase());
    if (cached) {
      requestIdRef.current += 1;
      activeQueryRef.current = trimmed;
      setUsers(cached.users);
      setPosts(cached.posts);
      setHasMore(cached.hasMore);
      setIsSearching(false);
      setHasSearchedOnce(true);
      setMigrationMissing(false);
      setSearchError(null);
      return;
    }

    const timer = window.setTimeout(() => {
      runSearch(trimmed, 0, false);
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, runSearch]);

  // Infinite scroll for matching posts
  useEffect(() => {
    if (!hasMore || isSearching || isLoadingMore || posts.length === 0) return;
    const node = sentinelRef.current;
    if (!node) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && activeQueryRef.current.length >= 2) {
          runSearch(activeQueryRef.current, posts.length, true);
        }
      },
      { root: scrollRef.current, rootMargin: '240px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, isSearching, isLoadingMore, posts.length, runSearch]);

  const handleLikePost = async (postId: string, isLiked: boolean) => {
    // Optimistically update local search results
    setPosts((prev) =>
      prev.map((p) =>
        p.id === postId
          ? {
              ...p,
              has_liked: !isLiked,
              likes_count: Math.max(0, (p.likes_count || 0) + (isLiked ? -1 : 1)),
            }
          : p
      )
    );

    // Sync Zustand main feed cache if present
    const { feedPosts, setFeedPosts } = useStore.getState();
    if (feedPosts.some((p) => p.id === postId)) {
      setFeedPosts(
        feedPosts.map((p) =>
          p.id === postId
            ? {
                ...p,
                has_liked: !isLiked,
                likes_count: Math.max(0, (p.likes_count || 0) + (isLiked ? -1 : 1)),
              }
            : p
        )
      );
    }

    // Update query cache entry too
    const key = activeQueryRef.current.toLowerCase();
    const cached = cacheRef.current.get(key);
    if (cached) {
      setCacheEntry(key, {
        ...cached,
        posts: cached.posts.map((p) =>
          p.id === postId
            ? {
                ...p,
                has_liked: !isLiked,
                likes_count: Math.max(0, (p.likes_count || 0) + (isLiked ? -1 : 1)),
              }
            : p
        ),
      });
    }

    try {
      if (isLiked) {
        const { error } = await supabase
          .from('likes')
          .delete()
          .eq('post_id', postId)
          .eq('user_id', currentUserId);
        if (error) throw error;
        await supabase
          .from('feed_activity')
          .delete()
          .eq('post_id', postId)
          .eq('initiator_id', currentUserId)
          .eq('activity_type', 'like');
      } else {
        const { error } = await supabase
          .from('likes')
          .insert({ post_id: postId, user_id: currentUserId });
        if (error) throw error;
        await logFeedActivity({
          activityType: 'like',
          initiatorId: currentUserId,
          postId,
        });
      }
    } catch {
      // Revert cleanly on error
      if (activeQueryRef.current.length >= 2) {
        cacheRef.current.delete(key);
        runSearch(activeQueryRef.current, 0, false);
      }
    }
  };

  const handleDeletePost = async (postId: string) => {
    try {
      const { error } = await supabase.from('posts').delete().eq('id', postId);
      if (error) throw error;

      setPosts((prev) => prev.filter((p) => p.id !== postId));
      const { feedPosts, setFeedPosts } = useStore.getState();
      if (feedPosts.some((p) => p.id === postId)) {
        setFeedPosts(feedPosts.filter((p) => p.id !== postId));
      }
      const key = activeQueryRef.current.toLowerCase();
      const cached = cacheRef.current.get(key);
      if (cached) {
        setCacheEntry(key, {
          ...cached,
          posts: cached.posts.filter((p) => p.id !== postId),
        });
      }
    } catch (err: any) {
      setSearchError(err?.message || 'Could not delete post.');
    }
  };

  const handleRefetch = () => {
    if (activeQueryRef.current.length >= 2) {
      cacheRef.current.delete(activeQueryRef.current.toLowerCase());
      runSearch(activeQueryRef.current, 0, false);
    }
  };

  const showResults = query.trim().length >= 2;
  const hasAnyResults = users.length > 0 || posts.length > 0;

  return (
    <motion.div
      key="feed-search-overlay"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      className="fixed inset-0 z-[95] bg-black flex flex-col overflow-hidden max-w-lg mx-auto"
    >
      {/* Header: Facebook-style expanding magnifying glass pill */}
      <div className="shrink-0 h-14 px-3 pt-[env(safe-area-inset-top)] box-content flex items-center gap-2 border-b border-white/10 bg-black/95 relative z-20">
        <button
          type="button"
          onClick={onClose}
          aria-label="Back to feed"
          className="w-9 h-9 rounded-full flex items-center justify-center text-white/85 hover:text-white hover:bg-white/10 active:scale-90 transition-all shrink-0"
        >
          <ArrowLeft size={21} />
        </button>

        <div className="flex-1 flex justify-end min-w-0">
          <motion.div
            initial={{ width: '40px', opacity: 0.85 }}
            animate={{ width: '100%', opacity: 1 }}
            exit={{ width: '40px', opacity: 0.6 }}
            transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            className="h-10 rounded-full bg-white/[0.10] border border-white/10 flex items-center px-3.5 gap-2.5 overflow-hidden focus-within:bg-white/[0.14] focus-within:border-white/25 transition-colors"
          >
            <Search size={17} className="text-white/55 shrink-0" />
            <input
              ref={inputRef}
              type="search"
              enterKeyHint="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && query.trim().length >= 2) {
                  e.preventDefault();
                  inputRef.current?.blur();
                  runSearch(query.trim(), 0, false);
                }
              }}
              placeholder="Search people & posts"
              className="flex-1 min-w-0 bg-transparent text-[15px] text-white placeholder:text-white/40 outline-none border-none [&::-webkit-search-cancel-button]:hidden"
            />
            {query.length > 0 && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus({ preventScroll: true });
                }}
                className="w-5 h-5 rounded-full bg-white/15 hover:bg-white/25 flex items-center justify-center text-white/80 shrink-0 active:scale-90 transition-all"
              >
                <X size={12} />
              </button>
            )}
          </motion.div>
        </div>
      </div>

      {/* Results area with overlaid breathing light (zero layout shift) */}
      <div className="flex-1 min-h-0 relative">
        <AnimatePresence>
          {isSearching && (
            <motion.div
              key="feed-search-breathing-loader"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.28, ease: 'easeOut' }}
              className="feed-breathing-loader"
              role="status"
              aria-label="Searching feed"
            >
              <div className="feed-breathing-halo" />
              <div className="feed-breathing-crest" />
              <div className="feed-breathing-edge" />
            </motion.div>
          )}
        </AnimatePresence>

        <div
          ref={scrollRef}
          className="h-full overflow-y-auto overscroll-contain no-scrollbar pb-[max(24px,env(safe-area-inset-bottom))]"
        >
          {!showResults ? (
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.22 }}
              className="px-8 py-24 text-center"
            >
              <p className="text-sm font-medium text-white/40">Search people & posts</p>
              <p className="text-xs text-white/22 mt-1.5">
                Works with partial words and typos too.
              </p>
            </motion.div>
          ) : migrationMissing ? (
            <div className="px-6 py-16 text-center">
              <p className="text-sm font-semibold text-white/80">Feed search isn&apos;t set up yet</p>
              <p className="text-xs text-white/40 mt-2 leading-relaxed max-w-xs mx-auto">
                Run <span className="font-mono text-white/70">MIGRATION_FEED_SEARCH.sql</span> in your Supabase SQL Editor to enable fast fuzzy search across people and posts.
              </p>
            </div>
          ) : searchError ? (
            <div className="px-6 py-16 text-center">
              <p className="text-sm text-white/60">{searchError}</p>
            </div>
          ) : hasAnyResults ? (
            <div className="pt-2">
              {/* Compact horizontal People strip */}
              {users.length > 0 && (
                <section className="pb-3 border-b border-white/10">
                  <div className="px-4 pt-2 pb-2.5 flex items-center justify-between">
                    <h2 className="text-[11px] font-bold uppercase tracking-widest text-white/45">
                      People
                    </h2>
                  </div>
                  <div className="flex items-start gap-3 px-4 overflow-x-auto no-scrollbar pb-1">
                    {users.map((u) => {
                      const displayName = u.full_name || u.username || 'User';
                      return (
                        <button
                          key={u.id}
                          type="button"
                          onClick={() => onUserClick(u.id)}
                          className="w-[70px] shrink-0 flex flex-col items-center gap-1.5 active:scale-95 transition-transform"
                        >
                          <div className="w-13 h-13 rounded-full overflow-hidden bg-white/10 border border-white/10 flex items-center justify-center">
                            {u.avatar_url ? (
                              <img
                                src={u.avatar_url}
                                alt={displayName}
                                className="w-full h-full object-cover"
                                loading="lazy"
                              />
                            ) : (
                              <span className="text-sm font-semibold text-white/55">
                                {displayName.charAt(0).toUpperCase()}
                              </span>
                            )}
                          </div>
                          <span className="w-full text-[11px] font-medium text-white/85 truncate text-center">
                            {displayName}
                          </span>
                          {u.username && (
                            <span className="w-full text-[10px] text-white/38 truncate text-center -mt-1">
                              @{u.username}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Matching Posts */}
              {posts.length > 0 && (
                <section>
                  {users.length > 0 && (
                    <div className="px-4 pt-4 pb-1">
                      <h2 className="text-[11px] font-bold uppercase tracking-widest text-white/45">
                        Posts
                      </h2>
                    </div>
                  )}
                  {posts.map((post) => (
                    <div key={post.id}>
                      <PostCard
                        post={post}
                        currentUserId={currentUserId}
                        onUserClick={onUserClick}
                        onDelete={handleDeletePost}
                        onLike={handleLikePost}
                        onRefetch={handleRefetch}
                        disableMountAnimation
                      />
                    </div>
                  ))}
                  <div ref={sentinelRef} className="h-8 w-full flex items-center justify-center">
                    {isLoadingMore && (
                      <div className="w-4 h-4 border-2 border-white/20 border-t-white rounded-full animate-spin my-3" />
                    )}
                  </div>
                </section>
              )}
            </div>
          ) : hasSearchedOnce && !isSearching ? (
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.2 }}
              className="px-8 py-24 text-center"
            >
              <p className="text-sm font-medium text-white/45">No matches found</p>
              <p className="text-xs text-white/25 mt-1">
                Try a different keyword or name.
              </p>
            </motion.div>
          ) : null}
        </div>
      </div>
    </motion.div>
  );
}
