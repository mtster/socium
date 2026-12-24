import React, { useEffect, useRef, useMemo } from 'react';
import { cn } from '@/src/lib/utils';
import {
  SketchData,
  getRatioDimensions,
  drawSketchToCanvas,
  parseSketchMetadata,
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
