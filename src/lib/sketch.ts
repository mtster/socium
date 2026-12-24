import encodeWebp from '@jsquash/webp/encode';

export type SketchRatio = '1:1' | '4:5' | '9:16' | '16:9';

export interface SketchPoint {
  x: number;
  y: number;
}

export interface SketchStroke {
  c: string; // hex color #RRGGBB
  w: number; // width in permille of short side (e.g. 6, 13, 26)
  p: SketchPoint[]; // normalized 0..1000 per axis
}

export interface EncodedSketchStroke {
  c: string;
  w: number;
  p: number[]; // delta-encoded [x0, y0, dx1, dy1, dx2, dy2, ...] in 0..1000 grid
}

export interface SketchData {
  v: 1;
  r: SketchRatio;
  bg: string;
  s: EncodedSketchStroke[];
}

export const SKETCH_RATIOS: { id: SketchRatio; label: string; vw: number; vh: number }[] = [
  { id: '1:1', label: '1:1', vw: 1000, vh: 1000 },
  { id: '4:5', label: '4:5', vw: 800, vh: 1000 },
  { id: '9:16', label: '9:16', vw: 562, vh: 1000 },
  { id: '16:9', label: '16:9', vw: 1000, vh: 562 },
];

export const SKETCH_BG_SWATCHES = [
  '#FFFFFF',
  '#F4F1EA',
  '#0A0A0A',
  '#1E293B',
  '#FEF3C7',
  '#DBEAFE',
  '#FCE7F3',
  '#DCFCE7',
];

export const SKETCH_PEN_SWATCHES = [
  '#000000',
  '#FFFFFF',
  '#EF4444',
  '#3B82F6',
  '#10B981',
  '#F59E0B',
  '#8B5CF6',
  '#EC4899',
];

export const SKETCH_STROKE_SIZES: { id: 'thin' | 'medium' | 'thick'; w: number; dotPx: number }[] = [
  { id: 'thin', w: 6, dotPx: 6 },
  { id: 'medium', w: 14, dotPx: 10 },
  { id: 'thick', w: 26, dotPx: 16 },
];

export const SKETCH_DEFAULT_BG = '#FFFFFF';
export const SKETCH_DEFAULT_PEN = '#000000';
export const SKETCH_DEFAULT_RATIO: SketchRatio = '1:1';
export const SKETCH_DEFAULT_SIZE = 14;

// Safety caps for storing vector JSON directly inside messages.metadata
export const SKETCH_MAX_JSON_BYTES = 12_000;
export const SKETCH_MAX_POINTS = 2_000;
const SKETCH_HARD_MAX_STROKES = 500;
const SKETCH_HARD_MAX_POINTS = 6_000;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const RATIO_SET = new Set<string>(SKETCH_RATIOS.map((r) => r.id));

export function getRatioDimensions(ratio: SketchRatio): { vw: number; vh: number } {
  const found = SKETCH_RATIOS.find((item) => item.id === ratio);
  return found ? { vw: found.vw, vh: found.vh } : { vw: 1000, vh: 1000 };
}

function clampCoord(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1000, Math.round(val)));
}

/**
 * Perpendicular distance from point p to segment (a, b) in normalized space.
 */
function perpendicularDistance(p: SketchPoint, a: SketchPoint, b: SketchPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * Ramer-Douglas-Peucker simplification keeping curves smooth while removing redundant points.
 */
export function simplifyPoints(points: SketchPoint[], epsilon: number): SketchPoint[] {
  if (points.length <= 2) return points;
  let maxDist = -1;
  let maxIndex = 0;
  const first = points[0];
  const last = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i++) {
    const dist = perpendicularDistance(points[i], first, last);
    if (dist > maxDist) {
      maxDist = dist;
      maxIndex = i;
    }
  }

  if (maxDist > epsilon) {
    const left = simplifyPoints(points.slice(0, maxIndex + 1), epsilon);
    const right = simplifyPoints(points.slice(maxIndex), epsilon);
    return left.slice(0, -1).concat(right);
  }
  return [first, last];
}

function encodeStroke(stroke: SketchStroke, epsilon: number): EncodedSketchStroke {
  const simplified = simplifyPoints(stroke.p, epsilon);
  const encoded: number[] = [];
  let prevX = 0;
  let prevY = 0;
  for (let i = 0; i < simplified.length; i++) {
    const x = clampCoord(simplified[i].x);
    const y = clampCoord(simplified[i].y);
    if (i === 0) {
      encoded.push(x, y);
      prevX = x;
      prevY = y;
    } else if (x !== prevX || y !== prevY) {
      encoded.push(x - prevX, y - prevY);
      prevX = x;
      prevY = y;
    }
  }
  return {
    c: HEX_COLOR_RE.test(stroke.c) ? stroke.c.toUpperCase() : SKETCH_DEFAULT_PEN,
    w: Math.max(2, Math.min(80, Math.round(stroke.w))),
    p: encoded.length >= 2 ? encoded : [0, 0],
  };
}

export function encodeSketch(
  strokes: SketchStroke[],
  ratio: SketchRatio,
  bg: string
): { data: SketchData; bytes: number; pointCount: number; exceedsBudget: boolean } {
  const safeBg = HEX_COLOR_RE.test(bg) ? bg.toUpperCase() : SKETCH_DEFAULT_BG;
  const safeRatio: SketchRatio = RATIO_SET.has(ratio) ? ratio : SKETCH_DEFAULT_RATIO;

  // Start with crisp precision, then adaptively simplify slightly if near budget
  const epsilons = [2.2, 4.0, 6.5];
  let bestData: SketchData = { v: 1, r: safeRatio, bg: safeBg, s: [] };
  let bestBytes = 0;
  let bestPoints = 0;

  for (const eps of epsilons) {
    const encodedStrokes = strokes
      .filter((st) => st.p.length > 0)
      .map((st) => encodeStroke(st, eps));

    const data: SketchData = {
      v: 1,
      r: safeRatio,
      bg: safeBg,
      s: encodedStrokes,
    };

    const json = JSON.stringify(data);
    const bytes = new TextEncoder().encode(json).length;
    const pointCount = encodedStrokes.reduce((acc, st) => acc + st.p.length / 2, 0);

    bestData = data;
    bestBytes = bytes;
    bestPoints = pointCount;

    if (bytes <= SKETCH_MAX_JSON_BYTES && pointCount <= SKETCH_MAX_POINTS) {
      return { data, bytes, pointCount, exceedsBudget: false };
    }
  }

  return {
    data: bestData,
    bytes: bestBytes,
    pointCount: bestPoints,
    exceedsBudget:
      bestBytes > SKETCH_MAX_JSON_BYTES ||
      bestPoints > SKETCH_MAX_POINTS ||
      bestData.s.length > SKETCH_HARD_MAX_STROKES,
  };
}

export function isValidSketchData(raw: unknown): raw is SketchData {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) return false;
  if (typeof obj.r !== 'string' || !RATIO_SET.has(obj.r)) return false;
  if (typeof obj.bg !== 'string' || !HEX_COLOR_RE.test(obj.bg)) return false;
  if (!Array.isArray(obj.s) || obj.s.length > SKETCH_HARD_MAX_STROKES) return false;

  let totalPoints = 0;
  for (const item of obj.s) {
    if (!item || typeof item !== 'object') return false;
    const st = item as Record<string, unknown>;
    if (typeof st.c !== 'string' || !HEX_COLOR_RE.test(st.c)) return false;
    if (typeof st.w !== 'number' || !Number.isFinite(st.w) || st.w < 1 || st.w > 120) return false;
    if (!Array.isArray(st.p) || st.p.length < 2 || st.p.length % 2 !== 0) return false;
    totalPoints += st.p.length / 2;
    if (totalPoints > SKETCH_HARD_MAX_POINTS) return false;
    for (let i = 0; i < st.p.length; i++) {
      const n = st.p[i];
      if (typeof n !== 'number' || !Number.isFinite(n)) return false;
    }
  }
  return true;
}

export function parseSketchMetadata(metadata: unknown): SketchData | null {
  if (!metadata) return null;
  let candidate: unknown = metadata;
  if (typeof metadata === 'string') {
    try {
      candidate = JSON.parse(metadata);
    } catch {
      return null;
    }
  }
  return isValidSketchData(candidate) ? candidate : null;
}

export function decodeStrokePoints(encoded: number[]): SketchPoint[] {
  const pts: SketchPoint[] = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i + 1 < encoded.length; i += 2) {
    if (i === 0) {
      x = encoded[0];
      y = encoded[1];
    } else {
      x += encoded[i];
      y += encoded[i + 1];
    }
    pts.push({ x: clampCoord(x), y: clampCoord(y) });
  }
  return pts;
}

/**
 * Safely renders a single stroke using smooth quadratic Bezier midpoints onto a 2D canvas context.
 */
export function drawStrokeToCanvas(
  ctx: CanvasRenderingContext2D,
  points: SketchPoint[],
  color: string,
  widthPermille: number,
  canvasWidth: number,
  canvasHeight: number
) {
  if (points.length === 0) return;
  const safeColor = HEX_COLOR_RE.test(color) ? color : SKETCH_DEFAULT_PEN;
  const scaleX = canvasWidth / 1000;
  const scaleY = canvasHeight / 1000;
  const shortSide = Math.min(canvasWidth, canvasHeight);
  const strokePx = Math.max(1, (widthPermille / 1000) * shortSide);

  ctx.save();
  ctx.strokeStyle = safeColor;
  ctx.fillStyle = safeColor;
  ctx.lineWidth = strokePx;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (points.length === 1) {
    ctx.beginPath();
    ctx.arc(points[0].x * scaleX, points[0].y * scaleY, strokePx / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(points[0].x * scaleX, points[0].y * scaleY);

  if (points.length === 2) {
    ctx.lineTo(points[1].x * scaleX, points[1].y * scaleY);
  } else {
    for (let i = 1; i < points.length - 1; i++) {
      const midX = ((points[i].x + points[i + 1].x) / 2) * scaleX;
      const midY = ((points[i].y + points[i + 1].y) / 2) * scaleY;
      ctx.quadraticCurveTo(points[i].x * scaleX, points[i].y * scaleY, midX, midY);
    }
    const last = points[points.length - 1];
    ctx.lineTo(last.x * scaleX, last.y * scaleY);
  }

  ctx.stroke();
  ctx.restore();
}

export function drawSketchToCanvas(
  ctx: CanvasRenderingContext2D,
  sketch: SketchData,
  canvasWidth: number,
  canvasHeight: number
) {
  ctx.save();
  ctx.fillStyle = HEX_COLOR_RE.test(sketch.bg) ? sketch.bg : SKETCH_DEFAULT_BG;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);
  for (const stroke of sketch.s) {
    const pts = decodeStrokePoints(stroke.p);
    drawStrokeToCanvas(ctx, pts, stroke.c, stroke.w, canvasWidth, canvasHeight);
  }
  ctx.restore();
}

export async function renderSketchToBlob(
  sketch: SketchData,
  mimeType: 'image/webp' | 'image/png' = 'image/webp',
  maxSide = 1080
): Promise<Blob | null> {
  try {
    const { vw, vh } = getRatioDimensions(sketch.r);
    const scale = maxSide / Math.max(vw, vh);
    const width = Math.max(1, Math.round(vw * scale));
    const height = Math.max(1, Math.round(vh * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    drawSketchToCanvas(ctx, sketch, width, height);

    if (mimeType === 'image/webp') {
      // 1. Try native canvas WebP encoding (fast on Chrome/Firefox/Android)
      const nativeBlob = await new Promise<Blob | null>((resolve) => {
        try {
          canvas.toBlob(
            (b) => (b && b.type === 'image/webp' ? resolve(b) : resolve(null)),
            'image/webp',
            0.84
          );
        } catch {
          resolve(null);
        }
      });
      if (nativeBlob) return nativeBlob;

      // 2. Safari/iOS WebKit silently falls back to PNG on toBlob('image/webp') —
      //    use the project's @jsquash/webp WASM encoder for guaranteed compact WebP!
      const imageData = ctx.getImageData(0, 0, width, height);
      const webpBuffer = await encodeWebp(imageData, { quality: 84 });
      return new Blob([webpBuffer], { type: 'image/webp' });
    }

    return await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    });
  } catch {
    return null;
  }
}

export async function saveSketchToDevice(sketch: SketchData, filename = 'socium-sketch') {
  const blob = await renderSketchToBlob(sketch, 'image/webp', 1080);
  if (!blob) return;

  const isWebp = blob.type === 'image/webp';
  const ext = isWebp ? 'webp' : 'png';
  const mime = isWebp ? 'image/webp' : 'image/png';
  const file = new File([blob], `${filename}.${ext}`, { type: mime });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err: any) {
      if (err?.name === 'AbortError' || err?.message?.toLowerCase().includes('cancel')) {
        return;
      }
    }
  }

  const blobUrl = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = `${filename}.${ext}`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => window.URL.revokeObjectURL(blobUrl), 2000);
}

export const saveSketchAsPng = saveSketchToDevice;

export function isLightHex(hex: string): boolean {
  if (!HEX_COLOR_RE.test(hex)) return true;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 > 180;
}
