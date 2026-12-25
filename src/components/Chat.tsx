import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { useStore } from '@/src/store/useStore';
import { Profile } from '@/src/types';
import { ChatListItemType } from '@/src/types/chat';
import { useChatList, searchChatsPage } from './chat/useChatList';
import { ChatRoom } from './chat/ChatRoom';
import { CreateGroupModal } from './chat/CreateGroupModal';
import { GroupChatSettings } from './chat/GroupChatSettings';
import { PrivateChatSettings } from './chat/PrivateChatSettings';
import { cn } from '@/src/lib/utils';
import { Search, X } from 'lucide-react';

const SEARCH_INITIAL_LIMIT = 12;
const SEARCH_NEXT_LIMIT = 8;
const playedInitialChatWaveUsers = new Set<string>();

interface ChatProps {
  currentUserId: string;
  initialActiveChat?: ChatListItemType | null;
  onCloseChat?: () => void;
  onActiveChatChange?: (chat: ChatListItemType | null) => void;
  onChatStateChange?: (isOpen: boolean) => void;
}

export default function Chat({ currentUserId, initialActiveChat, onCloseChat, onActiveChatChange, onChatStateChange }: ChatProps) {
  const prefersReducedMotion = useReducedMotion();
  const shouldPlayFirstLoadWaveRef = useRef(!playedInitialChatWaveUsers.has(currentUserId));
  const { 
    chats, 
    loading, 
    loadingMore, 
    hasMore, 
    fetchMoreChats, 
    flushPendingRefresh,
    updateChatList, 
    inboxStates, 
    markChatAsSeenOptimistically 
  } = useChatList(currentUserId);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ChatListItemType[]>([]);
  const [searching, setSearching] = useState(false);
  const [loadingMoreSearch, setLoadingMoreSearch] = useState(false);
  const [hasMoreSearch, setHasMoreSearch] = useState(false);

  const [activeChat, setActiveChat] = useState<ChatListItemType | null>(initialActiveChat || null);
  const [isCreatingGroup, setIsCreatingGroup] = useState(false);
  const [isGroupSettingsOpen, setIsGroupSettingsOpen] = useState(false);

  const chatsRef = useRef<ChatListItemType[]>(chats);
  chatsRef.current = chats;
  const searchConnOffsetRef = useRef(0);
  const searchGrpOffsetRef = useRef(0);
  const activeSearchIdRef = useRef(0);
  const isFetchingMoreSearchRef = useRef(false);

  useEffect(() => { onChatStateChange?.(!!activeChat); }, [activeChat, onChatStateChange]);
  useEffect(() => {
    return () => {
      onChatStateChange?.(false);
    };
  }, [onChatStateChange]);

  useEffect(() => {
    const handleOpenCreateGroup = () => setIsCreatingGroup(true);
    window.addEventListener('openCreateGroup', handleOpenCreateGroup);
    return () => window.removeEventListener('openCreateGroup', handleOpenCreateGroup);
  }, []);

  const scrollRef = React.useRef<HTMLDivElement>(null);
  const sentinelRef = React.useRef<HTMLDivElement>(null);
  const userHasScrolledRef = React.useRef(false);

  const trimmedQuery = searchQuery.trim();
  const isSearchMode = trimmedQuery.length > 0;

  // Debounced server-side initial search (12 items max)
  useEffect(() => {
    if (!trimmedQuery) {
      activeSearchIdRef.current++;
      setSearchResults([]);
      setSearching(false);
      setLoadingMoreSearch(false);
      setHasMoreSearch(false);
      searchConnOffsetRef.current = 0;
      searchGrpOffsetRef.current = 0;
      isFetchingMoreSearchRef.current = false;
      return;
    }

    const reqId = ++activeSearchIdRef.current;
    setSearching(true);
    searchConnOffsetRef.current = 0;
    searchGrpOffsetRef.current = 0;
    isFetchingMoreSearchRef.current = false;

    const timer = setTimeout(async () => {
      try {
        const res = await searchChatsPage({
          currentUserId,
          rawQuery: trimmedQuery,
          connOffset: 0,
          grpOffset: 0,
          limit: SEARCH_INITIAL_LIMIT,
          isInitial: true,
          cachedChats: chatsRef.current,
        });
        if (activeSearchIdRef.current !== reqId) return;
        searchConnOffsetRef.current = res.nextConnOffset;
        searchGrpOffsetRef.current = res.nextGrpOffset;
        setSearchResults(res.items);
        setHasMoreSearch(res.hasMore);
        if (scrollRef.current) {
          scrollRef.current.scrollTop = 0;
          userHasScrolledRef.current = false;
        }
      } catch (err) {
        console.error('[Chat] search error:', err);
        if (activeSearchIdRef.current === reqId) {
          setSearchResults([]);
          setHasMoreSearch(false);
        }
      } finally {
        if (activeSearchIdRef.current === reqId) {
          setSearching(false);
        }
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [trimmedQuery, currentUserId]);

  const loadMoreSearchChats = useCallback(async () => {
    if (!trimmedQuery || !currentUserId || isFetchingMoreSearchRef.current || !hasMoreSearch || searching) {
      return;
    }
    const reqId = activeSearchIdRef.current;
    isFetchingMoreSearchRef.current = true;
    setLoadingMoreSearch(true);

    try {
      const res = await searchChatsPage({
        currentUserId,
        rawQuery: trimmedQuery,
        connOffset: searchConnOffsetRef.current,
        grpOffset: searchGrpOffsetRef.current,
        limit: SEARCH_NEXT_LIMIT,
        isInitial: false,
        cachedChats: chatsRef.current,
      });
      if (activeSearchIdRef.current !== reqId) return;
      searchConnOffsetRef.current = res.nextConnOffset;
      searchGrpOffsetRef.current = res.nextGrpOffset;

      setSearchResults(prev => {
        const existingIds = new Set(prev.map(p => p.id));
        const unique = res.items.filter(item => !existingIds.has(item.id));
        return [...prev, ...unique];
      });
      setHasMoreSearch(res.hasMore);
    } catch (err) {
      console.error('[Chat] load more search error:', err);
    } finally {
      isFetchingMoreSearchRef.current = false;
      if (activeSearchIdRef.current === reqId) {
        setLoadingMoreSearch(false);
      }
    }
  }, [trimmedQuery, currentUserId, hasMoreSearch, searching]);

  // Scroll listener for browse (5 per scroll) and search (8 per scroll) pagination
  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const target = e.currentTarget;
    if (target.scrollTop > 30) {
      userHasScrolledRef.current = true;
    }
    if (target.scrollHeight - target.scrollTop - target.clientHeight < 250) {
      if (isSearchMode) {
        if (hasMoreSearch && !loadingMoreSearch && !searching) {
          loadMoreSearchChats();
        }
      } else if (userHasScrolledRef.current && hasMore && !loadingMore && !loading) {
        fetchMoreChats();
      }
    }
  };

  // IntersectionObserver for bottom sentinel
  useEffect(() => {
    if (!sentinelRef.current) return;
    if (isSearchMode) {
      if (!hasMoreSearch || searching) return;
    } else {
      if (!hasMore || loading) return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          if (isSearchMode) {
            if (hasMoreSearch && !loadingMoreSearch && !searching) {
              loadMoreSearchChats();
            }
          } else if (userHasScrolledRef.current && hasMore && !loadingMore) {
            fetchMoreChats();
          }
        }
      },
      { root: scrollRef.current, rootMargin: '100px', threshold: 0 }
    );

    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [
    isSearchMode,
    hasMore,
    loadingMore,
    loading,
    chats.length,
    hasMoreSearch,
    loadingMoreSearch,
    searching,
    searchResults.length,
    fetchMoreChats,
    loadMoreSearchChats,
  ]);

  useEffect(() => {
    const handleResetTab = (e: any) => {
      if (e.detail?.tabId === 'chat') {
        if (activeChat) {
          setActiveChat(null);
          onCloseChat?.();
        } else if (scrollRef.current) {
          scrollRef.current.scrollTo({ top: 0, behavior: 'smooth' });
          userHasScrolledRef.current = false;
        }
      }
    };
    window.addEventListener('resetTab', handleResetTab);
    return () => window.removeEventListener('resetTab', handleResetTab);
  }, [activeChat]);

  useEffect(() => { 
    if (initialActiveChat !== undefined) {
      setActiveChat(initialActiveChat); 
    }
  }, [initialActiveChat]);

  useEffect(() => {
    if (activeChat) {
      const updatedChat = chats.find(c => c.id === activeChat.id);
      if (updatedChat && (updatedChat.name !== activeChat.name || updatedChat.avatar_url !== activeChat.avatar_url || updatedChat.groupChat !== activeChat.groupChat)) {
        setActiveChat(updatedChat);
      }
    }
  }, [chats, activeChat]);

  const displayedChats = isSearchMode ? searchResults : chats;
  const activeListLoading = isSearchMode ? searching : loading;
  const rowPrefix = isSearchMode ? 's' : 'b';
  const playFirstLoadWave = !isSearchMode && !activeListLoading && shouldPlayFirstLoadWaveRef.current && displayedChats.length > 0;

  useLayoutEffect(() => {
    if (!isSearchMode && !activeListLoading && chats.length > 0) {
      playedInitialChatWaveUsers.add(currentUserId);
      shouldPlayFirstLoadWaveRef.current = false;
    }
  }, [isSearchMode, activeListLoading, chats.length, currentUserId]);

  return (
    <div className="flex flex-col h-full bg-black overflow-hidden relative">
      <div className="absolute inset-0 flex flex-col h-full select-none [user-select:none] [-webkit-user-select:none] [-webkit-touch-callout:none]">
        <div className="p-4 pt-safe border-b border-white/10 shrink-0">
           <div className="relative">
             <Search size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-white/40" />
             <input
               type="text"
               placeholder="Search chats..."
               value={searchQuery}
               onChange={e => setSearchQuery(e.target.value)}
               className={cn(
                 "w-full bg-white/5 border border-white/10 text-white placeholder:text-white/40 rounded-xl pl-12 py-3 focus:outline-none focus:border-white/30 text-sm transition-all",
                 searchQuery ? "pr-10" : "pr-4"
               )}
             />
             {searchQuery && (
               <button
                 type="button"
                 onClick={() => setSearchQuery('')}
                 className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-white/40 hover:text-white transition-colors"
                 aria-label="Clear chat search"
               >
                 <X size={16} />
               </button>
             )}
           </div>
        </div>
        <div 
          ref={scrollRef} 
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto relative [-webkit-overflow-scrolling:touch]"
        >
          <AnimatePresence>
            {activeListLoading && (
              <motion.div
                key="chat-breathing-loader"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.35, ease: 'easeOut' }}
                className="feed-breathing-loader"
                role="status"
                aria-label="Loading chats"
              >
                <div className="feed-breathing-halo" />
                <div className="feed-breathing-crest" />
                <div className="feed-breathing-edge" />
              </motion.div>
            )}
          </AnimatePresence>

          {!activeListLoading && displayedChats.length === 0 ? (
            <motion.div
              initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
              className="p-8 text-center text-white/40 text-sm"
            >
              No chats found
            </motion.div>
          ) : (
            displayedChats.map((rawChat, idx) => {
              const latestCached = chats.find(x => x.id === rawChat.id);
              const c = latestCached || rawChat;
              const isUnread = inboxStates?.[c.id] === false || (inboxStates?.[c.id] === undefined && c.unreadCount !== undefined && c.unreadCount > 0);
              const rowKey = `${rowPrefix}-${c.id}`;
              const rowDelay = playFirstLoadWave ? 0.03 + Math.min(idx, 11) * 0.036 : undefined;
              return (
              <motion.button 
                key={rowKey}
                initial={prefersReducedMotion || rowDelay === undefined ? false : { opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={rowDelay !== undefined ? { duration: 0.36, delay: rowDelay, ease: [0.22, 1, 0.36, 1] } : undefined}
                onClick={() => {
                  markChatAsSeenOptimistically(c.id);
                  setActiveChat(c);
                  onActiveChatChange?.(c);
                }} 
                className="w-full flex items-center p-4 border-b border-white/5 active:bg-white/5 transition-colors gap-4 text-left cursor-pointer"
              >
                 <div className={cn("w-12 h-12 shrink-0 relative flex items-center justify-center", (c.avatar_url || !c.isGroup) ? "rounded-full overflow-hidden bg-white/10 border border-white/10" : "")}>
                    {c.isGroup ? (
                       <div className="w-full h-full relative">
                         {c.avatar_url ? (
                           <img src={c.avatar_url} className="w-full h-full object-cover" />
                         ) : c.participants && c.participants.length > 0 ? (
                           c.participants.slice(0,3).map((p, i, arr) => (
                             <div key={i} className={cn("absolute rounded-full border border-black overflow-hidden bg-white/20", arr.length === 1 ? "inset-0" : arr.length === 2 ? (i === 0 ? "top-0 left-0 w-8 h-8" : "bottom-0 right-0 w-8 h-8") : (i === 0 ? "top-0 left-1/2 -translate-x-1/2 w-7 h-7 z-20" : i === 1 ? "bottom-0 left-0 w-7 h-7 z-10" : "bottom-0 right-0 w-7 h-7 z-10"))}>
                               {p?.avatar_url ? <img src={p.avatar_url} className="w-full h-full object-cover" /> : <div className="w-full h-full bg-white/20 flex items-center justify-center font-bold text-[10px] text-white/70">{(p?.full_name?.charAt(0) || p?.username?.charAt(0) || '?').toUpperCase()}</div>}
                             </div>
                           ))
                         ) : <div className="text-sm font-medium text-white/50 w-full h-full flex items-center justify-center bg-white/10 rounded-full border border-white/10">{(c.name?.charAt(0) || '?').toUpperCase()}</div>}
                       </div>
                    ) : (
                      c.avatar_url ? <img src={c.avatar_url} alt="" className="w-full h-full object-cover" /> : <div className="w-full h-full flex items-center justify-center text-sm font-medium text-white/50">{(c.name.charAt(0) || '?').toUpperCase()}</div>
                    )}
                 </div>
                 <div className="flex-1 text-left overflow-hidden">
                   <p className={cn("truncate text-sm", isUnread ? "font-extrabold text-white" : "font-bold text-white/90")}>{c.name}</p>
                   {c.lastMessage && (
                     <p className={cn("text-xs truncate mt-1", isUnread ? "text-white font-semibold" : "text-white/40")}>
                       {(() => {
                         const msg = c.lastMessage;
                         const isMine = msg.sender_id === currentUserId;
                         const mt = msg.media_type;
                         if (mt === 'shared_post') return isMine ? 'You shared a post' : 'Shared a post';
                         if (mt === 'image') return isMine ? 'You sent a photo' : c.isGroup ? 'Sent a photo' : 'Sent you a photo';
                         if (mt === 'video') return isMine ? 'You sent a video' : c.isGroup ? 'Sent a video' : 'Sent you a video';
                         if (mt === 'audio') return isMine ? 'You sent a voice message' : c.isGroup ? 'Sent a voice message' : 'Sent you a voice message';
                         if (mt === 'sketch') return isMine ? 'You sent a sketch' : c.isGroup ? 'Sent a sketch' : 'Sent you a sketch';
                         if (mt === 'location') return isMine ? 'You shared location' : c.isGroup ? 'Shared location' : 'Shared a location';
                         return `${isMine ? 'You: ' : ''}${msg.content || 'Shared a message'}`;
                       })()}
                     </p>
                   )}
                 </div>
                 <div className="flex flex-col items-end gap-1">
                   {c.lastMessage && <div className="shrink-0 text-[10px] text-white/30">{new Date(c.lastMessage.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</div>}
                   {isUnread ? <div className="w-2.5 h-2.5 bg-white rounded-full" /> : null}
                 </div>
              </motion.button>
              );
            })
          )}

          {/* Bottom Sentinel for browse (5-per-scroll) and search (8-per-scroll) pagination */}
          {((!isSearchMode && chats.length >= 12 && hasMore) || (isSearchMode && hasMoreSearch && !searching)) && (
            <div ref={sentinelRef} className="py-4 flex justify-center items-center">
              {((!isSearchMode && loadingMore && userHasScrolledRef.current) || (isSearchMode && loadingMoreSearch)) && (
                <div className="w-5 h-5 border-2 border-white/20 border-t-white rounded-full animate-spin" />
              )}
            </div>
          )}
        </div>
      </div>

      {typeof document !== 'undefined' && createPortal(
        <>
          <AnimatePresence>
            {activeChat && (
              <ChatRoom 
                key={activeChat.id}
                currentUserId={currentUserId} 
                activeChat={activeChat} 
                onClose={() => { 
                    markChatAsSeenOptimistically(activeChat.id);
                    setActiveChat(null); 
                    onCloseChat?.();
                    flushPendingRefresh();
                }} 
                onOpenProfile={(id) => window.dispatchEvent(new CustomEvent('openProfile', { detail: { userId: id, forcePopup: true } }))}
                openSettings={() => setIsGroupSettingsOpen(true)}
              />
            )}
          </AnimatePresence>

          <AnimatePresence>
            {isGroupSettingsOpen && activeChat && (
              activeChat.isGroup ? (
                <GroupChatSettings
                  currentUserId={currentUserId}
                  activeChat={activeChat}
                  onClose={() => setIsGroupSettingsOpen(false)}
                  onUpdate={(updatedChat) => {
                    setActiveChat(updatedChat);
                    updateChatList(prev => prev.map(c => c.id === updatedChat.id ? updatedChat : c));
                  }}
                  onLeave={() => {
                    setIsGroupSettingsOpen(false);
                    setActiveChat(null);
                    updateChatList(prev => prev.filter(c => c.id !== activeChat.id));
                  }}
                />
              ) : (
                <PrivateChatSettings
                  currentUserId={currentUserId}
                  activeChat={activeChat}
                  onClose={() => setIsGroupSettingsOpen(false)}
                />
              )
            )}
          </AnimatePresence>
        </>,
        document.body
      )}

      {isCreatingGroup && (
        <CreateGroupModal 
          currentUserId={currentUserId}
          connections={chats}
          onClose={() => setIsCreatingGroup(false)}
          onGroupCreated={(chat) => {
             updateChatList(prev => [chat, ...prev]);
             setIsCreatingGroup(false);
             setActiveChat(chat);
             onActiveChatChange?.(chat);
          }}
        />
      )}
    </div>
  );
}
