export interface NotifDebugEntry {
  id?: number;
  ts: string;
  src: 'sw' | 'client';
  ev: string;
  data?: any;
}

const DB_NAME = 'socium-notif-debug';
const STORE_NAME = 'logs';
const MAX_ENTRIES = 120;
const CHANNEL_NAME = 'socium-notif-debug';

function openDebugDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = (ev) => {
        const db = (ev.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = (ev) => resolve((ev.target as IDBOpenDBRequest).result);
      req.onerror = () => resolve(null);
      setTimeout(() => resolve(null), 250);
    } catch {
      resolve(null);
    }
  });
}

function safeClone(val: any): any {
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return String(val);
  }
}

export function broadcastDebugEntry(entry: NotifDebugEntry) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(CHANNEL_NAME);
      ch.postMessage(entry);
      ch.close();
    }
  } catch {}
}

export async function appendNotifDebugLog(ev: string, data?: any): Promise<void> {
  const entry: NotifDebugEntry = {
    ts: new Date().toISOString(),
    src: 'client',
    ev,
    data: data !== undefined ? safeClone(data) : undefined,
  };

  try {
    console.log(`[NOTIF-DBG][client] ${ev}`, data ?? '');
  } catch {}

  broadcastDebugEntry(entry);

  try {
    const db = await openDebugDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.add(entry);
        const countReq = store.count();
        countReq.onsuccess = () => {
          const excess = countReq.result - MAX_ENTRIES;
          if (excess > 0) {
            const curReq = store.openCursor();
            let removed = 0;
            curReq.onsuccess = () => {
              const cursor = curReq.result;
              if (cursor && removed < excess) {
                cursor.delete();
                removed++;
                cursor.continue();
              }
            };
          }
        };
        tx.oncomplete = () => {
          try { db.close(); } catch {}
          resolve();
        };
        tx.onerror = () => {
          try { db.close(); } catch {}
          resolve();
        };
      } catch {
        try { db.close(); } catch {}
        resolve();
      }
    });
  } catch {}
}

export async function readNotifDebugLogs(): Promise<NotifDebugEntry[]> {
  try {
    const db = await openDebugDb();
    if (!db) return [];
    return await new Promise<NotifDebugEntry[]>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => {
          const rows = Array.isArray(req.result) ? req.result : [];
          try { db.close(); } catch {}
          resolve(rows.slice(-MAX_ENTRIES));
        };
        req.onerror = () => {
          try { db.close(); } catch {}
          resolve([]);
        };
      } catch {
        try { db.close(); } catch {}
        resolve([]);
      }
    });
  } catch {
    return [];
  }
}

export async function clearNotifDebugLogs(): Promise<void> {
  try {
    const db = await openDebugDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => {
          try { db.close(); } catch {}
          resolve();
        };
        tx.onerror = () => {
          try { db.close(); } catch {}
          resolve();
        };
      } catch {
        try { db.close(); } catch {}
        resolve();
      }
    });
  } catch {}
}

export function subscribeNotifDebugLogs(onEntry: (entry: NotifDebugEntry) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  try {
    const ch = new BroadcastChannel(CHANNEL_NAME);
    ch.onmessage = (event) => {
      if (event.data && typeof event.data === 'object' && event.data.ev) {
        onEntry(event.data as NotifDebugEntry);
      }
    };
    return () => {
      try { ch.close(); } catch {}
    };
  } catch {
    return () => {};
  }
}

export function summarizeNotification(n: Notification) {
  const d = (n.data && typeof n.data === 'object') ? (n.data as Record<string, any>) : null;
  return {
    tag: n.tag || '',
    title: n.title || '',
    body: n.body || '',
    timestamp: (n as any).timestamp || null,
    data: d ? {
      type: d.type ?? '',
      category: d.category ?? '',
      groupKey: d.groupKey ?? '',
      cleanupKey: d.cleanupKey ?? '',
      senderId: d.senderId ?? '',
      groupChatId: d.groupChatId ?? '',
      chatId: d.chatId ?? '',
      postId: d.postId ?? '',
      activityId: d.activityId ?? '',
      requesterId: d.requesterId ?? '',
      callId: d.callId ?? '',
      url: d.url ?? '',
    } : null,
  };
}

export async function querySwDebugInfo(reg?: ServiceWorkerRegistration): Promise<any> {
  const target = reg?.active || navigator.serviceWorker?.controller;
  if (!target) return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: any) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    setTimeout(() => finish({ timeout: true }), 800);
    try {
      const ch = new MessageChannel();
      ch.port1.onmessage = (ev) => finish(ev.data || null);
      target.postMessage({ type: 'GET_SW_DEBUG_INFO' }, [ch.port2]);
    } catch (err: any) {
      finish({ error: err?.message || String(err) });
    }
  });
}

export async function collectNotifDebugSnapshot() {
  const isStandalone =
    (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean((navigator as any)?.standalone);

  const permission =
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported';

  let swInfo: any = { supported: 'serviceWorker' in navigator };
  let activeNotifications: any[] = [];
  let getNotificationsError: string | null = null;

  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const allRegs = await navigator.serviceWorker.getRegistrations().catch(() => []);
      const registrations = await Promise.all(
        allRegs.map(async (r) => {
          let notifCount: number | null = null;
          let notifErr: string | null = null;
          if (typeof r.getNotifications === 'function') {
            try {
              const list = await r.getNotifications();
              notifCount = list.length;
            } catch (err: any) {
              notifErr = err?.message || String(err);
            }
          }
          return {
            scope: r.scope,
            active: r.active ? { scriptURL: r.active.scriptURL, state: r.active.state } : null,
            waiting: r.waiting ? { scriptURL: r.waiting.scriptURL, state: r.waiting.state } : null,
            installing: r.installing ? { scriptURL: r.installing.scriptURL, state: r.installing.state } : null,
            swPing: await querySwDebugInfo(r),
            notificationsCount: notifCount,
            notificationsError: notifErr,
          };
        })
      );

      swInfo = {
        supported: true,
        hasReg: Boolean(reg),
        regCount: allRegs.length,
        scope: reg?.scope || null,
        active: reg?.active ? { scriptURL: reg.active.scriptURL, state: reg.active.state } : null,
        waiting: reg?.waiting ? { scriptURL: reg.waiting.scriptURL, state: reg.waiting.state } : null,
        installing: reg?.installing ? { scriptURL: reg.installing.scriptURL, state: reg.installing.state } : null,
        controller: navigator.serviceWorker.controller
          ? { scriptURL: navigator.serviceWorker.controller.scriptURL, state: navigator.serviceWorker.controller.state }
          : null,
        swPing: await querySwDebugInfo(reg),
        registrations,
      };

      const seenRegs = new Set<ServiceWorkerRegistration>();
      const regsToScan: ServiceWorkerRegistration[] = [];
      if (reg) {
        seenRegs.add(reg);
        regsToScan.push(reg);
      }
      for (const r of allRegs) {
        if (!seenRegs.has(r)) {
          seenRegs.add(r);
          regsToScan.push(r);
        }
      }

      const collected: any[] = [];
      for (const r of regsToScan) {
        if (typeof r.getNotifications === 'function') {
          try {
            const list = await r.getNotifications();
            for (const n of list) {
              collected.push({
                ...summarizeNotification(n),
                ...(regsToScan.length > 1 ? { regScope: r.scope } : {}),
              });
            }
          } catch (err: any) {
            getNotificationsError = err?.message || String(err);
          }
        }
      }
      activeNotifications = collected;
    } catch (err: any) {
      swInfo.error = err?.message || String(err);
    }
  }

  return {
    capturedAt: new Date().toISOString(),
    url: typeof window !== 'undefined' ? window.location.href : '',
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    isStandalone,
    notificationPermission: permission,
    sw: swInfo,
    activeNotificationsCount: activeNotifications.length,
    activeNotifications,
    getNotificationsError,
  };
}
