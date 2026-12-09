import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Settings, Plus, Camera, Eye, User as UserIcon, Trash, X, MessageCircle, MapPin, Pencil, Users, ArrowLeft, UserMinus, MoreHorizontal, Search } from 'lucide-react';
import { Profile, Post } from '@/src/types';
import PostCard from './PostCard';
import { supabase } from '@/src/lib/supabase';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { TransformWrapper, TransformComponent } from "react-zoom-pan-pinch";
import { formatDate, cn } from '@/src/lib/utils';
import UserSearchModal from './UserSearchModal';
import ImageCropperModal from './ImageCropperModal';
import { useConnections, PreloadedConnectionsInput } from './profile/useConnections';
import { ProfileImageViewer } from './profile/ProfileImageViewer';
import { syncFeedRtdbOnly } from '@/src/lib/feed';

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

interface ProfileViewProps {
  profile: Profile;
  posts: Post[];
  isOwnProfile?: boolean;
  currentUserId?: string;
  onUserClick?: (userId: string) => void;
  onDeletePost?: (postId: string) => void;
  onLikePost?: (postId: string, isLiked: boolean) => void;
  onRefetch?: () => void;
  hasMorePosts?: boolean;
  isLoadingMorePosts?: boolean;
  onLoadMorePosts?: () => void;
  preloadedConnections?: PreloadedConnectionsInput;
}

const ADMIN_ID = '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2';
let cachedAdminProfile: Profile | null = null;
async function getAdminProfile() {
  if (cachedAdminProfile) return cachedAdminProfile;
  const { data } = await supabase.from('profiles').select('*').eq('id', ADMIN_ID).maybeSingle();
  if (data) cachedAdminProfile = data;
  return data;
}

let profileConnectionsCache: Record<string, any[]> = {};
let profileConnectionsTime: Record<string, number> = {};

import { useStore } from '../store/useStore';

export default function ProfileView({ profile, posts, isOwnProfile, currentUserId, onUserClick, onDeletePost, onLikePost, onRefetch, hasMorePosts = false, isLoadingMorePosts = false, onLoadMorePosts, preloadedConnections }: ProfileViewProps) {
  const prefersReducedMotion = useReducedMotion();
  const { userPosts, hasUnseenRequest, markPendingRequestsAsSeen } = useStore();
  const profileRootRef = useRef<HTMLDivElement>(null);
  const postsSentinelRef = useRef<HTMLDivElement>(null);
  const onLoadMorePostsRef = useRef(onLoadMorePosts);
  onLoadMorePostsRef.current = onLoadMorePosts;

  const seenPostIdsRef = useRef<Set<string>>(new Set());
  const seenConnIdsRef = useRef<Set<string>>(new Set());
  const prevProfileIdRef = useRef<string | undefined>(profile?.id);
  if (prevProfileIdRef.current !== profile?.id) {
    prevProfileIdRef.current = profile?.id;
    seenPostIdsRef.current = new Set();
    seenConnIdsRef.current = new Set();
  }
  
  const isHumorBot = profile?.id === '00000000-0000-0000-0000-000000000001';
  const isAdminViewingBot = isHumorBot && currentUserId === '0f6e2346-107e-4d8e-8e7c-9ea1e74ecae2';
  const canEditProfile = isOwnProfile || isAdminViewingBot;

  const [showEditBotModal, setShowEditBotModal] = useState(false);
  const [botFullName, setBotFullName] = useState(profile?.full_name || '');
  const [botUsername, setBotUsername] = useState(profile?.username || '');
  const [botBio, setBotBio] = useState(profile?.bio || '');

  const handleSaveBotProfile = async () => {
    try {
      const { error } = await supabase
        .from('profiles')
        .update({ full_name: botFullName, username: botUsername, bio: botBio })
        .eq('id', profile.id);
      if (error) throw error;
      profile.full_name = botFullName;
      profile.username = botUsername;
      profile.bio = botBio;
      setShowEditBotModal(false);
      onRefetch?.();
    } catch (e: any) {
      alert(`Failed to save: ${e.message}`);
    }
  };

  const [showPfpMenu, setShowPfpMenu] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [viewingImage, setViewingImage] = useState<string | null>(null);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [cropperImageSrc, setCropperImageSrc] = useState<string | null>(null);
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);
  const [showRemovePfpConfirm, setShowRemovePfpConfirm] = useState(false);
  const [showConnectedMenu, setShowConnectedMenu] = useState(false);
  const [showRequestsSlide, setShowRequestsSlide] = useState(false);
  const [showConnectionsSlide, setShowConnectionsSlide] = useState(false);
  const [searchConnQuery, setSearchConnQuery] = useState('');
  const [slideBrowseConns, setSlideBrowseConns] = useState<any[]>([]);
  const [isLoadingSlideBrowse, setIsLoadingSlideBrowse] = useState(false);
  const [hasMoreSlideBrowse, setHasMoreSlideBrowse] = useState(false);
  const [isLoadingMoreSlideBrowse, setIsLoadingMoreSlideBrowse] = useState(false);
  const slideBrowseOffsetRef = useRef(0);
  const isFetchingMoreSlideBrowseRef = useRef(false);

  const [searchConnResults, setSearchConnResults] = useState<any[]>([]);
  const [isSearchingConns, setIsSearchingConns] = useState(false);
  const [hasMoreSearchConns, setHasMoreSearchConns] = useState(false);
  const [isLoadingMoreSearchConns, setIsLoadingMoreSearchConns] = useState(false);
  const searchConnOffsetRef = useRef(0);
  const isFetchingMoreSearchConnsRef = useRef(false);
  const activeConnSearchIdRef = useRef(0);

  useEffect(() => {
    if (showRequestsSlide && isOwnProfile && currentUserId && markPendingRequestsAsSeen) {
      markPendingRequestsAsSeen(currentUserId);
    }
  }, [showRequestsSlide, isOwnProfile, currentUserId, markPendingRequestsAsSeen]);
  
  useEffect(() => {
    const handleRequestsUI = () => setShowRequestsSlide(true);
    const handleResetTab = (e: any) => {
      if (e.detail?.tabId === 'profile') {
        setShowRequestsSlide(false);
        setShowConnectionsSlide(false);
        setShowSearchModal(false);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    };
    window.addEventListener('openRequestsUI', handleRequestsUI);
    window.addEventListener('resetTab', handleResetTab);
    return () => {
      window.removeEventListener('openRequestsUI', handleRequestsUI);
      window.removeEventListener('resetTab', handleResetTab);
    };
  }, []);
  
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('viewerState', { detail: { isOpen: showRequestsSlide || showConnectionsSlide || !!viewingImage } }));
    return () => {
      window.dispatchEvent(new CustomEvent('viewerState', { detail: { isOpen: false } }));
    };
  }, [showRequestsSlide, showConnectionsSlide, viewingImage]);

  // Local state for immediate avatar update
  const [localAvatar, setLocalAvatar] = useState(profile.avatar_url);
  const [localAvatarHd, setLocalAvatarHd] = useState(profile.avatar_hd_url || profile.avatar_url);

  useEffect(() => {
    setLocalAvatar(profile.avatar_url);
    setLocalAvatarHd(profile.avatar_hd_url || profile.avatar_url);
  }, [profile.avatar_url, profile.avatar_hd_url]);

  const displayedPostsForScroll = isOwnProfile ? userPosts : posts;

  useEffect(() => {
    const targetPostId = sessionStorage.getItem('scroll_to_post_id');
    if (!targetPostId || !displayedPostsForScroll || !displayedPostsForScroll.some(p => p.id === targetPostId)) {
      return;
    }

    let attempts = 0;
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    let glowCleanupTimer: ReturnType<typeof setTimeout> | null = null;

    const interval = setInterval(() => {
      const rootEl = profileRootRef.current;
      const element = rootEl?.querySelector(`[id="post-card-${targetPostId}"]`) as HTMLElement | null;
      attempts++;

      if (element) {
        clearInterval(interval);
        scrollTimer = setTimeout(() => {
          sessionStorage.removeItem('scroll_to_post_id');
          sessionStorage.removeItem('scroll_to_post_created_at');
          element.scrollIntoView({ behavior: 'smooth', block: 'center' });
          element.classList.remove('animate-highlight-glow');
          void element.offsetWidth;
          element.classList.add('animate-highlight-glow');
          glowCleanupTimer = setTimeout(() => {
            element.classList.remove('animate-highlight-glow');
          }, 2700);
        }, 320);
      } else if (attempts > 30) {
        clearInterval(interval);
        sessionStorage.removeItem('scroll_to_post_id');
        sessionStorage.removeItem('scroll_to_post_created_at');
      }
    }, 100);

    return () => {
      clearInterval(interval);
      if (scrollTimer) clearTimeout(scrollTimer);
      if (glowCleanupTimer) clearTimeout(glowCleanupTimer);
    };
  }, [displayedPostsForScroll, profile?.id]);

  useEffect(() => {
    const sentinel = postsSentinelRef.current;
    const displayedCount = isOwnProfile ? userPosts.length : posts.length;
    if (!sentinel || !hasMorePosts || isLoadingMorePosts || displayedCount === 0 || !onLoadMorePostsRef.current) {
      return;
    }

    const scrollRoot = sentinel.closest('.overflow-y-auto') as HTMLElement | null;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          onLoadMorePostsRef.current?.();
        }
      },
      { root: scrollRoot, rootMargin: '200px', threshold: 0 }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMorePosts, isLoadingMorePosts, isOwnProfile, userPosts.length, posts.length, profile?.id]);

  const {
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
    handleRequestConnection,
    handleAcceptConnection,
    handleRemoveConnection
  } = useConnections(profile, !!isOwnProfile, currentUserId, preloadedConnections);

  // Load 12 initially when vertical Connections slide opens
  useEffect(() => {
    if (!showConnectionsSlide) return;
    let cancelled = false;
    slideBrowseOffsetRef.current = 0;
    isFetchingMoreSlideBrowseRef.current = false;
    setIsLoadingSlideBrowse(true);

    fetchBrowseConnectionsPage(0, 12).then((res) => {
      if (cancelled) return;
      setSlideBrowseConns(res.items);
      slideBrowseOffsetRef.current = res.fetchedCount;
      setHasMoreSlideBrowse(res.hasMore);
      setIsLoadingSlideBrowse(false);
    });

    return () => {
      cancelled = true;
    };
  }, [showConnectionsSlide, profile?.id, fetchBrowseConnectionsPage]);

  const loadMoreSlideBrowseConnections = useCallback(async () => {
    if (isFetchingMoreSlideBrowseRef.current || !hasMoreSlideBrowse || isLoadingSlideBrowse) return;
    isFetchingMoreSlideBrowseRef.current = true;
    setIsLoadingMoreSlideBrowse(true);

    try {
      const from = slideBrowseOffsetRef.current;
      const res = await fetchBrowseConnectionsPage(from, 8);
      setSlideBrowseConns(prev => {
        const seen = new Set(prev.map(p => p.id));
        return [...prev, ...res.items.filter(p => !seen.has(p.id))];
      });
      slideBrowseOffsetRef.current = from + res.fetchedCount;
      setHasMoreSlideBrowse(res.hasMore);
    } finally {
      isFetchingMoreSlideBrowseRef.current = false;
      setIsLoadingMoreSlideBrowse(false);
    }
  }, [hasMoreSlideBrowse, isLoadingSlideBrowse, fetchBrowseConnectionsPage]);

  useEffect(() => {
    if (!showConnectionsSlide) return;
    const trimmed = searchConnQuery.trim();
    if (!trimmed) {
      activeConnSearchIdRef.current++;
      setSearchConnResults([]);
      setIsSearchingConns(false);
      setHasMoreSearchConns(false);
      searchConnOffsetRef.current = 0;
      return;
    }

    const reqId = ++activeConnSearchIdRef.current;
    setIsSearchingConns(true);
    const timer = setTimeout(async () => {
      try {
        const res = await searchConnectionsPage(trimmed, 0, 12);
        if (reqId !== activeConnSearchIdRef.current) return;
        setSearchConnResults(res.items);
        searchConnOffsetRef.current = res.fetchedCount;
        setHasMoreSearchConns(res.hasMore);
      } finally {
        if (reqId === activeConnSearchIdRef.current) {
          setIsSearchingConns(false);
        }
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [searchConnQuery, showConnectionsSlide, searchConnectionsPage]);

  const loadMoreSearchConnections = useCallback(async () => {
    const trimmed = searchConnQuery.trim();
    if (!trimmed || isFetchingMoreSearchConnsRef.current || !hasMoreSearchConns || isSearchingConns) return;
    const reqId = activeConnSearchIdRef.current;
    isFetchingMoreSearchConnsRef.current = true;
    setIsLoadingMoreSearchConns(true);

    try {
      const from = searchConnOffsetRef.current;
      const res = await searchConnectionsPage(trimmed, from, 8);
      if (reqId !== activeConnSearchIdRef.current) return;
      setSearchConnResults(prev => {
        const seen = new Set(prev.map(p => p.id));
        return [...prev, ...res.items.filter(p => !seen.has(p.id))];
      });
      searchConnOffsetRef.current = from + res.fetchedCount;
      setHasMoreSearchConns(res.hasMore);
    } finally {
      isFetchingMoreSearchConnsRef.current = false;
      setIsLoadingMoreSearchConns(false);
    }
  }, [searchConnQuery, hasMoreSearchConns, isSearchingConns, searchConnectionsPage]);

  const handleConnectionsSlideScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    if (scrollHeight - scrollTop - clientHeight < 120) {
      if (searchConnQuery.trim()) {
        loadMoreSearchConnections();
      } else {
        loadMoreSlideBrowseConnections();
      }
    }
  };

  // Close menu if clicked outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (showPfpMenu) setShowPfpMenu(false);
      if (showConnectedMenu) setShowConnectedMenu(false);
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [showPfpMenu, showConnectedMenu]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const url = URL.createObjectURL(file);
      setCropperImageSrc(url);
      setShowPfpMenu(false);
    } catch (error) {
      console.error('Error previewing image:', error);
    }
    // reset input
    e.target.value = '';
  };

  const handleCropComplete = async (lowResFile: File, highResFile: File) => {
    setCropperImageSrc(null);
    try {
      setIsUploading(true);
      
      // 1. Upload low-res WebP image to Supabase Storage with upsert/replace
      // The path is constant (${currentUserId}/avatar.webp) so older files are replaced in-place
      const filePath = `${currentUserId}/avatar.webp`;

      const { error: uploadError } = await supabase.storage
        .from('avatars')
        .upload(filePath, lowResFile, {
          upsert: true,
          contentType: 'image/webp',
          cacheControl: '3600',
        });

      if (uploadError) {
        if (uploadError.message.includes('bucket not found')) {
          alert('STORAGE ERROR: The "avatars" bucket is missing.\n\nPlease go to Supabase -> Storage, and create a PUBLIC bucket named "avatars".');
          return;
        }
        throw uploadError;
      }

      const { data: storageData } = supabase.storage
        .from('avatars')
        .getPublicUrl(filePath);

      // Append timestamp query parameter to bust browser cache since filename is reused
      const lowResUrl = `${storageData.publicUrl}?t=${Date.now()}`;

      // 2. Upload high-res image to Cloudinary
      // @ts-ignore
      const uploadPreset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET || (typeof process !== 'undefined' && process.env ? process.env.NEXT_PUBLIC_CLOUDINARY_UPLOAD_PRESET : '');
      // @ts-ignore
      const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME || (typeof process !== 'undefined' && process.env ? process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME : '');

      if (!uploadPreset || !cloudName) {
        alert('Cloudinary Error: Missing configuration.\nPlease ensure Cloudinary environment variables are set.');
        return;
      }

      const formData = new FormData();
      formData.append('file', highResFile);
      formData.append('upload_preset', uploadPreset);

      const cloudRes = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
        method: 'POST',
        body: formData,
      });

      if (!cloudRes.ok) {
        const errData = await cloudRes.json();
        throw new Error(errData.error?.message || 'Cloudinary upload failed');
      }

      const cloudData = await cloudRes.json();
      const highResUrl = cloudData.secure_url;

      // 3. Update Supabase profile with both URLs
      // The database trigger will catch the avatar_hd_url update, create the post, and insert into feed_activity
      const { error: updateError } = await supabase
        .from('profiles')
        .update({ 
          avatar_url: lowResUrl,
          avatar_hd_url: highResUrl,
          updated_at: new Date().toISOString()
        })
        .eq('id', profile.id);

      if (updateError) throw updateError;
      
      // Update local state (optimistic)
      setLocalAvatar(lowResUrl);
      setLocalAvatarHd(highResUrl);

      // Update store profile so other views have immediate access
      useStore.getState().setProfile({
        ...profile,
        avatar_url: lowResUrl,
        avatar_hd_url: highResUrl
      });

      // Synchronize client-side RTDB feed indicator for active connections without creating a duplicate feed_activity row
      try {
        await syncFeedRtdbOnly(profile.id);
      } catch (err) {
        console.warn('RTDB feed indicator sync notice:', err);
      }

      // Refresh posts so the newly auto-generated post is displayed immediately
      setTimeout(() => {
        onRefetch?.();
      }, 500);

    } catch (error: any) {
      console.error('Error updating PFP:', error);
      alert(`Failed to update profile picture: ${error.message || error}`);
    } finally {
      setIsUploading(false);
    }
  };

  const handleRemovePfp = async () => {
    try {
      setIsUploading(true);
      setShowPfpMenu(false);
      setShowRemovePfpConfirm(false);

      if (localAvatar) {
        try {
          const parts = localAvatar.split('/avatars/');
          if (parts.length > 1) {
            const pathInBucket = decodeURIComponent(parts[1]).split('?')[0];
            await supabase.storage.from('avatars').remove([pathInBucket]);
          }
        } catch (storageErr) {
          console.warn('Could not delete avatar from storage:', storageErr);
        }
      }

      const { error } = await supabase
        .from('profiles')
        .update({ avatar_url: null, avatar_hd_url: null })
        .eq('id', profile.id);

      if (error) throw error;
      setLocalAvatar(null);
      setLocalAvatarHd(null);
      useStore.getState().setProfile({
        ...profile,
        avatar_url: null,
        avatar_hd_url: null
      });
      // Immediately notify parent component to refresh stats/cache
      onRefetch?.();
    } catch (e: any) {
      alert(`Failed to remove profile picture: ${e.message}`);
    } finally {
      setIsUploading(false);
    }
  };

  const displayedPosts = isOwnProfile ? userPosts : posts;
  const isInitialPostsWave = seenPostIdsRef.current.size === 0;
  const isInitialConnsWave = seenConnIdsRef.current.size === 0;

  useLayoutEffect(() => {
    displayedPosts.forEach((p) => seenPostIdsRef.current.add(p.id));
  }, [displayedPosts]);

  useLayoutEffect(() => {
    connections.forEach((c) => seenConnIdsRef.current.add(c.id));
  }, [connections]);

  const WAVE_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
  const hasActionButtonsTier = !isOwnProfile && !isHumorBot;
  const nameDelay = 0.04;
  const avatarDelay = 0.095;
  const actionsDelay = 0.15;
  const connsHeaderDelay = hasActionButtonsTier ? 0.205 : 0.15;
  const connsStripDelay = hasActionButtonsTier ? 0.25 : 0.195;
  const dividerDelay = isHumorBot ? 0.15 : connsStripDelay + 0.055;
  const basePostsDelay = dividerDelay + 0.035;

  let newConnWaveCounter = 0;
  let newPostWaveCounter = 0;

  return (
    <div ref={profileRootRef} className="pb-6 relative z-10">
      {/* Full Screen Image Viewer */}
      <ProfileImageViewer viewingImage={viewingImage} setViewingImage={setViewingImage} />

      {/* Edit Bot Profile Modal (Admin only) */}
      <AnimatePresence>
        {showEditBotModal && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[120] bg-black/80 backdrop-blur-md flex items-center justify-center p-6"
            onClick={() => setShowEditBotModal(false)}
          >
            <motion.div 
              initial={{ scale: 0.95, opacity: 0, y: 10 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.95, opacity: 0, y: 10 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm bg-[#121212] border border-white/10 rounded-[28px] p-8 shadow-2xl relative"
            >
              <h3 className="text-xl font-bold text-white mb-6 tracking-tight">Edit Bot Profile</h3>
              
              <div className="space-y-4 mb-8">
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-white/40 mb-2">Display Name</label>
                  <input 
                    type="text" 
                    value={botFullName} 
                    onChange={(e) => setBotFullName(e.target.value)}
                    className="w-full bg-white/5 border border-white/10 text-white placeholder:text-white/30 rounded-xl px-4 py-3 focus:outline-none focus:border-white/30 text-sm transition-all"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-white/40 mb-2">Username</label>
                  <input 
                    type="text" 
                    value={botUsername} 
                    onChange={(e) => setBotUsername(e.target.value)}
                    className="w-full bg-white/5 border border-white/10 text-white placeholder:text-white/30 rounded-xl px-4 py-3 focus:outline-none focus:border-white/30 text-sm transition-all"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-white/40 mb-2">Bio / Description</label>
                  <textarea 
                    value={botBio} 
                    onChange={(e) => setBotBio(e.target.value)}
                    rows={3}
                    className="w-full bg-white/5 border border-white/10 text-white placeholder:text-white/30 rounded-xl px-4 py-3 focus:outline-none focus:border-white/30 text-sm transition-all resize-none"
                    placeholder="E.g. Official jokes and memes teller."
                  />
                </div>
              </div>

              <div className="flex gap-3">
                <button 
                  onClick={() => setShowEditBotModal(false)}
                  className="flex-1 bg-white/5 text-white/70 font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:bg-white/10 text-sm"
                >
                  Cancel
                </button>
                <button 
                  onClick={handleSaveBotProfile}
                  className="flex-1 bg-white text-black font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:bg-white/90 text-sm shadow-[0_4px_12px_rgba(255,255,255,0.1)]"
                >
                  Save Changes
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="px-4 pt-8 pb-0 flex flex-col items-center">
        {cropperImageSrc && (
          <ImageCropperModal 
            imageSrc={cropperImageSrc} 
            onClose={() => setCropperImageSrc(null)} 
            onComplete={handleCropComplete} 
          />
        )}
        {/* Full Name above picture */}
        <motion.div
          initial={prefersReducedMotion ? false : { opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.38, delay: nameDelay, ease: WAVE_EASE }}
          className="relative w-full max-w-sm flex justify-center mb-6 select-none"
        >
          <div className="relative inline-flex items-center px-8 max-w-full">
            <h1 
              className={`text-3xl font-bold tracking-tight text-center truncate ${canEditProfile ? 'cursor-pointer hover:opacity-80 active:scale-95 transition-all' : ''}`}
              onClick={() => {
                if (isAdminViewingBot) {
                  setBotFullName(profile.full_name || '');
                  setBotUsername(profile.username || '');
                  setBotBio(profile.bio || '');
                  setShowEditBotModal(true);
                } else if (isOwnProfile) {
                  window.dispatchEvent(new CustomEvent('openCompleteProfile'));
                }
              }}
            >
              {stripEmail(profile.full_name || profile.username)}
            </h1>
            {canEditProfile && (
              <button 
                onClick={() => {
                  if (isAdminViewingBot) {
                    setBotFullName(profile.full_name || '');
                    setBotUsername(profile.username || '');
                    setBotBio(profile.bio || '');
                    setShowEditBotModal(true);
                  } else if (isOwnProfile) {
                    window.dispatchEvent(new CustomEvent('openCompleteProfile'));
                  }
                }}
                className="absolute -right-1 text-white/40 hover:text-white/80 transition-colors active:scale-90 p-1 shrink-0"
                title="Edit Display Name"
              >
                <Pencil size={18} className="stroke-current" />
              </button>
            )}
          </div>
        </motion.div>

        {/* Hidden inputs outside AnimatePresence so it doesn't get unmounted */}
        <input 
          type="file" 
          ref={fileInputRef} 
          className="hidden" 
          accept="image/*" 
          onChange={handleFileChange} 
        />

        {/* Profile Picture Section */}
        <motion.div
          initial={prefersReducedMotion ? false : { opacity: 0, y: 12, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.4, delay: avatarDelay, ease: WAVE_EASE }}
          className="relative mb-8 flex justify-center"
        >
          <div 
            onClick={() => {
              const fullImg = localAvatarHd || profile.avatar_hd_url || localAvatar || profile.avatar_url;
              if (fullImg) {
                setViewingImage(fullImg);
              }
            }}
            className={cn("w-32 h-32 rounded-full bg-white/5 ring-4 ring-white/10 flex items-center justify-center overflow-hidden", (localAvatarHd || profile.avatar_hd_url || localAvatar || profile.avatar_url) ? "cursor-pointer active:scale-95 transition-transform" : "")}
          >
            {(localAvatarHd || profile.avatar_hd_url || localAvatar || profile.avatar_url) ? (
              <img 
                src={localAvatarHd || profile.avatar_hd_url || localAvatar || profile.avatar_url || ''} 
                alt={profile.username} 
                className="w-full h-full object-cover" 
              />
            ) : (
              <UserIcon size={56} className="text-white/20" />
            )}
            
            {isUploading && (
              <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                <div className="w-6 h-6 border-2 border-white/20 border-t-white rounded-full animate-spin" />
              </div>
            )}
          </div>

          {canEditProfile && (
            <div className="absolute -bottom-2 -right-2 pl-4 pb-4">
              <button 
                onClick={(e) => { e.stopPropagation(); setShowPfpMenu(!showPfpMenu); }}
                className="w-10 h-10 bg-white text-black rounded-full flex items-center justify-center border-4 border-black active:scale-95 transition-transform shadow-xl"
              >
                <Pencil size={18} strokeWidth={2.5} />
              </button>

              <AnimatePresence>
                {showPfpMenu && (
                  <motion.div 
                    initial={{ opacity: 0, scale: 0.9, y: 10 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.9, y: 10 }}
                    className="absolute top-12 left-0 min-w-[200px] bg-[#1c1c1c] rounded-2xl p-2 border border-white/10 shadow-2xl z-20"
                    onClick={(e) => e.stopPropagation()}
                  >
                    
                    <button 
                      onClick={() => {
                        setShowPfpMenu(false);
                        const fullImg = localAvatarHd || profile.avatar_hd_url || localAvatar || profile.avatar_url;
                        if (fullImg) setViewingImage(fullImg);
                      }}
                      className="w-full text-left px-4 py-3 rounded-xl hover:bg-white/10 flex items-center text-sm transition-colors"
                    >
                      <Eye size={18} className="mr-3 text-white/70" />
                      Look at picture
                    </button>
                    
                    <button 
                      onClick={() => {
                        setShowPfpMenu(false);
                        fileInputRef.current?.click();
                      }}
                      className="w-full text-left px-4 py-3 rounded-xl hover:bg-white/10 flex items-center text-sm transition-colors mt-1"
                    >
                      <Camera size={18} className="mr-3 text-white/70" />
                      Change picture
                    </button>

                    {(localAvatar || localAvatarHd) && (
                      <button 
                        onClick={() => {
                          setShowPfpMenu(false);
                          setShowRemovePfpConfirm(true);
                        }}
                        className="w-full text-left px-4 py-3 rounded-xl hover:bg-white/10 flex items-center text-sm transition-colors mt-1 text-red-500 font-medium"
                      >
                        <Trash size={18} className="mr-3" />
                        Remove picture
                      </button>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </motion.div>

        {/* Username removed for privacy */}

        {/* Action Buttons for Other Profile */}
        {!isOwnProfile && !isHumorBot && (
          connectionStatus === null ? (
            <div className="h-[44px] mb-8 w-full max-w-xs" aria-hidden="true" />
          ) : (
          <motion.div
            key="profile-action-buttons"
            initial={prefersReducedMotion ? false : { opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.38, delay: actionsDelay, ease: WAVE_EASE }}
            className="flex space-x-3 mb-8 w-full max-w-xs relative"
          >
            {connectionStatus === 'none' && (
              <button 
                onClick={handleRequestConnection}
                className="flex-1 bg-white text-black font-bold py-2.5 rounded-xl active:scale-95 transition-transform"
              >
                Connect
              </button>
            )}
            {connectionStatus === 'pending_sent' && (
              <button 
                onClick={() => connectionId && handleRemoveConnection(connectionId)}
                className="flex-1 border border-white/20 text-white font-bold py-2.5 rounded-xl active:scale-95 transition-transform"
              >
                Requested
              </button>
            )}
            {connectionStatus === 'pending_received' && (
              <button 
                onClick={() => connectionId && handleAcceptConnection(connectionId)}
                className="flex-1 bg-white text-black font-bold py-2.5 rounded-xl active:scale-95 transition-transform"
              >
                Accept pending
              </button>
            )}
             {connectionStatus === 'accepted' && profile.id !== ADMIN_ID && currentUserId !== ADMIN_ID && (
               <>
                  <button 
                    onClick={() => window.dispatchEvent(new CustomEvent('openChat', { detail: { profile } }))}
                    className="w-11 h-11 bg-white text-black rounded-xl flex items-center justify-center shrink-0 active:scale-95 transition-transform"
                  >
                    <MessageCircle size={20} className="fill-current" />
                  </button>
                  <div className="relative flex-1">
                    <button 
                      onClick={(e) => { e.stopPropagation(); setShowConnectedMenu(!showConnectedMenu); }}
                      className="w-full bg-white/10 text-white font-bold py-2.5 rounded-xl flex items-center justify-center text-sm active:scale-95 transition-transform hover:bg-white/15"
                    >
                      Connected
                    </button>
                    <AnimatePresence>
                      {showConnectedMenu && (
                        <motion.div 
                          initial={{ opacity: 0, scale: 0.9, y: 10 }}
                          animate={{ opacity: 1, scale: 1, y: 0 }}
                          exit={{ opacity: 0, scale: 0.9, y: 10 }}
                          className="absolute right-0 left-0 mt-2 bg-[#1c1c1c] rounded-xl border border-white/10 shadow-2xl z-20 overflow-hidden"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button 
                            onClick={(e) => {
                              e.stopPropagation();
                              e.preventDefault();
                              setShowDisconnectConfirm(true);
                              setShowConnectedMenu(false);
                            }}
                            className="w-full px-4 py-3 flex items-center justify-center text-sm hover:bg-white/5 transition-colors text-red-500 font-medium"
                          >
                            <UserMinus size={16} className="mr-2" />
                            Remove connection
                          </button>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                </>
             )}
             {connectionStatus === 'accepted' && (profile.id === ADMIN_ID || currentUserId === ADMIN_ID) && (
               <>
                  <button 
                    onClick={() => window.dispatchEvent(new CustomEvent('openChat', { detail: { profile } }))}
                    className="w-11 h-11 bg-white text-black rounded-xl flex items-center justify-center shrink-0 active:scale-95 transition-transform"
                  >
                    <MessageCircle size={20} className="fill-current" />
                  </button>
                  <div className="flex-1 bg-white/5 text-white/50 text-center font-bold py-2.5 rounded-xl cursor-default border border-white/5 text-sm flex items-center justify-center">
                    {profile.id === ADMIN_ID ? 'Official Account' : 'Connected'}
                  </div>
                </>
             )}
          </motion.div>
          )
        )}

        {/* Connections */}
        {!isHumorBot && (
          <div className="w-full mb-0 mt-4">
          <motion.div
            initial={prefersReducedMotion ? false : { opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.38, delay: connsHeaderDelay, ease: WAVE_EASE }}
            className="flex items-center justify-between mb-4 px-2"
          >
            <h3 
              onClick={() => setShowConnectionsSlide(true)}
              className="text-sm font-bold uppercase tracking-widest text-white/70 flex items-center gap-1.5 cursor-pointer hover:text-white transition-colors select-none"
            >
              Connections <span className="text-white/30 ml-2">{connectionsTotalCount}</span>
            </h3>
            {isOwnProfile && (
              <div className="flex items-center space-x-2">
                <button 
                  onClick={() => setShowRequestsSlide(true)}
                  className={`flex items-center space-x-1 px-3 py-1.5 border rounded-full active:scale-95 transition-all relative ${
                    pendingRequests.length > 0 
                      ? 'bg-white text-black border-white hover:bg-white/90' 
                      : 'bg-white/5 text-white/50 border-white/10 hover:bg-white/10'
                  }`}
                >
                  <Users size={14} className={pendingRequests.length > 0 ? 'text-black' : 'text-white/50'} />
                  <span className="text-xs font-bold">Requests {pendingRequests.length > 0 && `(${pendingRequests.length})`}</span>
                  {isOwnProfile && hasUnseenRequest && pendingRequests.length > 0 && (
                    <span className="absolute -top-0.5 -right-0.5 w-2 h-2 bg-yellow-500 rounded-full border border-black shadow animate-pulse" />
                  )}
                </button>
                <button 
                  onClick={() => setShowSearchModal(true)}
                  className="flex items-center space-x-1 px-3 py-1.5 bg-white/5 border border-white/10 hover:bg-white/10 rounded-full active:scale-95 transition-all"
                >
                  <Plus size={14} className="text-white/70" />
                  <span className="text-xs font-bold text-white/70">Find</span>
                </button>
              </div>
            )}
          </motion.div>
          
          {connections.length > 0 ? (
            <div
              onScroll={(e) => {
                const el = e.currentTarget;
                if (el.scrollLeft > 20 && el.scrollWidth - el.scrollLeft - el.clientWidth < 120 && hasMoreConnections && !isLoadingMoreConnections) {
                  loadMoreConnections();
                }
              }}
              className="flex space-x-4 overflow-x-auto pb-1 px-2 -mx-4 no-scrollbar"
            >
              <div className="w-2 shrink-0"></div>
              {connections.map((conn) => {
                const isNewConn = !seenConnIdsRef.current.has(conn.id);
                const connWaveIdx = isNewConn ? newConnWaveCounter++ : -1;
                const connDelay = isNewConn
                  ? isInitialConnsWave
                    ? connsStripDelay + Math.min(connWaveIdx, 9) * 0.024
                    : Math.min(connWaveIdx, 6) * 0.024
                  : undefined;

                return (
                <motion.div 
                  key={conn.id}
                  initial={prefersReducedMotion || connDelay === undefined ? false : { opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={connDelay !== undefined ? { duration: 0.36, delay: connDelay, ease: WAVE_EASE } : undefined}
                  className="flex flex-col items-center shrink-0 w-16 cursor-pointer active:opacity-70 transition-opacity"
                  onClick={() => onUserClick?.(conn.id)}
                >
                  <div className="w-14 h-14 rounded-full bg-white/5 border border-white/10 overflow-hidden mb-2">
                    {conn.avatar_url ? (
                       <img src={conn.avatar_url} alt={conn.username} className="w-full h-full object-cover" />
                    ) : (
                       <div className="w-full h-full flex items-center justify-center text-white/40 text-xl font-bold">
                         {(conn.username?.[0] || conn.full_name?.[0] || '?').toUpperCase()}
                       </div>
                    )}
                  </div>
                  <p className="text-xs text-white/70 text-center truncate w-full">{stripEmail(conn.full_name || conn.username)}</p>
                </motion.div>
                );
              })}
              {isLoadingMoreConnections && (
                <div className="flex items-center justify-center shrink-0 w-10 h-14">
                  <div className="w-4 h-4 border-2 border-white/20 border-t-white rounded-full animate-spin" />
                </div>
              )}
              <div className="w-2 shrink-0"></div>
            </div>
          ) : (
             <motion.div
               initial={prefersReducedMotion ? false : { opacity: 0, y: 10 }}
               animate={{ opacity: 1, y: 0 }}
               transition={{ duration: 0.38, delay: connsStripDelay, ease: WAVE_EASE }}
               className="bg-white/5 border border-white/5 rounded-2xl p-6 text-center"
             >
               <p className="text-sm text-white/40">No connections yet.</p>
             </motion.div>
          )}
        </div>
        )}

      </div>

      <motion.div
        initial={prefersReducedMotion ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.36, delay: dividerDelay, ease: WAVE_EASE }}
        className="h-px w-full bg-white/[0.08] mt-8 mb-0"
      />

      {/* Posts */}
      <div className="w-full space-y-0 pt-0">
        {displayedPosts.map((post) => {
          const isNewPost = !seenPostIdsRef.current.has(post.id);
          const postWaveIdx = isNewPost ? newPostWaveCounter++ : -1;
          const postEntranceDelay = isNewPost
            ? isInitialPostsWave
              ? basePostsDelay + Math.min(postWaveIdx, 5) * 0.055
              : Math.min(postWaveIdx, 4) * 0.04
            : undefined;

          return (
          <div key={post.id} className="relative">
            <PostCard 
              post={post} 
              currentUserId={currentUserId as string}
              onUserClick={undefined}
              onDelete={onDeletePost}
              onLike={onLikePost}
              onRefetch={onRefetch}
              disableMountAnimation={true}
              entranceDelay={postEntranceDelay}
            />
          </div>
          );
        })}
        {displayedPosts.length === 0 && (
          <motion.div
            initial={prefersReducedMotion ? false : { opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: basePostsDelay, ease: WAVE_EASE }}
            className="py-20 flex flex-col items-center justify-center text-white/20"
          >
             <Camera size={32} className="mb-4 opacity-20" />
             <p className="text-xs uppercase tracking-widest font-medium">No moments captured</p>
          </motion.div>
        )}
        {hasMorePosts && (
          <div ref={postsSentinelRef} className="h-8 w-full flex items-center justify-center">
            {isLoadingMorePosts && (
              <div className="w-5 h-5 border-2 border-white/20 border-t-white rounded-full animate-spin my-4" />
            )}
          </div>
        )}
      </div>

      {/* Footer text */}
      <motion.div
        initial={prefersReducedMotion ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 0.4, delay: basePostsDelay + 0.14, ease: WAVE_EASE }}
        className="mt-16 text-center px-8 pb-12"
      >
        <p className="text-[10px] text-white/20 font-medium uppercase tracking-[0.2em] leading-relaxed">
          {isOwnProfile ? 'You' : (profile.full_name?.split(' ')[0] || profile.username)} entered Socium on<br/>
          <span className="text-white/40">{formatDate(profile.created_at || profile.updated_at).split(',')[0]}</span>
        </p>
      </motion.div>

      <AnimatePresence>
        {showSearchModal && (
          <UserSearchModal 
            onClose={() => setShowSearchModal(false)} 
            onUserClick={(id) => {
              setShowSearchModal(false);
              if (onUserClick) onUserClick(id);
            }} 
          />
        )}
      </AnimatePresence>

      {/* Requests Slide UI */}
      <AnimatePresence>
        {showRequestsSlide && (
          <motion.div
            initial={{ opacity: 0, x: '100%' }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: '100%' }}
            transition={{ type: "tween", ease: [0.25, 1, 0.5, 1], duration: 0.4 }}
            className="fixed inset-0 z-[200] bg-black flex flex-col"
          >
            <div className="flex items-center px-4 h-14 pt-[env(safe-area-inset-top)] border-b border-white/10 shrink-0 bg-black/90 backdrop-blur-xl">
              <button 
                onClick={() => setShowRequestsSlide(false)} 
                className="p-2 -ml-2 text-white/80 active:scale-90 transition-transform absolute"
              >
                <ArrowLeft size={24} />
              </button>
              <h1 className="w-full text-center text-sm font-bold tracking-widest uppercase">REQUESTS</h1>
            </div>

            <div className="flex-1 overflow-y-auto px-4 py-6">
              {pendingRequests.length === 0 ? (
                <div className="flex flex-col items-center justify-center pt-20 text-center">
                  <p className="text-white/40 text-sm mb-6">No connection requests.</p>
                  <button 
                    onClick={() => {
                      setShowRequestsSlide(false);
                      setTimeout(() => setShowSearchModal(true), 100);
                    }}
                    className="flex items-center space-x-2 px-4 py-2.5 bg-white/5 border border-white/10 hover:bg-white/10 rounded-full active:scale-95 transition-all"
                  >
                    <Plus size={16} className="text-white" />
                    <span className="text-sm font-bold text-white">Find Connections</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-4">
                  {pendingRequests.map((req) => (
                    <div key={req.id} className="flex items-center justify-between bg-white/5 rounded-2xl p-4 border border-white/10">
                      <div 
                        className="flex items-center space-x-3 flex-1 min-w-0 cursor-pointer active:opacity-70 transition-opacity"
                        onClick={() => {
                          setShowRequestsSlide(false);
                          if (onUserClick) onUserClick(req.profiles.id);
                        }}
                      >
                        <div className="w-12 h-12 rounded-full overflow-hidden bg-white/10 border border-white/10 shrink-0">
                          {req.profiles.avatar_url ? (
                            <img src={req.profiles.avatar_url} alt="" className="w-full h-full object-cover" />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-lg font-bold text-white/40 uppercase">
                               {req.profiles.username?.[0] || '?'}
                            </div>
                          )}
                        </div>
                        <div className="truncate pr-2">
                          <p className="text-sm font-bold text-white truncate">{stripEmail(req.profiles.full_name || req.profiles.username)}</p>
                        </div>
                      </div>
                      <div className="flex space-x-2 shrink-0">
                        <button 
                          onClick={() => handleAcceptConnection(req.id)} 
                          className="bg-white text-black text-xs font-bold px-4 py-2 rounded-xl active:scale-95 transition-transform"
                        >
                          Accept
                        </button>
                        <button 
                          onClick={() => handleRemoveConnection(req.id, req.profiles.id)} 
                          className="bg-white/10 text-white text-xs font-bold px-4 py-2 rounded-xl active:scale-95 transition-transform"
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  ))}
                  
                  <div className="pt-8 flex justify-center">
                    <button 
                      onClick={() => {
                        setShowRequestsSlide(false);
                        setTimeout(() => setShowSearchModal(true), 100);
                      }}
                      className="flex items-center space-x-2 px-4 py-2 bg-white/5 border border-white/10 hover:bg-white/10 rounded-full active:scale-95 transition-all"
                    >
                      <Plus size={14} className="text-white/70" />
                      <span className="text-xs font-bold text-white/70">Find More</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Connections List Slide UI */}
      {createPortal(
        <AnimatePresence>
          {showConnectionsSlide && (
            <motion.div
              initial={{ opacity: 0, x: '100%' }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: '100%' }}
              transition={{ type: "tween", ease: [0.25, 1, 0.5, 1], duration: 0.4 }}
              className="fixed inset-0 z-[9999] bg-black flex flex-col max-w-lg mx-auto border-x border-white/5 shadow-2xl"
            >
              {/* Header */}
              <div className="flex items-center px-4 h-14 pt-[env(safe-area-inset-top)] border-b border-white/10 shrink-0 bg-black/90 backdrop-blur-xl relative">
                <button 
                  onClick={() => {
                    setShowConnectionsSlide(false);
                    setSearchConnQuery('');
                  }} 
                  className="p-2 -ml-2 text-white/80 active:scale-90 transition-transform absolute left-4"
                >
                  <ArrowLeft size={24} />
                </button>
                <h1 className="w-full text-center text-sm font-bold tracking-widest uppercase">Connections</h1>
              </div>

              {/* Search Bar */}
              <div className="p-4 border-b border-white/10 shrink-0 select-text">
                 <div className="relative">
                   <Search size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-white/40 pointer-events-none" />
                   <input 
                     type="text" 
                     placeholder="Search connections..." 
                     value={searchConnQuery} 
                     onChange={e => setSearchConnQuery(e.target.value)} 
                     className="w-full bg-white/5 border border-white/10 text-white placeholder:text-white/40 rounded-xl pl-12 pr-10 py-3 focus:outline-none focus:border-white/30 text-sm transition-all" 
                   />
                   {searchConnQuery && (
                     <button 
                       onClick={() => setSearchConnQuery('')}
                       className="absolute right-3 top-1/2 -translate-y-1/2 text-white/40 hover:text-white p-1"
                     >
                       <X size={16} />
                     </button>
                   )}
                 </div>
              </div>

              {/* List */}
              <div
                onScroll={handleConnectionsSlideScroll}
                className="flex-1 overflow-y-auto px-0 py-2"
              >
                {(() => {
                  const isSearching = Boolean(searchConnQuery.trim());
                  const displayedConnections = isSearching ? searchConnResults : slideBrowseConns;
                  const loadingList = isSearching ? isSearchingConns : isLoadingSlideBrowse;
                  const loadingMoreList = isSearching ? isLoadingMoreSearchConns : isLoadingMoreSlideBrowse;

                  if (loadingList) {
                    return (
                      <div className="flex flex-col items-center justify-center pt-20 text-center gap-3">
                        <div className="w-6 h-6 border-2 border-white/20 border-t-white rounded-full animate-spin" />
                        <p className="text-white/40 text-xs">{isSearching ? 'Searching connections...' : 'Loading connections...'}</p>
                      </div>
                    );
                  }

                  if (displayedConnections.length === 0) {
                    return (
                      <div className="flex flex-col items-center justify-center pt-20 text-center">
                        <p className="text-white/40 text-sm animate-pulse">No connections found.</p>
                      </div>
                    );
                  }

                  return (
                    <>
                      <div className="divide-y divide-white/5">
                        {displayedConnections.map((conn) => (
                          <div 
                            key={conn.id} 
                            className="w-full flex items-center p-4 active:bg-white/5 hover:bg-white/5 transition-colors gap-4 text-left cursor-pointer"
                            onClick={() => {
                              setShowConnectionsSlide(false);
                              setSearchConnQuery('');
                              if (onUserClick) onUserClick(conn.id);
                            }}
                          >
                            <div className="w-12 h-12 rounded-full overflow-hidden bg-white/10 border border-white/10 shrink-0">
                              {conn.avatar_url ? (
                                <img src={conn.avatar_url} alt="" className="w-full h-full object-cover" />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center text-sm font-medium text-white/50 uppercase">
                                  {conn.username?.[0] || '?'}
                                </div>
                              )}
                            </div>
                            <div className="flex-1 text-left overflow-hidden">
                              <p className="truncate text-sm font-bold text-white">{stripEmail(conn.full_name || conn.username)}</p>
                            </div>
                          </div>
                        ))}
                      </div>
                      {loadingMoreList && (
                        <div className="flex items-center justify-center py-4 gap-2 text-white/40 text-xs">
                          <div className="w-4 h-4 border-2 border-white/20 border-t-white rounded-full animate-spin" />
                          <span>Loading more...</span>
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}

      {/* Disconnect Connection Confirmation Modal */}
      {createPortal(
        <AnimatePresence>
          {showDisconnectConfirm && (
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-[10002] bg-black/80 backdrop-blur-md flex items-center justify-center p-6"
              onClick={() => setShowDisconnectConfirm(false)}
            >
              <motion.div 
                initial={{ scale: 0.95, opacity: 0, y: 10 }}
                animate={{ scale: 1, opacity: 1, y: 0 }}
                exit={{ scale: 0.95, opacity: 0, y: 10 }}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-xs bg-[#1A1A1A] border border-white/10 rounded-[28px] overflow-hidden shadow-2xl p-8 text-center"
              >
                <h3 className="text-white text-base font-bold mb-8 tracking-tight">Are you sure you want to remove this connection?</h3>
                <div className="flex gap-3">
                  <button 
                    onClick={() => setShowDisconnectConfirm(false)}
                    className="flex-1 bg-white text-black font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:bg-white/90 text-sm"
                  >
                    Cancel
                  </button>
                  <button 
                    onClick={() => {
                      if (connectionId) {
                        handleRemoveConnection(connectionId);
                      } else if (!isOwnProfile) {
                         handleRemoveConnection('unknown', profile.id);
                      }
                      setShowDisconnectConfirm(false);
                    }}
                    className="flex-1 bg-red-500 text-white font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:brightness-110 text-sm shadow-[0_4px_12px_rgba(239,68,68,0.25)]"
                  >
                    Remove
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}

      {/* Remove Profile Picture Confirmation Modal */}
      {createPortal(
        <AnimatePresence>
          {showRemovePfpConfirm && (
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-[10001] bg-black/80 backdrop-blur-md flex items-center justify-center p-6"
              onClick={() => setShowRemovePfpConfirm(false)}
            >
              <motion.div 
                initial={{ scale: 0.95, opacity: 0, y: 10 }}
                animate={{ scale: 1, opacity: 1, y: 0 }}
                exit={{ scale: 0.95, opacity: 0, y: 10 }}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-xs bg-[#1A1A1A] border border-white/10 rounded-[28px] overflow-hidden shadow-2xl p-8 text-center"
              >
                <h3 className="text-white text-base font-bold mb-8 tracking-tight">Are you sure you want to delete your profile picture?</h3>
                <div className="flex gap-3">
                  <button 
                    onClick={() => setShowRemovePfpConfirm(false)}
                    className="flex-1 bg-white text-black font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:bg-white/90 text-sm"
                  >
                    Cancel
                  </button>
                  <button 
                    onClick={handleRemovePfp}
                    className="flex-1 bg-red-500 text-white font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:brightness-110 text-sm shadow-[0_4px_12px_rgba(239,68,68,0.25)]"
                  >
                    Remove
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </div>
  );
}
