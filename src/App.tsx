import React, { useState, useEffect, useLayoutEffect, useRef, Suspense, lazy } from 'react';
import { createPortal } from 'react-dom';
import { supabase } from './lib/supabase';
import BottomNav from './components/BottomNav';
import AuthView from './components/Auth';
import CreatePost from './components/CreatePost';
import Feed from './components/Feed';
import FeedInbox from './components/feed/FeedInbox';
import ProfileView from './components/Profile';
import Chat from './components/Chat';
const ArtifactsView = lazy(() => import('./components/artifacts/ArtifactsView'));
import { Profile, Post } from './types';
import { motion, AnimatePresence, useMotionValue, useTransform, animate } from 'motion/react';
import AddToHomeScreenModal from './components/AddToHomeScreenModal';
import CompleteProfileModal from './components/CompleteProfileModal';
import SharePostModal from './components/SharePostModal';
import { Bell, ArrowLeft, Inbox, Plus } from 'lucide-react';
import { Toaster, toast } from 'react-hot-toast';
import { useStore } from './store/useStore';
import { CallsManager } from './components/chat/CallsManager';
import { AudioCallBanner } from './components/chat/AudioCallBanner';
import ErudaDevTools from './components/ErudaDevTools';

import { usePushNotifications } from './hooks/usePushNotifications';
import { useUserProfile } from './hooks/useUserProfile';
import { useAppNavigation } from './hooks/useAppNavigation';
import { useRealtimeSync } from './hooks/useRealtimeSync';
import { logFeedActivity } from './lib/feed';

import { rtdb } from './lib/firebase';
import { ref, set } from 'firebase/database';

function getCachedBootUserId(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    // @ts-ignore
    const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || '';
    let expectedKey: string | null = null;
    try {
      if (supabaseUrl) {
        const refId = new URL(supabaseUrl).hostname.split('.')[0];
        if (refId) expectedKey = `sb-${refId}-auth-token`;
      }
    } catch {}

    const raw = expectedKey
      ? window.localStorage.getItem(expectedKey)
      : Object.keys(window.localStorage)
          .filter(k => k.startsWith('sb-') && k.endsWith('-auth-token'))
          .map(k => window.localStorage.getItem(k))[0];

    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const tokenObj = parsed?.currentSession || parsed;
    const userId = tokenObj?.user?.id;
    const expiresAt = Number(tokenObj?.expires_at || 0);
    if (typeof userId === 'string' && userId && expiresAt * 1000 > Date.now() + 10_000) {
      return userId;
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

function isFeedLandingRoute(): boolean {
  if (typeof window === 'undefined') return true;
  const url = new URL(window.location.href);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const sp = url.searchParams;
  const hasDeepLinkParam = Boolean(
    sp.get('incoming_call') ||
    sp.get('activity_id') ||
    sp.get('groupChatId') ||
    sp.get('group_chat_id') ||
    sp.get('groupId') ||
    sp.get('group_id') ||
    sp.get('chatId') ||
    sp.get('chat_id') ||
    sp.get('chat_with') ||
    sp.get('chatWith') ||
    sp.get('senderId') ||
    sp.get('sender_id') ||
    (sp.get('tab') && sp.get('tab') !== 'feed')
  );
  if (hasDeepLinkParam) return false;
  return path === '/' || path === '/feed';
}

// Kick off initial feed & profile prefetch at module boot before React hydration finishes
const specBootUserId = getCachedBootUserId();
if (specBootUserId && typeof window !== 'undefined') {
  const store = useStore.getState();
  store.fetchFeedPosts(specBootUserId);
  store.fetchProfile(specBootUserId);
}

export default function App() {
  const { 
    profile, setProfile, 
    userPosts, setUserPosts,
    hasMoreUserPosts, isFetchingMoreUserPosts,
    totalUnread,
    floatingAvatar, setFloatingAvatar,
    minimizedAudioCall,
    fetchProfile, fetchUserPosts, fetchMoreUserPosts,
  } = useStore();

  const [session, setSession] = useState<any>(undefined);
  const [bootReady, setBootReady] = useState(false);
  const feedScrollRef = useRef<HTMLDivElement | null>(null);

  // Eruda Tap System
  const [headerTapCount, setHeaderTapCount] = useState(0);
  const [lastTapTime, setLastTapTime] = useState(0);

  const [isCreatePostOpen, setIsCreatePostOpen] = useState(false);

  const handleHeaderClick = () => {
    const now = Date.now();
    if (now - lastTapTime < 1000) {
      const nextCount = headerTapCount + 1;
      setHeaderTapCount(nextCount);
      if (nextCount >= 5) {
        setHeaderTapCount(0);
        const currentlyActive = sessionStorage.getItem('eruda_active') === 'true';
        window.dispatchEvent(new CustomEvent('toggleEruda'));
        if (currentlyActive) {
          toast.success('Eruda DevTools hidden', { icon: '🛠️' });
        } else {
          toast.success('Eruda DevTools enabled', { icon: '🛠️' });
        }
      }
    } else {
      setHeaderTapCount(1);
    }
    setLastTapTime(now);
  };

  // 1. Push Notifications State Manager
  const {
    notifPermission,
    hasPushSubscription,
    isRefreshingPush,
    registerPush
  } = usePushNotifications(session?.user?.id);

  // 2. Profile and Auto-connections Manager
  const {
    isProfileError,
    fetchProfileData,
  } = useUserProfile(session, (uid) => registerPush(uid));

  // 3. App Navigation State, Listeners & Deep Links
  const {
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
    syncChatUrl,
    isChatRoomOpen,
    setIsChatRoomOpen,
    isImageViewerOpen,
    showNotifPromoPopup,
    setShowNotifPromoPopup,
    hasSeenPromo,
    isHeaderHidden,
    isFeedInboxOpen,
    setIsFeedInboxOpen,
    handleUserClick,
    loadMoreOtherProfilePosts
  } = useAppNavigation(session, fetchProfileData, (uid) => registerPush(uid));

  // 4. Live Sync Multi-Source DB Managers
  const {
    vibeInitiatorProfile,
    handleClearVibeBubble,
    feedUnseenCount,
  } = useRealtimeSync({
    userId: session?.user?.id,
    activeTab,
    isFeedInboxOpen,
    setActiveTab,
    setIsFeedInboxOpen,
    handleUserClick,
    setInitialActiveChat,
  });

  const tabWeights: Record<string, number> = {
    feed: 0,
    artifacts: 1,
    chat: 2,
    profile: 3,
  };

  const prevWeight = tabWeights[previousTabRef.current] ?? 0;
  const currentWeight = tabWeights[activeTab] ?? 0;
  const isMovingRight = currentWeight > prevWeight;
  const isFromCreate = previousTabRef.current === 'create';

  const feedProgress = useMotionValue(0);
  const feedX = useTransform(feedProgress, (v) => `${v}%`);
  const feedAnimControlsRef = useRef<ReturnType<typeof animate> | null>(null);

  const artifactsProgress = useMotionValue(0);
  const artifactsX = useTransform(artifactsProgress, (v) => `${v}%`);
  const artifactsAnimControlsRef = useRef<ReturnType<typeof animate> | null>(null);

  const chatProgress = useMotionValue(0);
  const chatX = useTransform(chatProgress, (v) => `${v}%`);
  const chatAnimControlsRef = useRef<ReturnType<typeof animate> | null>(null);

  const profileProgress = useMotionValue(0);
  const profileX = useTransform(profileProgress, (v) => `${v}%`);
  const profileAnimControlsRef = useRef<ReturnType<typeof animate> | null>(null);

  const [hasMountedArtifacts, setHasMountedArtifacts] = useState(() => activeTab === 'artifacts');
  const [hasMountedChat, setHasMountedChat] = useState(() => activeTab === 'chat');
  const [hasMountedProfile, setHasMountedProfile] = useState(() => activeTab === 'profile');
  const [outgoingTab, setOutgoingTab] = useState<string | null>(null);
  const outgoingClearTimerRef = useRef<number | null>(null);
  const lastRenderedMainTabRef = useRef<string>(activeTab);

  useEffect(() => {
    if (activeTab === 'artifacts' && !hasMountedArtifacts) setHasMountedArtifacts(true);
    if (activeTab === 'chat' && !hasMountedChat) setHasMountedChat(true);
    if (activeTab === 'profile' && !hasMountedProfile) setHasMountedProfile(true);
  }, [activeTab, hasMountedArtifacts, hasMountedChat, hasMountedProfile]);

  const shouldRenderArtifacts = hasMountedArtifacts || activeTab === 'artifacts';
  const shouldRenderChat = hasMountedChat || activeTab === 'chat';
  const shouldRenderProfile = hasMountedProfile || activeTab === 'profile';

  useLayoutEffect(() => {
    const prev = lastRenderedMainTabRef.current;
    if (prev === activeTab) return;
    lastRenderedMainTabRef.current = activeTab;

    if (outgoingClearTimerRef.current) {
      window.clearTimeout(outgoingClearTimerRef.current);
      outgoingClearTimerRef.current = null;
    }

    const getProgressForTab = (t: string) =>
      t === 'feed'
        ? feedProgress
        : t === 'artifacts'
        ? artifactsProgress
        : t === 'chat'
        ? chatProgress
        : t === 'profile'
        ? profileProgress
        : null;
    const getAnimRefForTab = (t: string) =>
      t === 'feed'
        ? feedAnimControlsRef
        : t === 'artifacts'
        ? artifactsAnimControlsRef
        : t === 'chat'
        ? chatAnimControlsRef
        : t === 'profile'
        ? profileAnimControlsRef
        : null;

    if (activeTab === 'create') {
      setOutgoingTab(prev !== 'create' ? prev : null);
      return;
    }

    const fromTab = prev === 'create' ? null : prev;
    setOutgoingTab(fromTab);

    if (fromTab) {
      getAnimRefForTab(fromTab)?.current?.stop();
      getProgressForTab(fromTab)?.set(0);
    }

    const targetProgress = getProgressForTab(activeTab);
    const targetAnimRef = getAnimRefForTab(activeTab);

    if (targetProgress && targetAnimRef) {
      targetAnimRef.current?.stop();
      if (prev === 'create') {
        targetProgress.set(0);
      } else {
        const prevW = tabWeights[prev] ?? 0;
        const nextW = tabWeights[activeTab] ?? 0;
        targetProgress.set(nextW > prevW ? 100 : -100);
        targetAnimRef.current = animate(targetProgress, 0, {
          type: 'tween',
          duration: 0.25,
          ease: [0.22, 1, 0.36, 1],
        });
      }
    }

    if (fromTab) {
      outgoingClearTimerRef.current = window.setTimeout(() => {
        setOutgoingTab(null);
        outgoingClearTimerRef.current = null;
      }, 260);
    }
  }, [activeTab]);

  useEffect(() => {
    return () => {
      if (outgoingClearTimerRef.current) {
        window.clearTimeout(outgoingClearTimerRef.current);
      }
    };
  }, []);

  // 4. Initial session bootstrap + feed prefetch sync
  useEffect(() => {
    let mounted = true;
    let bootCompleted = false;

    const finishBoot = () => {
      if (!mounted || bootCompleted) return;
      bootCompleted = true;
      setBootReady(true);
    };

    const waitForFeedAndFinishBoot = async (uid: string) => {
      const store = useStore.getState();
      const feedTask = store.fetchFeedPosts(uid);
      store.fetchProfile(uid);

      if (!isFeedLandingRoute() || store.hasLoadedFeedPosts) {
        finishBoot();
        return;
      }

      // Hold the Socium boot screen until initial feed data is ready (up to 4s cap)
      // so the user lands directly on a populated feed instead of waiting twice.
      await Promise.race([
        feedTask,
        new Promise<void>(resolve => setTimeout(resolve, 4000)),
      ]);
      finishBoot();
    };

    // If returning from OAuth provider, clean up the URL to prevent showing the callback path
    if (typeof window !== 'undefined' && window.location.pathname === '/auth/callback') {
      window.history.replaceState({}, document.title, '/');
    }

    const applySession = (currentSession: any) => {
      setSession((prev: any) => {
        if (
          prev?.user?.id === currentSession?.user?.id &&
          prev?.access_token === currentSession?.access_token
        ) {
          return prev;
        }
        return currentSession;
      });
    };

    supabase.auth.getSession().then(async ({ data: { session: currentSession } }) => {
      if (!mounted) return;
      applySession(currentSession);

      const uid = currentSession?.user?.id;
      if (!uid) {
        finishBoot();
        return;
      }

      await waitForFeedAndFinishBoot(uid);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, currentSession) => {
      applySession(currentSession);
      const uid = currentSession?.user?.id;
      if (uid) {
        if (!bootCompleted) {
          // Wait for feed prefetch instead of dismissing the boot screen early on TOKEN_REFRESHED
          waitForFeedAndFinishBoot(uid);
        } else {
          useStore.getState().fetchFeedPosts(uid);
        }
      } else if (mounted && (event !== 'INITIAL_SESSION' || !currentSession)) {
        finishBoot();
      }
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, []);

  const handleDeletePost = async (postId: string) => {
    try {
      const { error } = await supabase.from('posts').delete().eq('id', postId);
      if (error) throw error;
      setUserPosts(userPosts.filter(p => p.id !== postId));
      if (viewingProfileData) {
        setViewingProfileData({
          ...viewingProfileData,
          posts: viewingProfileData.posts.filter(p => p.id !== postId)
        });
      }
    } catch (error: any) {
      alert(`Failed to delete: ${error.message}`);
    }
  };



  // Load posts only when switching to profile tab (deferred off cold Feed/Chat startup)
  useEffect(() => {
    if (session?.user?.id && activeTab === 'profile') {
      fetchUserPosts(session.user.id, session.user.id);
    }
  }, [activeTab, session?.user?.id]);

  // Safety guard: ensure kept-alive Feed retains its exact scrollTop if browser ever resets an offscreen container
  useEffect(() => {
    if (activeTab === 'feed' && feedScrollRef.current) {
      const savedPos = useStore.getState().feedScrollPos;
      if (savedPos > 0 && Math.abs(feedScrollRef.current.scrollTop - savedPos) > 2) {
        feedScrollRef.current.scrollTop = savedPos;
      }
    }
  }, [activeTab]);

  const handleLikeProfilePost = async (postId: string, isLiked: boolean) => {
    // Optimistic Update
    setUserPosts(userPosts.map(p => {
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
        await supabase.from('likes').delete().eq('post_id', postId).eq('user_id', session.user.id);
        // Also remove from feed_activity table
        await supabase.from('feed_activity').delete().eq('post_id', postId).eq('initiator_id', session.user.id).eq('activity_type', 'like');
      } else {
        await supabase.from('likes').insert({ post_id: postId, user_id: session.user.id });
        await logFeedActivity({
          activityType: 'like',
          initiatorId: session.user.id,
          postId: postId
        });
      }
    } catch (e) {
      console.error(e);
      // Revert if error
      fetchUserPosts(viewingProfileId || session.user.id, session.user.id, true);
    }
  };

  if (session === undefined || !bootReady) {
    const syncDelay =
      typeof performance !== 'undefined'
        ? `-${Math.round(performance.now()) % 2100}ms`
        : '0ms';
    return (
      <div className="socium-boot-screen" role="status" aria-label="Loading Socium">
        <span className="socium-wordmark">
          <span className="socium-wordmark-glow-wrap" aria-hidden="true">
            <span
              className="socium-wordmark-glow"
              style={{ animationDelay: syncDelay }}
            >
              SOCIUM
            </span>
          </span>
          <span
            className="socium-wordmark-text"
            style={{ animationDelay: syncDelay }}
          >
            SOCIUM
          </span>
        </span>
      </div>
    );
  }

  if (!session) {
    return (
      <>
        <Toaster />
        <AddToHomeScreenModal />
        <AuthView />
      </>
    );
  }

  return (
    <div className="fixed top-0 left-0 right-0 h-[var(--app-height,100dvh)] bg-black text-white font-sans w-full max-w-lg mx-auto border-x border-white/5 flex flex-col overflow-hidden">
      <Toaster />
      <div className="bg-black shrink-0 h-[env(safe-area-inset-top)] w-full relative z-30"></div>
      <AudioCallBanner />
      
      {/* Header */}
      {(activeTab !== 'create' && !isCreatePostOpen && !isImageViewerOpen && !isChatRoomOpen && !isHeaderHidden) && (
        <header 
          onClick={handleHeaderClick}
          className="shrink-0 h-12 flex items-center justify-between px-4 glass border-b border-white/10 relative z-40 bg-black/90 [touch-action:none] cursor-pointer"
        >
          <h1 className="text-xl font-bold tracking-tighter uppercase italic select-none">Socium</h1>
          <div className="flex items-center space-x-2">
            {activeTab === 'feed' && !isFeedInboxOpen && (
              <button
                type="button"
                id="feed-create-post-header-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsCreatePostOpen(true);
                }}
                aria-label="New post"
                className="p-1.5 text-white hover:text-white/80 transition-colors relative flex items-center justify-center"
              >
                <Plus size={24} />
              </button>
            )}
            {activeTab === 'feed' && !isFeedInboxOpen && (
              <button
                type="button"
                id="feed-inbox-header-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  if (handleClearVibeBubble) handleClearVibeBubble();
                  setIsFeedInboxOpen(true);
                }}
                aria-label="Feed inbox"
                className="p-1.5 text-white hover:text-white/80 transition-colors relative flex items-center justify-center"
              >
                <Inbox size={24} />
                {feedUnseenCount > 0 && (
                  <div className="absolute top-1 right-0.5 w-2.5 h-2.5 bg-blue-600 rounded-full border border-black shadow" />
                )}
              </button>
            )}
            {activeTab === 'chat' && !initialActiveChat && (
              <button 
                onClick={(e) => {
                  e.stopPropagation();
                  window.dispatchEvent(new CustomEvent('openCreateGroup'));
                }}
                className="text-white hover:text-white/80 transition-colors relative flex items-center justify-center group"
              >
                <div className="relative">
                  <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="lucide lucide-users">
                     <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/>
                     <circle cx="9" cy="7" r="4"/>
                     <path d="M22 21v-2a4 4 0 0 0-3-3.87"/>
                     <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
                  </svg>
                  <div className="absolute -bottom-1 -right-1 bg-black rounded-full p-0.5 border border-black shadow-lg">
                    <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>
                  </div>
                </div>
              </button>
            )}
            {activeTab === 'chat' && !initialActiveChat && (
              <button 
                disabled={isRefreshingPush}
                onClick={(e) => {
                  e.stopPropagation();
                  setShowNotifPromoPopup(false);
                  if (typeof window !== 'undefined' && 'Notification' in window && !isRefreshingPush) {
                    const shouldForceRefresh = notifPermission === 'granted' && hasPushSubscription === true;
                    registerPush(session.user.id, true, shouldForceRefresh);
                  }
                }}
                className="text-white hover:text-white/80 transition-colors relative disabled:opacity-80"
              >
                <Bell size={24} />
                {isRefreshingPush ? (
                  <div className="absolute flex top-0 right-[-2px] w-2.5 h-2.5 bg-amber-500 rounded-full border border-black shadow-[0_0_8px_rgba(245,158,11,0.85)] animate-pulse" />
                ) : notifPermission === 'granted' && hasPushSubscription === true ? (
                  <div className="absolute flex top-0 right-[-2px] w-2.5 h-2.5 bg-green-500 rounded-full border border-black shadow" />
                ) : null}
              </button>
            )}
          </div>
        </header>
      )}

      {/* Promo Popup */}
      <AnimatePresence>
        {showNotifPromoPopup && (
          <motion.div
            initial={{ opacity: 0, y: -20, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.95 }}
            className="fixed top-[env(safe-area-inset-top,20px)] right-4 z-[200] w-72 bg-[#1c1c1c] border border-white/20 p-4 rounded-3xl shadow-2xl origin-top-right flex flex-col gap-3 mt-14"
          >
            <div className="absolute -top-2 right-4 w-4 h-4 bg-[#1c1c1c] border-t border-l border-white/20 rotate-45 transform" />
            <div className="relative z-10 flex flex-col gap-2">
              <h3 className="font-bold text-white text-base">Stay in the loop</h3>
              <p className="text-white/60 text-sm leading-tight">Turn on notifications to never miss a message. Tap the bell icon anytime.</p>
              <button 
                onClick={() => setShowNotifPromoPopup(false)}
                className="mt-2 text-sm font-bold bg-white text-black py-2 rounded-full w-full active:scale-95 transition-transform"
              >
                Got it
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Modals and Overlays */}
      <CompleteProfileModal 
        profile={profile} 
        onComplete={() => { if (session?.user?.id) fetchProfileData(session.user.id, true); }} 
      />
      <AddToHomeScreenModal />
      <SharePostModal />

      {/* Main View Area */}
      <main 
        ref={mainRef} 
        className="flex-1 overflow-hidden relative"
      >
        <div className="absolute inset-0 isolate">
          {/* Persistent Feed Container: remains mounted across tab switches so posts, decoded photos, and scroll height never reset */}
          <motion.div
            ref={feedScrollRef}
            data-tab="feed"
            style={{ x: feedX, zIndex: tabZIndices.feed }}
            onScroll={(e) => {
              if (activeTab === 'feed') {
                useStore.getState().setFeedScrollPos(e.currentTarget.scrollTop);
              }
            }}
            aria-hidden={activeTab !== 'feed'}
            className={`absolute inset-0 overflow-y-auto overflow-x-hidden [-webkit-overflow-scrolling:touch] bg-black ${
              activeTab === 'feed'
                ? 'pointer-events-auto visible'
                : outgoingTab === 'feed'
                ? 'pointer-events-none visible'
                : 'pointer-events-none invisible'
            }`}
          >
            <Feed currentUserId={session.user.id} onUserClick={handleUserClick} activeTab={activeTab} />
          </motion.div>

          {shouldRenderProfile && (
            <motion.div
              data-tab="profile"
              style={{ x: profileX, zIndex: tabZIndices.profile }}
              aria-hidden={activeTab !== 'profile'}
              className={`absolute inset-0 overflow-y-auto overflow-x-hidden [-webkit-overflow-scrolling:touch] bg-black ${
                activeTab === 'profile'
                  ? 'pointer-events-auto visible'
                  : outgoingTab === 'profile'
                  ? 'pointer-events-none visible'
                  : 'pointer-events-none invisible'
              }`}
            >
              {profile ? (
                <React.Fragment key={`own-${profile.id}`}>
                  <ProfileView 
                    profile={profile} 
                    posts={userPosts} 
                    isOwnProfile={true}
                    currentUserId={session.user.id}
                    onUserClick={handleUserClick}
                    onDeletePost={handleDeletePost}
                    onLikePost={handleLikeProfilePost}
                    onRefetch={() => { fetchUserPosts(session.user.id, session.user.id, true); }}
                    hasMorePosts={hasMoreUserPosts}
                    isLoadingMorePosts={isFetchingMoreUserPosts}
                    onLoadMorePosts={() => fetchMoreUserPosts(session.user.id, session.user.id)}
                  />
                </React.Fragment>
              ) : (
                <div className="relative min-h-full">
                  <div className="feed-breathing-loader" role="status" aria-label="Loading profile">
                    <div className="feed-breathing-halo" />
                    <div className="feed-breathing-crest" />
                    <div className="feed-breathing-edge" />
                  </div>
                </div>
              )}
            </motion.div>
          )}

          {shouldRenderChat && (
            <motion.div
              data-tab="chat"
              style={{ x: chatX, zIndex: tabZIndices.chat }}
              aria-hidden={activeTab !== 'chat'}
              className={`absolute inset-0 flex flex-col bg-black ${
                activeTab === 'chat'
                  ? 'pointer-events-auto visible'
                  : outgoingTab === 'chat'
                  ? 'pointer-events-none visible'
                  : 'pointer-events-none invisible'
              }`}
            >
              <Chat 
                currentUserId={session.user.id} 
                initialActiveChat={initialActiveChat}
                onCloseChat={() => {
                  setInitialActiveChat(null);
                  syncChatUrl(null);
                }}
                onActiveChatChange={(chat) => syncChatUrl(chat, 'push')}
                onChatStateChange={setIsChatRoomOpen}
              />
            </motion.div>
          )}
          {shouldRenderArtifacts && (
            <motion.div
              data-tab="artifacts"
              style={{ x: artifactsX, zIndex: tabZIndices.artifacts }}
              aria-hidden={activeTab !== 'artifacts'}
              className={`absolute inset-0 bg-black overflow-hidden ${
                activeTab === 'artifacts'
                  ? 'pointer-events-auto visible'
                  : outgoingTab === 'artifacts'
                  ? 'pointer-events-none visible'
                  : 'pointer-events-none invisible'
              }`}
            >
              <Suspense fallback={<div className="w-full h-full bg-[#0c0c0c]" />}>
                <ArtifactsView
                  currentUserId={session.user.id}
                  isActive={activeTab === 'artifacts'}
                  onUserClick={handleUserClick}
                />
              </Suspense>
            </motion.div>
          )}
        </div>

        <AnimatePresence>
           {(activeTab === 'create' || isCreatePostOpen) && (
             <CreatePost 
                key="create"
                userId={session.user.id}
                onSuccess={() => {
                  setIsCreatePostOpen(false);
                  if (activeTab === 'create') setActiveTab('feed');
                  fetchUserPosts(session.user.id, session.user.id, true);
                  useStore.getState().fetchFeedPosts(session.user.id, true).then(() => {
                    (window as any).lastFeedFetchTime = Date.now();
                  });
                }}
                onCancel={() => {
                  setIsCreatePostOpen(false);
                  if (activeTab === 'create') setActiveTab('feed');
                }}
             />
           )}
        </AnimatePresence>
      </main>

      {/* Overlay for Other Profile (portaled to body above ChatRoom) */}
      {typeof document !== 'undefined' && createPortal(
        <AnimatePresence>
           {viewingProfileId !== null && (
           <motion.div 
             key="other_profile" 
             initial={{ opacity: 0, x: '100%' }} 
             animate={{ opacity: 1, x: 0 }} 
             exit={{ opacity: 0, x: '100%' }}
             transition={{ type: "tween", duration: 0.3 }}
             className="fixed inset-0 z-[110] bg-black overflow-y-auto max-w-lg mx-auto"
             >
               <div style={{ display: isImageViewerOpen ? 'none' : 'block' }} className="sticky top-0 left-0 w-full z-50">
                 <AudioCallBanner withSafeArea />
                 <div className={`w-full px-4 pb-3 flex items-center bg-black/90 backdrop-blur-md border-b border-white/10 gap-4 ${minimizedAudioCall ? 'pt-3' : 'pt-[calc(0.75rem+env(safe-area-inset-top))]'}`}>
                   <button 
                     onClick={() => setViewingProfileId(null)} 
                     className="p-3 -ml-2 text-white/90 active:scale-95 transition-transform"
                   >
                     <ArrowLeft size={24} />
                   </button>
                   {viewingProfileData?.profile ? (
                     <motion.span
                       key={viewingProfileData.profile.id}
                       initial={{ opacity: 0 }}
                       animate={{ opacity: 1 }}
                       transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
                       className="text-xl font-bold tracking-tight truncate"
                     >
                       {(() => {
                         const rawName = viewingProfileData.profile.full_name || viewingProfileData.profile.username || '';
                         if (rawName.includes('@')) {
                           const parts = rawName.split('@');
                           if (parts[1] && parts[1].includes('.')) return parts[0];
                         }
                         return rawName || 'Profile';
                       })()}
                     </motion.span>
                   ) : null}
                 </div>
               </div>
               
               {viewingProfileData ? (
                 <React.Fragment key={`other-${viewingProfileData.profile.id}`}>
                   <ProfileView 
                     profile={viewingProfileData.profile} 
                     posts={viewingProfileData.posts} 
                     isOwnProfile={viewingProfileData.profile.id === session.user.id}
                     currentUserId={session.user.id}
                     onUserClick={handleUserClick}
                     onDeletePost={handleDeletePost}
                     onLikePost={async (id, isLiked) => {
                       setViewingProfileData(prev => {
                         if (!prev) return prev;
                         return {
                           ...prev,
                           posts: prev.posts.map(p => {
                             if (p.id === id) {
                               return { ...p, has_liked: !isLiked, likes_count: Math.max(0, (p.likes_count || 0) + (isLiked ? -1 : 1)) };
                             }
                             return p;
                           })
                         };
                       });
                       try {
                         if (isLiked) {
                           await supabase.from('likes').delete().eq('post_id', id).eq('user_id', session.user.id);
                           await supabase.from('feed_activity').delete().eq('post_id', id).eq('initiator_id', session.user.id).eq('activity_type', 'like');
                         } else {
                           await supabase.from('likes').insert({ post_id: id, user_id: session.user.id });
                           await logFeedActivity({
                             activityType: 'like',
                             initiatorId: session.user.id,
                             postId: id
                           });
                         }
                       } catch(e) {}
                     }}
                     onRefetch={() => handleUserClick(viewingProfileData.profile.id)}
                     hasMorePosts={viewingProfileData.hasMorePosts}
                     isLoadingMorePosts={viewingProfileData.isLoadingMore}
                     onLoadMorePosts={loadMoreOtherProfilePosts}
                     preloadedConnections={viewingProfileData.preloadedConnections}
                   />
                 </React.Fragment>
               ) : (
                 <div className="relative w-full min-h-[240px]">
                   <div className="feed-breathing-loader" role="status" aria-label="Loading profile">
                     <div className="feed-breathing-halo" />
                     <div className="feed-breathing-crest" />
                     <div className="feed-breathing-edge" />
                   </div>
                 </div>
               )}
             </motion.div>
           )}
        </AnimatePresence>,
        document.body
      )}

      {/* Navigation */}
      {(activeTab !== 'create' && !isCreatePostOpen && !isImageViewerOpen && !isChatRoomOpen) && (
        <BottomNav 
           activeTab={activeTab} 
           setActiveTab={(tab) => {
             setViewingProfileId(null);
             setInitialActiveChat(null);
             setIsCreatePostOpen(false);
             setActiveTab(tab);
           }} 
           unreadCount={totalUnread}
           activeVibeInitiatorProfile={vibeInitiatorProfile}
           onClearVibeBubble={handleClearVibeBubble} 
           floatingAvatar={floatingAvatar}
           setFloatingAvatar={setFloatingAvatar}
           showFirstTimeChatDot={!hasSeenPromo && !!session?.user}
        />
      )}
      <CallsManager />
      <AnimatePresence>
        {isFeedInboxOpen && (
          <motion.div
            key="feed-inbox-overlay"
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'tween', ease: 'easeInOut', duration: 0.3 }}
            className="fixed inset-0 z-[95] bg-zinc-950 flex flex-col overflow-hidden"
          >
            <FeedInbox 
              currentUserId={session.user.id} 
              onBack={() => setIsFeedInboxOpen(false)} 
              onUserClick={(uid) => {
                setIsFeedInboxOpen(false);
                handleUserClick(uid);
              }}
            />
          </motion.div>
        )}
      </AnimatePresence>
      <ErudaDevTools />
    </div>
  );
}
