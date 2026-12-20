import { optimizePostOrChatImage } from './cropImage';
import { ArtifactVisibilityMode } from '@/src/types';

export const DEFAULT_UNLOCK_RADIUS_METERS = 150;
export const UNLOCK_RADIUS_OPTIONS = [50, 150, 300, 500] as const;

export const ARTIFACTS_CLOUDINARY_FOLDER = 'artifacts';

export function stripEmail(val: string | null | undefined): string {
  if (!val) return '';
  if (val.includes('@')) {
    const parts = val.split('@');
    if (parts[1] && parts[1].includes('.')) {
      return parts[0];
    }
  }
  return val;
}

export function formatDistanceMeters(meters: number | null | undefined): string | null {
  if (meters === null || meters === undefined || !Number.isFinite(meters)) return null;
  if (meters < 1000) {
    return `${Math.max(1, Math.round(meters))} m`;
  }
  if (meters < 10000) {
    return `${(meters / 1000).toFixed(1)} km`;
  }
  return `${Math.round(meters / 1000)} km`;
}

export function formatArtifactVisibilityLabel(
  mode: ArtifactVisibilityMode,
  audience?: string[] | null
): string {
  switch (mode) {
    case 'public':
      return 'Public';
    case 'allowed_list':
      return audience && audience.length > 0 ? `${audience.length} Allowed` : 'All Connections';
    case 'except_list':
      return audience && audience.length > 0 ? `${audience.length} Excluded` : 'All Connections';
    case 'all_connections':
    default:
      return 'All Connections';
  }
}

export function formatClusterCount(count: number): string {
  if (count >= 1000) {
    const k = count / 1000;
    return k >= 10 ? `${Math.round(k)}k` : `${k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(count);
}

/**
 * Compresses an artifact image using the exact same client-side WebP pipeline
 * as chat photos (max edge 1080px, aspect ratio preserved, WebP quality 0.80),
 * and uploads it into a dedicated Cloudinary folder ("artifacts").
 */
export async function uploadArtifactImage(file: File | Blob): Promise<string> {
  // @ts-ignore
  const cloudName =
    import.meta.env.VITE_CLOUDINARY_CLOUD_NAME ||
    (typeof process !== 'undefined' && process.env ? process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME : '');
  // @ts-ignore
  const uploadPreset =
    import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET ||
    (typeof process !== 'undefined' && process.env ? process.env.NEXT_PUBLIC_CLOUDINARY_UPLOAD_PRESET : '');

  if (!cloudName || !uploadPreset) {
    throw new Error('Cloudinary configuration is missing. Set VITE_CLOUDINARY_CLOUD_NAME and VITE_CLOUDINARY_UPLOAD_PRESET.');
  }

  const optimized =
    file.type === 'image/webp' && file instanceof File
      ? file
      : await optimizePostOrChatImage(file, `artifact_${Date.now()}.webp`);

  const formData = new FormData();
  formData.append('file', optimized, optimized.name || `artifact_${Date.now()}.webp`);
  formData.append('upload_preset', uploadPreset);
  formData.append('folder', ARTIFACTS_CLOUDINARY_FOLDER);

  const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    let errMsg = 'Failed to upload image.';
    try {
      const errJson = await response.json();
      if (errJson?.error?.message) errMsg = errJson.error.message;
    } catch {}
    throw new Error(errMsg);
  }

  const data = await response.json();
  if (!data?.secure_url) {
    throw new Error('Upload succeeded without returning an image URL.');
  }

  return data.secure_url as string;
}

export function isValidHttpUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function formatRelativeTime(isoDate: string): string {
  const ts = new Date(isoDate).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(isoDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
