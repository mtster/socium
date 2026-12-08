importScripts('https://www.gstatic.com/firebasejs/10.9.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.9.0/firebase-auth-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.9.0/firebase-database-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.9.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyDZMeRiZVKqvziAjAaZSsn7QpQ4xGG0QKs",
  authDomain: "socium-b881e.firebaseapp.com",
  projectId: "socium-b881e",
  databaseURL: "https://socium-b881e-default-rtdb.europe-west1.firebasedatabase.app",
  storageBucket: "socium-b881e.firebasestorage.app",
  messagingSenderId: "43198571088",
  appId: "1:43198571088:web:97d0170b52ea90af146755"
});

const messaging = firebase.messaging();

self.addEventListener('install', function() {
  self.skipWaiting();
});

self.addEventListener('activate', function(event) {
  event.waitUntil(self.clients.claim());
});

function savePendingRouteToIdb(routeData) {
  return new Promise(function(resolve) {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve();
        return;
      }
      const req = indexedDB.open('socium-notif-db', 1);
      req.onupgradeneeded = function(ev) {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains('routes')) {
          db.createObjectStore('routes');
        }
      };
      req.onsuccess = function(ev) {
        try {
          const db = ev.target.result;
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
          resolve();
        }
      };
      req.onerror = function() { resolve(); };
      setTimeout(resolve, 600);
    } catch (_) {
      resolve();
    }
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

function dispatchToLiveClient(targetClient, msg, fallbackUrl) {
  try { targetClient.postMessage(msg); } catch (_) {}
  broadcastRouteMessage(msg);

  const delayedPulses = Promise.all([
    new Promise(function(resolve) {
      setTimeout(function() {
        try { targetClient.postMessage(msg); } catch (_) {}
        broadcastRouteMessage(msg);
        resolve();
      }, 150);
    }),
    new Promise(function(resolve) {
      setTimeout(function() {
        try { targetClient.postMessage(msg); } catch (_) {}
        broadcastRouteMessage(msg);
        resolve();
      }, 450);
    })
  ]);

  const focusPromise = ('focus' in targetClient)
    ? Promise.resolve(targetClient.focus()).catch(function() {
        if (fallbackUrl && clients.openWindow) {
          return clients.openWindow(fallbackUrl);
        }
      })
    : (fallbackUrl && clients.openWindow ? clients.openWindow(fallbackUrl) : Promise.resolve());

  return Promise.all([focusPromise, delayedPulses]);
}

function getBadgeCount() {
  return new Promise((resolve) => {
    // Try Cache Storage first (instant and reliable in background)
    caches.open('user-meta')
      .then(cache => cache.match('/uid'))
      .then(response => {
        if (response) {
          return response.text();
        }
        return null;
      })
      .then((cacheUid) => {
        if (cacheUid) {
          return cacheUid;
        }
        // Fallback to Auth
        return new Promise((innerResolve) => {
          const unsubscribe = firebase.auth().onAuthStateChanged(function(user) {
            if (user) {
              innerResolve(user.uid);
            } else {
              innerResolve(null);
            }
            unsubscribe();
          });
          setTimeout(() => innerResolve(null), 1000);
        });
      })
      .then((uid) => {
        if (uid) {
          const fetchPromise = firebase.database().ref('/unseen_chat_count/' + uid).once('value')
            .then((snapshot) => snapshot.val() || 0);
          
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000));
          
          Promise.race([fetchPromise, timeoutPromise])
            .then((count) => {
              try { firebase.database().goOffline(); } catch (e) {}
              resolve(count);
            })
            .catch((err) => {
              try { firebase.database().goOffline(); } catch (e) {}
              console.error('[firebase-messaging-sw.js] Failed to fetch unseen count in time:', err);
              resolve(null);
            });
        } else {
          resolve(null);
        }
      })
      .catch((err) => {
        console.error('Cache or direct read failed:', err);
        resolve(null);
      });
  });
}

// Intercept all raw push events (including FCM group chat multicasts) to ensure
// the application badge count is always updated dynamically in the background.
self.addEventListener('push', function(event) {
  let payloadBadge = null;
  let isIncomingCall = false;
  try {
    const raw = event.data ? event.data.json() : null;
    if (raw?.data?.type === 'incoming_call' || raw?.data?.callId) {
      isIncomingCall = true;
    }
    const badgeStr = raw?.data?.badge ?? raw?.notification?.badge;
    if (badgeStr !== undefined && badgeStr !== null && badgeStr !== '') {
      const parsed = parseInt(String(badgeStr), 10);
      if (!Number.isNaN(parsed)) payloadBadge = parsed;
    }
  } catch (e) {}

  if (isIncomingCall) {
    return;
  }

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      // If there is an active visible foreground window client, do NOT update badge
      // from the background service worker! The active client has real-time sockets.
      const isAnyVisible = windowClients.some(client => client.visibilityState === 'visible');
      if (isAnyVisible) {
        return;
      }

      const badgePromise = payloadBadge !== null ? Promise.resolve(payloadBadge) : getBadgeCount();
      return badgePromise.then((badgeCount) => {
        if (badgeCount !== null) {
          const nav = typeof navigator !== 'undefined' ? navigator : (self.navigator || null);
          if (nav && 'setAppBadge' in nav) {
            return nav.setAppBadge(parseInt(badgeCount)).catch((err) => {
              console.warn('[firebase-messaging-sw.js] Failed to setAppBadge:', err);
            });
          }
        }
      });
    })
  );
});

function getCachedUid() {
  return caches.open('user-meta')
    .then(cache => cache.match('/uid'))
    .then(response => (response ? response.text() : null))
    .catch(() => null);
}

function closeNotificationsByTag(tag) {
  if (!tag || !self.registration || !self.registration.getNotifications) {
    return Promise.resolve();
  }
  return self.registration.getNotifications({ tag })
    .then(list => {
      list.forEach(n => n.close());
    })
    .catch(() => {});
}

function cleanRouteId(val) {
  if (val === null || val === undefined) return '';
  const str = String(val).trim();
  if (!str || str === 'null' || str === 'undefined' || str === 'false') return '';
  return str;
}

messaging.onBackgroundMessage(function(payload) {
  // ONLY display manual notification if payload.notification is ABSENT (i.e. a data-only message)
  if (!payload.notification) {
    const isCall = payload.data?.type === 'incoming_call' || Boolean(cleanRouteId(payload.data?.callId));
    const notificationTitle = payload.data?.title || payload.data?.callerName || (isCall ? 'Incoming Call' : 'New Message');
    const notificationOptions = {
      body: payload.data?.body || '',
      icon: '/icon-192.png',
      ...(isCall ? {
        tag: payload.data?.tag || `call_${payload.data?.callId}`,
        renotify: true,
        requireInteraction: true,
        vibrate: [500, 200, 500],
        actions: [
          { action: 'answer', title: 'Answer' },
          { action: 'decline', title: 'Decline' }
        ]
      } : {}),
      data: {
        type: payload.data?.type || '',
        callId: cleanRouteId(payload.data?.callId),
        url: payload.data?.url || '/',
        senderId: cleanRouteId(payload.data?.senderId || payload.data?.sender_id || payload.data?.chatWith || payload.data?.chat_with),
        groupChatId: cleanRouteId(payload.data?.groupChatId || payload.data?.group_chat_id || payload.data?.groupId || payload.data?.group_id),
        chatId: cleanRouteId(payload.data?.chatId || payload.data?.chat_id)
      }
    };
    return self.registration.showNotification(notificationTitle, notificationOptions);
  }
});

self.addEventListener('notificationclick', function(event) {
  console.log('[firebase-messaging-sw.js] Notification click Received.', event);
  event.notification.close();

  // Robust deep-extraction from potential FCM / APNs / WebPush message containers
  const dataNode = event.notification.data || {};
  const nestedData = (dataNode.data && typeof dataNode.data === 'object') ? dataNode.data : {};
  const fcmNode = dataNode.FCM_MSG?.data || {};
  const fcmNotification = dataNode.FCM_MSG?.notification || {};

  let urlToOpen =
    dataNode.url ||
    nestedData.url ||
    fcmNode.url ||
    dataNode.FCM_MSG?.fcmOptions?.link ||
    dataNode.FCM_MSG?.webpush?.fcm_options?.link ||
    dataNode.click_action ||
    fcmNotification.click_action ||
    '/';

  let callId = cleanRouteId(dataNode.callId || nestedData.callId || fcmNode.callId);

  try {
    const parsedInitial = new URL(urlToOpen, self.location.origin);
    if (!callId) {
      callId = cleanRouteId(parsedInitial.searchParams.get('incoming_call'));
    }
  } catch (_) {}

  // Incoming call notification click / Answer / Decline handling
  if (callId) {
    const notifTag = event.notification.tag || `call_${callId}`;

    if (event.action === 'decline') {
      event.waitUntil(
        Promise.all([
          closeNotificationsByTag(notifTag),
          getCachedUid().then(async (uid) => {
            if (!uid) return;
            try {
              await firebase.database().ref(`calls/${callId}/participants/${uid}/status`).set('declined');
              await firebase.database().ref(`user_calls/${uid}/active`).set(null);
              const metaSnap = await firebase.database().ref(`calls/${callId}/meta`).once('value');
              const meta = metaSnap.val();
              if (meta && !meta.is_group) {
                await firebase.database().ref(`calls/${callId}/status`).set('ended');
                if (meta.caller_id) {
                  await firebase.database().ref(`user_calls/${meta.caller_id}/active`).set(null);
                }
              }
            } catch (err) {
              console.warn('[firebase-messaging-sw.js] Decline call RTDB write failed:', err);
            } finally {
              try { firebase.database().goOffline(); } catch (_) {}
            }
          }),
          clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
            windowClients.forEach((client) => {
              try {
                client.postMessage({ type: 'DECLINE_CALL', callId });
              } catch (_) {}
            });
          })
        ])
      );
      return;
    }

    const autoAnswer = event.action === 'answer';
    const callUrl = `/?incoming_call=${encodeURIComponent(callId)}${autoAnswer ? '&auto_answer=1' : ''}`;
    const absoluteCallUrl = new URL(callUrl, self.location.origin).href;

    const callRouteData = {
      type: 'OPEN_CALL',
      callId,
      autoAnswer,
      url: absoluteCallUrl,
      timestamp: Date.now()
    };

    event.waitUntil(
      Promise.all([
        closeNotificationsByTag(notifTag),
        persistNotificationRoute(callRouteData)
      ]).then(function() {
        return clients.matchAll({ type: 'window', includeUncontrolled: true });
      }).then(function(windowClients) {
        const sameOrigin = windowClients.filter(function(c) {
          try { return new URL(c.url).origin === self.location.origin; } catch (_) { return true; }
        });
        const targetClient =
          sameOrigin.find(c => c.focused) ||
          sameOrigin.find(c => c.visibilityState === 'visible') ||
          sameOrigin[0];

        if (targetClient) {
          return dispatchToLiveClient(targetClient, callRouteData, absoluteCallUrl);
        }
        if (clients.openWindow) {
          return clients.openWindow(absoluteCallUrl);
        }
      })
    );
    return;
  }

  // Extract custom payload fields supporting multiple casing formats (camelCase & snake_case)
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

  // Build normalized target URL on self.location.origin preserving pathname & query params
  const normalizedUrl = new URL(self.location.origin);
  try {
    const parsedUrl = new URL(urlToOpen, self.location.origin);
    normalizedUrl.pathname = parsedUrl.pathname || '/';
    normalizedUrl.search = parsedUrl.search || '';
    normalizedUrl.hash = parsedUrl.hash || '';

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
  } catch (e) {
    console.warn('[firebase-messaging-sw.js] URL parsing exception in notificationclick:', e);
  }

  const hasChatParam =
    normalizedUrl.searchParams.has('chatId') ||
    normalizedUrl.searchParams.has('chat_id') ||
    normalizedUrl.searchParams.has('chat_with') ||
    normalizedUrl.searchParams.has('groupChatId') ||
    normalizedUrl.searchParams.has('activity_id');

  if (!hasChatParam) {
    if (groupChatId) {
      normalizedUrl.searchParams.set('chatId', groupChatId);
    } else if (genericChatId) {
      normalizedUrl.searchParams.set('chat_id', genericChatId);
    } else if (senderId) {
      normalizedUrl.searchParams.set('chat_with', senderId);
    }
  }

  const absoluteUrl = normalizedUrl.href;

  const routeData = {
    type: 'OPEN_CHAT',
    senderId: senderId,
    groupChatId: groupChatId,
    chatId: genericChatId,
    url: absoluteUrl,
    timestamp: Date.now()
  };

  broadcastRouteMessage(routeData);

  event.waitUntil(
    persistNotificationRoute(routeData).then(function() {
      return clients.matchAll({ type: 'window', includeUncontrolled: true });
    }).then(function(windowClients) {
      const sameOrigin = windowClients.filter(function(c) {
        try { return new URL(c.url).origin === self.location.origin; } catch (_) { return true; }
      });
      const targetClient =
        sameOrigin.find(c => c.focused) ||
        sameOrigin.find(c => c.visibilityState === 'visible') ||
        sameOrigin[0];

      if (targetClient) {
        return dispatchToLiveClient(targetClient, routeData, absoluteUrl);
      }
      if (clients.openWindow) {
        return clients.openWindow(absoluteUrl);
      }
    })
  );
});
