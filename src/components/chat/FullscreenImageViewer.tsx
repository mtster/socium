import React, { useEffect, useRef } from 'react';
import PhotoSwipe from 'photoswipe';
import 'photoswipe/style.css';

interface FullscreenImageViewerProps {
  src: string;
  onClose: () => void;
  onSave?: () => void;
}

const SAVE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>';
const CLOSE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

/**
 * Fullscreen viewer powered by PhotoSwipe v5 for native iOS Photos-grade physics:
 * smooth spring double-tap zoom anchored at tap point, inertial panning, rubber-banding,
 * pinch-zoom, pinch-to-close, vertical swipe-to-dismiss with live backdrop fade,
 * and wheel zoom on desktop.
 */
export function FullscreenImageViewer({ src, onClose, onSave }: FullscreenImageViewerProps) {
  const onCloseRef = useRef(onClose);
  const onSaveRef = useRef(onSave);
  onCloseRef.current = onClose;
  onSaveRef.current = onSave;

  useEffect(() => {
    let cancelled = false;
    let closedNotified = false;
    let pswpInstance: PhotoSwipe | null = null;

    const notifyClose = () => {
      if (closedNotified) return;
      closedNotified = true;
      onCloseRef.current();
    };

    const launch = (width: number, height: number) => {
      if (cancelled) return;

      const pswp = new PhotoSwipe({
        dataSource: [
          {
            src,
            width: Math.max(1, width),
            height: Math.max(1, height),
          },
        ],
        index: 0,
        bgOpacity: 1,
        showHideAnimationType: 'fade',
        showAnimationDuration: 220,
        hideAnimationDuration: 200,
        initialZoomLevel: 'fit',
        secondaryZoomLevel: 2.5,
        maxZoomLevel: 5,
        doubleTapAction: 'zoom',
        imageClickAction: 'toggle-controls',
        tapAction: 'toggle-controls',
        bgClickAction: 'toggle-controls',
        closeOnVerticalDrag: true,
        pinchToClose: true,
        wheelToZoom: true,
        loop: false,
        arrowPrev: false,
        arrowNext: false,
        zoom: false,
        counter: false,
        close: false,
        returnFocus: false,
        escKey: true,
        padding: { top: 0, bottom: 0, left: 0, right: 0 },
      });

      pswpInstance = pswp;

      pswp.on('uiRegister', () => {
        if (onSaveRef.current) {
          pswp.ui?.registerElement({
            name: 'socium-save',
            order: 1,
            isButton: true,
            tagName: 'button',
            appendTo: 'bar',
            title: 'Save or Share',
            ariaLabel: 'Save or Share',
            html: SAVE_ICON_SVG,
            onInit: (el) => {
              el.className =
                'pswp__button socium-pswp-btn p-0 w-12 h-12 rounded-full bg-black/55 hover:bg-black/75 border border-white/20 text-white backdrop-blur-md shadow-[0_4px_16px_rgba(0,0,0,0.35)] flex items-center justify-center active:scale-90 transition-transform';
              el.style.position = 'fixed';
              el.style.top = 'calc(1rem + env(safe-area-inset-top))';
              el.style.left = '1rem';
              el.style.margin = '0';
              el.style.width = '48px';
              el.style.height = '48px';
              el.style.borderRadius = '9999px';
              el.style.display = 'flex';
              el.style.alignItems = 'center';
              el.style.justifyContent = 'center';
              el.style.background = 'rgba(0, 0, 0, 0.55)';
              el.style.border = '1px solid rgba(255, 255, 255, 0.2)';
              el.style.backdropFilter = 'blur(12px)';
              el.style.setProperty('-webkit-backdrop-filter', 'blur(12px)');
              el.style.boxShadow = '0 4px 16px rgba(0, 0, 0, 0.35)';
              el.style.color = '#ffffff';
              el.style.opacity = '1';
              el.style.fontSize = '0';
              el.style.pointerEvents = 'auto';
            },
            onClick: (e) => {
              e.stopPropagation();
              onSaveRef.current?.();
            },
          });
        }

        pswp.ui?.registerElement({
          name: 'socium-close',
          order: 2,
          isButton: true,
          tagName: 'button',
          appendTo: 'bar',
          title: 'Close',
          ariaLabel: 'Close',
          html: CLOSE_ICON_SVG,
          onInit: (el) => {
            el.className =
              'pswp__button socium-pswp-btn p-0 w-12 h-12 rounded-full bg-black/55 hover:bg-black/75 border border-white/20 text-white backdrop-blur-md shadow-[0_4px_16px_rgba(0,0,0,0.35)] flex items-center justify-center active:scale-90 transition-transform';
            el.style.position = 'fixed';
            el.style.top = 'calc(1rem + env(safe-area-inset-top))';
            el.style.right = '1rem';
            el.style.margin = '0';
            el.style.width = '48px';
            el.style.height = '48px';
            el.style.borderRadius = '9999px';
            el.style.display = 'flex';
            el.style.alignItems = 'center';
            el.style.justifyContent = 'center';
            el.style.background = 'rgba(0, 0, 0, 0.55)';
            el.style.border = '1px solid rgba(255, 255, 255, 0.2)';
            el.style.backdropFilter = 'blur(12px)';
            el.style.setProperty('-webkit-backdrop-filter', 'blur(12px)');
            el.style.boxShadow = '0 4px 16px rgba(0, 0, 0, 0.35)';
            el.style.color = '#ffffff';
            el.style.opacity = '1';
            el.style.fontSize = '0';
            el.style.pointerEvents = 'auto';
          },
          onClick: (e) => {
            e.stopPropagation();
            pswp.close();
          },
        });
      });

      pswp.on('afterInit', () => {
        if (pswp.element) {
          pswp.element.style.zIndex = '650';
        }
      });

      pswp.on('destroy', () => {
        notifyClose();
      });

      pswp.init();
    };

    // Measure natural dimensions first so PhotoSwipe calculates exact zoom bounds & aspect ratio
    const probe = new Image();
    let settled = false;

    const settle = (w: number, h: number) => {
      if (settled || cancelled) return;
      settled = true;
      launch(w, h);
    };

    probe.onload = () => {
      settle(probe.naturalWidth || 1200, probe.naturalHeight || 1200);
    };
    probe.onerror = () => {
      settle(1200, 1200);
    };
    probe.src = src;

    if (probe.complete && probe.naturalWidth > 0) {
      settle(probe.naturalWidth, probe.naturalHeight);
    }

    // Fallback so slow remote images never block viewer launch
    const fallbackTimer = window.setTimeout(() => {
      settle(1200, 1200);
    }, 180);

    return () => {
      cancelled = true;
      closedNotified = true; // Avoid calling onClose redundantly during React unmount
      window.clearTimeout(fallbackTimer);
      probe.onload = null;
      probe.onerror = null;
      if (pswpInstance) {
        try {
          pswpInstance.destroy();
        } catch {}
        pswpInstance = null;
      }
    };
  }, [src]);

  return null;
}
