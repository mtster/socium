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

interface Entry {
  stableId: string;
  px: number;
  py: number;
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
 * Single source of truth for clustering zoom step.
 * Used identically during live pinch-zoom AND on moveend release so clusters
 * NEVER jump or rearrange when the user lifts their fingers.
 */
export function quantizeClusterZoom(rawZoom: number): number {
  return Math.round(rawZoom * 4) / 4;
}

/**
 * Strictly monotonic Euclidean distance-based clusterer (Union-Find + spatial hash).
 *
 * Why this replaces fixed grid cells:
 * - Fixed Math.floor(px / cellSize) grids cause pins to fuse, then split apart again as
 *   they straddle an invisible cell wall while zooming OUT, then re-fuse.
 * - Single-linkage Euclidean distance (dist <= pixelRadius) is mathematically monotonic:
 *   as you zoom OUT, every pairwise pixel distance strictly shrinks, so two fused items
 *   can NEVER separate again while zooming out.
 * - Stable anchor IDs keep DOM cluster markers mounted and smoothly gliding in place.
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
    pixelRadius = 28,
    disablePinClusteringZoom = 17.25,
  } = params;

  const zoom = quantizeClusterZoom(mapZoom);
  const pinClusteringEnabled = zoom < disablePinClusteringZoom;

  const toPinItem = (pin: CachedArtifactPin): ArtifactPinItem => {
    const dist = userCoords
      ? Math.round(haversineMeters(userCoords.lat, userCoords.lng, pin.lat, pin.lng))
      : null;
    const isOwn = pin.user_id === currentUserId;
    const isUnlocked =
      !pin.is_geo_locked || isOwn || (dist !== null && dist <= pin.unlock_radius_meters);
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

  // At very close street zoom with no unsplit server clusters, render all pins unclustered
  if (!pinClusteringEnabled && serverClusters.length === 0) {
    return pins.map(toPinItem);
  }

  const entries: Entry[] = [];

  for (let i = 0; i < serverClusters.length; i++) {
    const sc = serverClusters[i];
    if (sc.count <= 0) continue;
    const { px, py } = projectToWorldPx(sc.lat, sc.lng, zoom);
    entries.push({
      stableId: `sc:${sc.key}`,
      px,
      py,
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
    const { px, py } = projectToWorldPx(pin.lat, pin.lng, zoom);
    entries.push({
      stableId: `p:${pin.id}`,
      px,
      py,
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

  const n = entries.length;
  if (n === 0) return standalonePins;

  // Spatial hash used ONLY to accelerate exact Euclidean neighbor queries in O(n)
  const cellSize = Math.max(32, pixelRadius);
  const r2 = pixelRadius * pixelRadius;
  const grid = new Map<string, number[]>();

  for (let i = 0; i < n; i++) {
    const e = entries[i];
    const gx = Math.floor(e.px / cellSize);
    const gy = Math.floor(e.py / cellSize);
    const key = `${gx}:${gy}`;
    let list = grid.get(key);
    if (!list) {
      list = [];
      grid.set(key, list);
    }
    list.push(i);
  }

  // Disjoint Set Union (Union-Find) with path compression
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;

  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };

  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    // Always keep the lexicographically smallest stableId as root for smooth in-place DOM updates
    if (entries[ra].stableId < entries[rb].stableId) {
      parent[rb] = ra;
    } else {
      parent[ra] = rb;
    }
  };

  for (let i = 0; i < n; i++) {
    const a = entries[i];
    const gx = Math.floor(a.px / cellSize);
    const gy = Math.floor(a.py / cellSize);

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(`${gx + dx}:${gy + dy}`);
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          const j = bucket[k];
          if (j <= i) continue;
          const b = entries[j];
          // When pin clustering is disabled, only absorb pins that collide with a server cluster
          if (!pinClusteringEnabled && !a.isServerCluster && !b.isServerCluster) continue;
          const dpx = a.px - b.px;
          const dpy = a.py - b.py;
          if (dpx * dpx + dpy * dpy <= r2) {
            union(i, j);
          }
        }
      }
    }
  }

  // Aggregate connected components
  interface Group {
    anchorId: string;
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

  const groups = new Map<number, Group>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const e = entries[i];
    const existing = groups.get(r);
    if (!existing) {
      groups.set(r, {
        anchorId: e.stableId,
        count: e.count,
        sumLat: e.lat * e.count,
        sumLng: e.lng * e.count,
        minLat: e.minLat,
        minLng: e.minLng,
        maxLat: e.maxLat,
        maxLng: e.maxLng,
        hasLocked: e.hasLocked,
        isServerCluster: e.isServerCluster,
        singlePin: e.singlePin,
      });
    } else {
      if (e.stableId < existing.anchorId) {
        existing.anchorId = e.stableId;
      }
      existing.count += e.count;
      existing.sumLat += e.lat * e.count;
      existing.sumLng += e.lng * e.count;
      existing.minLat = Math.min(existing.minLat, e.minLat);
      existing.minLng = Math.min(existing.minLng, e.minLng);
      existing.maxLat = Math.max(existing.maxLat, e.maxLat);
      existing.maxLng = Math.max(existing.maxLng, e.maxLng);
      existing.hasLocked = existing.hasLocked || e.hasLocked;
      existing.isServerCluster = existing.isServerCluster || e.isServerCluster;
      existing.singlePin = null;
    }
  }

  const output: RenderableMapItem[] = [];
  groups.forEach((g) => {
    if (g.count === 1 && !g.isServerCluster && g.singlePin) {
      output.push(toPinItem(g.singlePin));
    } else {
      output.push({
        kind: 'cluster',
        cluster_id: `cl:${g.anchorId}`,
        count: g.count,
        lat: g.sumLat / g.count,
        lng: g.sumLng / g.count,
        min_lat: g.minLat,
        min_lng: g.minLng,
        max_lat: g.maxLat,
        max_lng: g.maxLng,
        has_locked: g.hasLocked,
        is_server_cluster: g.isServerCluster,
      });
    }
  });

  // Sort larger clusters first for deterministic DOM layering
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
