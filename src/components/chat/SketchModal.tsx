import React, { useState, useRef, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Undo2, Redo2, Trash2, SendHorizonal, X } from 'lucide-react';
import { cn } from '@/src/lib/utils';
import {
  SketchRatio,
  SketchStroke,
  SketchPoint,
  SketchData,
  SKETCH_RATIOS,
  SKETCH_BG_SWATCHES,
  SKETCH_PEN_SWATCHES,
  SKETCH_STROKE_SIZES,
  SKETCH_DEFAULT_BG,
  SKETCH_DEFAULT_PEN,
  SKETCH_DEFAULT_RATIO,
  SKETCH_DEFAULT_SIZE,
  getRatioDimensions,
  drawStrokeToCanvas,
  encodeSketch,
  renderSketchToBlob,
  isLightHex,
} from '@/src/lib/sketch';

interface SketchModalProps {
  onClose: () => void;
  onSendVector: (data: SketchData) => Promise<void> | void;
  onSendFallbackImage: (blob: Blob) => Promise<void> | void;
}

type ActivePopover = 'none' | 'bg' | 'pen' | 'ratio';

interface HistoryState {
  past: SketchStroke[][];
  present: SketchStroke[];
  future: SketchStroke[][];
}

interface ViewTransform {
  scale: number;
  x: number;
  y: number;
}

const MAX_HISTORY = 60;
const MIN_ZOOM = 1;
const MAX_ZOOM = 4.5;
const MODAL_EASE = [0.22, 1, 0.36, 1] as const;

export function SketchModal({ onClose, onSendVector, onSendFallbackImage }: SketchModalProps) {
  const [ratio, setRatio] = useState<SketchRatio>(SKETCH_DEFAULT_RATIO);
  const [bgColor, setBgColor] = useState<string>(SKETCH_DEFAULT_BG);
  const [penColor, setPenColor] = useState<string>(SKETCH_DEFAULT_PEN);
  const [strokeSize, setStrokeSize] = useState<number>(SKETCH_DEFAULT_SIZE);
  const [history, setHistory] = useState<HistoryState>({
    past: [],
    present: [],
    future: [],
  });
  const [activePopover, setActivePopover] = useState<ActivePopover>('none');
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const [sending, setSending] = useState(false);
  const [viewTransform, setViewTransform] = useState<ViewTransform>({ scale: 1, x: 0, y: 0 });
  const [animateView, setAnimateView] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasFrameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasDimsRef = useRef<{ cssW: number; cssH: number; dpr: number }>({ cssW: 320, cssH: 320, dpr: 1 });
  const baseRectRef = useRef<{ left: number; top: number; width: number; height: number }>({
    left: 0,
    top: 0,
    width: 320,
    height: 320,
  });

  const strokesRef = useRef<SketchStroke[]>([]);
  const bgColorRef = useRef<string>(SKETCH_DEFAULT_BG);
  const closeTimerRef = useRef<number | null>(null);

  const viewTransformRef = useRef<ViewTransform>({ scale: 1, x: 0, y: 0 });
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStartRef = useRef<{
    distance: number;
    midX: number;
    midY: number;
    scale: number;
    x: number;
    y: number;
    zoomUnlocked: boolean;
    zoomAnchorDist: number;
    zoomAnchorScale: number;
    zoomAnchorMidX: number;
    zoomAnchorMidY: number;
    zoomAnchorX: number;
    zoomAnchorY: number;
  } | null>(null);
  const activeStrokeRef = useRef<SketchStroke | null>(null);
  const activeStrokeStartedAtRef = useRef(0);
  const activeDrawPointerIdRef = useRef<number | null>(null);

  const strokes = history.present;
  strokesRef.current = strokes;
  bgColorRef.current = bgColor;
  const hasStrokes = strokes.length > 0;
  const canUndo = history.past.length > 0;
  const canRedo = history.future.length > 0;

  const triggerSmoothClose = useCallback(() => {
    if (isClosing) return;
    setIsClosing(true);
    setActivePopover('none');
    setShowCancelConfirm(false);
    closeTimerRef.current = window.setTimeout(() => {
      onClose();
    }, 240);
  }, [isClosing, onClose]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  const updateViewTransform = useCallback((next: ViewTransform, smooth = false) => {
    const clampedScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next.scale));
    const { cssW, cssH } = canvasDimsRef.current;
    const maxPanX = ((clampedScale - 1) * cssW) / 2 + 48;
    const maxPanY = ((clampedScale - 1) * cssH) / 2 + 48;
    const resolved: ViewTransform =
      clampedScale <= 1.01
        ? { scale: 1, x: 0, y: 0 }
        : {
            scale: clampedScale,
            x: Math.max(-maxPanX, Math.min(maxPanX, next.x)),
            y: Math.max(-maxPanY, Math.min(maxPanY, next.y)),
          };
    viewTransformRef.current = resolved;
    setAnimateView(smooth);
    setViewTransform(resolved);
  }, []);

  const resetZoom = useCallback(() => {
    updateViewTransform({ scale: 1, x: 0, y: 0 }, true);
  }, [updateViewTransform]);

  const redrawAll = useCallback((strokeList: SketchStroke[], bg: string, liveStroke?: SketchStroke | null) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { cssW, cssH, dpr } = canvasDimsRef.current;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cssW, cssH);

    for (const st of strokeList) {
      drawStrokeToCanvas(ctx, st.p, st.c, st.w, cssW, cssH);
    }
    if (liveStroke && liveStroke.p.length > 0) {
      drawStrokeToCanvas(ctx, liveStroke.p, liveStroke.c, liveStroke.w, cssW, cssH);
    }
    ctx.restore();
  }, []);

  const refreshBaseRect = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const sRect = stage.getBoundingClientRect();
    const { cssW, cssH } = canvasDimsRef.current;
    baseRectRef.current = {
      left: sRect.left + (sRect.width - cssW) / 2,
      top: sRect.top + (sRect.height - cssH) / 2,
      width: cssW,
      height: cssH,
    };
  }, []);

  // Measure using layout clientWidth/clientHeight (unaffected by CSS scale animations!)
  // and depend ONLY on [ratio] so ResizeObserver never resets or jumps when drawing strokes.
  const measureAndResize = useCallback(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;

    const stageW = stage.clientWidth;
    const stageH = stage.clientHeight;
    if (stageW < 10 || stageH < 10) return;

    const maxW = Math.max(180, stageW - 28);
    const maxH = Math.max(180, stageH - 20);
    const { vw, vh } = getRatioDimensions(ratio);
    const aspect = vw / vh;

    let cssW = maxW;
    let cssH = cssW / aspect;
    if (cssH > maxH) {
      cssH = maxH;
      cssW = cssH * aspect;
    }

    cssW = Math.floor(cssW);
    cssH = Math.floor(cssH);
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    canvasDimsRef.current = { cssW, cssH, dpr };
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.width = Math.max(1, Math.round(cssW * dpr));
    canvas.height = Math.max(1, Math.round(cssH * dpr));

    refreshBaseRect();
    redrawAll(strokesRef.current, bgColorRef.current, activeStrokeRef.current);
  }, [ratio, redrawAll, refreshBaseRect]);

  useEffect(() => {
    measureAndResize();
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measureAndResize);
      return () => window.removeEventListener('resize', measureAndResize);
    }
    const observer = new ResizeObserver(() => measureAndResize());
    observer.observe(stage);
    return () => observer.disconnect();
  }, [measureAndResize]);

  useEffect(() => {
    redrawAll(strokes, bgColor, activeStrokeRef.current);
  }, [strokes, bgColor, redrawAll]);

  // Reset canvas zoom when ratio changes
  useEffect(() => {
    resetZoom();
  }, [ratio, resetZoom]);

  const getNormalizedPoint = (clientX: number, clientY: number): SketchPoint => {
    refreshBaseRect();
    const base = baseRectRef.current;
    const { scale, x: tx, y: ty } = viewTransformRef.current;
    const centerX = base.left + base.width / 2;
    const centerY = base.top + base.height / 2;

    // Invert CSS transform: translate(tx, ty) scale(scale) around canvas center
    const localX = (clientX - centerX - tx) / scale + base.width / 2;
    const localY = (clientY - centerY - ty) / scale + base.height / 2;

    return {
      x: Math.max(0, Math.min(1000, (localX / Math.max(1, base.width)) * 1000)),
      y: Math.max(0, Math.min(1000, (localY / Math.max(1, base.height)) * 1000)),
    };
  };

  const commitStroke = useCallback((stroke: SketchStroke) => {
    setHistory((prev) => ({
      past: [...prev.past.slice(-(MAX_HISTORY - 1)), prev.present],
      present: [...prev.present, stroke],
      future: [],
    }));
  }, []);

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (sending || showCancelConfirm) return;
    if ((e.target as HTMLElement).closest('button')) return;

    if (activePopover !== 'none') setActivePopover('none');
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2) {
      // Transition cleanly into two-finger pinch-zoom + pan
      const live = activeStrokeRef.current;
      if (live) {
        const elapsed = Date.now() - activeStrokeStartedAtRef.current;
        const first = live.p[0];
        const last = live.p[live.p.length - 1];
        const dist = first && last ? Math.hypot(last.x - first.x, last.y - first.y) : 0;
        // Cancel accidental dot/tiny smudge when placing the 2nd finger
        if (elapsed < 160 || dist < 18) {
          activeStrokeRef.current = null;
          redrawAll(strokes, bgColor, null);
        } else {
          commitStroke(live);
          activeStrokeRef.current = null;
        }
        activeDrawPointerIdRef.current = null;
      }

      const pts = Array.from(activePointersRef.current.values()) as Array<{ x: number; y: number }>;
      const p0 = pts[0];
      const p1 = pts[1];
      const initialDist = Math.max(10, Math.hypot(p1.x - p0.x, p1.y - p0.y));
      const initialMidX = (p0.x + p1.x) / 2;
      const initialMidY = (p0.y + p1.y) / 2;
      pinchStartRef.current = {
        distance: initialDist,
        midX: initialMidX,
        midY: initialMidY,
        scale: viewTransformRef.current.scale,
        x: viewTransformRef.current.x,
        y: viewTransformRef.current.y,
        zoomUnlocked: false,
        zoomAnchorDist: initialDist,
        zoomAnchorScale: viewTransformRef.current.scale,
        zoomAnchorMidX: initialMidX,
        zoomAnchorMidY: initialMidY,
        zoomAnchorX: viewTransformRef.current.x,
        zoomAnchorY: viewTransformRef.current.y,
      };
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {}
      return;
    }

    if (activePointersRef.current.size === 1) {
      // Only start drawing when touching inside the canvas frame
      const canvasEl = canvasRef.current;
      if (!canvasEl) return;
      const cRect = canvasEl.getBoundingClientRect();
      const insideCanvas =
        e.clientX >= cRect.left &&
        e.clientX <= cRect.right &&
        e.clientY >= cRect.top &&
        e.clientY <= cRect.bottom;
      if (!insideCanvas) return;

      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {}
      activeDrawPointerIdRef.current = e.pointerId;
      activeStrokeStartedAtRef.current = Date.now();

      const pt = getNormalizedPoint(e.clientX, e.clientY);
      const stroke: SketchStroke = {
        c: penColor,
        w: strokeSize,
        p: [pt],
      };
      activeStrokeRef.current = stroke;
      redrawAll(strokes, bgColor, stroke);
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two-finger pinch-zoom + pan
    if (activePointersRef.current.size >= 2 && pinchStartRef.current) {
      e.preventDefault();
      refreshBaseRect();
      const base = baseRectRef.current;
      const centerX = base.left + base.width / 2;
      const centerY = base.top + base.height / 2;

      const pts = Array.from(activePointersRef.current.values()) as Array<{ x: number; y: number }>;
      const p0 = pts[0];
      const p1 = pts[1];
      const dist = Math.max(10, Math.hypot(p1.x - p0.x, p1.y - p0.y));
      const midX = (p0.x + p1.x) / 2;
      const midY = (p0.y + p1.y) / 2;

      const start = pinchStartRef.current;
      const distDelta = Math.abs(dist - start.distance);
      const distRatioDelta = Math.abs(dist / start.distance - 1);
      const midDeltaX = midX - start.midX;
      const midDeltaY = midY - start.midY;

      // Require deliberate pinch separation (>= 18px AND >= 10% ratio change) before unlocking zoom,
      // so two-finger panning while zoomed NEVER accidentally zooms in/out.
      if (!start.zoomUnlocked) {
        if (distDelta >= 18 && distRatioDelta >= 0.1) {
          start.zoomUnlocked = true;
          start.zoomAnchorDist = dist;
          start.zoomAnchorScale = viewTransformRef.current.scale;
          start.zoomAnchorMidX = midX;
          start.zoomAnchorMidY = midY;
          start.zoomAnchorX = viewTransformRef.current.x;
          start.zoomAnchorY = viewTransformRef.current.y;
        } else {
          // Pure silky 1:1 two-finger pan with zero zoom jitter
          updateViewTransform(
            {
              scale: start.scale,
              x: start.x + midDeltaX,
              y: start.y + midDeltaY,
            },
            false
          );
          return;
        }
      }

      const nextScale = Math.max(
        MIN_ZOOM,
        Math.min(MAX_ZOOM, start.zoomAnchorScale * (dist / start.zoomAnchorDist))
      );
      const ratioScale = nextScale / start.zoomAnchorScale;

      // Anchor zoom smoothly around the midpoint between fingers from the unlock moment (zero jump!)
      const startRelX = start.zoomAnchorMidX - centerX - start.zoomAnchorX;
      const startRelY = start.zoomAnchorMidY - centerY - start.zoomAnchorY;
      const nextX = midX - centerX - startRelX * ratioScale;
      const nextY = midY - centerY - startRelY * ratioScale;

      updateViewTransform({ scale: nextScale, x: nextX, y: nextY }, false);
      return;
    }

    // Single-finger drawing
    if (activeDrawPointerIdRef.current === e.pointerId && activeStrokeRef.current) {
      e.preventDefault();
      const stroke = activeStrokeRef.current;
      const pt = getNormalizedPoint(e.clientX, e.clientY);
      const prev = stroke.p[stroke.p.length - 1];
      // Adjust jitter threshold for zoom level so detail strokes remain silky crisp
      const minStep = 1.4 / Math.max(1, viewTransformRef.current.scale * 0.7);
      if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < minStep) return;

      stroke.p.push(pt);
      redrawAll(strokes, bgColor, stroke);
    }
  };

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}

    if (activePointersRef.current.size < 2 && pinchStartRef.current) {
      pinchStartRef.current = null;
      if (viewTransformRef.current.scale < 1.06) {
        resetZoom();
      }
    }

    if (activeDrawPointerIdRef.current === e.pointerId) {
      const stroke = activeStrokeRef.current;
      activeStrokeRef.current = null;
      activeDrawPointerIdRef.current = null;
      if (stroke && stroke.p.length > 0) {
        commitStroke(stroke);
      }
    }
  };

  const handleUndo = () => {
    if (!canUndo) return;
    setActivePopover('none');
    activeStrokeRef.current = null;
    setHistory((prev) => {
      if (prev.past.length === 0) return prev;
      const previous = prev.past[prev.past.length - 1];
      return {
        past: prev.past.slice(0, -1),
        present: previous,
        future: [prev.present, ...prev.future.slice(0, MAX_HISTORY - 1)],
      };
    });
  };

  const handleRedo = () => {
    if (!canRedo) return;
    setActivePopover('none');
    activeStrokeRef.current = null;
    setHistory((prev) => {
      if (prev.future.length === 0) return prev;
      const next = prev.future[0];
      return {
        past: [...prev.past.slice(-(MAX_HISTORY - 1)), prev.present],
        present: next,
        future: prev.future.slice(1),
      };
    });
  };

  const handleClear = () => {
    if (!hasStrokes) return;
    setActivePopover('none');
    activeStrokeRef.current = null;
    // Push current strokes onto undo stack so Clear is fully undoable!
    setHistory((prev) => ({
      past: [...prev.past.slice(-(MAX_HISTORY - 1)), prev.present],
      present: [],
      future: [],
    }));
  };

  const handleCancelClick = () => {
    if (sending || isClosing) return;
    setActivePopover('none');
    if (hasStrokes || canUndo) {
      setShowCancelConfirm(true);
    } else {
      triggerSmoothClose();
    }
  };

  const handleSend = async () => {
    if (sending || isClosing || strokes.length === 0) return;
    setSending(true);
    setActivePopover('none');

    try {
      const encoded = encodeSketch(strokes, ratio, bgColor);
      if (encoded.exceedsBudget) {
        const blob = await renderSketchToBlob(encoded.data, 'image/webp', 1080);
        if (blob) {
          await onSendFallbackImage(blob);
          triggerSmoothClose();
          return;
        }
      }
      await onSendVector(encoded.data);
      triggerSmoothClose();
    } catch {
      setSending(false);
    }
  };

  const togglePopover = (target: ActivePopover) => {
    setActivePopover((prev) => (prev === target ? 'none' : target));
  };

  const isBgLight = isLightHex(bgColor);
  const isPenLight = isLightHex(penColor);

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.96, y: 20 }}
      animate={
        isClosing
          ? { opacity: 0, scale: 0.96, y: 20 }
          : { opacity: 1, scale: 1, y: 0 }
      }
      transition={{ duration: 0.24, ease: MODAL_EASE }}
      className={cn(
        'fixed inset-0 z-[520] bg-black flex flex-col overflow-hidden select-none touch-none',
        isClosing && 'pointer-events-none'
      )}
    >
      {/* Top Bar */}
      <div className="shrink-0 px-4 pt-[max(12px,env(safe-area-inset-top))] pb-3 flex items-center justify-between gap-2 z-20">
        <button
          type="button"
          onClick={handleCancelClick}
          disabled={sending}
          aria-label="Close sketch"
          className="w-9 h-9 rounded-full bg-white/10 text-white/90 hover:bg-white/15 active:scale-90 transition-all flex items-center justify-center"
        >
          <X size={18} />
        </button>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleUndo}
            disabled={!canUndo || sending}
            aria-label="Undo"
            className="w-9 h-9 rounded-full bg-white/10 text-white hover:bg-white/15 active:scale-90 transition-[opacity,background-color,transform] duration-250 ease-out flex items-center justify-center disabled:opacity-30 disabled:pointer-events-none"
          >
            <Undo2 size={17} />
          </button>
          <button
            type="button"
            onClick={handleRedo}
            disabled={!canRedo || sending}
            aria-label="Redo"
            className="w-9 h-9 rounded-full bg-white/10 text-white hover:bg-white/15 active:scale-90 transition-[opacity,background-color,transform] duration-250 ease-out flex items-center justify-center disabled:opacity-30 disabled:pointer-events-none"
          >
            <Redo2 size={17} />
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={!hasStrokes || sending}
            aria-label="Clear sketch"
            className="w-9 h-9 rounded-full bg-white/10 text-white hover:bg-white/15 active:scale-90 transition-[opacity,background-color,transform] duration-250 ease-out flex items-center justify-center disabled:opacity-30 disabled:pointer-events-none"
          >
            <Trash2 size={16} />
          </button>
          <button
            type="button"
            onClick={handleSend}
            disabled={!hasStrokes || sending}
            className="h-9 pl-4 pr-3.5 rounded-full bg-white text-black font-bold text-xs tracking-wide uppercase flex items-center gap-1.5 active:scale-95 transition-[opacity,transform,box-shadow] duration-250 ease-out disabled:opacity-30 disabled:shadow-none disabled:pointer-events-none ml-1 shadow-[0_4px_20px_rgba(255,255,255,0.2)]"
          >
            <span>{sending ? 'Sending' : 'Send'}</span>
            <SendHorizonal size={15} />
          </button>
        </div>
      </div>

      {/* Live Zoomable Canvas Stage (height never shifts when bottom popovers open) */}
      <div
        ref={stageRef}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        className="flex-1 min-h-0 flex items-center justify-center relative overflow-hidden touch-none"
      >
        <div
          ref={canvasFrameRef}
          style={{
            transform: `translate3d(${viewTransform.x}px, ${viewTransform.y}px, 0) scale(${viewTransform.scale})`,
            transformOrigin: 'center center',
            transition: animateView ? 'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1)' : 'none',
            willChange: 'transform',
          }}
          className={cn(
            'rounded-[22px] overflow-hidden shadow-[0_12px_48px_rgba(0,0,0,0.65)]',
            !isBgLight && 'ring-1 ring-white/15'
          )}
        >
          <canvas
            ref={canvasRef}
            className="block touch-none cursor-crosshair pointer-events-none"
          />
        </div>
      </div>

      {/* Minimal Bottom Toolbar — popovers float ABOVE using absolute positioning so canvas NEVER shifts */}
      <div className="shrink-0 relative px-4 pt-2 pb-[max(18px,env(safe-area-inset-bottom))] z-20">
        <AnimatePresence mode="wait">
          {activePopover === 'bg' && (
            <motion.div
              key="popover-bg"
              initial={{ opacity: 0, y: 8, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.96 }}
              transition={{ duration: 0.16, ease: MODAL_EASE }}
              className="absolute left-4 right-4 bottom-full mb-2.5 mx-auto max-w-sm bg-[#161616] border border-white/12 rounded-2xl px-3 py-2.5 shadow-2xl"
            >
              <div className="text-[10px] uppercase tracking-widest text-white/45 font-semibold mb-2 text-center">
                Canvas Color
              </div>
              <div className="flex items-center justify-between gap-2">
                {SKETCH_BG_SWATCHES.map((hex) => {
                  const selected = bgColor.toUpperCase() === hex.toUpperCase();
                  return (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`Canvas color ${hex}`}
                      onClick={() => {
                        setBgColor(hex);
                        setActivePopover('none');
                      }}
                      className={cn(
                        'w-7 h-7 rounded-full transition-transform active:scale-90 shrink-0',
                        isLightHex(hex) ? 'border border-black/15' : 'border border-white/25',
                        selected && 'ring-2 ring-white ring-offset-2 ring-offset-[#161616] scale-110'
                      )}
                      style={{ backgroundColor: hex }}
                    />
                  );
                })}
              </div>
            </motion.div>
          )}

          {activePopover === 'pen' && (
            <motion.div
              key="popover-pen"
              initial={{ opacity: 0, y: 8, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.96 }}
              transition={{ duration: 0.16, ease: MODAL_EASE }}
              className="absolute left-4 right-4 bottom-full mb-2.5 mx-auto max-w-sm bg-[#161616] border border-white/12 rounded-2xl px-3 py-2.5 shadow-2xl"
            >
              <div className="text-[10px] uppercase tracking-widest text-white/45 font-semibold mb-2 text-center">
                Pen Color
              </div>
              <div className="flex items-center justify-between gap-2">
                {SKETCH_PEN_SWATCHES.map((hex) => {
                  const selected = penColor.toUpperCase() === hex.toUpperCase();
                  return (
                    <button
                      key={hex}
                      type="button"
                      aria-label={`Pen color ${hex}`}
                      onClick={() => {
                        setPenColor(hex);
                        setActivePopover('none');
                      }}
                      className={cn(
                        'w-7 h-7 rounded-full transition-transform active:scale-90 shrink-0',
                        isLightHex(hex) ? 'border border-black/15' : 'border border-white/25',
                        selected && 'ring-2 ring-white ring-offset-2 ring-offset-[#161616] scale-110'
                      )}
                      style={{ backgroundColor: hex }}
                    />
                  );
                })}
              </div>
            </motion.div>
          )}

          {activePopover === 'ratio' && (
            <motion.div
              key="popover-ratio"
              initial={{ opacity: 0, y: 8, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.96 }}
              transition={{ duration: 0.16, ease: MODAL_EASE }}
              className="absolute left-4 right-4 bottom-full mb-2.5 mx-auto max-w-xs bg-[#161616] border border-white/12 rounded-2xl p-1.5 shadow-2xl flex items-center gap-1"
            >
              {SKETCH_RATIOS.map((opt) => {
                const selected = ratio === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setRatio(opt.id);
                      setActivePopover('none');
                    }}
                    className={cn(
                      'flex-1 py-2 rounded-xl text-xs font-bold tracking-wide transition-colors',
                      selected
                        ? 'bg-white text-black'
                        : 'text-white/65 hover:text-white hover:bg-white/10'
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Fixed-height single-row control bar */}
        <div className="mx-auto max-w-sm h-13 bg-white/[0.08] border border-white/10 rounded-full px-3 flex items-center justify-between gap-2 backdrop-blur-xl">
          <button
            type="button"
            onClick={() => togglePopover('ratio')}
            className={cn(
              'h-9 px-3 rounded-full text-xs font-bold tracking-wide transition-colors flex items-center justify-center',
              activePopover === 'ratio'
                ? 'bg-white text-black'
                : 'bg-white/10 text-white hover:bg-white/15'
            )}
          >
            {ratio}
          </button>

          <div className="w-px h-5 bg-white/12" />

          <button
            type="button"
            onClick={() => togglePopover('bg')}
            className={cn(
              'h-9 px-2.5 rounded-full flex items-center gap-1.5 transition-colors text-[11px] font-semibold',
              activePopover === 'bg' ? 'bg-white/20 text-white' : 'text-white/75 hover:bg-white/10'
            )}
          >
            <span
              className={cn(
                'w-4 h-4 rounded-[5px] border shrink-0',
                isBgLight ? 'border-black/25' : 'border-white/40'
              )}
              style={{ backgroundColor: bgColor }}
            />
            <span>BG</span>
          </button>

          <button
            type="button"
            onClick={() => togglePopover('pen')}
            className={cn(
              'h-9 px-2.5 rounded-full flex items-center gap-1.5 transition-colors text-[11px] font-semibold',
              activePopover === 'pen' ? 'bg-white/20 text-white' : 'text-white/75 hover:bg-white/10'
            )}
          >
            <span
              className={cn(
                'w-4 h-4 rounded-full border shrink-0',
                isPenLight ? 'border-black/25' : 'border-white/40'
              )}
              style={{ backgroundColor: penColor }}
            />
            <span>Pen</span>
          </button>

          <div className="w-px h-5 bg-white/12" />

          <div className="flex items-center gap-1.5">
            {SKETCH_STROKE_SIZES.map((sz) => {
              const selected = strokeSize === sz.w;
              return (
                <button
                  key={sz.id}
                  type="button"
                  aria-label={`${sz.id} stroke`}
                  onClick={() => setStrokeSize(sz.w)}
                  className={cn(
                    'w-8 h-8 rounded-full flex items-center justify-center transition-colors',
                    selected ? 'bg-white/20' : 'hover:bg-white/10'
                  )}
                >
                  <span
                    className={cn(
                      'rounded-full block transition-colors',
                      selected ? 'bg-white' : 'bg-white/45'
                    )}
                    style={{ width: sz.dotPx, height: sz.dotPx }}
                  />
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Socium Confirmation Modal on Cancel (matches Delete Post modal language) */}
      <AnimatePresence>
        {showCancelConfirm && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setShowCancelConfirm(false)}
            className="fixed inset-0 z-[560] flex items-center justify-center p-6 bg-black/80 backdrop-blur-md"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0, y: 10 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.95, opacity: 0, y: 10 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-xs bg-[#1A1A1A] border border-white/10 rounded-[28px] overflow-hidden shadow-2xl p-8 text-center"
            >
              <h3 className="text-white text-base font-bold mb-2 tracking-tight">
                Discard this sketch?
              </h3>
              <p className="text-white/40 text-[13px] mb-8 leading-relaxed font-medium">
                This action can&apos;t be undone.
              </p>

              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => setShowCancelConfirm(false)}
                  className="flex-1 bg-white/5 text-white/70 font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:bg-white/10 text-sm"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    triggerSmoothClose();
                  }}
                  className="flex-1 bg-red-500 text-white font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:brightness-110 text-sm shadow-[0_4px_12px_rgba(239,68,68,0.25)]"
                >
                  Discard
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
