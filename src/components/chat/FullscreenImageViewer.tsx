import React, { useState, useRef, useEffect, useCallback } from 'react';
import { motion } from 'motion/react';
import { X, Download } from 'lucide-react';

interface FullscreenImageViewerProps {
  src: string;
  onClose: () => void;
  onSave: () => void;
}

interface ViewState {
  scale: number;
  x: number;
  y: number;
}

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.6;
const SMOOTH_EASE = 'transform 0.26s cubic-bezier(0.22, 1, 0.36, 1)';

export function FullscreenImageViewer({ src, onClose, onSave }: FullscreenImageViewerProps) {
  const [showControls, setShowControls] = useState(true);
  const [view, setView] = useState<ViewState>({ scale: 1, x: 0, y: 0 });
  const [animateTransform, setAnimateTransform] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [isDismissDragging, setIsDismissDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const viewRef = useRef<ViewState>({ scale: 1, x: 0, y: 0 });

  // Active gesture state
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const panStartRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    time: number;
    mode: 'undecided' | 'pan' | 'dismiss';
  } | null>(null);
  const pinchStartRef = useRef<{
    distance: number;
    midX: number;
    midY: number;
    scale: number;
    x: number;
    y: number;
  } | null>(null);

  const lastTapTimeRef = useRef(0);
  const lastTapPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasPinchingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    };
  }, []);

  // Clamp pan offset precisely to the rendered image edges so every corner is reachable without losing the image
  const clampView = useCallback((next: ViewState): ViewState => {
    const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, next.scale));
    if (scale <= 1.01) {
      return { scale: 1, x: 0, y: 0 };
    }

    const stage = stageRef.current;
    const img = imgRef.current;
    const stageW = stage?.clientWidth || window.innerWidth;
    const stageH = stage?.clientHeight || window.innerHeight;

    let baseW = stageW;
    let baseH = stageH;
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const natRatio = img.naturalWidth / img.naturalHeight;
      const stageRatio = stageW / stageH;
      if (natRatio > stageRatio) {
        baseW = stageW;
        baseH = stageW / natRatio;
      } else {
        baseH = stageH;
        baseW = stageH * natRatio;
      }
    }

    const maxPanX = Math.max(0, (baseW * scale - stageW) / 2);
    const maxPanY = Math.max(0, (baseH * scale - stageH) / 2);

    return {
      scale,
      x: Math.max(-maxPanX, Math.min(maxPanX, next.x)),
      y: Math.max(-maxPanY, Math.min(maxPanY, next.y)),
    };
  }, []);

  const applyView = useCallback(
    (next: ViewState, smooth = false) => {
      const clamped = clampView(next);
      viewRef.current = clamped;
      setAnimateTransform(smooth);
      setView(clamped);
    },
    [clampView]
  );

  const toggleDoubleTapZoom = useCallback(
    (clientX: number, clientY: number) => {
      const current = viewRef.current;
      if (current.scale > 1.08) {
        applyView({ scale: 1, x: 0, y: 0 }, true);
        return;
      }
      const stage = stageRef.current;
      const rect = stage?.getBoundingClientRect() || {
        left: 0,
        top: 0,
        width: window.innerWidth,
        height: window.innerHeight,
      };
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const relX = clientX - centerX;
      const relY = clientY - centerY;
      const targetScale = DOUBLE_TAP_SCALE;
      const nextX = -relX * (targetScale - 1);
      const nextY = -relY * (targetScale - 1);
      applyView({ scale: targetScale, x: nextX, y: nextY }, true);
    },
    [applyView]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}

    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size >= 2) {
      wasPinchingRef.current = true;
      panStartRef.current = null;
      setDragY(0);
      setIsDismissDragging(false);
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }

      const pts = Array.from(pointersRef.current.values()) as Array<{ x: number; y: number }>;
      const p0 = pts[0];
      const p1 = pts[1];
      pinchStartRef.current = {
        distance: Math.max(10, Math.hypot(p1.x - p0.x, p1.y - p0.y)),
        midX: (p0.x + p1.x) / 2,
        midY: (p0.y + p1.y) / 2,
        scale: viewRef.current.scale,
        x: viewRef.current.x,
        y: viewRef.current.y,
      };
      return;
    }

    wasPinchingRef.current = false;
    panStartRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
      time: Date.now(),
      mode: viewRef.current.scale > 1.03 ? 'pan' : 'undecided',
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two-finger pinch zoom + simultaneous pan
    if (pointersRef.current.size >= 2 && pinchStartRef.current) {
      e.preventDefault();
      const stage = stageRef.current;
      const rect = stage?.getBoundingClientRect() || {
        left: 0,
        top: 0,
        width: window.innerWidth,
        height: window.innerHeight,
      };
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;

      const pts = Array.from(pointersRef.current.values()) as Array<{ x: number; y: number }>;
      const p0 = pts[0];
      const p1 = pts[1];
      const dist = Math.max(10, Math.hypot(p1.x - p0.x, p1.y - p0.y));
      const midX = (p0.x + p1.x) / 2;
      const midY = (p0.y + p1.y) / 2;

      const start = pinchStartRef.current;
      const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, start.scale * (dist / start.distance)));
      const factor = nextScale / start.scale;

      const anchorX = start.midX - centerX - start.x;
      const anchorY = start.midY - centerY - start.y;
      const nextX = midX - centerX - anchorX * factor;
      const nextY = midY - centerY - anchorY * factor;

      applyView({ scale: nextScale, x: nextX, y: nextY }, false);
      return;
    }

    const pan = panStartRef.current;
    if (!pan) return;

    const dx = e.clientX - pan.startX;
    const dy = e.clientY - pan.startY;

    if (pan.mode === 'pan') {
      // Smooth 1:1 panning across the entire zoomed image/sketch
      e.preventDefault();
      if (Math.hypot(dx, dy) > 4 && singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
        singleTapTimerRef.current = null;
      }
      applyView(
        {
          scale: viewRef.current.scale,
          x: pan.originX + dx,
          y: pan.originY + dy,
        },
        false
      );
      return;
    }

    // At 1x scale: decide vertical swipe-to-dismiss
    if (pan.mode === 'undecided') {
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      if (absY > 8 && absY > absX * 1.15) {
        pan.mode = 'dismiss';
        setIsDismissDragging(true);
        if (singleTapTimerRef.current) {
          clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
      }
    }

    if (pan.mode === 'dismiss') {
      e.preventDefault();
      setDragY(dy >= 0 ? dy : dy * 0.22);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}

    // If lifting one finger after a pinch, seamlessly transition remaining finger to panning if zoomed
    if (pointersRef.current.size === 1 && pinchStartRef.current) {
      pinchStartRef.current = null;
      if (viewRef.current.scale < 1.06) {
        applyView({ scale: 1, x: 0, y: 0 }, true);
        panStartRef.current = null;
      } else {
        const remaining = Array.from(pointersRef.current.values())[0] as { x: number; y: number };
        panStartRef.current = {
          startX: remaining.x,
          startY: remaining.y,
          originX: viewRef.current.x,
          originY: viewRef.current.y,
          time: Date.now(),
          mode: 'pan',
        };
      }
      return;
    }

    if (pointersRef.current.size === 0 && pinchStartRef.current) {
      pinchStartRef.current = null;
      if (viewRef.current.scale < 1.06) {
        applyView({ scale: 1, x: 0, y: 0 }, true);
      }
    }

    const pan = panStartRef.current;
    panStartRef.current = null;
    if (!pan || wasPinchingRef.current) return;

    const dx = e.clientX - pan.startX;
    const dy = e.clientY - pan.startY;
    const elapsed = Math.max(Date.now() - pan.time, 1);

    if (pan.mode === 'dismiss') {
      const effectiveDrag = Math.max(0, dy);
      const velocityY = effectiveDrag / elapsed;
      setIsDismissDragging(false);
      if (effectiveDrag > 95 || (effectiveDrag > 36 && velocityY > 0.42)) {
        onClose();
        return;
      }
      setDragY(0);
      return;
    }

    // Tap / double-tap detection
    if (Math.hypot(dx, dy) < 10) {
      const now = Date.now();
      const timeSinceLast = now - lastTapTimeRef.current;
      const distFromLast = Math.hypot(
        e.clientX - lastTapPosRef.current.x,
        e.clientY - lastTapPosRef.current.y
      );

      if (timeSinceLast < 290 && distFromLast < 45) {
        if (singleTapTimerRef.current) {
          clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastTapTimeRef.current = 0;
        toggleDoubleTapZoom(e.clientX, e.clientY);
        return;
      }

      lastTapTimeRef.current = now;
      lastTapPosRef.current = { x: e.clientX, y: e.clientY };

      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = setTimeout(() => {
        setShowControls((prev) => !prev);
        singleTapTimerRef.current = null;
      }, 240);
    }
  };

  // Smooth desktop wheel zoom anchored at cursor
  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const stage = stageRef.current;
    const rect = stage?.getBoundingClientRect() || {
      left: 0,
      top: 0,
      width: window.innerWidth,
      height: window.innerHeight,
    };
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;

    const current = viewRef.current;
    const zoomFactor = e.deltaY < 0 ? 1.15 : 0.87;
    const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, current.scale * zoomFactor));
    const ratio = nextScale / current.scale;

    const anchorX = e.clientX - centerX - current.x;
    const anchorY = e.clientY - centerY - current.y;
    const nextX = e.clientX - centerX - anchorX * ratio;
    const nextY = e.clientY - centerY - anchorY * ratio;

    applyView({ scale: nextScale, x: nextX, y: nextY }, false);
  };

  const positiveDrag = Math.max(0, dragY);
  const backdropAlpha = Math.max(0.15, 1 - positiveDrag / 400);
  const dismissScale = 1 - Math.min(0.16, positiveDrag / 1400);
  const controlsOpacity = showControls && !isDismissDragging ? 1 : 0;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      style={{ backgroundColor: `rgba(0, 0, 0, ${backdropAlpha})` }}
      className="fixed inset-0 z-[600] select-none overflow-hidden touch-none"
    >
      {/* Top Action Buttons */}
      <div
        className="absolute top-0 left-0 right-0 z-[610] p-4 pt-safe flex items-center justify-between pointer-events-none transition-opacity duration-300"
        style={{ opacity: controlsOpacity }}
      >
        <button
          onClick={(e) => {
            e.stopPropagation();
            onSave();
          }}
          className="p-3 bg-black/55 hover:bg-black/75 border border-white/20 active:scale-90 transition-all text-white rounded-full backdrop-blur-md shadow-[0_4px_16px_rgba(0,0,0,0.35)] pointer-events-auto"
          title="Save or Share"
        >
          <Download size={22} />
        </button>

        <button
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className="p-3 bg-black/55 hover:bg-black/75 border border-white/20 active:scale-90 transition-all text-white rounded-full backdrop-blur-md shadow-[0_4px_16px_rgba(0,0,0,0.35)] pointer-events-auto"
          title="Close"
        >
          <X size={22} />
        </button>
      </div>

      {/* Unified GPU Zoom + Pan + Swipe-Down Dismiss Stage */}
      <div
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        className="w-full h-full flex items-center justify-center overflow-hidden touch-none"
        style={{ cursor: view.scale > 1.03 ? 'grab' : 'default' }}
      >
        <div
          className="w-full h-full flex items-center justify-center"
          style={{
            transform: `translate3d(0, ${dragY}px, 0) scale(${dismissScale})`,
            transition: isDismissDragging ? 'none' : 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          <img
            ref={imgRef}
            src={src}
            alt=""
            draggable={false}
            style={{
              transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
              transformOrigin: 'center center',
              transition: animateTransform ? SMOOTH_EASE : 'none',
              willChange: 'transform',
            }}
            className="max-w-full max-h-screen object-contain select-none pointer-events-none"
          />
        </div>
      </div>
    </motion.div>
  );
}
