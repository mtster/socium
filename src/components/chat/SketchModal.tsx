import React, { useState, useRef, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Undo2, Trash2, SendHorizonal, X } from 'lucide-react';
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

export function SketchModal({ onClose, onSendVector, onSendFallbackImage }: SketchModalProps) {
  const [ratio, setRatio] = useState<SketchRatio>(SKETCH_DEFAULT_RATIO);
  const [bgColor, setBgColor] = useState<string>(SKETCH_DEFAULT_BG);
  const [penColor, setPenColor] = useState<string>(SKETCH_DEFAULT_PEN);
  const [strokeSize, setStrokeSize] = useState<number>(SKETCH_DEFAULT_SIZE);
  const [strokes, setStrokes] = useState<SketchStroke[]>([]);
  const [activePopover, setActivePopover] = useState<ActivePopover>('none');
  const [sending, setSending] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasDimsRef = useRef<{ cssW: number; cssH: number; dpr: number }>({ cssW: 320, cssH: 320, dpr: 1 });
  const activeStrokeRef = useRef<SketchStroke | null>(null);
  const activePointerIdRef = useRef<number | null>(null);

  const hasStrokes = strokes.length > 0;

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

  const measureAndResize = useCallback(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;

    const rect = stage.getBoundingClientRect();
    const maxW = Math.max(180, rect.width - 28);
    const maxH = Math.max(180, rect.height - 20);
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

    redrawAll(strokes, bgColor, activeStrokeRef.current);
  }, [ratio, strokes, bgColor, redrawAll]);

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

  const getNormalizedPoint = (e: React.PointerEvent<HTMLCanvasElement>): SketchPoint => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 1000;
    const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 1000;
    return {
      x: Math.max(0, Math.min(1000, x)),
      y: Math.max(0, Math.min(1000, y)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (sending) return;
    if (activePointerIdRef.current !== null) return;
    if (activePopover !== 'none') setActivePopover('none');

    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
    activePointerIdRef.current = e.pointerId;

    const pt = getNormalizedPoint(e);
    const stroke: SketchStroke = {
      c: penColor,
      w: strokeSize,
      p: [pt],
    };
    activeStrokeRef.current = stroke;
    redrawAll(strokes, bgColor, stroke);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    const stroke = activeStrokeRef.current;
    if (!stroke) return;
    e.preventDefault();

    const pt = getNormalizedPoint(e);
    const prev = stroke.p[stroke.p.length - 1];
    // Skip sub-pixel jitter
    if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 1.5) return;

    stroke.p.push(pt);
    redrawAll(strokes, bgColor, stroke);
  };

  const finishStroke = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    const stroke = activeStrokeRef.current;
    activeStrokeRef.current = null;
    activePointerIdRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    if (stroke && stroke.p.length > 0) {
      setStrokes((prev) => [...prev, stroke]);
    }
  };

  const handleUndo = () => {
    if (strokes.length === 0) return;
    setActivePopover('none');
    setStrokes((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    if (strokes.length === 0) return;
    setActivePopover('none');
    activeStrokeRef.current = null;
    setStrokes([]);
  };

  const handleSend = async () => {
    if (sending || strokes.length === 0) return;
    setSending(true);
    setActivePopover('none');

    try {
      const encoded = encodeSketch(strokes, ratio, bgColor);
      if (encoded.exceedsBudget) {
        // Automatic fallback for extreme scribbles: flatten to WebP image
        const blob = await renderSketchToBlob(encoded.data, 'image/webp', 1080);
        if (blob) {
          await onSendFallbackImage(blob);
          onClose();
          return;
        }
      }
      await onSendVector(encoded.data);
      onClose();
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
      initial={{ opacity: 0, y: 24 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 24 }}
      transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
      className="fixed inset-0 z-[520] bg-black flex flex-col overflow-hidden select-none touch-none"
    >
      {/* Top Bar */}
      <div className="shrink-0 px-4 pt-[max(12px,env(safe-area-inset-top))] pb-3 flex items-center justify-between gap-2 z-20">
        <button
          type="button"
          onClick={onClose}
          disabled={sending}
          aria-label="Cancel sketch"
          className="h-9 px-3 rounded-full bg-white/10 text-white/90 hover:bg-white/15 active:scale-95 transition-all flex items-center gap-1.5 text-xs font-semibold"
        >
          <X size={16} />
          <span>Cancel</span>
        </button>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={handleUndo}
            disabled={!hasStrokes || sending}
            aria-label="Undo last stroke"
            className="w-9 h-9 rounded-full bg-white/10 text-white hover:bg-white/15 active:scale-90 transition-all flex items-center justify-center disabled:opacity-30 disabled:pointer-events-none"
          >
            <Undo2 size={17} />
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={!hasStrokes || sending}
            aria-label="Clear sketch"
            className="w-9 h-9 rounded-full bg-white/10 text-white hover:bg-white/15 active:scale-90 transition-all flex items-center justify-center disabled:opacity-30 disabled:pointer-events-none"
          >
            <Trash2 size={16} />
          </button>
          <button
            type="button"
            onClick={handleSend}
            disabled={!hasStrokes || sending}
            className="h-9 pl-4 pr-3.5 rounded-full bg-white text-black font-bold text-xs tracking-wide uppercase flex items-center gap-1.5 active:scale-95 transition-all disabled:opacity-30 disabled:pointer-events-none ml-1 shadow-[0_4px_20px_rgba(255,255,255,0.2)]"
          >
            <span>{sending ? 'Sending' : 'Send'}</span>
            <SendHorizonal size={15} />
          </button>
        </div>
      </div>

      {/* Live Canvas Stage */}
      <div
        ref={stageRef}
        onClick={() => activePopover !== 'none' && setActivePopover('none')}
        className="flex-1 min-h-0 flex items-center justify-center relative"
      >
        <div
          className={cn(
            'rounded-[22px] overflow-hidden shadow-[0_12px_48px_rgba(0,0,0,0.65)] transition-shadow',
            !isBgLight && 'ring-1 ring-white/15'
          )}
        >
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
            className="block touch-none cursor-crosshair"
          />
        </div>
      </div>

      {/* Minimal Bottom Toolbar + Contextual Popover */}
      <div className="shrink-0 relative px-4 pt-2 pb-[max(18px,env(safe-area-inset-bottom))] z-20">
        <AnimatePresence mode="wait">
          {activePopover === 'bg' && (
            <motion.div
              key="popover-bg"
              initial={{ opacity: 0, y: 8, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.96 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className="mx-auto mb-3 max-w-sm bg-[#161616] border border-white/12 rounded-2xl px-3 py-2.5 shadow-2xl"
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
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className="mx-auto mb-3 max-w-sm bg-[#161616] border border-white/12 rounded-2xl px-3 py-2.5 shadow-2xl"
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
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className="mx-auto mb-3 max-w-xs bg-[#161616] border border-white/12 rounded-2xl p-1.5 shadow-2xl flex items-center gap-1"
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

        {/* Single-row minimal control bar */}
        <div className="mx-auto max-w-sm h-13 bg-white/[0.08] border border-white/10 rounded-full px-3 flex items-center justify-between gap-2 backdrop-blur-xl">
          {/* Ratio */}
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

          {/* Background color */}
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

          {/* Pen color */}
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

          {/* 3-dot Stroke Size Selector */}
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
    </motion.div>
  );
}
