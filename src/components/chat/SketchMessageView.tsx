import React, { useEffect, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
import { X, Download } from 'lucide-react';
import { cn } from '@/src/lib/utils';
import {
  SketchData,
  getRatioDimensions,
  drawSketchToCanvas,
  parseSketchMetadata,
  saveSketchAsPng,
  isLightHex,
} from '@/src/lib/sketch';

interface SketchMessageViewProps {
  metadata: unknown;
  onOpenFullscreen: (sketch: SketchData) => void;
}

export const SketchMessageView = React.memo(({ metadata, onOpenFullscreen }: SketchMessageViewProps) => {
  const sketch = useMemo(() => parseSketchMetadata(metadata), [metadata]);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const dims = useMemo(() => {
    if (!sketch) return { cssW: 180, cssH: 180 };
    const { vw, vh } = getRatioDimensions(sketch.r);
    const maxW = 228;
    const maxH = 290;
    const aspect = vw / vh;
    let cssW = maxW;
    let cssH = cssW / aspect;
    if (cssH > maxH) {
      cssH = maxH;
      cssW = cssH * aspect;
    }
    return { cssW: Math.round(cssW), cssH: Math.round(cssH) };
  }, [sketch]);

  useEffect(() => {
    if (!sketch || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.width = Math.max(1, Math.round(dims.cssW * dpr));
    canvas.height = Math.max(1, Math.round(dims.cssH * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawSketchToCanvas(ctx, sketch, dims.cssW, dims.cssH);
  }, [sketch, dims]);

  if (!sketch) {
    return (
      <div className="w-[180px] h-[120px] rounded-[18px] bg-white/5 border border-white/10 flex items-center justify-center text-xs text-white/40">
        Sketch unavailable
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenFullscreen(sketch)}
      aria-label="Open sketch"
      className={cn(
        'block overflow-hidden rounded-[20px] cursor-pointer active:scale-[0.98] transition-transform focus:outline-none',
        !isLightHex(sketch.bg) && 'ring-1 ring-white/15'
      )}
      style={{ width: dims.cssW, height: dims.cssH }}
    >
      <canvas
        ref={canvasRef}
        className="block w-full h-full pointer-events-none"
      />
    </button>
  );
});

interface FullscreenSketchViewerProps {
  sketch: SketchData;
  onClose: () => void;
}

export function FullscreenSketchViewer({ sketch, onClose }: FullscreenSketchViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const render = () => {
      const stage = stageRef.current;
      const canvas = canvasRef.current;
      if (!stage || !canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const rect = stage.getBoundingClientRect();
      const maxW = Math.max(200, rect.width - 32);
      const maxH = Math.max(200, rect.height - 32);
      const { vw, vh } = getRatioDimensions(sketch.r);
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
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      canvas.width = Math.max(1, Math.round(cssW * dpr));
      canvas.height = Math.max(1, Math.round(cssH * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawSketchToCanvas(ctx, sketch, cssW, cssH);
    };

    render();
    window.addEventListener('resize', render);
    return () => window.removeEventListener('resize', render);
  }, [sketch]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      onClick={onClose}
      className="fixed inset-0 z-[9999] bg-black/95 flex flex-col overflow-hidden select-none"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="shrink-0 px-4 pt-[max(14px,env(safe-area-inset-top))] pb-3 flex items-center justify-between"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close sketch viewer"
          className="w-10 h-10 rounded-full bg-white/15 text-white flex items-center justify-center active:scale-90 transition-transform"
        >
          <X size={20} />
        </button>
        <button
          type="button"
          onClick={() => saveSketchAsPng(sketch, 'socium-sketch')}
          aria-label="Save sketch as PNG"
          className="h-10 px-4 rounded-full bg-white/15 text-white text-xs font-semibold flex items-center gap-2 active:scale-95 transition-transform"
        >
          <Download size={16} />
          <span>Save PNG</span>
        </button>
      </div>

      <div
        ref={stageRef}
        className="flex-1 min-h-0 flex items-center justify-center pb-[max(16px,env(safe-area-inset-bottom))]"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className={cn(
            'rounded-[22px] overflow-hidden shadow-2xl',
            !isLightHex(sketch.bg) && 'ring-1 ring-white/15'
          )}
        >
          <canvas ref={canvasRef} className="block" />
        </div>
      </div>
    </motion.div>,
    document.body
  );
}
