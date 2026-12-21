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

  let currentSnapshot: any = null;
  let currentLogs: NotifDebugEntry[] = [];
  let containerEl: HTMLElement | null = null;
  let statusText = '';

  const buildReportText = () =>
    JSON.stringify(
      {
        snapshot: currentSnapshot,
        logs: currentLogs,
      },
      null,
      2
    );

  const render = () => {
    if (!containerEl) return;
    const snapJson = currentSnapshot ? escapeHtml(JSON.stringify(currentSnapshot, null, 2)) : 'Tap Refresh...';
    const logsHtml =
      currentLogs.length === 0
        ? '<div style="opacity:0.6;padding:8px 0;">No logs yet. Trigger a push, tap a notification, or open a chat.</div>'
        : currentLogs
            .slice()
            .reverse()
            .map((entry) => {
              const color = entry.src === 'sw' ? '#60a5fa' : '#34d399';
              const body = entry.data !== undefined ? escapeHtml(JSON.stringify(entry.data, null, 2)) : '';
              return `<div style="border-bottom:1px solid #2a2a2a;padding:6px 0;">
                <div style="font-size:11px;">
                  <span style="color:#888;">${escapeHtml(entry.ts.slice(11, 23))}</span>
                  <span style="color:${color};font-weight:700;margin-left:6px;">[${entry.src.toUpperCase()}]</span>
                  <span style="color:#fff;margin-left:6px;font-weight:600;">${escapeHtml(entry.ev)}</span>
                </div>
                ${body ? `<pre style="margin:4px 0 0;white-space:pre-wrap;word-break:break-word;font-size:10px;color:#d1d5db;">${body}</pre>` : ''}
              </div>`;
            })
            .join('');

    containerEl.innerHTML = `
      <div style="padding:10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#f3f4f6;background:#111;min-height:100%;font-size:12px;">
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;">
          <button data-nd="refresh" style="padding:6px 10px;background:#2563eb;color:#fff;border:none;border-radius:6px;font-size:11px;">Refresh</button>
          <button data-nd="copy" style="padding:6px 10px;background:#059669;color:#fff;border:none;border-radius:6px;font-size:11px;">Copy Report</button>
          <button data-nd="update-sw" style="padding:6px 10px;background:#7c3aed;color:#fff;border:none;border-radius:6px;font-size:11px;">Force SW Update</button>
          <button data-nd="close-top" style="padding:6px 10px;background:#d97706;color:#fff;border:none;border-radius:6px;font-size:11px;">Close Top Group</button>
          <button data-nd="clear-logs" style="padding:6px 10px;background:#374151;color:#fff;border:none;border-radius:6px;font-size:11px;">Clear Logs</button>
        </div>
        ${statusText ? `<div style="margin-bottom:8px;color:#fbbf24;font-size:11px;">${escapeHtml(statusText)}</div>` : ''}
        <div style="font-weight:700;margin-bottom:4px;color:#93c5fd;">Live Snapshot</div>
        <pre style="margin:0 0 12px;padding:8px;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:6px;white-space:pre-wrap;word-break:break-word;font-size:10px;max-height:220px;overflow:auto;">${snapJson}</pre>
        <div style="font-weight:700;margin-bottom:4px;color:#6ee7b7;">Persisted Logs (${currentLogs.length}, newest first)</div>
        <div style="padding:0 8px;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:6px;">${logsHtml}</div>
      </div>
    `;
  };

  const refresh = async () => {
    currentSnapshot = await collectNotifDebugSnapshot();
    currentLogs = await readNotifDebugLogs();
    render();
  };

  const copyReport = async () => {
    const text = buildReportText();
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        statusText = `Copied ${text.length} chars to clipboard!`;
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
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) {
        statusText = 'No SW registration found.';
        render();
        return;
      }
      await reg.update();
      statusText = 'SW update requested — force-close & reopen PWA if waiting/installing.';
    } catch (err: any) {
      statusText = `SW update error: ${err?.message || String(err)}`;
    }
    await refresh();
  };

  const closeTopGroup = async () => {
    const first = currentSnapshot?.activeNotifications?.[0];
    if (!first) {
      statusText = 'No active notifications to close.';
      render();
      return;
    }
    const d = first.data || {};
    let scope: NotificationCleanupScope | null = null;
    if (d.callId) scope = { kind: 'call', callId: d.callId };
    else if (d.groupChatId) scope = { kind: 'group', groupChatId: d.groupChatId };
    else if (d.postId) scope = { kind: 'post', postId: d.postId };
    else if (d.activityId || d.type === 'activity') scope = { kind: 'feed' };
    else if (d.requesterId) scope = { kind: 'request', requesterId: d.requesterId };
    else if (d.senderId || d.chatId) scope = { kind: 'dm', peerId: d.senderId || d.chatId };

    if (!scope) {
      statusText = `Could not infer scope from top notification (${first.tag || 'no tag'}).`;
      render();
      return;
    }
    statusText = `Clearing ${scope.kind}...`;
    render();
    await clearNotificationsByScope(scope);
    setTimeout(() => {
      statusText = `Cleared ${scope!.kind} — check logs & Notification Center.`;
      refresh();
    }, 300);
  };

  eruda.add({
    name: 'notif-debug',
    init($el: any) {
      containerEl = $el[0] || $el;
      if (containerEl) {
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
        currentLogs = [...currentLogs, entry].slice(-120);
        render();
      });
      refresh();
    },
    show() {
      if (containerEl) containerEl.style.display = 'block';
      refresh();
      return this as any;
    },
    hide() {
      if (containerEl) containerEl.style.display = 'none';
      return this as any;
    },
    destroy() {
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
