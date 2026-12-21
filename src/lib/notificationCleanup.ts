import { appendNotifDebugLog, shortDebugId, summarizeTagCounts } from './notifDebugLog';

export type NotificationCleanupScope =
  | { kind: 'call'; callId: string }
  | { kind: 'group'; groupChatId: string }
  | { kind: 'dm'; peerId: string }
  | { kind: 'post'; postId: string }
  | { kind: 'feed' }
  | { kind: 'request'; requesterId?: string };

function cleanId(val: unknown): string {
  if (val === null || val === undefined) return '';
  const str = String(val).trim();
  if (!str || str === 'null' || str === 'undefined' || str === 'false') return '';
  return str;
}

export function scopeToGroupKey(scope: NotificationCleanupScope): string {
  switch (scope.kind) {
    case 'dm':
      return `chat:${cleanId(scope.peerId)}`;
    case 'group':
      return `group:${cleanId(scope.groupChatId)}`;
    case 'post':
      return `post:${cleanId(scope.postId)}`;
    case 'feed':
      return 'feed:general';
    case 'request': {
      const rid = cleanId(scope.requesterId);
      return rid ? `connect:${rid}` : '';
    }
    case 'call':
      return `call:${cleanId(scope.callId)}`;
  }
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
  let postId = cleanId(
    rawData.postId || rawData.post_id ||
    nested.postId || nested.post_id ||
    fcmData.postId || fcmData.post_id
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
  const groupKey = cleanId(rawData.groupKey || nested.groupKey || fcmData.groupKey);
  const cleanupKey = cleanId(rawData.cleanupKey);
  const tag = cleanId(notification.tag);

  const rawUrl = cleanId(rawData.url || rawData.navigate || nested.url || fcmData.url);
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
      if (!postId) postId = cleanId(parsed.searchParams.get('post_id') || parsed.searchParams.get('postId'));
      if (!tab) tab = cleanId(parsed.searchParams.get('tab'));
      if (!requesterId) {
        requesterId = cleanId(parsed.searchParams.get('requester_id') || parsed.searchParams.get('requesterId'));
      }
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
    postId,
    groupChatId,
    chatId,
    senderId,
    requesterId,
    tab,
    type,
    category,
    groupKey,
    cleanupKey,
    tag,
  };
}

function matchesScope(notification: Notification, scope: NotificationCleanupScope): boolean {
  const meta = parseNotificationMeta(notification);

  if (scope.kind === 'call') {
    const id = cleanId(scope.callId);
    if (!id) return false;
    return (
      meta.callId === id ||
      meta.groupKey === `call:${id}` ||
      meta.cleanupKey === `call:${id}` ||
      meta.tag === `call:${id}` ||
      meta.tag === `call_${id}`
    );
  }

  if (scope.kind === 'group') {
    const id = cleanId(scope.groupChatId);
    if (!id) return false;
    if (meta.callId || meta.activityId || meta.postId || meta.category === 'feed' || meta.category === 'post' || meta.category === 'request' || meta.category === 'dm') {
      return false;
    }
    if (
      meta.groupKey === `group:${id}` ||
      meta.cleanupKey === `group:${id}` ||
      meta.tag === `group:${id}` ||
      meta.tag === `group_${id}` ||
      meta.groupChatId === id
    ) {
      return true;
    }
    // Legacy group pushes carried group id in ?chatId=<groupId> without groupChatId
    return !meta.groupChatId && meta.chatId === id;
  }

  if (scope.kind === 'dm') {
    const id = cleanId(scope.peerId);
    if (!id) return false;
    if (meta.callId || meta.activityId || meta.postId || meta.groupChatId) return false;
    if (meta.category === 'feed' || meta.category === 'post' || meta.category === 'request' || meta.category === 'group' || meta.type === 'group') {
      return false;
    }
    if (
      meta.groupKey === `chat:${id}` ||
      meta.cleanupKey === `dm:${id}` ||
      meta.cleanupKey === `chat:${id}` ||
      meta.tag === `chat:${id}` ||
      meta.tag === `dm_${id}`
    ) {
      return true;
    }
    // Guard against legacy group pushes where chatId=groupId and senderId=memberId
    if (meta.chatId && meta.chatId !== id) return false;
    return meta.senderId === id || meta.chatId === id;
  }

  if (scope.kind === 'post') {
    const id = cleanId(scope.postId);
    if (!id) return false;
    return (
      meta.groupKey === `post:${id}` ||
      meta.cleanupKey === `post:${id}` ||
      meta.tag === `post:${id}` ||
      meta.postId === id
    );
  }

  if (scope.kind === 'feed') {
    if (meta.callId || meta.groupChatId || meta.chatId || meta.senderId || meta.requesterId) {
      return false;
    }
    // Do not wipe post-specific notifications (post:<post_id>) when clearing general feed activity
    if (meta.postId || meta.groupKey.startsWith('post:') || meta.tag.startsWith('post:')) {
      return false;
    }
    return (
      meta.groupKey === 'feed:general' ||
      meta.tag === 'feed:general' ||
      meta.tag === 'feed' ||
      meta.cleanupKey === 'feed' ||
      meta.cleanupKey === 'feed:general' ||
      meta.category === 'feed' ||
      meta.type === 'activity' ||
      Boolean(meta.activityId)
    );
  }

  if (scope.kind === 'request') {
    if (meta.callId || meta.groupChatId || meta.chatId || meta.senderId || meta.activityId || meta.postId) {
      return false;
    }
    const targetRequester = cleanId(scope.requesterId);
    if (targetRequester) {
      return (
        meta.groupKey === `connect:${targetRequester}` ||
        meta.cleanupKey === `connect:${targetRequester}` ||
        meta.tag === `connect:${targetRequester}` ||
        meta.requesterId === targetRequester
      );
    }
    return (
      meta.groupKey.startsWith('connect:') ||
      meta.tag.startsWith('connect:') ||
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
 * Context-scoped notification dismissal across iOS 16.4–26+, Android, and desktop.
 *
 * Key iOS / WebKit compliance guarantees:
 * - Never guarded behind Notification.permission === 'granted' (Apple Dev Forums #742877).
 * - Uses navigator.serviceWorker.getRegistration() so it never hangs on .ready if no SW exists.
 * - Executes BOTH a Service Worker postMessage AND an unfiltered registration.getNotifications()
 *   sweep to work around WebKit Bug #258922 (same-tag stacking).
 */
export async function clearNotificationsByScope(scope: NotificationCleanupScope): Promise<void> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;

  const groupKey = scopeToGroupKey(scope);
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';

  try {
    const [primaryReg, allRegs] = await Promise.all([
      navigator.serviceWorker.getRegistration().catch(() => undefined),
      navigator.serviceWorker.getRegistrations().catch(() => [] as ServiceWorkerRegistration[]),
    ]);

    const regsMap = new Map<string, ServiceWorkerRegistration>();
    if (primaryReg) regsMap.set(primaryReg.scope, primaryReg);
    for (const r of allRegs) {
      if (!regsMap.has(r.scope)) regsMap.set(r.scope, r);
    }
    const regs = Array.from(regsMap.values());

    if (regs.length === 0) {
      appendNotifDebugLog('cli.cleanup.skip', { sc: shortDebugId(groupKey), perm, regs: 0 });
      return;
    }

    const targets = new Set<ServiceWorker>();
    for (const r of regs) {
      if (r.active) targets.add(r.active);
    }
    if (navigator.serviceWorker.controller) targets.add(navigator.serviceWorker.controller);
    targets.forEach((worker) => {
      try {
        worker.postMessage({ type: 'CLEAR_NOTIFICATIONS', scope, groupKey });
      } catch (err: any) {
        appendNotifDebugLog('cli.post.err', { err: (err?.message || String(err)).slice(0, 80) });
      }
    });

    for (const reg of regs) {
      if (typeof reg.getNotifications === 'function') {
        // Query BOTH unfiltered and tag-filtered to work around WebKit Bug #258922 discrepancies
        const [unfiltered, tagFiltered] = await Promise.all([
          reg.getNotifications().catch(() => [] as Notification[]),
          groupKey ? reg.getNotifications({ tag: groupKey }).catch(() => [] as Notification[]) : Promise.resolve([] as Notification[]),
        ]);

        const seen = new Set<Notification>();
        const matching: Notification[] = [];
        for (const n of unfiltered) {
          if (matchesScope(n, scope) && !seen.has(n)) {
            seen.add(n);
            matching.push(n);
          }
        }
        for (const n of tagFiltered) {
          if (!seen.has(n)) {
            seen.add(n);
            matching.push(n);
          }
        }

        // Close synchronously first before any IndexedDB writes
        let ok = 0;
        let fail = 0;
        let firstErr = '';
        const closePromises: Promise<unknown>[] = [];
        for (const n of matching) {
          try {
            const ret = n.close() as unknown;
            ok++;
            if (ret && typeof (ret as any).then === 'function') {
              closePromises.push(
                (ret as Promise<unknown>).catch((err: any) => {
                  fail++;
                  if (!firstErr) firstErr = err?.message || String(err);
                })
              );
            }
          } catch (err: any) {
            fail++;
            if (!firstErr) firstErr = err?.message || String(err);
          }
        }
        if (closePromises.length > 0) await Promise.all(closePromises);

        const beforeCounts = summarizeTagCounts(unfiltered);
        setTimeout(async () => {
          try {
            const after = await reg.getNotifications();
            appendNotifDebugLog('cli.cleanup', {
              sc: shortDebugId(groupKey),
              perm,
              tot: unfiltered.length,
              tagQ: tagFiltered.length,
              match: matching.length,
              ok,
              fail,
              ...(firstErr ? { err: firstErr.slice(0, 80) } : {}),
              before: beforeCounts,
              afterTot: after.length,
              after: summarizeTagCounts(after),
            });
          } catch (err: any) {
            appendNotifDebugLog('cli.cleanup.err', { sc: shortDebugId(groupKey), err: (err?.message || String(err)).slice(0, 80) });
          }
        }, 200);
      } else {
        appendNotifDebugLog('cli.cleanup.no_get', { sc: shortDebugId(groupKey) });
      }
    }
  } catch (err: any) {
    appendNotifDebugLog('cli.cleanup.err', { sc: shortDebugId(groupKey), err: (err?.message || String(err)).slice(0, 80) });
  }
}

export function clearChatNotifications(chatId: string, isGroup: boolean): Promise<void> {
  const id = cleanId(chatId);
  if (!id) return Promise.resolve();
  return clearNotificationsByScope(
    isGroup ? { kind: 'group', groupChatId: id } : { kind: 'dm', peerId: id }
  );
}

export function clearPostNotifications(postId: string): Promise<void> {
  const id = cleanId(postId);
  if (!id) return Promise.resolve();
  return clearNotificationsByScope({ kind: 'post', postId: id });
}

export function clearFeedNotifications(): Promise<void> {
  return clearNotificationsByScope({ kind: 'feed' });
}

export function clearRequestNotifications(requesterId?: string): Promise<void> {
  const id = cleanId(requesterId);
  return clearNotificationsByScope(id ? { kind: 'request', requesterId: id } : { kind: 'request' });
}

export function clearCallNotifications(callId: string): Promise<void> {
  const id = cleanId(callId);
  if (!id) return Promise.resolve();
  return clearNotificationsByScope({ kind: 'call', callId: id });
}
