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
 * Fullscreen viewer powered by PhotoSwipe v5 tuned to match iOS Photos:
 * - Double-tap zooms cleanly to ~2× fitted screen size (never 15-20× raw natural pixels)
 * - Smooth spring double-tap out without edge flicker (exact natural aspect ratio sync)
 * - pinchToClose disabled so zooming out never dismisses the viewer
 * - Inertial panning, rubber-banding, and vertical swipe-to-dismiss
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

    const syncExactDimensions = (w: number, h: number) => {
      if (!pswpInstance || w <= 0 || h <= 0) return;
      const slide = pswpInstance.currSlide;
      if (!slide) return;
      if (slide.data.width === w && slide.data.height === h) return;
      slide.data.width = w;
      slide.data.height = h;
      slide.width = w;
      slide.height = h;
      slide.updateContentSize();
      slide.calculateSize();
      slide.applyCurrentZoomPan();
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
        zoomAnimationDuration: 300,
        easing: 'cubic-bezier(0.25, 0.8, 0.25, 1)',
        initialZoomLevel: 'fit',
        // Relative to fitted screen size (NOT raw natural pixels!) so iPhone 4000px photos zoom ~2× like iOS Photos
        secondaryZoomLevel: (zl) => {
          const twoXFit = zl.fit * 2;
          return Math.min(twoXFit, Math.max(zl.fill * 1.15, zl.fit * 1.65));
        },
        maxZoomLevel: (zl) => Math.max(zl.fit * 4, zl.fill * 2.2),
        doubleTapAction: 'zoom',
        imageClickAction: 'toggle-controls',
        tapAction: 'toggle-controls',
        bgClickAction: 'toggle-controls',
        closeOnVerticalDrag: true,
        // Never close when pinching/zooming out!
        pinchToClose: false,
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
              el.className = 'pswp__button socium-pswp-btn active:scale-90 transition-transform';
              el.style.position = 'fixed';
              el.style.top = 'calc(1rem + env(safe-area-inset-top))';
              el.style.left = '1rem';
              el.style.margin = '0';
              el.style.width = '48px';
              el.style.height = '48px';
              el.style.padding = '0';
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
            el.className = 'pswp__button socium-pswp-btn active:scale-90 transition-transform';
            el.style.position = 'fixed';
            el.style.top = 'calc(1rem + env(safe-area-inset-top))';
            el.style.right = '1rem';
            el.style.margin = '0';
            el.style.width = '48px';
            el.style.height = '48px';
            el.style.padding = '0';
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
          const bg = pswp.element.querySelector('.pswp__bg') as HTMLElement | null;
          if (bg) bg.style.background = '#000000';
        }
      });

      pswp.on('destroy', () => {
        notifyClose();
      });

      pswp.init();
    };

    // Always read exact natural dimensions so zoom-out edges never mismatch or flicker
    const probe = new Image();
    let launched = false;

    const ensureLaunched = (w: number, h: number) => {
      if (cancelled) return;
      if (!launched) {
        launched = true;
        launch(w, h);
      } else {
        syncExactDimensions(w, h);
      }
    };

    probe.onload = () => {
      if (probe.naturalWidth > 0 && probe.naturalHeight > 0) {
        ensureLaunched(probe.naturalWidth, probe.naturalHeight);
      }
    };
    probe.onerror = () => {
      ensureLaunched(1200, 1200);
    };
    probe.src = src;

    if (probe.complete && probe.naturalWidth > 0 && probe.naturalHeight > 0) {
      ensureLaunched(probe.naturalWidth, probe.naturalHeight);
    }

    const fallbackTimer = window.setTimeout(() => {
      if (!launched) {
        ensureLaunched(probe.naturalWidth || 1200, probe.naturalHeight || 1200);
      }
    }, 350);

    return () => {
      cancelled = true;
      closedNotified = true;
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
