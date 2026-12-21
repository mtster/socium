importScripts('https://www.gstatic.com/firebasejs/10.9.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.9.0/firebase-auth-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.9.0/firebase-database-compat.js');

// Initialize Firebase App & RTDB only (DO NOT initialize firebase.messaging() in the SW,
// because firebase-messaging-compat registers its own competing push/notificationclick listeners
// that race with our handler and break iOS/PWA navigation via duplicate openWindow/focus calls).
firebase.initializeApp({
  apiKey: "AIzaSyDZMeRiZVKqvziAjAaZSsn7QpQ4xGG0QKs",
  authDomain: "socium-b881e.firebaseapp.com",
  projectId: "socium-b881e",
  databaseURL: "https://socium-b881e-default-rtdb.europe-west1.firebasedatabase.app",
  storageBucket: "socium-b881e.firebasestorage.app",
  messagingSenderId: "43198571088",
  appId: "1:43198571088:web:97d0170b52ea90af146755"
});

self.addEventListener('install', function() {
  self.skipWaiting();
});

self.addEventListener('activate', function(event) {
  event.waitUntil(self.clients.claim());
});

function cleanRouteId(val) {
  if (val === null || val === undefined) return '';
  const str = String(val).trim();
  if (!str || str === 'null' || str === 'undefined' || str === 'false') return '';
  return str;
}

function openNotifDb() {
  return new Promise(function(resolve) {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const req = indexedDB.open('socium-notif-db', 2);
      req.onupgradeneeded = function(ev) {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains('routes')) {
          db.createObjectStore('routes');
        }
        if (!db.objectStoreNames.contains('counts')) {
          db.createObjectStore('counts');
        }
      };
      req.onsuccess = function(ev) {
        resolve(ev.target.result);
      };
      req.onerror = function() { resolve(null); };
      setTimeout(function() { resolve(null); }, 250);
    } catch (_) {
      resolve(null);
    }
  });
}

function savePendingRouteToIdb(routeData) {
  return new Promise(function(resolve) {
    openNotifDb().then(function(db) {
      if (!db) {
        resolve();
        return;
      }
      try {
        const tx = db.transaction('routes', 'readwrite');
        tx.objectStore('routes').put(routeData, 'target-route');
        tx.oncomplete = function() {
          try { db.close(); } catch (_) {}
          resolve();
        };
        tx.onerror = function() {
          try { db.close(); } catch (_) {}
          resolve();
        };
      } catch (_) {
        try { db.close(); } catch (__) {}
        resolve();
      }
    });
    setTimeout(resolve, 600);
  });
}

function incrementScopeCount(cleanupKey) {
  if (!cleanupKey) return Promise.resolve(1);
  return new Promise(function(resolve) {
    let settled = false;
    function finish(val) {
      if (settled) return;
      settled = true;
      resolve(val);
    }
    // Fail open quickly so showNotification() is never delayed on iOS WebKit
    setTimeout(function() { finish(1); }, 200);
    openNotifDb().then(function(db) {
      if (!db) {
        finish(1);
        return;
      }
      try {
        const tx = db.transaction('counts', 'readwrite');
        const store = tx.objectStore('counts');
        const getReq = store.get(cleanupKey);
        let nextCount = 1;
        getReq.onsuccess = function() {
          const prev = Number(getReq.result) || 0;
          nextCount = prev + 1;
          try { store.put(nextCount, cleanupKey); } catch (_) {}
        };
        tx.oncomplete = function() {
          try { db.close(); } catch (_) {}
          finish(nextCount);
        };
        tx.onerror = function() {
          try { db.close(); } catch (_) {}
          finish(1);
        };
      } catch (_) {
        try { db.close(); } catch (__) {}
        finish(1);
      }
    });
  });
}

function resetScopeCount(cleanupKey) {
  if (!cleanupKey) return Promise.resolve();
  return new Promise(function(resolve) {
    let settled = false;
    function finish() {
      if (settled) return;
      settled = true;
      resolve();
    }
    setTimeout(finish, 250);
    openNotifDb().then(function(db) {
      if (!db) {
        finish();
        return;
      }
      try {
        const tx = db.transaction('counts', 'readwrite');
        tx.objectStore('counts').delete(cleanupKey);
        tx.oncomplete = function() {
          try { db.close(); } catch (_) {}
          finish();
        };
        tx.onerror = function() {
          try { db.close(); } catch (_) {}
          finish();
        };
      } catch (_) {
        try { db.close(); } catch (__) {}
        finish();
      }
    });
  });
}

function broadcastRouteMessage(msg) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel('socium-notif-route');
      ch.postMessage(msg);
      ch.close();
    }
  } catch (_) {}
}

function persistNotificationRoute(routeData) {
  const cacheWrite = caches.open('notification-route').then(function(cache) {
    return cache.put(
      new Request('/target-route'),
      new Response(JSON.stringify(routeData), {
        headers: { 'Content-Type': 'application/json' }
      })
    );
  }).catch(function() {});

  return Promise.all([cacheWrite, savePendingRouteToIdb(routeData)]);
}

function sendMessageWithAck(targetClient, msg, timeoutMs) {
  return new Promise(function(resolve) {
    let settled = false;
    function done(acked) {
      if (settled) return;
      settled = true;
      resolve(acked);
    }

    try {
      const channel = new MessageChannel();
      channel.port1.onmessage = function(ev) {
        if (ev && ev.data && ev.data.ack) {
          done(true);
        } else {
          done(true);
        }
      };
      targetClient.postMessage(msg, [channel.port2]);
    } catch (_) {
      try { targetClient.postMessage(msg); } catch (__) {}
    }

    broadcastRouteMessage(msg);
    setTimeout(function() { done(false); }, timeoutMs || 350);
  });
}

function getCachedUid() {
  return caches.open('user-meta')
    .then(function(cache) { return cache.match('/uid'); })
    .then(function(response) { return response ? response.text() : null; })
    .catch(function() { return null; });
}

function getBadgeCount() {
  return new Promise(function(resolve) {
    getCachedUid()
      .then(function(cacheUid) {
        if (cacheUid) return cacheUid;
        return new Promise(function(innerResolve) {
          const unsubscribe = firebase.auth().onAuthStateChanged(function(user) {
            innerResolve(user ? user.uid : null);
            unsubscribe();
          });
          setTimeout(function() { innerResolve(null); }, 1000);
        });
      })
      .then(function(uid) {
        if (!uid) {
          resolve(null);
          return;
        }
        const fetchPromise = firebase.database().ref('/unseen_chat_count/' + uid).once('value')
          .then(function(snapshot) { return snapshot.val() || 0; });
        const timeoutPromise = new Promise(function(_, reject) {
          setTimeout(function() { reject(new Error('timeout')); }, 2000);
        });
        Promise.race([fetchPromise, timeoutPromise])
          .then(function(count) {
            try { firebase.database().goOffline(); } catch (_) {}
            resolve(count);
          })
          .catch(function() {
            try { firebase.database().goOffline(); } catch (_) {}
            resolve(null);
          });
      })
      .catch(function() { resolve(null); });
  });
}

function deriveNotificationScope(meta, rawData, fallbackTag) {
  const dataObj = (rawData && typeof rawData === 'object') ? rawData : {};
  const explicitCategory = cleanRouteId(dataObj.category).toLowerCase();
  const explicitType = cleanRouteId(dataObj.type).toLowerCase();
  const tag = cleanRouteId(fallbackTag);

  if (meta.callId) {
    return { kind: 'call', callId: meta.callId, category: 'call', cleanupKey: 'call:' + meta.callId };
  }
  if (meta.groupChatId || explicitCategory === 'group' || explicitType === 'group') {
    const gid = meta.groupChatId || meta.chatId;
    if (gid) {
      return { kind: 'group', groupChatId: gid, category: 'group', cleanupKey: 'group:' + gid };
    }
  }
  if (meta.activityId || explicitCategory === 'feed' || explicitType === 'activity') {
    return { kind: 'feed', category: 'feed', cleanupKey: 'feed' };
  }
  if ((explicitCategory === 'request' || explicitType === 'request' || meta.requesterId || meta.tab === 'profile') &&
      !meta.groupChatId && !meta.chatId && !meta.senderId) {
    return { kind: 'request', category: 'request', cleanupKey: 'request' };
  }
  if (meta.senderId || meta.chatId) {
    const peerId = meta.chatId || meta.senderId;
    return { kind: 'dm', peerId: peerId, category: 'dm', cleanupKey: 'dm:' + peerId };
  }
  if (tag && tag.indexOf('call_') === 0) {
    const cid = tag.slice(5);
    return { kind: 'call', callId: cid, category: 'call', cleanupKey: 'call:' + cid };
  }
  return null;
}

function notificationMatchesScope(notification, scope) {
  if (!notification || !scope || !scope.kind) return false;
  const dataObj = (notification.data && typeof notification.data === 'object') ? notification.data : {};
  const meta = extractRouteMetadata(dataObj, '/');
  const category = cleanRouteId(dataObj.category).toLowerCase();
  const type = cleanRouteId(dataObj.type).toLowerCase();
  const cleanupKey = cleanRouteId(dataObj.cleanupKey);
  const tag = cleanRouteId(notification.tag);

  if (scope.kind === 'call') {
    const id = cleanRouteId(scope.callId);
    if (!id) return false;
    return meta.callId === id || cleanupKey === 'call:' + id || tag === 'call_' + id;
  }

  if (scope.kind === 'group') {
    const id = cleanRouteId(scope.groupChatId);
    if (!id) return false;
    if (meta.callId || meta.activityId || category === 'feed' || category === 'request' || category === 'dm') {
      return false;
    }
    if (cleanupKey === 'group:' + id || meta.groupChatId === id) return true;
    // Catch legacy group pushes where only chatId=<groupId> was set
    return !meta.groupChatId && meta.chatId === id;
  }

  if (scope.kind === 'dm') {
    const id = cleanRouteId(scope.peerId);
    if (!id) return false;
    if (meta.callId || meta.activityId || meta.groupChatId) return false;
    if (category === 'feed' || category === 'request' || category === 'group' || type === 'group') {
      return false;
    }
    if (cleanupKey === 'dm:' + id) return true;
    // Guard against legacy group pushes where chatId=groupId and senderId=memberId
    if (meta.chatId && meta.chatId !== id) return false;
    return meta.senderId === id || meta.chatId === id;
  }

  if (scope.kind === 'feed') {
    return (
      category === 'feed' ||
      type === 'activity' ||
      cleanupKey === 'feed' ||
      Boolean(meta.activityId)
    );
  }

  if (scope.kind === 'request') {
    if (meta.callId || meta.groupChatId || meta.chatId || meta.senderId || meta.activityId) {
      return false;
    }
    return (
      category === 'request' ||
      type === 'request' ||
      cleanupKey === 'request' ||
      Boolean(meta.requesterId) ||
      meta.tab === 'profile'
    );
  }

  return false;
}

function scopeToCleanupKey(scope) {
  if (!scope || !scope.kind) return '';
  if (scope.cleanupKey) return scope.cleanupKey;
  if (scope.kind === 'call' && scope.callId) return 'call:' + scope.callId;
  if (scope.kind === 'group' && scope.groupChatId) return 'group:' + scope.groupChatId;
  if (scope.kind === 'dm' && scope.peerId) return 'dm:' + scope.peerId;
  if (scope.kind === 'feed') return 'feed';
  if (scope.kind === 'request') return 'request';
  return '';
}

function scopeToTag(scope) {
  if (!scope || !scope.kind) return '';
  if (scope.kind === 'call' && scope.callId) return ('call_' + scope.callId).slice(0, 64);
  if (scope.kind === 'group' && scope.groupChatId) return ('group_' + scope.groupChatId).slice(0, 64);
  if (scope.kind === 'dm' && scope.peerId) return ('dm_' + scope.peerId).slice(0, 64);
  if (scope.kind === 'feed') return 'feed';
  if (scope.kind === 'request') return 'request';
  return '';
}

function closeNotificationsByScope(scope) {
  if (!scope) return Promise.resolve();
  const cleanupKey = scopeToCleanupKey(scope);
  const resetPromise = cleanupKey ? resetScopeCount(cleanupKey) : Promise.resolve();

  if (!self.registration || !self.registration.getNotifications) {
    return resetPromise;
  }
  // Deliberately call getNotifications() with NO tag filter for cross-browser compatibility
  const closePromise = self.registration.getNotifications()
    .then(function(list) {
      list.forEach(function(n) {
        if (notificationMatchesScope(n, scope)) {
          try { n.close(); } catch (_) {}
        }
      });
    })
    .catch(function() {});

  return Promise.all([resetPromise, closePromise]);
}

function closeNotificationsByTag(tag) {
  if (!tag || !self.registration || !self.registration.getNotifications) {
    return Promise.resolve();
  }
  return self.registration.getNotifications()
    .then(function(list) {
      list.forEach(function(n) {
        if (n.tag === tag) {
          try { n.close(); } catch (_) {}
        }
      });
    })
    .catch(function() {});
}

self.addEventListener('message', function(event) {
  const msg = event && event.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'CLEAR_NOTIFICATIONS' && msg.scope) {
    event.waitUntil(closeNotificationsByScope(msg.scope));
  }
});

self.addEventListener('notificationclose', function(event) {
  const dataNode = (event.notification && event.notification.data) || {};
  const meta = extractRouteMetadata(dataNode, '/');
  const scope = deriveNotificationScope(meta, dataNode, event.notification && event.notification.tag);
  const cleanupKey = scopeToCleanupKey(scope);
  if (cleanupKey) {
    event.waitUntil(resetScopeCount(cleanupKey));
  }
});

function extractRouteMetadata(container, rawFallbackUrl) {
  const dataNode = (container && typeof container === 'object') ? container : {};
  const nestedData = (dataNode.data && typeof dataNode.data === 'object') ? dataNode.data : {};
  const fcmNode = (dataNode.FCM_MSG && dataNode.FCM_MSG.data && typeof dataNode.FCM_MSG.data === 'object')
    ? dataNode.FCM_MSG.data
    : {};
  const fcmNotif = (dataNode.FCM_MSG && dataNode.FCM_MSG.notification) ? dataNode.FCM_MSG.notification : {};
  const webpushNotif = (dataNode.webpush && dataNode.webpush.notification) ? dataNode.webpush.notification : {};

  const rawUrl =
    dataNode.url ||
    nestedData.url ||
    fcmNode.url ||
    (dataNode.fcmOptions && dataNode.fcmOptions.link) ||
    (dataNode.FCM_MSG && dataNode.FCM_MSG.fcmOptions && dataNode.FCM_MSG.fcmOptions.link) ||
    (dataNode.FCM_MSG && dataNode.FCM_MSG.webpush && dataNode.FCM_MSG.webpush.fcm_options && dataNode.FCM_MSG.webpush.fcm_options.link) ||
    dataNode.click_action ||
    webpushNotif.click_action ||
    fcmNotif.click_action ||
    rawFallbackUrl ||
    '/';

  let callId = cleanRouteId(dataNode.callId || nestedData.callId || fcmNode.callId);
  let activityId = cleanRouteId(dataNode.activityId || dataNode.activity_id || nestedData.activityId || nestedData.activity_id || fcmNode.activityId || fcmNode.activity_id);
  let groupChatId = cleanRouteId(
    dataNode.groupChatId || dataNode.group_chat_id || dataNode.groupId || dataNode.group_id ||
    nestedData.groupChatId || nestedData.group_chat_id || nestedData.groupId || nestedData.group_id ||
    fcmNode.groupChatId || fcmNode.group_chat_id || fcmNode.groupId || fcmNode.group_id
  );
  let genericChatId = cleanRouteId(
    dataNode.chatId || dataNode.chat_id ||
    nestedData.chatId || nestedData.chat_id ||
    fcmNode.chatId || fcmNode.chat_id
  );
  let senderId = cleanRouteId(
    dataNode.senderId || dataNode.sender_id || dataNode.chatWith || dataNode.chat_with || dataNode.userId || dataNode.user_id ||
    nestedData.senderId || nestedData.sender_id || nestedData.chatWith || nestedData.chat_with ||
    fcmNode.senderId || fcmNode.sender_id || fcmNode.chatWith || fcmNode.chat_with || fcmNode.userId || fcmNode.user_id
  );
  let tab = cleanRouteId(dataNode.tab || nestedData.tab || fcmNode.tab);
  let requesterId = cleanRouteId(dataNode.requesterId || dataNode.requester_id || nestedData.requesterId || fcmNode.requesterId);

  try {
    const parsedUrl = new URL(String(rawUrl), self.location.origin);
    const pathMatch = parsedUrl.pathname.match(/^\/chat\/([^/?#]+)$/);
    if (pathMatch && pathMatch[1]) {
      const pathId = cleanRouteId(decodeURIComponent(pathMatch[1]));
      const pathType = parsedUrl.searchParams.get('type');
      if (pathType === 'group' && !groupChatId) {
        groupChatId = pathId;
      } else if (!genericChatId && !groupChatId && !senderId) {
        genericChatId = pathId;
      }
    }
    if (!callId) callId = cleanRouteId(parsedUrl.searchParams.get('incoming_call'));
    if (!activityId) activityId = cleanRouteId(parsedUrl.searchParams.get('activity_id'));
    if (!tab) tab = cleanRouteId(parsedUrl.searchParams.get('tab'));
    if (!groupChatId) {
      groupChatId = cleanRouteId(
        parsedUrl.searchParams.get('groupChatId') ||
        parsedUrl.searchParams.get('group_chat_id') ||
        parsedUrl.searchParams.get('groupId') ||
        parsedUrl.searchParams.get('group_id')
      );
    }
    if (!genericChatId) {
      genericChatId = cleanRouteId(
        parsedUrl.searchParams.get('chatId') ||
        parsedUrl.searchParams.get('chat_id')
      );
    }
    if (!senderId) {
      senderId = cleanRouteId(
        parsedUrl.searchParams.get('chat_with') ||
        parsedUrl.searchParams.get('chatWith') ||
        parsedUrl.searchParams.get('senderId') ||
        parsedUrl.searchParams.get('sender_id')
      );
    }
  } catch (_) {}

  const titleHint = cleanRouteId(
    dataNode.titleHint ||
    dataNode.title ||
    dataNode.callerName ||
    nestedData.title ||
    nestedData.callerName ||
    fcmNode.title ||
    fcmNotif.title
  );

  let absoluteUrl = self.location.origin + '/';
  if (callId) {
    absoluteUrl = new URL('/?incoming_call=' + encodeURIComponent(callId), self.location.origin).href;
  } else if (activityId) {
    absoluteUrl = new URL('/?activity_id=' + encodeURIComponent(activityId), self.location.origin).href;
  } else if (groupChatId) {
    absoluteUrl = new URL('/chat/' + encodeURIComponent(groupChatId) + '?type=group', self.location.origin).href;
  } else if (genericChatId) {
    absoluteUrl = new URL('/chat/' + encodeURIComponent(genericChatId), self.location.origin).href;
  } else if (senderId) {
    absoluteUrl = new URL('/chat/' + encodeURIComponent(senderId) + '?type=dm', self.location.origin).href;
  } else if (tab === 'profile' || requesterId) {
    absoluteUrl = new URL('/profile', self.location.origin).href;
  } else {
    try {
      const fallbackParsed = new URL(String(rawUrl), self.location.origin);
      if (fallbackParsed.origin === self.location.origin) {
        absoluteUrl = fallbackParsed.href;
      }
    } catch (_) {}
  }

  return {
    callId: callId,
    activityId: activityId,
    groupChatId: groupChatId,
    chatId: genericChatId,
    senderId: senderId,
    tab: tab,
    requesterId: requesterId,
    titleHint: titleHint,
    url: absoluteUrl
  };
}

// Single-owner Web Push handler: always displays notifications immediately with normalized data
// (required by Apple WebKit to avoid permission revocation) and updates app badge when backgrounded.
self.addEventListener('push', function(event) {
  let raw = {};
  try {
    raw = event.data ? event.data.json() : {};
  } catch (_) {
    try {
      const txt = event.data ? event.data.text() : '';
      raw = txt ? { notification: { title: 'Socium', body: txt } } : {};
    } catch (__) {
      raw = {};
    }
  }

  const notifBlock = raw.notification || {};
  const dataBlock = raw.data || {};
  const webpushNotif = (raw.webpush && raw.webpush.notification) ? raw.webpush.notification : {};

  const routeMeta = extractRouteMetadata(raw, notifBlock.click_action || webpushNotif.click_action || '/');
  const isIncomingCall = dataBlock.type === 'incoming_call' || Boolean(routeMeta.callId);

  const title =
    notifBlock.title ||
    dataBlock.title ||
    dataBlock.callerName ||
    (isIncomingCall ? 'Incoming Call' : 'Socium');

  const body = notifBlock.body || dataBlock.body || '';
  const rawTag = webpushNotif.tag || dataBlock.tag || (isIncomingCall ? 'call_' + routeMeta.callId : undefined);

  const inferredType =
    dataBlock.type ||
    (isIncomingCall
      ? 'incoming_call'
      : routeMeta.activityId
        ? 'activity'
        : routeMeta.groupChatId
          ? 'group'
          : (routeMeta.tab === 'profile' || routeMeta.requesterId)
            ? 'request'
            : 'chat');
  const scopeInfo = deriveNotificationScope(routeMeta, { ...dataBlock, type: inferredType }, rawTag);

  // Override per-message UUID tags with a deterministic per-scope tag so iOS/Android/Desktop
  // collapse notifications per sender, per group, for feed, and for requests instead of leaving
  // stale duplicate banners in Notification Center (iOS WebKit Bug 280766 breaks .close()).
  const canonicalTag = scopeToTag(scopeInfo) || rawTag;
  const effectiveRenotify = Boolean(canonicalTag);

  let payloadBadge = null;
  const badgeStr = dataBlock.badge ?? notifBlock.badge;
  if (badgeStr !== undefined && badgeStr !== null && badgeStr !== '') {
    const parsed = parseInt(String(badgeStr), 10);
    if (!Number.isNaN(parsed)) payloadBadge = parsed;
  }

  const countPromise = (!isIncomingCall && scopeInfo && scopeInfo.cleanupKey)
    ? incrementScopeCount(scopeInfo.cleanupKey)
    : Promise.resolve(1);

  const showPromise = countPromise.then(function(unreadCount) {
    let displayTitle = title;
    let displayBody = body;

    if (!isIncomingCall && unreadCount > 1 && scopeInfo) {
      if (scopeInfo.kind === 'dm') {
        displayBody = unreadCount + ' new messages · ' + (body || 'New message');
      } else if (scopeInfo.kind === 'group') {
        displayBody = unreadCount + ' new messages · ' + (body || 'New message');
      } else if (scopeInfo.kind === 'feed') {
        displayTitle = 'Socium';
        displayBody = unreadCount + ' new updates · ' + title + (body ? ' ' + body : '');
      } else if (scopeInfo.kind === 'request') {
        displayTitle = 'Connection Requests';
        displayBody = unreadCount + ' pending requests' + (body ? ' · ' + body : '');
      }
    }

    const showOptions = {
      body: displayBody,
      icon: webpushNotif.icon || notifBlock.icon || '/icon-192.png',
      badge: '/icon-192.png',
      ...(canonicalTag ? { tag: canonicalTag, renotify: effectiveRenotify } : {}),
      ...(isIncomingCall ? {
        requireInteraction: true,
        vibrate: [500, 200, 500],
        actions: [
          { action: 'answer', title: 'Answer' },
          { action: 'decline', title: 'Decline' }
        ]
      } : {}),
      data: {
        type: inferredType,
        category: scopeInfo ? scopeInfo.category : '',
        cleanupKey: scopeInfo ? scopeInfo.cleanupKey : '',
        callId: routeMeta.callId,
        activityId: routeMeta.activityId,
        groupChatId: routeMeta.groupChatId,
        chatId: routeMeta.chatId,
        senderId: routeMeta.senderId,
        tab: routeMeta.tab,
        requesterId: routeMeta.requesterId,
        titleHint: title,
        url: routeMeta.url
      }
    };

    return self.registration.showNotification(displayTitle, showOptions);
  });

  const badgePromise = isIncomingCall
    ? Promise.resolve()
    : clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(windowClients) {
        const isAnyVisible = windowClients.some(function(client) {
          return client.visibilityState === 'visible';
        });
        if (isAnyVisible) return;

        const badgeCountPromise = payloadBadge !== null ? Promise.resolve(payloadBadge) : getBadgeCount();
        return badgeCountPromise.then(function(badgeCount) {
          if (badgeCount !== null) {
            const nav = typeof navigator !== 'undefined' ? navigator : (self.navigator || null);
            if (nav && 'setAppBadge' in nav) {
              return nav.setAppBadge(parseInt(badgeCount, 10)).catch(function() {});
            }
          }
        });
      }).catch(function() {});

  event.waitUntil(Promise.all([showPromise, badgePromise]));
});

self.addEventListener('notificationclick', function(event) {
  event.notification.close();

  const dataNode = event.notification.data || {};
  const meta = extractRouteMetadata(dataNode, '/');
  const titleHint = cleanRouteId(dataNode.titleHint || event.notification.title || meta.titleHint);

  // Incoming call notification click / Answer / Decline
  if (meta.callId) {
    const callId = meta.callId;
    const notifTag = event.notification.tag || ('call_' + callId);

    if (event.action === 'decline') {
      event.waitUntil(
        Promise.all([
          closeNotificationsByTag(notifTag),
          getCachedUid().then(async function(uid) {
            if (!uid) return;
            try {
              await firebase.database().ref('calls/' + callId + '/participants/' + uid + '/status').set('declined');
              await firebase.database().ref('user_calls/' + uid + '/active').set(null);
              const metaSnap = await firebase.database().ref('calls/' + callId + '/meta').once('value');
              const callMeta = metaSnap.val();
              if (callMeta && !callMeta.is_group && callMeta.caller_id) {
                await firebase.database().ref('calls/' + callId + '/status').set('ended');
                await firebase.database().ref('user_calls/' + callMeta.caller_id + '/active').set(null);
              }
            } catch (_) {
            } finally {
              try { firebase.database().goOffline(); } catch (_) {}
            }
          }),
          clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(windowClients) {
            windowClients.forEach(function(client) {
              try { client.postMessage({ type: 'DECLINE_CALL', callId: callId }); } catch (_) {}
            });
          })
        ])
      );
      return;
    }

    const autoAnswer = event.action === 'answer';
    const absoluteCallUrl = new URL(
      '/?incoming_call=' + encodeURIComponent(callId) + (autoAnswer ? '&auto_answer=1' : ''),
      self.location.origin
    ).href;

    const callRouteData = {
      type: 'OPEN_CALL',
      callId: callId,
      autoAnswer: autoAnswer,
      url: absoluteCallUrl,
      timestamp: Date.now()
    };

    const persistPromise = persistNotificationRoute(callRouteData);
    const closePromise = closeNotificationsByTag(notifTag);

    event.waitUntil(
      Promise.all([
        persistPromise,
        closePromise,
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async function(windowClients) {
          const sameOrigin = windowClients.filter(function(c) {
            try { return new URL(c.url).origin === self.location.origin; } catch (_) { return true; }
          });
          const targetClient =
            sameOrigin.find(function(c) { return c.focused; }) ||
            sameOrigin.find(function(c) { return c.visibilityState === 'visible'; }) ||
            sameOrigin[0];

          if (!targetClient) {
            if (clients.openWindow) {
              return clients.openWindow(absoluteCallUrl);
            }
            return;
          }

          if ('focus' in targetClient) {
            await Promise.resolve(targetClient.focus()).catch(function() {});
          }
          const acked = await sendMessageWithAck(targetClient, callRouteData, 350);
          if (!acked) {
            if ('navigate' in targetClient) {
              await targetClient.navigate(absoluteCallUrl).catch(function() {
                if (clients.openWindow) return clients.openWindow(absoluteCallUrl);
              });
            } else if (clients.openWindow) {
              await clients.openWindow(absoluteCallUrl).catch(function() {});
            }
          }
        })
      ])
    );
    return;
  }

  let routeType = 'OPEN_CHAT';
  if (meta.activityId) {
    routeType = 'OPEN_ACTIVITY';
  } else if ((meta.tab === 'profile' || meta.requesterId) && !meta.groupChatId && !meta.chatId && !meta.senderId) {
    routeType = 'OPEN_REQUESTS';
  }

  const routeData = {
    type: routeType,
    activityId: meta.activityId,
    senderId: meta.senderId,
    groupChatId: meta.groupChatId,
    chatId: meta.chatId,
    tab: meta.tab,
    requesterId: meta.requesterId,
    titleHint: titleHint,
    url: meta.url,
    timestamp: Date.now()
  };

  // Sweep all stale banners belonging to the clicked scope (e.g., all 7 DMs from User A,
  // or all feed notifications, or all messages in Group G) without touching unrelated threads.
  const clickedScope = deriveNotificationScope(meta, dataNode, event.notification.tag);
  const cleanupPromise = clickedScope ? closeNotificationsByScope(clickedScope) : Promise.resolve();

  // Start storage persistence and stale cleanup immediately in parallel WITHOUT blocking matchAll/openWindow!
  const persistPromise = persistNotificationRoute(routeData);

  const clientActionPromise = clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async function(windowClients) {
    const sameOrigin = windowClients.filter(function(c) {
      try { return new URL(c.url).origin === self.location.origin; } catch (_) { return true; }
    });
    const targetClient =
      sameOrigin.find(function(c) { return c.focused; }) ||
      sameOrigin.find(function(c) { return c.visibilityState === 'visible'; }) ||
      sameOrigin[0];

    if (!targetClient) {
      if (clients.openWindow) {
        return clients.openWindow(routeData.url);
      }
      return;
    }

    if ('focus' in targetClient) {
      await Promise.resolve(targetClient.focus()).catch(function() {});
    }

    const acked = await sendMessageWithAck(targetClient, routeData, 350);
    if (!acked) {
      if ('navigate' in targetClient) {
        await targetClient.navigate(routeData.url).catch(function() {
          if (clients.openWindow) return clients.openWindow(routeData.url);
        });
      } else if (clients.openWindow) {
        await clients.openWindow(routeData.url).catch(function() {});
      }
    }
  });

  event.waitUntil(Promise.all([persistPromise, cleanupPromise, clientActionPromise]));
});
