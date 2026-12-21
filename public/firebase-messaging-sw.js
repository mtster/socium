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

const SW_VERSION = '282.0';
const DEBUG_DB_NAME = 'socium-notif-debug';
const DEBUG_STORE_NAME = 'logs';
const DEBUG_MAX_ENTRIES = 30;
const DEBUG_MAX_DATA_CHARS = 400;

function shortDebugId(str) {
  const s = cleanRouteId(str);
  if (!s) return '';
  return s.replace(/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '$1').slice(0, 32);
}

function summarizeTagCounts(list) {
  const counts = {};
  for (let i = 0; i < list.length; i++) {
    const key = shortDebugId(list[i].tag) || '(none)';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function safeDebugClone(val) {
  try {
    const str = JSON.stringify(val);
    if (str && str.length > DEBUG_MAX_DATA_CHARS) {
      return { _trunc: true, s: str.slice(0, DEBUG_MAX_DATA_CHARS) };
    }
    return JSON.parse(str);
  } catch (_) {
    return String(val).slice(0, DEBUG_MAX_DATA_CHARS);
  }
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
  try { console.log('[NOTIF-DBG][sw ' + SW_VERSION + '] ' + ev, entry.data || ''); } catch (_) {}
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
      setTimeout(done, 250);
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
    tag: shortDebugId((n && n.tag) || ''),
    gk: shortDebugId((d && (d.groupKey || d.cleanupKey)) || ''),
    type: (d && (d.category || d.type)) || '',
    hasData: Boolean(d)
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
  if (tag && (tag.indexOf('group:') === 0 || tag.indexOf('group_') === 0)) {
    const gid = tag.slice(6);
    if (gid) return { kind: 'group', groupChatId: gid, category: 'group', groupKey: 'group:' + gid };
  }
  if (tag && tag.indexOf('chat:') === 0) {
    const pid = tag.slice(5);
    if (pid) return { kind: 'dm', peerId: pid, category: 'dm', groupKey: 'chat:' + pid };
  }
  if (tag && tag.indexOf('dm_') === 0) {
    const pid = tag.slice(3);
    if (pid) return { kind: 'dm', peerId: pid, category: 'dm', groupKey: 'chat:' + pid };
  }
  if (tag && tag.indexOf('post:') === 0) {
    const pid = tag.slice(5);
    return { kind: 'post', postId: pid, category: 'post', groupKey: 'post:' + pid };
  }
  if (tag && (tag === 'feed' || tag.indexOf('feed:') === 0)) {
    return { kind: 'feed', category: 'feed', groupKey: 'feed:general' };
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

function collectNotificationsForScope(tagHints) {
  const uniqueTags = [];
  const seenTag = {};
  (tagHints || []).forEach(function(t) {
    const cleaned = cleanRouteId(t);
    if (cleaned && !seenTag[cleaned]) {
      seenTag[cleaned] = true;
      uniqueTags.push(cleaned);
    }
  });

  // Query BOTH unfiltered getNotifications() AND tag-filtered getNotifications({ tag })
  // to work around iOS WebKit discrepancies between filtered and unfiltered queries (Bug #258922).
  const queries = [self.registration.getNotifications().catch(function() { return []; })];
  uniqueTags.forEach(function(t) {
    queries.push(self.registration.getNotifications({ tag: t }).catch(function() { return []; }));
  });

  return Promise.all(queries).then(function(results) {
    const unfiltered = Array.isArray(results[0]) ? results[0] : [];
    const byTagLists = results.slice(1);
    const merged = [];
    const seenKeys = {};

    function addIfNew(n, fromTagQuery) {
      if (!n) return;
      // Avoid deduplicating distinct notifications that share the exact same tag on iOS:
      // prefer reference identity via Set if supported, otherwise close all instances directly.
      merged.push({ n: n, fromTagQuery: fromTagQuery });
    }

    if (typeof Set !== 'undefined') {
      const refSet = new Set();
      unfiltered.forEach(function(n) {
        if (n && !refSet.has(n)) {
          refSet.add(n);
          addIfNew(n, false);
        }
      });
      byTagLists.forEach(function(arr) {
        if (!Array.isArray(arr)) return;
        arr.forEach(function(n) {
          if (n && !refSet.has(n)) {
            refSet.add(n);
            addIfNew(n, true);
          }
        });
      });
    } else {
      unfiltered.forEach(function(n) { addIfNew(n, false); });
      byTagLists.forEach(function(arr) {
        if (Array.isArray(arr)) arr.forEach(function(n) { addIfNew(n, true); });
      });
    }

    return {
      totalUnfiltered: unfiltered.length,
      tagQueryCount: byTagLists.reduce(function(acc, arr) { return acc + (Array.isArray(arr) ? arr.length : 0); }, 0),
      merged: merged,
      unfiltered: unfiltered
    };
  });
}

function closeNotificationsByScope(scope, reason, extraTag) {
  if (!self.registration || !self.registration.getNotifications) {
    return swDebugLog('sw.cleanup.skip', { r: reason || '?', hasGet: false });
  }
  const canonicalTag = scope ? scopeToTag(scope) : '';
  const fallbackTag = cleanRouteId(extraTag);
  const tagHints = [];
  if (canonicalTag) tagHints.push(canonicalTag);
  if (fallbackTag && fallbackTag !== canonicalTag) tagHints.push(fallbackTag);
  if (!scope && !fallbackTag) {
    return Promise.resolve();
  }

  return collectNotificationsForScope(tagHints)
    .then(function(info) {
      const matched = [];
      for (let i = 0; i < info.merged.length; i++) {
        const entry = info.merged[i];
        const n = entry.n;
        const nTag = cleanRouteId(n.tag);
        const isMatch =
          entry.fromTagQuery ||
          (scope && notificationMatchesScope(n, scope)) ||
          (fallbackTag && nTag === fallbackTag);
        if (isMatch) matched.push(n);
      }

      // Immediately close every matching notification synchronously BEFORE any IndexedDB logging
      // so iOS SpringBoard IPC fires before WebKit can suspend the Service Worker.
      let okCount = 0;
      let failCount = 0;
      let firstErr = '';
      const closePromises = [];
      for (let j = 0; j < matched.length; j++) {
        try {
          const ret = matched[j].close();
          okCount++;
          if (ret && typeof ret.then === 'function') {
            closePromises.push(ret.catch(function(e) {
              failCount++;
              if (!firstErr) firstErr = (e && e.message) || String(e);
            }));
          }
        } catch (err) {
          failCount++;
          if (!firstErr) firstErr = (err && err.message) || String(err);
        }
      }

      const waitClose = closePromises.length > 0 ? Promise.all(closePromises) : Promise.resolve();
      const beforeTags = summarizeTagCounts(info.unfiltered);

      return waitClose.then(function() {
        return self.registration.getNotifications().then(function(afterList) {
          return swDebugLog('sw.cleanup', {
            r: reason || '?',
            v: SW_VERSION,
            sc: shortDebugId(canonicalTag || fallbackTag),
            tot: info.totalUnfiltered,
            tagQ: info.tagQueryCount,
            match: matched.length,
            ok: okCount,
            fail: failCount,
            ...(firstErr ? { err: firstErr.slice(0, 80) } : {}),
            before: beforeTags,
            afterTot: afterList.length,
            after: summarizeTagCounts(afterList)
          });
        }).catch(function() {
          return swDebugLog('sw.cleanup', {
            r: reason || '?',
            sc: shortDebugId(canonicalTag || fallbackTag),
            tot: info.totalUnfiltered,
            match: matched.length,
            ok: okCount,
            fail: failCount
          });
        });
      });
    })
    .catch(function(err) {
      return swDebugLog('sw.cleanup.err', { r: reason || '?', err: ((err && err.message) || String(err)).slice(0, 80) });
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
  if (msg.type === 'CLEAR_NOTIFICATIONS' && (msg.scope || msg.groupKey)) {
    event.waitUntil(
      closeNotificationsByScope(msg.scope, 'msg', msg.groupKey)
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
  // On iOS WebKit, omit `renotify` (unsupported / can worsen non-replacing stacking).
  const showOptions = {
    body: body,
    icon: webpushNotif.icon || notifBlock.icon || '/icon-192.png',
    badge: '/icon-192.png',
    ...(canonicalTag ? (ios ? { tag: canonicalTag } : { tag: canonicalTag, renotify: effectiveRenotify }) : {}),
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

  const showPromise = self.registration.showNotification(title, showOptions)
    .then(function() {
      return swDebugLog('sw.push', {
        v: SW_VERSION,
        t: inferredType,
        tag: shortDebugId(canonicalTag),
        rawTag: rawTag && rawTag !== canonicalTag ? shortDebugId(rawTag) : '',
        ios: ios,
        ok: 1
      });
    })
    .catch(function(err) {
      return swDebugLog('sw.push.err', {
        v: SW_VERSION,
        tag: shortDebugId(canonicalTag),
        err: ((err && err.message) || String(err)).slice(0, 80)
      });
    });

  const pushLogPromise = Promise.resolve();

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

  // Sweep all stale banners belonging to the clicked scope (including fallback event.notification.tag)
  // immediately BEFORE focusing/opening window so iOS doesn't suspend the SW mid-sweep.
  const clickedTag = cleanRouteId(event.notification.tag);
  const clickedScope = deriveNotificationScope(meta, dataNode, clickedTag);
  const cleanupPromise = (clickedScope || clickedTag)
    ? closeNotificationsByScope(clickedScope, 'click', clickedTag)
    : Promise.resolve();

  // Start storage persistence immediately in parallel
  const persistPromise = persistNotificationRoute(routeData);

  // Give iOS enough time (up to 750ms) to finish IPC dismissal before foregrounding the window
  const cleanupBeforeNav = Promise.race([
    cleanupPromise,
    new Promise(function(resolve) { setTimeout(resolve, 750); })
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

    if (!targetClient) {
      if (clients.openWindow) {
        await clients.openWindow(routeData.url);
      }
      await swDebugLog('sw.click', {
        v: SW_VERSION,
        tag: shortDebugId(clickedTag),
        sc: clickedScope ? shortDebugId(clickedScope.groupKey) : '',
        nav: 'openWindow',
        clients: sameOrigin.length
      });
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

    await swDebugLog('sw.click', {
      v: SW_VERSION,
      tag: shortDebugId(clickedTag),
      sc: clickedScope ? shortDebugId(clickedScope.groupKey) : '',
      nav: acked ? 'msg' : 'nav',
      clients: sameOrigin.length
    });
  }).then(function() {
    // Follow-up post-focus sweep for iOS WebKit where SpringBoard occasionally drops the first close()
    if (clickedScope || clickedTag) {
      return new Promise(function(resolve) { setTimeout(resolve, 250); }).then(function() {
        return closeNotificationsByScope(clickedScope, 'click_retry', clickedTag);
      });
    }
  });

  event.waitUntil(Promise.all([persistPromise, cleanupPromise, clientActionPromise]));
});
