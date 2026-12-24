import {
  ArtifactAuthor,
  ArtifactClusterItem,
  ArtifactMapItem,
  ArtifactPinItem,
  ArtifactTileClusterSummary,
  CachedArtifactPin,
} from '@/src/types';
import { haversineMeters, MAX_MERCATOR_LAT } from './artifactTiles';

export interface RenderableClusterItem extends ArtifactClusterItem {
  /** True when this visual cluster contains at least one unsplit server-clustered tile */
  is_server_cluster: boolean;
}

export type RenderableMapItem = RenderableClusterItem | ArtifactPinItem;

interface ClusterBucket {
  id: string;
  count: number;
  sumLat: number;
  sumLng: number;
  minLat: number;
  minLng: number;
  maxLat: number;
  maxLng: number;
  hasLocked: boolean;
  isServerCluster: boolean;
  singlePin: CachedArtifactPin | null;
}

/**
 * Projects lat/lng to global Web-Mercator pixel coordinates at the given zoom (512px world tile).
 */
function projectToWorldPx(lat: number, lng: number, zoom: number): { px: number; py: number } {
  const worldSize = 512 * 2 ** zoom;
  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const latRad = (clampedLat * Math.PI) / 180;
  const px = ((lng + 180) / 360) * worldSize;
  const py = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * worldSize;
  return { px, py };
}

/**
 * Hybrid pixel-space clusterer that seamlessly merges:
 *  - exact cached pins (from sparse / leaf server tiles -> splits locally at 0 RPCs!)
 *  - unsplit server cluster summaries (from dense tiles > 16 pins -> zero over-fetching!)
 *
 * Keeps bubbles evenly spaced across tile boundaries with weighted centroids and exact bounds.
 */
export function buildRenderableMapItems(params: {
  pins: CachedArtifactPin[];
  serverClusters: ArtifactTileClusterSummary[];
  authors: Map<string, ArtifactAuthor>;
  mapZoom: number;
  currentUserId: string;
  userCoords: { lat: number; lng: number } | null;
  pixelRadius?: number;
  disablePinClusteringZoom?: number;
}): RenderableMapItem[] {
  const {
    pins,
    serverClusters,
    authors,
    mapZoom,
    currentUserId,
    userCoords,
    pixelRadius = 56,
    disablePinClusteringZoom = 17.2,
  } = params;

  const pinClusteringEnabled = mapZoom < disablePinClusteringZoom;
  const cellSize = Math.max(36, pixelRadius);
  const buckets = new Map<string, ClusterBucket>();

  const toPinItem = (pin: CachedArtifactPin): ArtifactPinItem => {
    const dist = userCoords ? Math.round(haversineMeters(userCoords.lat, userCoords.lng, pin.lat, pin.lng)) : null;
    const isOwn = pin.user_id === currentUserId;
    const isUnlocked =
      !pin.is_geo_locked ||
      isOwn ||
      (dist !== null && dist <= pin.unlock_radius_meters);
    const author = authors.get(pin.user_id) || {
      id: pin.user_id,
      full_name: null,
      username: null,
      avatar_url: null,
    };

    return {
      kind: 'artifact',
      id: pin.id,
      user_id: pin.user_id,
      lat: pin.lat,
      lng: pin.lng,
      visibility_mode: pin.visibility_mode,
      is_geo_locked: pin.is_geo_locked,
      unlock_radius_meters: pin.unlock_radius_meters,
      is_unlocked: isUnlocked,
      distance_meters: dist,
      created_at: pin.created_at,
      author,
    };
  };

  const upsertIntoBucket = (key: string, entry: {
    id: string;
    count: number;
    lat: number;
    lng: number;
    minLat: number;
    minLng: number;
    maxLat: number;
    maxLng: number;
    hasLocked: boolean;
    isServerCluster: boolean;
    singlePin: CachedArtifactPin | null;
  }) => {
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        id: entry.id,
        count: entry.count,
        sumLat: entry.lat * entry.count,
        sumLng: entry.lng * entry.count,
        minLat: entry.minLat,
        minLng: entry.minLng,
        maxLat: entry.maxLat,
        maxLng: entry.maxLng,
        hasLocked: entry.hasLocked,
        isServerCluster: entry.isServerCluster,
        singlePin: entry.singlePin,
      });
      return;
    }

    existing.count += entry.count;
    existing.sumLat += entry.lat * entry.count;
    existing.sumLng += entry.lng * entry.count;
    existing.minLat = Math.min(existing.minLat, entry.minLat);
    existing.minLng = Math.min(existing.minLng, entry.minLng);
    existing.maxLat = Math.max(existing.maxLat, entry.maxLat);
    existing.maxLng = Math.max(existing.maxLng, entry.maxLng);
    existing.hasLocked = existing.hasLocked || entry.hasLocked;
    existing.isServerCluster = existing.isServerCluster || entry.isServerCluster;
    existing.singlePin = null;
    if (!existing.id.startsWith('g:')) {
      existing.id = `g:${key}`;
    }
  };

  // Seed buckets with unsplit server clusters first
  for (let i = 0; i < serverClusters.length; i++) {
    const sc = serverClusters[i];
    if (sc.count <= 0) continue;
    const { px, py } = projectToWorldPx(sc.lat, sc.lng, mapZoom);
    const key = `${Math.floor(px / cellSize)}:${Math.floor(py / cellSize)}`;
    upsertIntoBucket(key, {
      id: `sc:${sc.key}`,
      count: sc.count,
      lat: sc.lat,
      lng: sc.lng,
      minLat: sc.minLat,
      minLng: sc.minLng,
      maxLat: sc.maxLat,
      maxLng: sc.maxLng,
      hasLocked: sc.hasLocked,
      isServerCluster: true,
      singlePin: null,
    });
  }

  const standalonePins: ArtifactPinItem[] = [];

  for (let i = 0; i < pins.length; i++) {
    const pin = pins[i];
    if (!pinClusteringEnabled && serverClusters.length === 0) {
      standalonePins.push(toPinItem(pin));
      continue;
    }
    const { px, py } = projectToWorldPx(pin.lat, pin.lng, mapZoom);
    const key = `${Math.floor(px / cellSize)}:${Math.floor(py / cellSize)}`;

    if (!pinClusteringEnabled && !buckets.has(key)) {
      standalonePins.push(toPinItem(pin));
      continue;
    }

    upsertIntoBucket(key, {
      id: `c:${key}`,
      count: 1,
      lat: pin.lat,
      lng: pin.lng,
      minLat: pin.lat,
      minLng: pin.lng,
      maxLat: pin.lat,
      maxLng: pin.lng,
      hasLocked: pin.is_geo_locked,
      isServerCluster: false,
      singlePin: pin,
    });
  }

  const output: RenderableMapItem[] = [];

  buckets.forEach((b) => {
    if (b.count === 1 && !b.isServerCluster && b.singlePin) {
      output.push(toPinItem(b.singlePin));
    } else {
      output.push({
        kind: 'cluster',
        cluster_id: b.id,
        count: b.count,
        lat: b.sumLat / b.count,
        lng: b.sumLng / b.count,
        min_lat: b.minLat,
        min_lng: b.minLng,
        max_lat: b.maxLat,
        max_lng: b.maxLng,
        has_locked: b.hasLocked,
        is_server_cluster: b.isServerCluster,
      });
    }
  });

  for (let i = 0; i < standalonePins.length; i++) {
    output.push(standalonePins[i]);
  }

  // Sort larger clusters first for deterministic DOM ordering
  output.sort((a, b) => {
    const wa = a.kind === 'cluster' ? a.count : 0;
    const wb = b.kind === 'cluster' ? b.count : 0;
    return wb - wa;
  });

  return output;
}

export function isRenderableCluster(item: ArtifactMapItem | RenderableMapItem): item is RenderableClusterItem {
  return item.kind === 'cluster';
}
