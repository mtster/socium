import React, { useState, useEffect } from 'react';
import { supabase } from '@/src/lib/supabase';
import { motion, AnimatePresence } from 'motion/react';
import { ArrowLeft, Heart, MessageSquare, Plus, UserPlus, Image as ImageIcon, User } from 'lucide-react';
import { useStore } from '@/src/store/useStore';
import { formatDate, renderClickableAndMentionText } from '@/src/lib/utils';
import PostCard from '@/src/components/PostCard';
import { rtdb } from '@/src/lib/firebase';
import { ref, set } from 'firebase/database';
import { isPostVisibleToUser } from '@/src/lib/visibility';
import { AudioCallBanner } from '@/src/components/chat/AudioCallBanner';
import { clearFeedNotifications, clearPostNotifications } from '@/src/lib/notificationCleanup';

interface FeedInboxProps {
  currentUserId: string;
  onBack: () => void;
  onUserClick: (userId: string) => void;
}

export default function FeedInbox({ currentUserId, onBack, onUserClick }: FeedInboxProps) {
  const [activities, setActivities] = useState<any[]>([]);
  const [seenIds, setSeenIds] = useState<Set<string>>(new Set());
  const [baseTimestamp, setBaseTimestamp] = useState<string>(new Date(0).toISOString());
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const oldestCursorRef = React.useRef<string | null>(null);
  const contextIdsRef = React.useRef<{ connectionIds: string[], myPostIds: string[], myRequestIds: string[] }>({
    connectionIds: [],
    myPostIds: [],
    myRequestIds: []
  });
  const sentinelRef = React.useRef<HTMLDivElement>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);

  const [activePost, setActivePost] = useState<any | null>(null);
  const [activeComment, setActiveComment] = useState<any | null>(null);

  const { feedUnseenCount, setFeedUnseenCount } = useStore();

  useEffect(() => {
    if (activePost?.id) {
      clearPostNotifications(activePost.id);
    }
  }, [activePost?.id]);

  useEffect(() => {
    fetchInboxData();
    clearFeedNotifications();
    if (rtdb && currentUserId) {
      set(ref(rtdb, `feed/${currentUserId}`), "").catch((err) => {
        console.warn("Failed to clear RTDB feed node on inbox open:", err);
      });
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        clearFeedNotifications();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [currentUserId]);

  useEffect(() => {
    const handleOpenActivityId = (e: any) => {
      const actId = e.detail?.activityId;
      if (actId) {
        const fetchAndOpenActivity = async () => {
          const { data } = await supabase.from('feed_activity').select('*').eq('id', actId).single();
          if (data) {
            handleActivityClick(data);
          }
        };
        fetchAndOpenActivity();
      }
    };
    window.addEventListener('openActivityId', handleOpenActivityId);
    return () => window.removeEventListener('openActivityId', handleOpenActivityId);
  }, [currentUserId, seenIds, baseTimestamp, activities]);

  const fetchInboxData = async () => {
    try {
      setLoading(true);

      const storeState = useStore.getState();
      const cachedBase = storeState.profile?.id === currentUserId ? storeState.profile.base_timestamp : undefined;

      // Concurrently fetch missing profile config, seen activities, connections, my posts, and my connection requests in one batch
      const [profRes, seenRes, connIds, myPostsRes, myRequestsRes] = await Promise.all([
        cachedBase !== undefined
          ? Promise.resolve({ data: { base_timestamp: cachedBase } })
          : supabase.from('profiles').select('base_timestamp').eq('id', currentUserId).maybeSingle(),
        supabase.from('seen_activities').select('activity_id').eq('user_id', currentUserId),
        storeState.fetchConnectionIds(currentUserId),
        supabase.from('posts').select('id').eq('user_id', currentUserId),
        supabase.from('connection_requests').select('id').eq('receiver_id', currentUserId)
      ]);

      const bTS = profRes.data?.base_timestamp || new Date(0).toISOString();
      setBaseTimestamp(bTS);

      const sIds = new Set<string>((seenRes.data || []).map((s: any) => s.activity_id));
      setSeenIds(sIds);
      const connectionIds = Array.from(new Set([
        currentUserId,
        '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2', // Admin
        '00000000-0000-0000-0000-000000000001', // Bot
        ...connIds
      ]));

      // 4. Query activities using highly targeted parallel queries to ensure free-tier speed and accuracy:
      const myPostIds = (myPostsRes.data || []).map(p => p.id);
      const myRequestIds = (myRequestsRes.data || []).map(r => r.id);

      // Save context IDs for subsequent paginated loads
      contextIdsRef.current = { connectionIds, myPostIds, myRequestIds };

      // Initial load: fetch up to 15 items per category, merge and take top 15
      const INITIAL_LIMIT = 15;
      const queries = [];

      // Query likes/comments on my posts
      if (myPostIds.length > 0) {
        queries.push(
          supabase
            .from('feed_activity')
            .select('*, initiator:profiles!feed_activity_initiator_id_fkey(*)')
            .in('activity_type', ['like', 'comment'])
            .in('post_id', myPostIds)
            .order('created_at', { ascending: false })
            .limit(INITIAL_LIMIT)
        );
      }

      // Query tagged/mentioned activities for currentUserId
      queries.push(
        supabase
          .from('feed_activity')
          .select('*, post:posts(*), initiator:profiles!feed_activity_initiator_id_fkey(*)')
          .contains('tagged_user_ids', [currentUserId])
          .order('created_at', { ascending: false })
          .limit(INITIAL_LIMIT)
      );

      // Query connection requests meant for me
      if (myRequestIds.length > 0) {
        queries.push(
          supabase
            .from('feed_activity')
            .select('*, initiator:profiles!feed_activity_initiator_id_fkey(*)')
            .eq('activity_type', 'connection_request')
            .in('connection_request_id', myRequestIds)
            .order('created_at', { ascending: false })
            .limit(INITIAL_LIMIT)
        );
      }

      // Query posts created by my connections (the feed updates)
      if (connectionIds.length > 0) {
        queries.push(
          supabase
            .from('feed_activity')
            .select('*, post:posts(*), initiator:profiles!feed_activity_initiator_id_fkey(*)')
            .in('activity_type', ['post', 'profile_picture'])
            .in('initiator_id', connectionIds)
            .order('created_at', { ascending: false })
            .limit(INITIAL_LIMIT)
        );
      }

      const results = await Promise.all(queries);
      
      // Combine all activities, filter duplicates, and sort by created_at descending
      const allFetched: any[] = [];
      const seenActivityIds = new Set<string>();

      results.forEach(res => {
        if (res.data) {
          res.data.forEach((act: any) => {
            if (act.activity_type === 'profile_picture' && !act.post_id) {
              return;
            }
            // Check post visibility: hide if post is not viewable by current user
            if (act.activity_type === 'post' || act.activity_type === 'profile_picture') {
              const postObj = Array.isArray(act.post) ? act.post[0] : (act.post || (Array.isArray(act.posts) ? act.posts[0] : act.posts));
              if (!postObj || !isPostVisibleToUser(postObj, currentUserId, true)) {
                return;
              }
            }
            if (!seenActivityIds.has(act.id)) {
              seenActivityIds.add(act.id);
              allFetched.push(act);
            }
          });
        }
      });

      // Filter out own activities
      const filtered = allFetched.filter((act: any) => act.initiator_id !== currentUserId);

      // Sort by created_at desc
      filtered.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

      // Limit initial list to exactly 15 activities
      const initial15 = filtered.slice(0, INITIAL_LIMIT);
      setActivities(initial15);

      if (initial15.length > 0) {
        oldestCursorRef.current = initial15[initial15.length - 1].created_at;
        setHasMore(filtered.length >= INITIAL_LIMIT);
      } else {
        oldestCursorRef.current = null;
        setHasMore(false);
      }
    } catch (err) {
      console.error('Error loading inbox activities:', err);
    } finally {
      setLoading(false);
    }
  };

  const fetchMoreActivities = async () => {
    if (loadingMore || !hasMore || !oldestCursorRef.current) return;

    try {
      setLoadingMore(true);
      const cursor = oldestCursorRef.current;
      const { connectionIds, myPostIds, myRequestIds } = contextIdsRef.current;
      const PAGE_SIZE = 5;

      const queries = [];

      // Query likes/comments on my posts
      if (myPostIds.length > 0) {
        queries.push(
          supabase
            .from('feed_activity')
            .select('*, initiator:profiles!feed_activity_initiator_id_fkey(*)')
            .in('activity_type', ['like', 'comment'])
            .in('post_id', myPostIds)
            .lt('created_at', cursor)
            .order('created_at', { ascending: false })
            .limit(PAGE_SIZE)
        );
      }

      // Query tagged/mentioned activities for currentUserId
      queries.push(
        supabase
          .from('feed_activity')
          .select('*, post:posts(*), initiator:profiles!feed_activity_initiator_id_fkey(*)')
          .contains('tagged_user_ids', [currentUserId])
          .lt('created_at', cursor)
          .order('created_at', { ascending: false })
          .limit(PAGE_SIZE)
      );

      // Query connection requests meant for me
      if (myRequestIds.length > 0) {
        queries.push(
          supabase
            .from('feed_activity')
            .select('*, initiator:profiles!feed_activity_initiator_id_fkey(*)')
            .eq('activity_type', 'connection_request')
            .in('connection_request_id', myRequestIds)
            .lt('created_at', cursor)
            .order('created_at', { ascending: false })
            .limit(PAGE_SIZE)
        );
      }

      // Query posts created by my connections
      if (connectionIds.length > 0) {
        queries.push(
          supabase
            .from('feed_activity')
            .select('*, post:posts(*), initiator:profiles!feed_activity_initiator_id_fkey(*)')
            .in('activity_type', ['post', 'profile_picture'])
            .in('initiator_id', connectionIds)
            .lt('created_at', cursor)
            .order('created_at', { ascending: false })
            .limit(PAGE_SIZE)
        );
      }

      const results = await Promise.all(queries);

      const existingIds = new Set(activities.map(a => a.id));
      const newlyFetched: any[] = [];

      results.forEach(res => {
        if (res.data) {
          res.data.forEach((act: any) => {
            if (act.activity_type === 'profile_picture' && !act.post_id) return;
            if (act.initiator_id === currentUserId) return;
            // Check post visibility: hide if post is not viewable by current user
            if (act.activity_type === 'post' || act.activity_type === 'profile_picture') {
              const postObj = Array.isArray(act.post) ? act.post[0] : (act.post || (Array.isArray(act.posts) ? act.posts[0] : act.posts));
              if (!postObj || !isPostVisibleToUser(postObj, currentUserId, true)) {
                return;
              }
            }
            if (!existingIds.has(act.id)) {
              existingIds.add(act.id);
              newlyFetched.push(act);
            }
          });
        }
      });

      newlyFetched.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

      // Take the next 5
      const next5 = newlyFetched.slice(0, PAGE_SIZE);

      if (next5.length > 0) {
        setActivities(prev => [...prev, ...next5]);
        oldestCursorRef.current = next5[next5.length - 1].created_at;
        setHasMore(next5.length === PAGE_SIZE);
      } else {
        setHasMore(false);
      }
    } catch (err) {
      console.error('Error fetching more inbox activities:', err);
    } finally {
      setLoadingMore(false);
    }
  };

  // Infinite scroll listener for feed inbox container
  const handleContainerScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const target = e.currentTarget;
    if (target.scrollHeight - target.scrollTop - target.clientHeight < 300) {
      if (hasMore && !loadingMore && !loading) {
        fetchMoreActivities();
      }
    }
  };

  // Sentinel intersection observer for seamless bottom trigger
  useEffect(() => {
    if (!sentinelRef.current || !hasMore || loading) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          if (hasMore && !loadingMore) {
            fetchMoreActivities();
          }
        }
      },
      { root: containerRef.current, rootMargin: '200px', threshold: 0 }
    );

    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, loading, activities.length]);

  const handleActivityClick = async (activity: any) => {
    const isUnseen = activity.created_at > baseTimestamp && !seenIds.has(activity.id);

    if (activity.activity_type === 'connection_request') {
      onUserClick(activity.initiator_id);
    } else if (activity.post_id) {
      // If it is a comment, fetch the comment details
      if (activity.activity_type === 'comment' && activity.comment_id) {
        try {
          const { data: comm } = await supabase
            .from('comments')
            .select('*, profiles(*)')
            .eq('id', activity.comment_id)
            .maybeSingle();
          if (comm) {
            setActiveComment(comm);
          } else {
            setActiveComment(null);
          }
        } catch (err) {
          console.error('Failed to fetch comment:', err);
          setActiveComment(null);
        }
      } else {
        setActiveComment(null);
      }

      // Optimistically use a cached post if available to trigger instant animation
      const cached = useStore.getState().feedPosts.find(p => p.id === activity.post_id);
      if (cached) {
        setActivePost(cached);
      } else {
        // Fallback: set a temporary loading object to trigger the slide-in
        setActivePost({ id: activity.post_id, _isLoading: true });
      }

      // Fetch fresh post details to display
      (async () => {
        try {
          const { data: postItem } = await supabase
            .from('posts')
            .select(`
              *,
              profiles(*),
              likes(user_id),
              comments(id)
            `)
            .eq('id', activity.post_id)
            .maybeSingle();
          
          if (postItem) {
            const isConn = (contextIdsRef.current.connectionIds || []).includes(postItem.user_id);
            if (!isPostVisibleToUser(postItem, currentUserId, isConn)) {
              if (!cached) setActivePost(null);
              alert('This post is private or no longer available to you.');
              return;
            }

            setActivePost({
              ...postItem,
              has_liked: postItem.likes?.some((l: any) => l.user_id === currentUserId),
              likes_count: postItem.likes?.length || 0,
              comments_count: postItem.comments?.length || 0
            });
          } else if (!cached) {
            setActivePost(null);
            alert('This post is no longer available.');
          }
        } catch (err) {
          console.error('Failed to load post details:', err);
          if (!cached) setActivePost(null);
        }
      })();
    }
    
    // Defer the database writes and unseen set updates so the navigation happens instantly
    setTimeout(async () => {
      if (isUnseen) {
        // 1. Mark as seen in UI state
        const newSeen = new Set(seenIds);
        newSeen.add(activity.id);
        setSeenIds(newSeen);

        // 2. Insert into database seen_activities
        await supabase.from('seen_activities').insert({
          user_id: currentUserId,
          activity_id: activity.id
        });

        // 3. Decrement unseen count in state
        const nextCount = Math.max(0, feedUnseenCount - 1);
        setFeedUnseenCount(nextCount);

        // 4. Garbage Collection Optimization:
        const remainingUnseen = activities.filter((act: any) => {
          if (act.id === activity.id) return false;
          const actUnseen = act.created_at > baseTimestamp && !newSeen.has(act.id);
          return actUnseen;
        });

        if (remainingUnseen.length === 0) {
          const nowStr = new Date().toISOString();
          await supabase
            .from('profiles')
            .update({ base_timestamp: nowStr })
            .eq('id', currentUserId);
          
          await supabase
            .from('seen_activities')
            .delete()
            .eq('user_id', currentUserId);

          setBaseTimestamp(nowStr);
          setSeenIds(new Set());
          const curProf = useStore.getState().profile;
          if (curProf && curProf.id === currentUserId) {
            useStore.getState().setProfile({ ...curProf, base_timestamp: nowStr });
          }
        }
      }
    }, 400);
  };

  const handleLikePost = async (postId: string, isLiked: boolean) => {
    if (!activePost) return;
    
    // Optimistic UI update
    setActivePost({
      ...activePost,
      has_liked: !isLiked,
      likes_count: (activePost.likes_count || 0) + (isLiked ? -1 : 1)
    });

    const { setFeedPosts, feedPosts } = useStore.getState();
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
      } else {
        const { error } = await supabase.from('likes').insert({ post_id: postId, user_id: currentUserId });
        if (error) throw error;
      }
    } catch (err) {
      console.error('Error toggling like:', err);
    }
  };

  const handleRefetch = async () => {
    if (!activePost) return;
    try {
      const { data } = await supabase
        .from('posts')
        .select(`
          *,
          profiles(*),
          likes(user_id),
          comments(id)
        `)
        .eq('id', activePost.id)
        .maybeSingle();

      if (data) {
        const updatedPost = {
          ...data,
          has_liked: data.likes?.some((l: any) => l.user_id === currentUserId),
          likes_count: data.likes?.length || 0,
          comments_count: data.comments?.length || 0
        };
        setActivePost(updatedPost);
        
        // Update global feed so when going back, it's synced
        const { setFeedPosts, feedPosts } = useStore.getState();
        setFeedPosts(feedPosts.map(p => {
          if (p.id === activePost.id) {
            return updatedPost;
          }
          return p;
        }));
      }
    } catch (err) {
      console.error('Error refetching post:', err);
    }
  };

  const renderIcon = (type: string) => {
    switch (type) {
      case 'post':
        return <Plus className="w-4 h-4 text-emerald-400" />;
      case 'profile_picture':
        return <User className="w-4 h-4 text-purple-400" />;
      case 'like':
        return <Heart className="w-4 h-4 text-rose-500 fill-rose-500" />;
      case 'comment':
        return <MessageSquare className="w-4 h-4 text-sky-400 fill-sky-400" />;
      case 'connection_request':
        return <UserPlus className="w-4 h-4 text-yellow-400" />;
      default:
        return null;
    }
  };

  const renderActivityText = (act: any) => {
    const name = act.initiator?.full_name || act.initiator?.username || 'Someone';
    const isMentioned = act.tagged_user_ids?.includes(currentUserId);
    
    switch (act.activity_type) {
      case 'post':
        return (
          <span>
            <strong className="text-white hover:underline">{name}</strong> {isMentioned ? 'mentioned you in a post' : 'created a new post'}
          </span>
        );
      case 'profile_picture':
        return (
          <span>
            <strong className="text-white hover:underline">{name}</strong> updated profile picture
          </span>
        );
      case 'like':
        return (
          <span>
            <strong className="text-white hover:underline">{name}</strong> liked your post
          </span>
        );
      case 'comment':
        return (
          <span>
            <strong className="text-white hover:underline">{name}</strong> {isMentioned ? 'mentioned you in a comment' : 'commented on your post'}
          </span>
        );
      case 'connection_request':
        return (
          <span>
            <strong className="text-white hover:underline">{name}</strong> sent you a connection request
          </span>
        );
      default:
        return <span>New activity from <strong className="text-white">{name}</strong></span>;
    }
  };

  return (
    <div className="w-full h-full bg-zinc-950 flex flex-col">
      <AudioCallBanner withSafeArea />
      {/* Header */}
      <header className="h-14 shrink-0 bg-black/80 border-b border-white/10 flex items-center px-4 relative">
        <button 
          id="inbox-back-btn"
          onClick={onBack} 
          className="p-1 text-white/70 hover:text-white transition-colors"
        >
          <ArrowLeft size={24} />
        </button>
        <h1 className="text-lg font-bold text-white ml-4 tracking-tight">Inbox Notifications</h1>
      </header>

      {/* Main Container */}
      <div 
        ref={containerRef}
        onScroll={handleContainerScroll}
        className="flex-1 overflow-y-auto p-4 space-y-4 pb-safe"
      >
        {loading ? (
          <div className="flex flex-col items-center justify-center py-20 space-y-3">
            <div className="w-8 h-8 border-2 border-sky-400 border-t-transparent rounded-full animate-spin" />
            <span className="text-xs text-white/40">Loading activities...</span>
          </div>
        ) : activities.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-24 text-center px-6">
            <div className="w-12 h-12 rounded-full bg-white/5 flex items-center justify-center mb-4">
              <Heart className="w-6 h-6 text-white/30" />
            </div>
            <h3 className="text-sm font-semibold text-white/80">Inbox is empty</h3>
            <p className="text-xs text-white/40 mt-1 max-w-[240px]">
              Activities and notifications will appear here as connections interact.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/5">
            {activities.map((act) => {
              const isUnseen = act.created_at > baseTimestamp && !seenIds.has(act.id);
              return (
                <div
                  id={`activity-${act.id}`}
                  key={act.id}
                  onClick={() => handleActivityClick(act)}
                  className={`py-3.5 flex items-center justify-between gap-3 cursor-pointer transition-colors duration-200 hover:bg-white/5 active:bg-white/10 ${
                    isUnseen ? 'bg-white/[0.02]' : ''
                  }`}
                >
                  <div className="flex items-center gap-3 flex-1 min-w-0">
                    {/* Avatar with type badge overlay */}
                    <div className="relative shrink-0">
                      <div 
                        className="w-11 h-11 rounded-full border border-white/10 overflow-hidden bg-zinc-850 hover:opacity-80 transition-opacity"
                      >
                        {act.initiator?.avatar_url ? (
                          <img 
                            src={act.initiator.avatar_url} 
                            alt="" 
                            className="w-full h-full object-cover" 
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          <div className="w-full h-full bg-zinc-800 flex items-center justify-center text-sm font-bold text-white/70">
                            {(act.initiator?.full_name?.charAt(0) || act.initiator?.username?.charAt(0) || '?').toUpperCase()}
                          </div>
                        )}
                      </div>
                      <div className="absolute top-[85%] left-[85%] -translate-x-1/2 -translate-y-1/2 flex items-center justify-center shadow">
                        {renderIcon(act.activity_type)}
                      </div>
                    </div>

                    {/* Activity message */}
                    <div className="flex-1 min-w-0 text-xs text-white/70 leading-relaxed">
                      {renderActivityText(act)}
                      <div className="text-[10px] text-white/50 mt-1">
                        {formatDate(act.created_at)}
                      </div>
                    </div>
                  </div>

                  {/* Actions / Blue dot indicators */}
                  <div className="flex items-center gap-3 shrink-0">
                    {isUnseen && (
                      <div className="w-2.5 h-2.5 bg-sky-400 rounded-full animate-pulse shadow-md shadow-sky-400/50" />
                    )}
                  </div>
                </div>
              );
            })}

            {/* Bottom Sentinel for 5-at-a-time pagination */}
            <div ref={sentinelRef} className="py-4 flex justify-center items-center">
              {loadingMore && (
                <div className="w-5 h-5 border-2 border-sky-400 border-t-transparent rounded-full animate-spin" />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Post details overlay view */}
      <AnimatePresence>
        {activePost && (
          <motion.div
            id="inbox-post-detail-overlay"
            initial={{ opacity: 0, x: '100%' }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: '100%' }}
            transition={{ type: 'spring', damping: 24, stiffness: 220 }}
            className="absolute inset-0 bg-zinc-950 flex flex-col z-60"
          >
            <header className="h-14 shrink-0 bg-black/80 border-b border-white/10 flex items-center px-4">
              <button 
                id="inbox-post-back-btn"
                onClick={() => {
                  setActivePost(null);
                  setActiveComment(null);
                }} 
                className="p-1 text-white/70 hover:text-white transition-colors"
              >
                <ArrowLeft size={24} />
              </button>
              <h2 className="text-sm font-bold text-white ml-4 tracking-tight">Post Detail</h2>
            </header>

            <div className="flex-1 overflow-y-auto p-4 pb-safe space-y-4">
              {activePost._isLoading ? (
                <div className="flex flex-col items-center justify-center py-20 space-y-4">
                  <div className="w-8 h-8 border-2 border-white/20 border-t-white rounded-full animate-spin" />
                  <p className="text-xs text-white/40 uppercase tracking-widest font-medium">Fetching post...</p>
                </div>
              ) : (
                <>
                  <PostCard
                    post={activePost}
                    currentUserId={currentUserId}
                    onLike={handleLikePost}
                    onRefetch={handleRefetch}
                    onUserClick={(uid) => {
                      setActivePost(null);
                      setActiveComment(null);
                      onUserClick(uid);
                    }}
                  />

                  {activeComment && (
                    <div className="mt-4">
                      <div className="flex space-x-3 ml-6 mb-4 relative">
                        <div 
                          className="w-8 h-8 rounded-full overflow-hidden bg-white/10 border border-white/10 shrink-0 z-10 cursor-pointer"
                          onClick={() => {
                            setActivePost(null);
                            setActiveComment(null);
                            onUserClick(activeComment.user_id);
                          }}
                        >
                          {activeComment.profiles?.avatar_url ? (
                            <img src={activeComment.profiles.avatar_url} alt="" className="w-full h-full object-cover" />
                          ) : (
                            <User size={16} className="text-white/40 m-2" />
                          )}
                        </div>
                        <div className="flex-1">
                          <div className="bg-transparent border-0 rounded-none p-0">
                            <p 
                              className="text-[12px] font-bold mb-1 text-white/60 cursor-pointer inline-block hover:underline"
                              onClick={() => {
                                setActivePost(null);
                                setActiveComment(null);
                                onUserClick(activeComment.user_id);
                              }}
                            >
                              {activeComment.profiles?.full_name || activeComment.profiles?.username}
                            </p>
                            <p className="text-sm text-white/90 leading-relaxed">
                              {renderClickableAndMentionText(activeComment.content, (uid) => {
                                setActivePost(null);
                                setActiveComment(null);
                                onUserClick(uid);
                              })}
                            </p>
                          </div>
                          <div className="flex items-center mt-2 space-x-4">
                            <span className="text-[10px] text-white/40">{formatDate(activeComment.created_at)}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
