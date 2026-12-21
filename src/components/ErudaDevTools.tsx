import { useEffect } from 'react';
// @ts-ignore
import eruda from 'eruda';
import {
  collectNotifDebugSnapshot,
  readNotifDebugLogs,
  clearNotifDebugLogs,
  subscribeNotifDebugLogs,
  NotifDebugEntry,
} from '../lib/notifDebugLog';
import { clearNotificationsByScope, NotificationCleanupScope } from '../lib/notificationCleanup';

let erudaInitialized = false;
let unsubscribeLogs: (() => void) | null = null;

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function registerNotifDebugTab() {
  if (!eruda || typeof eruda.add !== 'function') return;
  try {
    if (typeof eruda.get === 'function' && eruda.get('notif-debug')) return;
  } catch {}

  let currentSnapshot: Record<string, any> | null = null;
  let currentTopNotif: { tag: string; data: Record<string, any> | null } | null = null;
  let currentLogs: NotifDebugEntry[] = [];
  let containerEl: HTMLElement | null = null;
  let statusText = '';
  let renderTimer: number | null = null;

  const MAX_LOGS_SHOWN = 30;
  const MAX_REPORT_CHARS = 6000;

  const formatEntryLine = (entry: NotifDebugEntry): string => {
    const t = entry.ts ? entry.ts.slice(11, 23) : '';
    const d = entry.data !== undefined ? ` ${JSON.stringify(entry.data)}` : '';
    return `${t} [${entry.src.toUpperCase()}] ${entry.ev}${d}`;
  };

  const buildReportText = () => {
    const header = `SNAP ${JSON.stringify(currentSnapshot || {})}`;
    const lines = currentLogs.slice(-MAX_LOGS_SHOWN).map(formatEntryLine);
    let out = `${header}\nLOGS (${lines.length}):`;
    for (let i = lines.length - 1; i >= 0; i--) {
      const next = `\n${lines[i]}`;
      if (out.length + next.length > MAX_REPORT_CHARS) {
        out += `\n...[truncated to ${MAX_REPORT_CHARS} chars]`;
        break;
      }
      out += next;
    }
    return out.slice(0, MAX_REPORT_CHARS);
  };

  const render = () => {
    if (!containerEl) return;
    const snapText = currentSnapshot ? escapeHtml(JSON.stringify(currentSnapshot, null, 2)) : 'Tap Refresh...';
    const visibleLogs = currentLogs.slice(-MAX_LOGS_SHOWN).reverse();
    const logsHtml =
      visibleLogs.length === 0
        ? '<div style="opacity:0.6;padding:8px 0;">No logs yet. Trigger a push, tap a notification, or open a chat.</div>'
        : visibleLogs
            .map((entry) => {
              const color = entry.src === 'sw' ? '#60a5fa' : '#34d399';
              const body = entry.data !== undefined ? escapeHtml(JSON.stringify(entry.data)) : '';
              return `<div style="border-bottom:1px solid #2a2a2a;padding:5px 0;">
                <div style="font-size:10px;word-break:break-word;">
                  <span style="color:#888;">${escapeHtml(entry.ts.slice(11, 23))}</span>
                  <span style="color:${color};font-weight:700;margin-left:4px;">[${entry.src.toUpperCase()}]</span>
                  <span style="color:#fff;margin-left:4px;font-weight:600;">${escapeHtml(entry.ev)}</span>
                  ${body ? `<span style="color:#d1d5db;margin-left:4px;">${body}</span>` : ''}
                </div>
              </div>`;
            })
            .join('');

    containerEl.innerHTML = `
      <div style="padding:10px 10px 48px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#f3f4f6;background:#111;min-height:100%;font-size:12px;box-sizing:border-box;">
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;">
          <button data-nd="refresh" style="padding:6px 10px;background:#2563eb;color:#fff;border:none;border-radius:6px;font-size:11px;">Refresh</button>
          <button data-nd="copy" style="padding:6px 10px;background:#059669;color:#fff;border:none;border-radius:6px;font-size:11px;">Copy Report</button>
          <button data-nd="update-sw" style="padding:6px 10px;background:#7c3aed;color:#fff;border:none;border-radius:6px;font-size:11px;">Force SW Update</button>
          <button data-nd="close-top" style="padding:6px 10px;background:#d97706;color:#fff;border:none;border-radius:6px;font-size:11px;">Close Top Group</button>
          <button data-nd="clear-logs" style="padding:6px 10px;background:#374151;color:#fff;border:none;border-radius:6px;font-size:11px;">Clear Logs</button>
        </div>
        ${statusText ? `<div style="margin-bottom:8px;color:#fbbf24;font-size:11px;">${escapeHtml(statusText)}</div>` : ''}
        <div style="font-weight:700;margin-bottom:4px;color:#93c5fd;">Live Snapshot</div>
        <pre style="margin:0 0 12px;padding:8px;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:6px;white-space:pre-wrap;word-break:break-word;font-size:10px;">${snapText}</pre>
        <div style="font-weight:700;margin-bottom:4px;color:#6ee7b7;">Distilled Logs (${visibleLogs.length}/${MAX_LOGS_SHOWN}, newest first)</div>
        <div style="padding:0 8px;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:6px;">${logsHtml}</div>
      </div>
    `;
  };

  const scheduleRender = () => {
    if (renderTimer !== null) return;
    renderTimer = window.setTimeout(() => {
      renderTimer = null;
      render();
    }, 120);
  };

  const refresh = async () => {
    const res = await collectNotifDebugSnapshot();
    currentSnapshot = res.snapshot;
    currentTopNotif = res.topNotification;
    currentLogs = await readNotifDebugLogs();
    render();
  };

  const copyReport = async () => {
    const text = buildReportText();
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        statusText = `Copied ${text.length} chars (compact report)!`;
        render();
        return;
      }
    } catch {}

    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      statusText = ok ? `Copied ${text.length} chars!` : 'Copy failed — select from snapshot/logs manually.';
    } catch {
      statusText = 'Copy blocked by browser.';
    }
    render();
  };

  const forceSwUpdate = async () => {
    if (!('serviceWorker' in navigator)) {
      statusText = 'Service Workers not supported.';
      render();
      return;
    }
    try {
      const rootScope = `${window.location.origin}/`;
      const allRegs = await navigator.serviceWorker.getRegistrations().catch(() => [] as ServiceWorkerRegistration[]);
      let removed = 0;
      for (const r of allRegs) {
        const scriptUrl = r.active?.scriptURL || r.waiting?.scriptURL || r.installing?.scriptURL || '';
        const isRootFirebaseSw = scriptUrl.includes('firebase-messaging-sw.js') && r.scope === rootScope;
        if (!isRootFirebaseSw) {
          const ok = await r.unregister().catch(() => false);
          if (ok) removed++;
        }
      }
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) {
        statusText = removed > 0 ? `Removed ${removed} stale SW(s). No root SW found.` : 'No SW registration found.';
        render();
        return;
      }
      await reg.update();
      statusText = removed > 0
        ? `Removed ${removed} duplicate SW(s) & updated root SW — force-close & reopen PWA.`
        : 'SW update requested — force-close & reopen PWA if waiting/installing.';
    } catch (err: any) {
      statusText = `SW update error: ${err?.message || String(err)}`;
    }
    await refresh();
  };

  const closeTopGroup = async () => {
    if (!currentTopNotif) {
      statusText = 'No active notifications to close.';
      render();
      return;
    }
    const d = currentTopNotif.data || {};
    const tag = currentTopNotif.tag || '';
    let scope: NotificationCleanupScope | null = null;
    if (d.callId) scope = { kind: 'call', callId: d.callId };
    else if (d.groupChatId) scope = { kind: 'group', groupChatId: d.groupChatId };
    else if (d.postId) scope = { kind: 'post', postId: d.postId };
    else if (d.activityId || d.type === 'activity') scope = { kind: 'feed' };
    else if (d.requesterId) scope = { kind: 'request', requesterId: d.requesterId };
    else if (d.senderId || d.chatId) scope = { kind: 'dm', peerId: d.senderId || d.chatId };
    else if (tag.startsWith('call:') || tag.startsWith('call_')) scope = { kind: 'call', callId: tag.slice(5) };
    else if (tag.startsWith('group:') || tag.startsWith('group_')) scope = { kind: 'group', groupChatId: tag.slice(6) };
    else if (tag.startsWith('chat:')) scope = { kind: 'dm', peerId: tag.slice(5) };
    else if (tag.startsWith('dm_')) scope = { kind: 'dm', peerId: tag.slice(3) };
    else if (tag.startsWith('post:')) scope = { kind: 'post', postId: tag.slice(5) };
    else if (tag === 'feed' || tag.startsWith('feed:')) scope = { kind: 'feed' };
    else if (tag.startsWith('connect:')) scope = { kind: 'request', requesterId: tag.slice(8) };

    if (!scope) {
      statusText = `Could not infer scope from top notification (${tag || 'no tag'}).`;
      render();
      return;
    }
    statusText = `Clearing ${scope.kind}...`;
    render();
    await clearNotificationsByScope(scope);
    setTimeout(() => {
      statusText = `Cleared ${scope!.kind} — check logs & Notification Center.`;
      refresh();
    }, 350);
  };

  const applyScrollStyles = (el: HTMLElement | null) => {
    if (!el) return;
    el.style.height = '100%';
    el.style.overflowY = 'auto';
    el.style.overflowX = 'hidden';
    el.style.boxSizing = 'border-box';
    (el.style as any).webkitOverflowScrolling = 'touch';
    el.style.touchAction = 'pan-y';
    el.style.overscrollBehaviorY = 'contain';
  };

  eruda.add({
    name: 'notif-debug',
    init($el: any) {
      containerEl = $el[0] || $el;
      if (containerEl) {
        applyScrollStyles(containerEl);
        containerEl.addEventListener('click', (e: Event) => {
          const btn = (e.target as HTMLElement)?.closest('[data-nd]') as HTMLElement | null;
          if (!btn) return;
          const action = btn.getAttribute('data-nd');
          if (action === 'refresh') {
            statusText = '';
            refresh();
          } else if (action === 'copy') {
            copyReport();
          } else if (action === 'update-sw') {
            forceSwUpdate();
          } else if (action === 'close-top') {
            closeTopGroup();
          } else if (action === 'clear-logs') {
            clearNotifDebugLogs().then(() => {
              statusText = 'Logs cleared.';
              refresh();
            });
          }
        });
      }
      unsubscribeLogs = subscribeNotifDebugLogs((entry) => {
        currentLogs = [...currentLogs, entry].slice(-MAX_LOGS_SHOWN);
        scheduleRender();
      });
      refresh();
    },
    show() {
      if (containerEl) {
        applyScrollStyles(containerEl);
        containerEl.style.display = 'block';
      }
      refresh();
      return this as any;
    },
    hide() {
      if (containerEl) containerEl.style.display = 'none';
      return this as any;
    },
    destroy() {
      if (renderTimer !== null) {
        window.clearTimeout(renderTimer);
        renderTimer = null;
      }
      if (unsubscribeLogs) {
        unsubscribeLogs();
        unsubscribeLogs = null;
      }
      containerEl = null;
    },
  });
}

function mountEruda(showPanel = false) {
  if (typeof window === 'undefined') return;
  try {
    if (!erudaInitialized) {
      eruda.init({
        defaults: {
          displaySize: 55,
          theme: 'Dark',
        },
      });
      registerNotifDebugTab();
      erudaInitialized = true;
    }
    if (showPanel && typeof eruda.show === 'function') {
      eruda.show('notif-debug');
    }
  } catch (err) {
    console.error('Failed to initialize eruda:', err);
  }
}

function unmountEruda() {
  try {
    if (unsubscribeLogs) {
      unsubscribeLogs();
      unsubscribeLogs = null;
    }
    if (erudaInitialized && eruda && typeof eruda.destroy === 'function') {
      eruda.destroy();
    }
  } catch (_) {}
  erudaInitialized = false;
}

export default function ErudaDevTools() {
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const urlParams = new URLSearchParams(window.location.search);
    const erudaParam = urlParams.get('eruda');

    if (erudaParam === 'true') {
      sessionStorage.setItem('eruda_active', 'true');
    } else if (erudaParam === 'false') {
      sessionStorage.removeItem('eruda_active');
    }

    if (sessionStorage.getItem('eruda_active') === 'true') {
      mountEruda(false);
    }

    const handleToggle = () => {
      const currentlyActive = sessionStorage.getItem('eruda_active') === 'true';
      if (currentlyActive) {
        sessionStorage.removeItem('eruda_active');
        unmountEruda();
      } else {
        sessionStorage.setItem('eruda_active', 'true');
        mountEruda(true);
      }
    };

    window.addEventListener('toggleEruda', handleToggle);

    return () => {
      window.removeEventListener('toggleEruda', handleToggle);
      unmountEruda();
    };
  }, []);

  return null;
}
