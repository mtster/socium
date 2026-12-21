export type NotificationCleanupScope =
  | { kind: 'call'; callId: string }
  | { kind: 'group'; groupChatId: string }
  | { kind: 'dm'; peerId: string }
  | { kind: 'feed' }
  | { kind: 'request' };

function cleanId(val: unknown): string {
  if (val === null || val === undefined) return '';
  const str = String(val).trim();
  if (!str || str === 'null' || str === 'undefined' || str === 'false') return '';
  return str;
}

function parseNotificationMeta(notification: Notification) {
  const rawData = (notification.data && typeof notification.data === 'object')
    ? (notification.data as Record<string, any>)
    : {};
  const nested = (rawData.data && typeof rawData.data === 'object')
    ? (rawData.data as Record<string, any>)
    : {};
  const fcmData = (rawData.FCM_MSG?.data && typeof rawData.FCM_MSG.data === 'object')
    ? (rawData.FCM_MSG.data as Record<string, any>)
    : {};

  let callId = cleanId(rawData.callId || nested.callId || fcmData.callId);
  let activityId = cleanId(
    rawData.activityId || rawData.activity_id ||
    nested.activityId || nested.activity_id ||
    fcmData.activityId || fcmData.activity_id
  );
  let groupChatId = cleanId(
    rawData.groupChatId || rawData.group_chat_id || rawData.groupId || rawData.group_id ||
    nested.groupChatId || nested.group_chat_id || nested.groupId || nested.group_id ||
    fcmData.groupChatId || fcmData.group_chat_id || fcmData.groupId || fcmData.group_id
  );
  let chatId = cleanId(
    rawData.chatId || rawData.chat_id ||
    nested.chatId || nested.chat_id ||
    fcmData.chatId || fcmData.chat_id
  );
  let senderId = cleanId(
    rawData.senderId || rawData.sender_id || rawData.chatWith || rawData.chat_with ||
    nested.senderId || nested.sender_id || nested.chatWith || nested.chat_with ||
    fcmData.senderId || fcmData.sender_id || fcmData.chatWith || fcmData.chat_with
  );
  let requesterId = cleanId(
    rawData.requesterId || rawData.requester_id ||
    nested.requesterId || nested.requester_id ||
    fcmData.requesterId || fcmData.requester_id
  );
  let tab = cleanId(rawData.tab || nested.tab || fcmData.tab);
  const type = cleanId(rawData.type || nested.type || fcmData.type).toLowerCase();
  const category = cleanId(rawData.category || nested.category || fcmData.category).toLowerCase();
  const cleanupKey = cleanId(rawData.cleanupKey);
  const tag = cleanId(notification.tag);

  const rawUrl = cleanId(rawData.url || nested.url || fcmData.url);
  if (rawUrl && typeof window !== 'undefined') {
    try {
      const parsed = new URL(rawUrl, window.location.origin);
      const pathMatch = parsed.pathname.match(/^\/chat\/([^/?#]+)$/);
      if (pathMatch && pathMatch[1]) {
        const pathId = cleanId(decodeURIComponent(pathMatch[1]));
        const pathType = parsed.searchParams.get('type');
        if (pathType === 'group' && !groupChatId) {
          groupChatId = pathId;
        } else if (pathType === 'dm' && !senderId) {
          senderId = pathId;
        } else if (!chatId && !groupChatId && !senderId) {
          chatId = pathId;
        }
      }
      if (!callId) callId = cleanId(parsed.searchParams.get('incoming_call'));
      if (!activityId) activityId = cleanId(parsed.searchParams.get('activity_id'));
      if (!tab) tab = cleanId(parsed.searchParams.get('tab'));
      if (!groupChatId) {
        groupChatId = cleanId(
          parsed.searchParams.get('groupChatId') ||
          parsed.searchParams.get('group_chat_id') ||
          parsed.searchParams.get('groupId') ||
          parsed.searchParams.get('group_id')
        );
      }
      if (!chatId) {
        chatId = cleanId(parsed.searchParams.get('chatId') || parsed.searchParams.get('chat_id'));
      }
      if (!senderId) {
        senderId = cleanId(
          parsed.searchParams.get('chat_with') ||
          parsed.searchParams.get('chatWith') ||
          parsed.searchParams.get('senderId') ||
          parsed.searchParams.get('sender_id')
        );
      }
    } catch {}
  }

  return {
    callId,
    activityId,
    groupChatId,
    chatId,
    senderId,
    requesterId,
    tab,
    type,
    category,
    cleanupKey,
    tag,
  };
}

function matchesScope(notification: Notification, scope: NotificationCleanupScope): boolean {
  const meta = parseNotificationMeta(notification);

  if (scope.kind === 'call') {
    const id = cleanId(scope.callId);
    if (!id) return false;
    return meta.callId === id || meta.cleanupKey === `call:${id}` || meta.tag === `call_${id}`;
  }

  if (scope.kind === 'group') {
    const id = cleanId(scope.groupChatId);
    if (!id) return false;
    if (meta.callId || meta.activityId || meta.category === 'feed' || meta.category === 'request' || meta.category === 'dm') {
      return false;
    }
    if (meta.cleanupKey === `group:${id}` || meta.groupChatId === id) return true;
    // Legacy group pushes carried group id in ?chatId=<groupId> without groupChatId
    return !meta.groupChatId && meta.chatId === id;
  }

  if (scope.kind === 'dm') {
    const id = cleanId(scope.peerId);
    if (!id) return false;
    if (meta.callId || meta.activityId || meta.groupChatId) return false;
    if (meta.category === 'feed' || meta.category === 'request' || meta.category === 'group' || meta.type === 'group') {
      return false;
    }
    if (meta.cleanupKey === `dm:${id}`) return true;
    // Guard against legacy group pushes where chatId=groupId and senderId=memberId
    if (meta.chatId && meta.chatId !== id) return false;
    return meta.senderId === id || meta.chatId === id;
  }

  if (scope.kind === 'feed') {
    return (
      meta.category === 'feed' ||
      meta.type === 'activity' ||
      meta.cleanupKey === 'feed' ||
      Boolean(meta.activityId)
    );
  }

  if (scope.kind === 'request') {
    if (meta.callId || meta.groupChatId || meta.chatId || meta.senderId || meta.activityId) {
      return false;
    }
    return (
      meta.category === 'request' ||
      meta.type === 'request' ||
      meta.cleanupKey === 'request' ||
      Boolean(meta.requesterId) ||
      meta.tab === 'profile'
    );
  }

  return false;
}

/**
 * Cleans up stale OS notification banners for a specific scope (DM thread,
 * group chat, feed inbox, connection requests, or call) without touching
 * unrelated unread notifications.
 *
 * Uses both a Service Worker postMessage AND a direct getNotifications() sweep
 * with NO tag filter for maximum reliability on iOS WebKit PWAs.
 */
export async function clearNotificationsByScope(scope: NotificationCleanupScope): Promise<void> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;

  try {
    const reg = await navigator.serviceWorker.ready;
    if (!reg) return;

    const targets = new Set<ServiceWorker>();
    if (reg.active) targets.add(reg.active);
    if (navigator.serviceWorker.controller) targets.add(navigator.serviceWorker.controller);
    targets.forEach((worker) => {
      try {
        worker.postMessage({ type: 'CLEAR_NOTIFICATIONS', scope });
      } catch {}
    });

    if (typeof reg.getNotifications === 'function') {
      const all = await reg.getNotifications();
      for (const n of all) {
        if (matchesScope(n, scope)) {
          try {
            n.close();
          } catch {}
        }
      }
    }
  } catch {
    // Ignore on browsers/contexts where notification inspection is unavailable
  }
}

export function clearChatNotifications(chatId: string, isGroup: boolean): Promise<void> {
  const id = cleanId(chatId);
  if (!id) return Promise.resolve();
  return clearNotificationsByScope(
    isGroup ? { kind: 'group', groupChatId: id } : { kind: 'dm', peerId: id }
  );
}

export function clearFeedNotifications(): Promise<void> {
  return clearNotificationsByScope({ kind: 'feed' });
}

export function clearRequestNotifications(): Promise<void> {
  return clearNotificationsByScope({ kind: 'request' });
}

export function clearCallNotifications(callId: string): Promise<void> {
  const id = cleanId(callId);
  if (!id) return Promise.resolve();
  return clearNotificationsByScope({ kind: 'call', callId: id });
}
