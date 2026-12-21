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

const SW_VERSION = '280.1';
const DEBUG_DB_NAME = 'socium-notif-debug';
const DEBUG_STORE_NAME = 'logs';
const DEBUG_MAX_ENTRIES = 120;

function safeDebugClone(val) {
  try { return JSON.parse(JSON.stringify(val)); } catch (_) { return String(val); }
}

function openDebugDbSw() {
  return new Promise(function(resolve) {
    try {
      if (typeof indexedDB === 'undefined') { resolve(null); return; }
      const req = indexedDB.open(DEBUG_DB_NAME, 1);
      req.onupgradeneeded = function(ev) {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains(DEBUG_STORE_NAME)) {
          db.createObjectStore(DEBUG_STORE_NAME, { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = function(ev) { resolve(ev.target.result); };
      req.onerror = function() { resolve(null); };
      setTimeout(function() { resolve(null); }, 250);
    } catch (_) {
      resolve(null);
    }
  });
}

function swDebugLog(ev, data) {
  const entry = {
    ts: new Date().toISOString(),
    src: 'sw',
    ev: ev,
    data: data !== undefined ? safeDebugClone(data) : undefined
  };
  try { console.log('[NOTIF-DBG][sw ' + SW_VERSION + '] ' + ev, data || ''); } catch (_) {}
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel('socium-notif-debug');
      ch.postMessage(entry);
      ch.close();
    }
  } catch (_) {}
  return openDebugDbSw().then(function(db) {
    if (!db) return;
    return new Promise(function(resolve) {
      let settled = false;
      function done() { if (!settled) { settled = true; resolve(); } }
      setTimeout(done, 300);
      try {
        const tx = db.transaction(DEBUG_STORE_NAME, 'readwrite');
        const store = tx.objectStore(DEBUG_STORE_NAME);
        store.add(entry);
        const countReq = store.count();
        countReq.onsuccess = function() {
          const excess = countReq.result - DEBUG_MAX_ENTRIES;
          if (excess > 0) {
            const curReq = store.openCursor();
            let removed = 0;
            curReq.onsuccess = function() {
              const cursor = curReq.result;
              if (cursor && removed < excess) {
                cursor.delete();
                removed++;
                cursor.continue();
              }
            };
          }
        };
        tx.oncomplete = function() { try { db.close(); } catch (_) {} done(); };
        tx.onerror = function() { try { db.close(); } catch (_) {} done(); };
      } catch (_) {
        try { db.close(); } catch (__) {}
        done();
      }
    });
  }).catch(function() {});
}

function summarizeNotifSw(n) {
  const d = (n && n.data && typeof n.data === 'object') ? n.data : null;
  return {
    tag: (n && n.tag) || '',
    title: (n && n.title) || '',
    body: (n && n.body) || '',
    timestamp: (n && n.timestamp) || null,
    data: d ? {
      type: d.type || '',
      category: d.category || '',
      groupKey: d.groupKey || '',
      cleanupKey: d.cleanupKey || '',
      senderId: d.senderId || '',
      groupChatId: d.groupChatId || '',
      chatId: d.chatId || '',
      postId: d.postId || '',
      activityId: d.activityId || '',
      requesterId: d.requesterId || '',
      callId: d.callId || '',
      url: d.url || ''
    } : null
  };
}

self.addEventListener('install', function(event) {
  self.skipWaiting();
  event.waitUntil(swDebugLog('sw.install', { version: SW_VERSION }));
});

self.addEventListener('activate', function(event) {
  event.waitUntil(Promise.all([
    self.clients.claim(),
    swDebugLog('sw.activate', { version: SW_VERSION })
  ]));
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

function isIOSWebKit() {
  try {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    return /iP(ad|hone|od)/.test(ua);
  } catch (_) {
    return false;
  }
}

function deriveNotificationScope(meta, rawData, fallbackTag) {
  const dataObj = (rawData && typeof rawData === 'object') ? rawData : {};
  const explicitCategory = cleanRouteId(dataObj.category).toLowerCase();
  const explicitType = cleanRouteId(dataObj.type).toLowerCase();
  const explicitGroupKey = cleanRouteId(dataObj.groupKey);
  const tag = cleanRouteId(fallbackTag);

  if (meta.callId) {
    return { kind: 'call', callId: meta.callId, category: 'call', groupKey: 'call:' + meta.callId };
  }
  if (meta.groupChatId || explicitCategory === 'group' || explicitType === 'group') {
    const gid = meta.groupChatId || meta.chatId;
    if (gid) {
      return { kind: 'group', groupChatId: gid, category: 'group', groupKey: 'group:' + gid };
    }
  }
  if (meta.postId || explicitCategory === 'post' || explicitGroupKey.indexOf('post:') === 0) {
    const pid = meta.postId || (explicitGroupKey.indexOf('post:') === 0 ? explicitGroupKey.slice(5) : '');
    if (pid) {
      return { kind: 'post', postId: pid, category: 'post', groupKey: 'post:' + pid };
    }
  }
  if (meta.activityId || explicitCategory === 'feed' || explicitType === 'activity' || explicitGroupKey === 'feed:general') {
    return { kind: 'feed', category: 'feed', groupKey: 'feed:general' };
  }
  if ((explicitCategory === 'request' || explicitType === 'request' || meta.requesterId || meta.tab === 'profile' || explicitGroupKey.indexOf('connect:') === 0) &&
      !meta.groupChatId && !meta.chatId && !meta.senderId) {
    const rid = meta.requesterId || (explicitGroupKey.indexOf('connect:') === 0 ? explicitGroupKey.slice(8) : '');
    return {
      kind: 'request',
      requesterId: rid || '',
      category: 'request',
      groupKey: rid ? 'connect:' + rid : 'request'
    };
  }
  if (meta.senderId || meta.chatId) {
    const peerId = meta.chatId || meta.senderId;
    return { kind: 'dm', peerId: peerId, category: 'dm', groupKey: 'chat:' + peerId };
  }
  if (tag && (tag.indexOf('call_') === 0 || tag.indexOf('call:') === 0)) {
    const cid = tag.slice(5);
    return { kind: 'call', callId: cid, category: 'call', groupKey: 'call:' + cid };
  }
  if (tag && tag.indexOf('post:') === 0) {
    const pid = tag.slice(5);
    return { kind: 'post', postId: pid, category: 'post', groupKey: 'post:' + pid };
  }
  if (tag && tag.indexOf('connect:') === 0) {
    const rid = tag.slice(8);
    return { kind: 'request', requesterId: rid, category: 'request', groupKey: 'connect:' + rid };
  }
  return null;
}

function notificationMatchesScope(notification, scope) {
  if (!notification || !scope || !scope.kind) return false;
  const dataObj = (notification.data && typeof notification.data === 'object') ? notification.data : {};
  const meta = extractRouteMetadata(dataObj, '/');
  const category = cleanRouteId(dataObj.category).toLowerCase();
  const type = cleanRouteId(dataObj.type).toLowerCase();
  const groupKey = cleanRouteId(dataObj.groupKey);
  const cleanupKey = cleanRouteId(dataObj.cleanupKey);
  const tag = cleanRouteId(notification.tag);

  if (scope.kind === 'call') {
    const id = cleanRouteId(scope.callId);
    if (!id) return false;
    return (
      meta.callId === id ||
      groupKey === 'call:' + id ||
      cleanupKey === 'call:' + id ||
      tag === 'call:' + id ||
      tag === 'call_' + id
    );
  }

  if (scope.kind === 'group') {
    const id = cleanRouteId(scope.groupChatId);
    if (!id) return false;
    if (meta.callId || meta.activityId || meta.postId || category === 'feed' || category === 'post' || category === 'request' || category === 'dm') {
      return false;
    }
    if (
      groupKey === 'group:' + id ||
      cleanupKey === 'group:' + id ||
      tag === 'group:' + id ||
      tag === 'group_' + id ||
      meta.groupChatId === id
    ) {
      return true;
    }
    // Catch legacy group pushes where only chatId=<groupId> was set
    return !meta.groupChatId && meta.chatId === id;
  }

  if (scope.kind === 'dm') {
    const id = cleanRouteId(scope.peerId);
    if (!id) return false;
    if (meta.callId || meta.activityId || meta.postId || meta.groupChatId) return false;
    if (category === 'feed' || category === 'post' || category === 'request' || category === 'group' || type === 'group') {
      return false;
    }
    if (
      groupKey === 'chat:' + id ||
      cleanupKey === 'dm:' + id ||
      cleanupKey === 'chat:' + id ||
      tag === 'chat:' + id ||
      tag === 'dm_' + id
    ) {
      return true;
    }
    // Guard against legacy group pushes where chatId=groupId and senderId=memberId
    if (meta.chatId && meta.chatId !== id) return false;
    return meta.senderId === id || meta.chatId === id;
  }

  if (scope.kind === 'post') {
    const id = cleanRouteId(scope.postId);
    if (!id) return false;
    return (
      groupKey === 'post:' + id ||
      cleanupKey === 'post:' + id ||
      tag === 'post:' + id ||
      meta.postId === id
    );
  }

  if (scope.kind === 'feed') {
    if (meta.callId || meta.groupChatId || meta.chatId || meta.senderId || meta.requesterId) {
      return false;
    }
    if (meta.postId || groupKey.indexOf('post:') === 0 || tag.indexOf('post:') === 0) {
      return false;
    }
    return (
      groupKey === 'feed:general' ||
      tag === 'feed:general' ||
      tag === 'feed' ||
      cleanupKey === 'feed' ||
      cleanupKey === 'feed:general' ||
      category === 'feed' ||
      type === 'activity' ||
      Boolean(meta.activityId)
    );
  }

  if (scope.kind === 'request') {
    if (meta.callId || meta.groupChatId || meta.chatId || meta.senderId || meta.activityId || meta.postId) {
      return false;
    }
    const targetRequester = cleanRouteId(scope.requesterId);
    if (targetRequester) {
      return (
        groupKey === 'connect:' + targetRequester ||
        cleanupKey === 'connect:' + targetRequester ||
        tag === 'connect:' + targetRequester ||
        meta.requesterId === targetRequester
      );
    }
    return (
      groupKey.indexOf('connect:') === 0 ||
      tag.indexOf('connect:') === 0 ||
      category === 'request' ||
      type === 'request' ||
      cleanupKey === 'request' ||
      Boolean(meta.requesterId) ||
      meta.tab === 'profile'
    );
  }

  return false;
}

function scopeToTag(scope) {
  if (!scope || !scope.kind) return '';
  if (scope.kind === 'call' && scope.callId) return ('call:' + scope.callId).slice(0, 128);
  if (scope.kind === 'group' && scope.groupChatId) return ('group:' + scope.groupChatId).slice(0, 128);
  if (scope.kind === 'dm' && scope.peerId) return ('chat:' + scope.peerId).slice(0, 128);
  if (scope.kind === 'post' && scope.postId) return ('post:' + scope.postId).slice(0, 128);
  if (scope.kind === 'feed') return 'feed:general';
  if (scope.kind === 'request') {
    return scope.requesterId ? ('connect:' + scope.requesterId).slice(0, 128) : 'request';
  }
  return '';
}

function closeNotificationsByScope(scope, reason) {
  if (!scope || !self.registration || !self.registration.getNotifications) {
    return swDebugLog('sw.cleanup.skip', { reason: reason || 'unknown', scope: scope, hasGetNotifications: Boolean(self.registration && self.registration.getNotifications) });
  }
  // Deliberately call getNotifications() with NO tag filter to catch stacked duplicates (WebKit Bug #258922)
  return self.registration.getNotifications()
    .then(function(list) {
      const matching = list.filter(function(n) {
        return notificationMatchesScope(n, scope);
      });
      const beforeLog = swDebugLog('sw.cleanup.before', {
        reason: reason || 'unknown',
        version: SW_VERSION,
        scope: scope,
        totalCount: list.length,
        matchedCount: matching.length,
        all: list.map(summarizeNotifSw)
      });

      const closeResults = [];
      const closePromises = matching.map(function(n) {
        try {
          const ret = n.close();
          closeResults.push({ tag: n.tag || '', ok: true, returnedPromise: Boolean(ret && typeof ret.then === 'function') });
          return ret;
        } catch (err) {
          closeResults.push({ tag: n.tag || '', ok: false, err: (err && err.message) || String(err) });
          return undefined;
        }
      });

      return Promise.all([beforeLog, Promise.all(closePromises)]).then(function() {
        return swDebugLog('sw.cleanup.close', { reason: reason || 'unknown', results: closeResults });
      }).then(function() {
        return self.registration.getNotifications().then(function(afterList) {
          return swDebugLog('sw.cleanup.after', {
            reason: reason || 'unknown',
            totalCount: afterList.length,
            remainingTags: afterList.map(function(n) { return n.tag || ''; })
          });
        }).catch(function() {});
      });
    })
    .catch(function(err) {
      return swDebugLog('sw.cleanup.err', { reason: reason || 'unknown', err: (err && err.message) || String(err) });
    });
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
  if (msg.type === 'GET_SW_DEBUG_INFO') {
    const info = {
      version: SW_VERSION,
      time: new Date().toISOString(),
      permission: (typeof Notification !== 'undefined' && Notification.permission) || 'unknown',
      hasGetNotifications: Boolean(self.registration && self.registration.getNotifications)
    };
    if (event.ports && event.ports[0]) {
      try { event.ports[0].postMessage(info); } catch (_) {}
    }
    return;
  }
  if (msg.type === 'CLEAR_NOTIFICATIONS' && msg.scope) {
    event.waitUntil(
      Promise.all([
        swDebugLog('sw.message.CLEAR_NOTIFICATIONS', { version: SW_VERSION, scope: msg.scope, groupKey: msg.groupKey || '' }),
        closeNotificationsByScope(msg.scope, 'message')
      ])
    );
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
    dataNode.navigate ||
    nestedData.url ||
    nestedData.navigate ||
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
  let postId = cleanRouteId(dataNode.postId || dataNode.post_id || nestedData.postId || nestedData.post_id || fcmNode.postId || fcmNode.post_id);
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
    if (!postId) postId = cleanRouteId(parsedUrl.searchParams.get('post_id') || parsedUrl.searchParams.get('postId'));
    if (!tab) tab = cleanRouteId(parsedUrl.searchParams.get('tab'));
    if (!requesterId) {
      requesterId = cleanRouteId(parsedUrl.searchParams.get('requester_id') || parsedUrl.searchParams.get('requesterId'));
    }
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
    postId: postId,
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

  const isDeclarativePush = raw && raw.web_push === 8030 && raw.notification && typeof raw.notification === 'object';
  const notifBlock = raw.notification || {};
  const dataBlock = (isDeclarativePush && notifBlock.data && typeof notifBlock.data === 'object')
    ? notifBlock.data
    : (raw.data || {});
  const webpushNotif = (raw.webpush && raw.webpush.notification) ? raw.webpush.notification : {};

  const routeMeta = extractRouteMetadata(
    isDeclarativePush ? { ...raw, data: dataBlock, url: notifBlock.navigate || dataBlock.url } : raw,
    notifBlock.navigate || notifBlock.click_action || webpushNotif.click_action || '/'
  );
  const isIncomingCall = dataBlock.type === 'incoming_call' || Boolean(routeMeta.callId);

  const title =
    notifBlock.title ||
    dataBlock.title ||
    dataBlock.callerName ||
    (isIncomingCall ? 'Incoming Call' : 'Socium');

  const body = notifBlock.body || dataBlock.body || '';
  const rawTag = notifBlock.tag || webpushNotif.tag || dataBlock.tag || (isIncomingCall ? 'call:' + routeMeta.callId : undefined);

  const inferredType =
    dataBlock.type ||
    (isIncomingCall
      ? 'incoming_call'
      : routeMeta.postId
        ? 'post'
        : routeMeta.activityId
          ? 'activity'
          : routeMeta.groupChatId
            ? 'group'
            : (routeMeta.tab === 'profile' || routeMeta.requesterId)
              ? 'request'
              : 'chat');
  const scopeInfo = deriveNotificationScope(routeMeta, { ...dataBlock, type: inferredType }, rawTag);

  // Deterministic taxonomy tag & groupKey (chat:<sender>, group:<id>, post:<id>, feed:general, connect:<id>, call:<id>)
  const canonicalTag = scopeToTag(scopeInfo) || rawTag;
  const canonicalGroupKey = (scopeInfo && scopeInfo.groupKey) || cleanRouteId(dataBlock.groupKey) || canonicalTag || '';
  const effectiveRenotify = Boolean(canonicalTag);

  let payloadBadge = null;
  const badgeStr = (isDeclarativePush ? notifBlock.app_badge : undefined) ?? dataBlock.badge ?? notifBlock.badge;
  if (badgeStr !== undefined && badgeStr !== null && badgeStr !== '') {
    const parsed = parseInt(String(badgeStr), 10);
    if (!Number.isNaN(parsed)) payloadBadge = parsed;
  }

  const ios = isIOSWebKit();

  // Strictly display a visible notification on every push event (never call getNotifications/.close inside push).
  const showOptions = {
    body: body,
    icon: webpushNotif.icon || notifBlock.icon || '/icon-192.png',
    badge: '/icon-192.png',
    ...(canonicalTag ? { tag: canonicalTag, renotify: effectiveRenotify } : {}),
    ...(isIncomingCall && !ios ? {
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
      groupKey: canonicalGroupKey,
      cleanupKey: canonicalGroupKey,
      callId: routeMeta.callId,
      activityId: routeMeta.activityId,
      postId: routeMeta.postId,
      groupChatId: routeMeta.groupChatId,
      chatId: routeMeta.chatId,
      senderId: routeMeta.senderId,
      tab: routeMeta.tab,
      requesterId: routeMeta.requesterId,
      titleHint: title,
      url: routeMeta.url
    }
  };

  const pushLogPromise = swDebugLog('sw.push.received', {
    version: SW_VERSION,
    isDeclarativePush: Boolean(isDeclarativePush),
    mutable: raw && raw.mutable,
    rawKeys: raw && typeof raw === 'object' ? Object.keys(raw) : [],
    title: title,
    body: body,
    rawTag: rawTag || '',
    canonicalTag: canonicalTag || '',
    canonicalGroupKey: canonicalGroupKey || '',
    inferredType: inferredType,
    scopeInfo: scopeInfo,
    ios: ios
  });

  const showPromise = self.registration.showNotification(title, showOptions)
    .then(function() {
      return swDebugLog('sw.push.showNotification.ok', { tag: canonicalTag || '', groupKey: canonicalGroupKey || '' });
    })
    .catch(function(err) {
      return swDebugLog('sw.push.showNotification.err', { err: (err && err.message) || String(err) });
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
            const numericBadge = parseInt(badgeCount, 10);
            if (nav && numericBadge > 0 && 'setAppBadge' in nav) {
              return nav.setAppBadge(numericBadge).catch(function() {});
            } else if (nav && numericBadge <= 0 && 'clearAppBadge' in nav) {
              return nav.clearAppBadge().catch(function() {});
            }
          }
        });
      }).catch(function() {});

  event.waitUntil(Promise.all([pushLogPromise, showPromise, badgePromise]));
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

  // Sweep all stale banners belonging to the clicked scope without touching unrelated threads.
  const clickedScope = deriveNotificationScope(meta, dataNode, event.notification.tag);
  const clickLogPromise = swDebugLog('sw.notificationclick.start', {
    version: SW_VERSION,
    action: event.action || '',
    tapped: summarizeNotifSw(event.notification),
    derivedScope: clickedScope
  });
  const cleanupPromise = clickedScope ? closeNotificationsByScope(clickedScope, 'notificationclick') : Promise.resolve();

  // Start storage persistence immediately in parallel
  const persistPromise = persistNotificationRoute(routeData);

  // Wait up to 350ms for cleanup sweep BEFORE focusing/opening window so iOS doesn't suspend SW mid-sweep,
  // while still failing open quickly so navigation is never delayed.
  const cleanupBeforeNav = Promise.race([
    cleanupPromise,
    new Promise(function(resolve) { setTimeout(resolve, 350); })
  ]);

  const clientActionPromise = cleanupBeforeNav.then(function() {
    return clients.matchAll({ type: 'window', includeUncontrolled: true });
  }).then(async function(windowClients) {
    const sameOrigin = windowClients.filter(function(c) {
      try { return new URL(c.url).origin === self.location.origin; } catch (_) { return true; }
    });
    const targetClient =
      sameOrigin.find(function(c) { return c.focused; }) ||
      sameOrigin.find(function(c) { return c.visibilityState === 'visible'; }) ||
      sameOrigin[0];

    await swDebugLog('sw.notificationclick.clients', {
      totalClients: windowClients.length,
      sameOriginCount: sameOrigin.length,
      hasTarget: Boolean(targetClient),
      targetUrl: targetClient ? targetClient.url : null,
      routeUrl: routeData.url
    });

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
    await swDebugLog('sw.notificationclick.routed', { acked: acked, routeUrl: routeData.url });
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

  event.waitUntil(Promise.all([clickLogPromise, persistPromise, cleanupPromise, clientActionPromise]));
});
