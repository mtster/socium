import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { supabase } from '@/src/lib/supabase';
import { Post } from '@/src/types';
import PostCard from './PostCard';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { useStore } from '../store/useStore';
import { logFeedActivity } from '@/src/lib/feed';

const playedInitialFeedWaveUsers = new Set<string>();

interface FeedProps {
  currentUserId: string;
  onUserClick: (userId: string) => void;
  activeTab: string;
}

export default function Feed({ currentUserId, onUserClick, activeTab }: FeedProps) {
  const prefersReducedMotion = useReducedMotion();
  const shouldPlayFirstLoadWaveRef = useRef(!playedInitialFeedWaveUsers.has(currentUserId));
  const { 
    feedPosts, 
    hasLoadedFeedPosts,
    isFetchingFeedPosts,
    fetchFeedPosts, 
    fetchMoreFeedPosts, 
    hasMoreFeedPosts, 
    isFetchingMoreFeedPosts 
  } = useStore();
  const [loading, setLoading] = useState(!hasLoadedFeedPosts && feedPosts.length === 0);
  const sentinelRef = React.useRef<HTMLDivElement>(null);

  const feedRootRef = React.useRef<HTMLDivElement>(null);

  const activeTabRef = React.useRef(activeTab);
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  useEffect(() => {
    if (!hasLoadedFeedPosts && feedPosts.length === 0) {
      fetchFeedPosts(currentUserId).then(() => {
        setLoading(false);
        (window as any).lastFeedFetchTime = Date.now();
      });
    } else {
      setLoading(false);
      // Background refresh only if older than 2 minutes to avoid CPU spikes and preserve scroll
      const lastFetch = (window as any).lastFeedFetchTime || 0;
      if (Date.now() - lastFetch > 120000) {
        fetchFeedPosts(currentUserId, true).then(() => {
          (window as any).lastFeedFetchTime = Date.now();
        });
      }
    }

    const scrollEl =
      (feedRootRef.current?.closest('[data-tab="feed"]') as HTMLElement | null) ||
      (document.querySelector('[data-tab="feed"]') as HTMLElement | null);

    if (scrollEl) {
      const savedPos = useStore.getState().feedScrollPos;
      if (savedPos > 0) {
        requestAnimationFrame(() => {
          scrollEl.scrollTop = savedPos;
        });
      }
    }

    const handleScroll = (e: Event) => {
      const target = e.currentTarget as HTMLElement;
      const isFeedActive = activeTabRef.current === 'feed' || (window as any).currentActiveTab === 'feed' || !(window as any).currentActiveTab;
      if (target && isFeedActive) {
        useStore.getState().setFeedScrollPos(target.scrollTop);

        // Infinite scroll pagination trigger
        if (target.scrollHeight - target.scrollTop - target.clientHeight < 800) {
          const state = useStore.getState();
          if (state.hasMoreFeedPosts && !state.isFetchingMoreFeedPosts) {
            state.fetchMoreFeedPosts(currentUserId);
          }
        }
      }
    };

    if (scrollEl) {
      scrollEl.addEventListener('scroll', handleScroll, { passive: true });
    }

    const handleResetTab = (e: any) => {
      if (e.detail?.tabId === 'feed') {
        if (scrollEl) scrollEl.scrollTo({ top: 0, behavior: 'smooth' });
        useStore.getState().setFeedScrollPos(0);
      }
    };
    window.addEventListener('resetTab', handleResetTab);
    return () => {
      if (scrollEl) {
        scrollEl.removeEventListener('scroll', handleScroll);
      }
      window.removeEventListener('resetTab', handleResetTab);
    };
  }, []);

  // IntersectionObserver for bottom sentinel to instantaneously trigger next page
  useEffect(() => {
    if (!sentinelRef.current || !hasMoreFeedPosts || loading) return;

    const scrollEl =
      (feedRootRef.current?.closest('[data-tab="feed"]') as HTMLElement | null) ||
      null;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && activeTabRef.current === 'feed') {
          const state = useStore.getState();
          if (state.hasMoreFeedPosts && !state.isFetchingMoreFeedPosts) {
            state.fetchMoreFeedPosts(currentUserId);
          }
        }
      },
      { root: scrollEl, rootMargin: '800px', threshold: 0 }
    );

    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [hasMoreFeedPosts, currentUserId, loading, feedPosts.length]);

  const handleLikePost = async (postId: string, isLiked: boolean) => {
    const { setFeedPosts } = useStore.getState();
    // Optimistic UI update
    setFeedPosts(feedPosts.map(p => {
      if (p.id === postId) {
        return {
          ...p,
          has_liked: !isLiked,
          likes_count: (p.likes_count || 0) + (isLiked ? -1 : 1)
        };
      }
      return p;
    }));
    
    try {
      if (isLiked) {
        const { error } = await supabase.from('likes').delete().eq('post_id', postId).eq('user_id', currentUserId);
        if (error) throw error;
        
        // Also remove from feed_activity table
        await supabase.from('feed_activity').delete().eq('post_id', postId).eq('initiator_id', currentUserId).eq('activity_type', 'like');
      } else {
        const { error } = await supabase.from('likes').insert({ post_id: postId, user_id: currentUserId });
        if (error) throw error;
        
        await logFeedActivity({
          activityType: 'like',
          initiatorId: currentUserId,
          postId: postId
        });
      }
    } catch (error) {
      // Revert on error
      fetchFeedPosts(currentUserId);
    }
  };

  const handleDeletePost = async (postId: string) => {
    if (!confirm('Are you sure you want to delete this post?')) return;
    
    try {
      const { error } = await supabase.from('posts').delete().eq('id', postId);
      if (error) throw error;
      const { setFeedPosts } = useStore.getState();
      setFeedPosts(feedPosts.filter(p => p.id !== postId));
    } catch (error: any) {
      alert(`Failed to delete: ${error.message}`);
    }
  };

  const showBreathingLoader = (loading && !hasLoadedFeedPosts) || isFetchingFeedPosts;
  const playFirstLoadWave = !showBreathingLoader && shouldPlayFirstLoadWaveRef.current && feedPosts.length > 0;

  useLayoutEffect(() => {
    if (!showBreathingLoader && feedPosts.length > 0) {
      playedInitialFeedWaveUsers.add(currentUserId);
      shouldPlayFirstLoadWaveRef.current = false;
    }
  }, [showBreathingLoader, feedPosts.length, currentUserId]);

  return (
    <div ref={feedRootRef} className="min-h-full relative">
      <AnimatePresence>
        {showBreathingLoader && (
          <motion.div
            key="feed-breathing-loader"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.35, ease: 'easeOut' }}
            className="feed-breathing-loader"
            role="status"
            aria-label="Loading feed"
          >
            <div className="feed-breathing-halo" />
            <div className="feed-breathing-crest" />
            <div className="feed-breathing-edge" />
          </motion.div>
        )}
      </AnimatePresence>

      <div className="pb-6 pt-0">
        {feedPosts.length > 0 ? (
          <>
            {feedPosts.map((post: Post, idx: number) => {
              const rowDelay = playFirstLoadWave ? 0.03 + Math.min(idx, 11) * 0.036 : undefined;
              return (
                <motion.div
                  key={post.id}
                  initial={prefersReducedMotion || rowDelay === undefined ? false : { opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={rowDelay !== undefined ? { duration: 0.36, delay: rowDelay, ease: [0.22, 1, 0.36, 1] } : undefined}
                >
                  <PostCard 
                    post={post} 
                    currentUserId={currentUserId}
                    onUserClick={onUserClick}
                    onDelete={handleDeletePost}
                    onLike={handleLikePost}
                    onRefetch={() => fetchFeedPosts(currentUserId, true)}
                  />
                </motion.div>
              );
            })}

            {/* Bottom Sentinel for instantaneous infinite scrolling */}
            <div ref={sentinelRef} className="h-6 w-full flex items-center justify-center">
              {isFetchingMoreFeedPosts && (
                <div className="w-5 h-5 border-2 border-white/20 border-t-white rounded-full animate-spin my-4" />
              )}
            </div>
          </>
        ) : !showBreathingLoader ? (
          <motion.div
            initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
            className="px-10 py-32 text-center"
          >
            <p className="text-white/40 font-medium">The feed is silent.</p>
            <p className="text-xs text-white/20 mt-1">Be the first to share a story.</p>
          </motion.div>
        ) : null}
      </div>
    </div>
  );
}
