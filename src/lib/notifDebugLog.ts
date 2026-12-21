export interface NotifDebugEntry {
  id?: number;
  ts: string;
  src: 'sw' | 'client';
  ev: string;
  data?: any;
}

const DB_NAME = 'socium-notif-debug';
const STORE_NAME = 'logs';
const MAX_ENTRIES = 30;
const MAX_DATA_CHARS = 400;
const CHANNEL_NAME = 'socium-notif-debug';

export function shortDebugId(str: unknown): string {
  if (str === null || str === undefined) return '';
  const s = String(str).trim();
  if (!s) return '';
  return s.replace(/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '$1').slice(0, 32);
}

export function summarizeTagCounts(list: Notification[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const n of list) {
    const key = shortDebugId(n.tag) || '(none)';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function compactUserAgent(): string {
  if (typeof navigator === 'undefined') return '';
  const ua = navigator.userAgent || '';
  const iosMatch = ua.match(/OS (\d+[_\d]*)/);
  const isIOS = /iP(ad|hone|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) return `iOS ${iosMatch ? iosMatch[1].replace(/_/g, '.') : '?'}`;
  if (/Android/i.test(ua)) {
    const m = ua.match(/Android (\d+(?:\.\d+)?)/);
    return `Android ${m ? m[1] : '?'}`;
  }
  return ua.slice(0, 48);
}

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
    const str = JSON.stringify(val);
    if (str && str.length > MAX_DATA_CHARS) {
      return { _trunc: true, s: str.slice(0, MAX_DATA_CHARS) };
    }
    return JSON.parse(str);
  } catch {
    return String(val).slice(0, MAX_DATA_CHARS);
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
  const out: Record<string, any> = {
    tag: shortDebugId(n.tag),
  };
  if (d) {
    const type = d.category || d.type;
    if (type) out.t = String(type).slice(0, 16);
    const gk = d.groupKey || d.cleanupKey;
    if (gk) out.gk = shortDebugId(gk);
  } else {
    out.noData = true;
  }
  return out;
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

export interface NotifDebugSnapshotResult {
  snapshot: Record<string, any>;
  topNotification: { tag: string; data: Record<string, any> | null } | null;
}

export async function collectNotifDebugSnapshot(): Promise<NotifDebugSnapshotResult> {
  const isStandalone =
    (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches) ||
    Boolean((navigator as any)?.standalone);

  const permission =
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported';

  let swInfo: Record<string, any> = { sup: 'serviceWorker' in navigator };
  let activeNotifications: Notification[] = [];
  let getNotifErr: string | null = null;

  if ('serviceWorker' in navigator) {
    try {
      const [reg, allRegs] = await Promise.all([
        navigator.serviceWorker.getRegistration().catch(() => undefined),
        navigator.serviceWorker.getRegistrations().catch(() => [] as ServiceWorkerRegistration[]),
      ]);
      const ping = await querySwDebugInfo(reg);

      const scopes = allRegs.map((r) => {
        try {
          return new URL(r.scope).pathname;
        } catch {
          return r.scope.slice(0, 32);
        }
      });

      swInfo = {
        regs: allRegs.length,
        scopes,
        active: reg?.active?.state || null,
        waiting: reg?.waiting?.state || null,
        ctrl: navigator.serviceWorker.controller?.state || null,
        swVer: ping?.version || (ping?.timeout ? 'timeout' : null),
        swGetNotif: ping?.hasGetNotifications ?? null,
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

      for (const r of regsToScan) {
        if (typeof r.getNotifications === 'function') {
          try {
            const list = await r.getNotifications();
            activeNotifications.push(...list);
          } catch (err: any) {
            getNotifErr = (err?.message || String(err)).slice(0, 80);
          }
        }
      }
    } catch (err: any) {
      swInfo.err = (err?.message || String(err)).slice(0, 80);
    }
  }

  const first = activeNotifications[0] || null;
  const topNotification = first
    ? {
        tag: first.tag || '',
        data: first.data && typeof first.data === 'object' ? { ...(first.data as Record<string, any>) } : null,
      }
    : null;

  return {
    snapshot: {
      at: new Date().toISOString().slice(11, 23),
      env: compactUserAgent(),
      sa: isStandalone,
      perm: permission,
      sw: swInfo,
      count: activeNotifications.length,
      byTag: summarizeTagCounts(activeNotifications),
      ...(getNotifErr ? { err: getNotifErr } : {}),
    },
    topNotification,
  };
}
