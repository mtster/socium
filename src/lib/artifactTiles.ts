import { ArtifactTileCoord, ArtifactVisibilityMode } from '@/src/types';

export const MIN_TILE_ZOOM = 2;
export const MAX_TILE_ZOOM = 16;
export const MAX_TILES_PER_FETCH = 24;
export const MAX_MERCATOR_LAT = 85.05112878;

const Z16_N = 65536; // 2^16

export interface GeoBounds {
  minLat: number;
  minLng: number;
  maxLat: number;
  maxLng: number;
}

export function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

export function parseTileKey(key: string): ArtifactTileCoord | null {
  const parts = key.split('/');
  if (parts.length !== 3) return null;
  const z = Number(parts[0]);
  const x = Number(parts[1]);
  const y = Number(parts[2]);
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) return null;
  return { z, x, y };
}

export function visibilityModeFromCode(code: number): ArtifactVisibilityMode {
  switch (code) {
    case 0:
      return 'public';
    case 2:
      return 'allowed_list';
    case 3:
      return 'except_list';
    case 1:
    default:
      return 'all_connections';
  }
}

export function visibilityCodeFromMode(mode: ArtifactVisibilityMode): number {
  switch (mode) {
    case 'public':
      return 0;
    case 'allowed_list':
      return 2;
    case 'except_list':
      return 3;
    case 'all_connections':
    default:
      return 1;
  }
}

/**
 * Exact Web-Mercator tile coordinates (x, y) at zoom z (0..16).
 */
export function latLngToTileXY(lat: number, lng: number, z: number): { x: number; y: number } {
  const clampedZ = Math.max(0, Math.min(MAX_TILE_ZOOM, Math.floor(z)));
  const n = 2 ** clampedZ;
  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const clampedLng = Math.max(-180, Math.min(180, lng));

  const x = Math.max(0, Math.min(n - 1, Math.floor(((clampedLng + 180) / 360) * n)));
  const latRad = (clampedLat * Math.PI) / 180;
  const y = Math.max(
    0,
    Math.min(
      n - 1,
      Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)
    )
  );
  return { x, y };
}

/**
 * Exact 32-bit unsigned Morton (Z-order) code at Z16 matching SQL compute_artifact_tile_code().
 * Uses BigInt during bit-interleaving to avoid JS 32-bit signed bitwise overflow.
 */
export function computeTileCode(lat: number, lng: number): number {
  const { x, y } = latLngToTileXY(lat, lng, MAX_TILE_ZOOM);
  const bx = BigInt(Math.max(0, Math.min(Z16_N - 1, x)));
  const by = BigInt(Math.max(0, Math.min(Z16_N - 1, y)));
  let code = 0n;
  for (let i = 0; i < 16; i++) {
    code |= ((bx >> BigInt(i)) & 1n) << BigInt(2 * i);
    code |= ((by >> BigInt(i)) & 1n) << BigInt(2 * i + 1);
  }
  return Number(code);
}

/**
 * Exact contiguous Morton Z16 range [lo, hi] for any tile (z, x, y) with z in [0..16].
 * Matches SQL artifact_tile_range(z, x, y).
 */
export function getTileCodeRange(z: number, x: number, y: number): { lo: number; hi: number } {
  const clampedZ = Math.max(0, Math.min(MAX_TILE_ZOOM, z));
  const bx = BigInt(Math.max(0, Math.min((1 << clampedZ) - 1, x)));
  const by = BigInt(Math.max(0, Math.min((1 << clampedZ) - 1, y)));
  let prefix = 0n;
  for (let i = 0; i < clampedZ; i++) {
    prefix |= ((bx >> BigInt(i)) & 1n) << BigInt(2 * i);
    prefix |= ((by >> BigInt(i)) & 1n) << BigInt(2 * i + 1);
  }
  const shift = BigInt(2 * (MAX_TILE_ZOOM - clampedZ));
  const lo = prefix << shift;
  const hi = lo | ((1n << shift) - 1n);
  return { lo: Number(lo), hi: Number(hi) };
}

/**
 * Checks whether a pin's Z16 tile_code sits inside the exact tile (z, x, y).
 */
export function isTileCodeInTile(tileCode: number, z: number, x: number, y: number): boolean {
  const { lo, hi } = getTileCodeRange(z, x, y);
  return tileCode >= lo && tileCode <= hi;
}

/**
 * Returns geographic bounding box for a canonical slippy tile (z, x, y).
 */
export function tileBounds(z: number, x: number, y: number): GeoBounds {
  const n = 2 ** z;
  const minLng = (x / n) * 360 - 180;
  const maxLng = ((x + 1) / n) * 360 - 180;
  const latFromY = (ty: number) => {
    const t = Math.PI - (2 * Math.PI * ty) / n;
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(t) - Math.exp(-t)));
  };
  return {
    minLat: latFromY(y + 1),
    maxLat: latFromY(y),
    minLng,
    maxLng,
  };
}

/**
 * Maps a continuous MapLibre viewport zoom to the optimal quadtree fetch zoom.
 * Automatically steps down if extreme pitch/rotation exposes more than maxTiles tiles.
 */
export function getViewportTiles(
  bounds: GeoBounds,
  mapZoom: number,
  maxTiles = MAX_TILES_PER_FETCH
): { zoom: number; tiles: ArtifactTileCoord[] } {
  let z = Math.max(MIN_TILE_ZOOM, Math.min(MAX_TILE_ZOOM, Math.floor(mapZoom)));

  while (z >= MIN_TILE_ZOOM) {
    const tiles = collectTilesForZoom(bounds, z);
    if (tiles.length <= maxTiles || z === MIN_TILE_ZOOM) {
      return { zoom: z, tiles };
    }
    z -= 1;
  }

  return { zoom: MIN_TILE_ZOOM, tiles: collectTilesForZoom(bounds, MIN_TILE_ZOOM) };
}

function collectTilesForZoom(bounds: GeoBounds, z: number): ArtifactTileCoord[] {
  const n = 2 ** z;
  const topLeft = latLngToTileXY(bounds.maxLat, Math.max(-180, Math.min(180, bounds.minLng)), z);
  const bottomRight = latLngToTileXY(bounds.minLat, Math.max(-180, Math.min(180, bounds.maxLng)), z);

  const minY = Math.max(0, Math.min(topLeft.y, bottomRight.y));
  const maxY = Math.min(n - 1, Math.max(topLeft.y, bottomRight.y));

  const spanLng = bounds.maxLng - bounds.minLng;
  const tiles: ArtifactTileCoord[] = [];

  if (spanLng >= 359 || (bounds.minLng <= -179.9 && bounds.maxLng >= 179.9)) {
    for (let y = minY; y <= maxY; y++) {
      for (let x = 0; x < n; x++) {
        tiles.push({ z, x, y });
      }
    }
    return tiles;
  }

  // Handle antimeridian wrap cleanly
  if (bounds.minLng > bounds.maxLng) {
    for (let y = minY; y <= maxY; y++) {
      for (let x = topLeft.x; x < n; x++) {
        tiles.push({ z, x, y });
      }
      for (let x = 0; x <= bottomRight.x; x++) {
        tiles.push({ z, x, y });
      }
    }
    return tiles;
  }

  const minX = Math.max(0, Math.min(topLeft.x, bottomRight.x));
  const maxX = Math.min(n - 1, Math.max(topLeft.x, bottomRight.x));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      tiles.push({ z, x, y });
    }
  }
  return tiles;
}

/**
 * Returns ancestor tile keys strictly above (z, x, y), ordered from immediate parent up to MIN_TILE_ZOOM.
 */
export function getAncestorCoords(z: number, x: number, y: number): ArtifactTileCoord[] {
  const ancestors: ArtifactTileCoord[] = [];
  let cz = z;
  let cx = x;
  let cy = y;
  while (cz > MIN_TILE_ZOOM) {
    cz -= 1;
    cx = Math.floor(cx / 2);
    cy = Math.floor(cy / 2);
    ancestors.push({ z: cz, x: cx, y: cy });
  }
  return ancestors;
}

/**
 * Returns the 4 immediate quadtree child tiles at z + 1.
 */
export function getChildCoords(z: number, x: number, y: number): ArtifactTileCoord[] {
  if (z >= MAX_TILE_ZOOM) return [];
  const nz = z + 1;
  const nx = x * 2;
  const ny = y * 2;
  return [
    { z: nz, x: nx, y: ny },
    { z: nz, x: nx + 1, y: ny },
    { z: nz, x: nx, y: ny + 1 },
    { z: nz, x: nx + 1, y: ny + 1 },
  ];
}

/**
 * Fast geodesic Haversine distance in meters for instant local lock/unlock badges.
 * Security stays strictly server-authoritative in get_artifact_detail().
 */
export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}
