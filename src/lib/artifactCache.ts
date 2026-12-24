import {
  ArtifactAuthor,
  ArtifactAuthorTuple,
  ArtifactDeltaResponse,
  ArtifactFilter,
  ArtifactPinTuple,
  ArtifactTileBatchResponse,
  ArtifactTileClusterSummary,
  ArtifactTileCoord,
  ArtifactTileRecord,
  ArtifactTileResponseItem,
  ArtifactVisibilityMode,
  CachedArtifactPin,
} from '@/src/types';
import {
  computeTileCode,
  getAncestorCoords,
  getChildCoords,
  getTileCodeRange,
  MAX_TILE_ZOOM,
  tileKey,
  visibilityModeFromCode,
} from './artifactTiles';

const IDB_NAME = 'socium_artifacts_cache_v1';
const IDB_VERSION = 1;
const IDB_STORE = 'snapshots';
const CACHE_SCHEMA_VERSION = 1;
const MAX_CACHED_TILES = 300;
const MAX_SYNC_PIN_TILES = 180;
const MAX_SYNC_CLUSTER_TILES = 64;

interface PersistedSnapshot {
  schemaVersion: number;
  userId: string;
  syncCursor: string | null;
  connHash: string;
  tiles: ArtifactTileRecord[];
  pins: CachedArtifactPin[];
  authors: ArtifactAuthor[];
}

export interface ViewportResolution {
  coveredPins: CachedArtifactPin[];
  serverClusters: ArtifactTileClusterSummary[];
  /** Tiles missing from the authoritative 'global' cache */
  missingGlobalTiles: ArtifactTileCoord[];
  /** Unsplit dense tiles missing from a filtered ('connections'|'mine'|'locked') summary cache */
  missingFilteredTiles: ArtifactTileCoord[];
}

function pinFromTuple(tuple: ArtifactPinTuple): CachedArtifactPin {
  const [id, user_id, lat, lng, vis_code, is_locked, unlock_radius_meters, is_conn, created_at, updated_at] = tuple;
  return {
    id,
    user_id,
    lat,
    lng,
    visibility_mode: visibilityModeFromCode(vis_code),
    is_geo_locked: is_locked === 1,
    unlock_radius_meters,
    is_conn: is_conn === 1,
    created_at,
    updated_at,
    tile_code: computeTileCode(lat, lng),
  };
}

function authorFromTuple(id: string, tuple: ArtifactAuthorTuple): ArtifactAuthor {
  return {
    id,
    full_name: tuple[0] ?? null,
    username: tuple[1] ?? null,
    avatar_url: tuple[2] ?? null,
  };
}

function openIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbRead(key: string): Promise<PersistedSnapshot | null> {
  const db = await openIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as PersistedSnapshot) || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    } finally {
      db.close();
    }
  });
}

async function idbWrite(key: string, value: PersistedSnapshot): Promise<void> {
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    } finally {
      db.close();
    }
  });
}

async function idbDelete(key: string): Promise<void> {
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    } finally {
      db.close();
    }
  });
}

function pinMatchesFilter(pin: CachedArtifactPin, filter: ArtifactFilter, currentUserId: string): boolean {
  switch (filter) {
    case 'mine':
      return pin.user_id === currentUserId;
    case 'locked':
      return pin.is_geo_locked;
    case 'connections':
      return pin.user_id !== currentUserId && pin.is_conn;
    case 'global':
    default:
      return true;
  }
}

/**
 * Normalized user-scoped Artifacts cache (RAM + IndexedDB).
 * Stores ONLY lightweight pin metadata, tile coverage, and deduplicated authors.
 * NEVER stores geo-locked content, image_url, or audience lists.
 */
export class ArtifactCacheStore {
  readonly userId: string;
  syncCursor: string | null = null;
  connHash = '';
  /** Authoritative global tile coverage map (key = "z/x/y") */
  tiles = new Map<string, ArtifactTileRecord>();
  /** Filtered cluster summaries ONLY for unsplit dense tiles on non-global tabs */
  filteredClusters = new Map<string, ArtifactTileClusterSummary | 'empty'>();
  /** Deduplicated normalized pins map (key = artifact UUID) */
  pins = new Map<string, CachedArtifactPin>();
  /** Deduplicated author profiles map (key = user UUID) */
  authors = new Map<string, ArtifactAuthor>();

  private persistTimer: number | null = null;
  private hydrated = false;

  constructor(userId: string) {
    this.userId = userId;
  }

  private get storageKey(): string {
    return `user:${this.userId}`;
  }

  get hasData(): boolean {
    return this.tiles.size > 0;
  }

  async hydrate(): Promise<boolean> {
    if (this.hydrated) return this.hasData;
    this.hydrated = true;

    const snap = await idbRead(this.storageKey);
    if (!snap || snap.schemaVersion !== CACHE_SCHEMA_VERSION || snap.userId !== this.userId) {
      return false;
    }

    this.syncCursor = snap.syncCursor || null;
    this.connHash = snap.connHash || '';
    this.tiles.clear();
    this.pins.clear();
    this.authors.clear();
    this.filteredClusters.clear();

    for (const t of snap.tiles || []) {
      this.tiles.set(t.key, t);
    }
    for (const p of snap.pins || []) {
      this.pins.set(p.id, p);
    }
    for (const a of snap.authors || []) {
      this.authors.set(a.id, a);
    }
    return this.tiles.size > 0;
  }

  schedulePersist() {
    if (typeof window === 'undefined') return;
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
    }
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      this.evictLru();
      const snapshot: PersistedSnapshot = {
        schemaVersion: CACHE_SCHEMA_VERSION,
        userId: this.userId,
        syncCursor: this.syncCursor,
        connHash: this.connHash,
        tiles: Array.from(this.tiles.values()),
        pins: Array.from(this.pins.values()),
        authors: Array.from(this.authors.values()),
      };
      void idbWrite(this.storageKey, snapshot);
    }, 350);
  }

  async clearAll(): Promise<void> {
    if (this.persistTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.syncCursor = null;
    this.connHash = '';
    this.tiles.clear();
    this.filteredClusters.clear();
    this.pins.clear();
    this.authors.clear();
    await idbDelete(this.storageKey);
  }

  /**
   * Finds the covering authoritative leaf/empty tile for a coord, checking self then ancestors.
   */
  private findCoveringLeaf(z: number, x: number, y: number): ArtifactTileRecord | null {
    const direct = this.tiles.get(tileKey(z, x, y));
    if (direct && (direct.mode === 'p' || direct.mode === 'e')) {
      return direct;
    }
    const ancestors = getAncestorCoords(z, x, y);
    for (let i = 0; i < ancestors.length; i++) {
      const a = ancestors[i];
      const rec = this.tiles.get(tileKey(a.z, a.x, a.y));
      if (rec && (rec.mode === 'p' || rec.mode === 'e')) {
        return rec;
      }
    }
    return null;
  }

  /**
   * Recursively checks if all 4 children of a dense 'c' tile are already resolved in cache.
   * When zooming back out over a city you already expanded, this reuses finer cached tiles!
   */
  private collectResolvedChildren(
    z: number,
    x: number,
    y: number,
    now: number,
    pinRanges: Array<{ lo: number; hi: number }>,
    serverClusters: ArtifactTileClusterSummary[],
    filter: ArtifactFilter,
    missingFilteredTiles: ArtifactTileCoord[],
    depthLeft: number
  ): boolean {
    if (depthLeft <= 0 || z >= MAX_TILE_ZOOM) return false;
    const children = getChildCoords(z, x, y);
    if (children.length !== 4) return false;

    const childRanges: Array<{ lo: number; hi: number }> = [];
    const childClusters: ArtifactTileClusterSummary[] = [];
    const childMissingFiltered: ArtifactTileCoord[] = [];

    for (const ch of children) {
      const k = tileKey(ch.z, ch.x, ch.y);
      const rec = this.tiles.get(k);
      if (!rec) return false;
      rec.lastUsedAt = now;

      if (rec.mode === 'e') continue;
      if (rec.mode === 'p') {
        childRanges.push(getTileCodeRange(ch.z, ch.x, ch.y));
        continue;
      }
      // rec.mode === 'c'
      const expanded = this.collectResolvedChildren(
        ch.z,
        ch.x,
        ch.y,
        now,
        childRanges,
        childClusters,
        filter,
        childMissingFiltered,
        depthLeft - 1
      );
      if (!expanded) {
        if (filter === 'global') {
          if (rec.cluster) childClusters.push(rec.cluster);
        } else {
          const fk = `${filter}:${k}`;
          const cachedFiltered = this.filteredClusters.get(fk);
          if (cachedFiltered === undefined) {
            childMissingFiltered.push(ch);
          } else if (cachedFiltered !== 'empty') {
            childClusters.push(cachedFiltered);
          }
        }
      }
    }

    pinRanges.push(...childRanges);
    serverClusters.push(...childClusters);
    missingFilteredTiles.push(...childMissingFiltered);
    return true;
  }

  /**
   * Returns true if any descendant tile strictly below (z, x, y) exists in the global cache
   * within maxDepth levels. Used on zoom-out to avoid refetching already-cached center tiles.
   */
  private hasCachedDescendant(z: number, x: number, y: number, maxDepth: number): boolean {
    if (maxDepth <= 0 || z >= MAX_TILE_ZOOM) return false;
    const children = getChildCoords(z, x, y);
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      if (this.tiles.has(tileKey(ch.z, ch.x, ch.y))) return true;
      if (this.hasCachedDescendant(ch.z, ch.x, ch.y, maxDepth - 1)) return true;
    }
    return false;
  }

  /**
   * Recursively resolves a missing parent tile into its cached children + ONLY the uncached
   * outer sibling tiles, avoiding redundant zoom-out refetches without exceeding fetch budget.
   */
  private expandPartialParent(
    t: ArtifactTileCoord,
    now: number,
    filter: ArtifactFilter,
    depthLeft: number,
    pinRanges: Array<{ lo: number; hi: number }>,
    serverClusters: ArtifactTileClusterSummary[],
    missingGlobalTiles: ArtifactTileCoord[],
    missingFilteredTiles: ArtifactTileCoord[],
    seenMissingGlobal: Set<string>,
    seenMissingFiltered: Set<string>
  ): boolean {
    if (depthLeft <= 0 || t.z >= MAX_TILE_ZOOM) return false;
    if (!this.hasCachedDescendant(t.z, t.x, t.y, depthLeft)) return false;

    const children = getChildCoords(t.z, t.x, t.y);
    const localPinRanges: Array<{ lo: number; hi: number }> = [];
    const localServerClusters: ArtifactTileClusterSummary[] = [];
    const localMissingGlobal: ArtifactTileCoord[] = [];
    const localMissingFiltered: ArtifactTileCoord[] = [];
    const localSeenGlobal = new Set<string>();
    const localSeenFiltered = new Set<string>();

    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      const ck = tileKey(ch.z, ch.x, ch.y);
      const leaf = this.findCoveringLeaf(ch.z, ch.x, ch.y);
      if (leaf) {
        leaf.lastUsedAt = now;
        if (leaf.mode === 'p') {
          localPinRanges.push(getTileCodeRange(ch.z, ch.x, ch.y));
        }
        continue;
      }

      const direct = this.tiles.get(ck);
      if (direct && direct.mode === 'c') {
        direct.lastUsedAt = now;
        const expanded = this.collectResolvedChildren(
          ch.z,
          ch.x,
          ch.y,
          now,
          localPinRanges,
          localServerClusters,
          filter,
          localMissingFiltered,
          2
        );
        if (!expanded) {
          if (filter === 'global') {
            if (direct.cluster) localServerClusters.push(direct.cluster);
          } else {
            const fk = `${filter}:${ck}`;
            const cachedFiltered = this.filteredClusters.get(fk);
            if (cachedFiltered === undefined) {
              if (!seenMissingFiltered.has(fk) && !localSeenFiltered.has(fk)) {
                localSeenFiltered.add(fk);
                localMissingFiltered.push(ch);
              }
            } else if (cachedFiltered !== 'empty') {
              localServerClusters.push(cachedFiltered);
            }
          }
        }
        continue;
      }

      // Recurse one more level if this child itself partially contains cached tiles
      if (
        depthLeft > 1 &&
        this.expandPartialParent(
          ch,
          now,
          filter,
          depthLeft - 1,
          localPinRanges,
          localServerClusters,
          localMissingGlobal,
          localMissingFiltered,
          localSeenGlobal,
          localSeenFiltered
        )
      ) {
        continue;
      }

      if (!seenMissingGlobal.has(ck) && !localSeenGlobal.has(ck)) {
        localSeenGlobal.add(ck);
        localMissingGlobal.push(ch);
      }
    }

    // Keep zoom-out request count bounded (if exploding past cap, fall back to fetching parent tile once)
    if (missingGlobalTiles.length + localMissingGlobal.length > 24) {
      return false;
    }

    pinRanges.push(...localPinRanges);
    serverClusters.push(...localServerClusters);
    for (const mg of localMissingGlobal) {
      const mk = tileKey(mg.z, mg.x, mg.y);
      if (!seenMissingGlobal.has(mk)) {
        seenMissingGlobal.add(mk);
        missingGlobalTiles.push(mg);
      }
    }
    for (const mf of localMissingFiltered) {
      const fk = `${filter}:${tileKey(mf.z, mf.x, mf.y)}`;
      if (!seenMissingFiltered.has(fk)) {
        seenMissingFiltered.add(fk);
        missingFilteredTiles.push(mf);
      }
    }
    return true;
  }

  /**
   * Resolves a viewport tile list against cached tiles & pins.
   * Returns exact pins, unsplit server clusters, and ONLY the truly missing tiles to fetch.
   */
  resolveViewport(viewportTiles: ArtifactTileCoord[], filter: ArtifactFilter): ViewportResolution {
    const now = Date.now();
    const pinRanges: Array<{ lo: number; hi: number }> = [];
    const serverClusters: ArtifactTileClusterSummary[] = [];
    const missingGlobalTiles: ArtifactTileCoord[] = [];
    const missingFilteredTiles: ArtifactTileCoord[] = [];
    const seenMissingGlobal = new Set<string>();
    const seenMissingFiltered = new Set<string>();

    for (let i = 0; i < viewportTiles.length; i++) {
      const t = viewportTiles[i];
      const k = tileKey(t.z, t.x, t.y);

      const leaf = this.findCoveringLeaf(t.z, t.x, t.y);
      if (leaf) {
        leaf.lastUsedAt = now;
        if (leaf.mode === 'p') {
          pinRanges.push(getTileCodeRange(t.z, t.x, t.y));
        }
        continue;
      }

      const direct = this.tiles.get(k);
      if (direct && direct.mode === 'c') {
        direct.lastUsedAt = now;
        const usedChildren = this.collectResolvedChildren(
          t.z,
          t.x,
          t.y,
          now,
          pinRanges,
          serverClusters,
          filter,
          missingFilteredTiles,
          3
        );
        if (!usedChildren) {
          if (filter === 'global') {
            if (direct.cluster) serverClusters.push(direct.cluster);
          } else {
            const fk = `${filter}:${k}`;
            const cachedFiltered = this.filteredClusters.get(fk);
            if (cachedFiltered === undefined) {
              if (!seenMissingFiltered.has(fk)) {
                seenMissingFiltered.add(fk);
                missingFilteredTiles.push(t);
              }
            } else if (cachedFiltered !== 'empty') {
              serverClusters.push(cachedFiltered);
            }
          }
        }
        continue;
      }

      // Zoom-out optimization: reuse cached child tiles and fetch only the outer missing siblings
      if (
        this.expandPartialParent(
          t,
          now,
          filter,
          2,
          pinRanges,
          serverClusters,
          missingGlobalTiles,
          missingFilteredTiles,
          seenMissingGlobal,
          seenMissingFiltered
        )
      ) {
        continue;
      }

      if (!seenMissingGlobal.has(k)) {
        seenMissingGlobal.add(k);
        missingGlobalTiles.push(t);
      }
    }

    // Collect deduplicated pins inside covered leaf ranges matching active filter
    const coveredPins: CachedArtifactPin[] = [];
    if (pinRanges.length > 0 && this.pins.size > 0) {
      this.pins.forEach((pin) => {
        if (!pinMatchesFilter(pin, filter, this.userId)) return;
        for (let i = 0; i < pinRanges.length; i++) {
          const r = pinRanges[i];
          if (pin.tile_code >= r.lo && pin.tile_code <= r.hi) {
            coveredPins.push(pin);
            break;
          }
        }
      });
    }

    return {
      coveredPins,
      serverClusters,
      missingGlobalTiles,
      missingFilteredTiles,
    };
  }

  /**
   * Merges a tile fetch response into either the global store or filtered dense-cluster cache.
   */
  applyTileBatch(batch: ArtifactTileBatchResponse, filter: ArtifactFilter) {
    const now = Date.now();
    // Set initial syncCursor only if we don't already have one (delta sync owns cursor advancing)
    if (!this.syncCursor && batch.cursor) {
      this.syncCursor = batch.cursor;
    }
    if (batch.ch) {
      this.connHash = batch.ch;
    }

    if (batch.a) {
      for (const [uid, tuple] of Object.entries(batch.a)) {
        this.authors.set(uid, authorFromTuple(uid, tuple));
      }
    }

    if (filter === 'global') {
      for (const item of batch.t || []) {
        this.applyGlobalTileItem(item, now);
      }
      this.schedulePersist();
    } else {
      // Filtered fetch is ONLY for unsplit dense tiles; cache summary per filter
      for (const item of batch.t || []) {
        const k = tileKey(item.z, item.x, item.y);
        const fk = `${filter}:${k}`;
        if (item.m === 'e') {
          this.filteredClusters.set(fk, 'empty');
        } else if (item.m === 'c') {
          this.filteredClusters.set(fk, {
            z: item.z,
            x: item.x,
            y: item.y,
            key: k,
            count: item.c ?? 0,
            lat: item.lat ?? 0,
            lng: item.lng ?? 0,
            minLat: item.minLat ?? 0,
            minLng: item.minLng ?? 0,
            maxLat: item.maxLat ?? 0,
            maxLng: item.maxLng ?? 0,
            hasLocked: Boolean(item.hl),
          });
        } else if (item.m === 'p' && item.pins) {
          // If filtered tile happens to have <= 16 pins (e.g. only 2 of my pins inside a 200-pin global tile),
          // summarize those filtered pins without polluting global pin coverage!
          if (item.pins.length === 0) {
            this.filteredClusters.set(fk, 'empty');
          } else {
            let sumLat = 0;
            let sumLng = 0;
            let minLat = 90;
            let minLng = 180;
            let maxLat = -90;
            let maxLng = -180;
            let hasLocked = false;
            for (const pt of item.pins) {
              const p = pinFromTuple(pt);
              sumLat += p.lat;
              sumLng += p.lng;
              minLat = Math.min(minLat, p.lat);
              minLng = Math.min(minLng, p.lng);
              maxLat = Math.max(maxLat, p.lat);
              maxLng = Math.max(maxLng, p.lng);
              hasLocked = hasLocked || p.is_geo_locked;
            }
            const n = item.pins.length;
            this.filteredClusters.set(fk, {
              z: item.z,
              x: item.x,
              y: item.y,
              key: k,
              count: n,
              lat: sumLat / n,
              lng: sumLng / n,
              minLat,
              minLng,
              maxLat,
              maxLng,
              hasLocked,
            });
          }
        }
      }
    }
  }

  private applyGlobalTileItem(item: ArtifactTileResponseItem, now: number) {
    const k = tileKey(item.z, item.x, item.y);

    if (item.m === 'e') {
      this.tiles.set(k, {
        z: item.z,
        x: item.x,
        y: item.y,
        key: k,
        mode: 'e',
        lastUsedAt: now,
      });
      return;
    }

    if (item.m === 'p') {
      this.tiles.set(k, {
        z: item.z,
        x: item.x,
        y: item.y,
        key: k,
        mode: 'p',
        capped: Boolean(item.cap),
        lastUsedAt: now,
      });
      for (const tuple of item.pins || []) {
        const pin = pinFromTuple(tuple);
        this.pins.set(pin.id, pin);
      }
      return;
    }

    // item.m === 'c' (dense server cluster)
    this.tiles.set(k, {
      z: item.z,
      x: item.x,
      y: item.y,
      key: k,
      mode: 'c',
      cluster: {
        z: item.z,
        x: item.x,
        y: item.y,
        key: k,
        count: item.c ?? 0,
        lat: item.lat ?? 0,
        lng: item.lng ?? 0,
        minLat: item.minLat ?? 0,
        minLng: item.minLng ?? 0,
        maxLat: item.maxLat ?? 0,
        maxLng: item.maxLng ?? 0,
        hasLocked: Boolean(item.hl),
      },
      lastUsedAt: now,
    });
  }

  /**
   * Prepares compact non-overlapping tile lists for sync_artifacts_delta.
   * Includes EMPTY cached tiles so newly dropped artifacts in previously empty areas are caught!
   */
  getSyncTileLists(): {
    pinTiles: [number, number, number][];
    clusterTiles: [number, number, number][];
  } {
    const sorted = Array.from(this.tiles.values()).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    const pinTiles: [number, number, number][] = [];
    const clusterTiles: [number, number, number][] = [];

    for (const rec of sorted) {
      if (rec.mode === 'p' || rec.mode === 'e') {
        if (pinTiles.length < MAX_SYNC_PIN_TILES) {
          pinTiles.push([rec.z, rec.x, rec.y]);
        }
      } else if (rec.mode === 'c') {
        if (clusterTiles.length < MAX_SYNC_CLUSTER_TILES) {
          clusterTiles.push([rec.z, rec.x, rec.y]);
        }
      }
    }

    return { pinTiles, clusterTiles };
  }

  /**
   * Applies server delta response. Returns flags telling the view whether to re-fetch visible tiles.
   */
  applyDelta(delta: ArtifactDeltaResponse): {
    needsResync: boolean;
    connectionsChanged: boolean;
    changed: boolean;
  } {
    const now = Date.now();

    if (delta.mode === 'resync') {
      this.tiles.clear();
      this.filteredClusters.clear();
      this.pins.clear();
      this.syncCursor = delta.cursor;
      this.connHash = delta.ch || '';
      this.schedulePersist();
      return { needsResync: true, connectionsChanged: Boolean(delta.cc), changed: true };
    }

    let changed = false;

    if (delta.cc) {
      // Viewer's connections changed (unfriend / new friend):
      // Keep public pins cached; drop non-public pins owned by others & invalidate filtered summaries.
      this.pins.forEach((pin, id) => {
        if (pin.user_id !== this.userId && pin.visibility_mode !== 'public') {
          this.pins.delete(id);
          changed = true;
        }
      });
      this.filteredClusters.clear();
      // Drop leaf/empty tile markers so visible viewport fetches fresh connection-authorized pins
      this.tiles.clear();
      this.syncCursor = delta.cursor;
      this.connHash = delta.ch || '';
      this.schedulePersist();
      return { needsResync: true, connectionsChanged: true, changed: true };
    }

    if (delta.ch) {
      this.connHash = delta.ch;
    }

    // 1. Apply authors first
    if (delta.a) {
      for (const [uid, tuple] of Object.entries(delta.a)) {
        this.authors.set(uid, authorFromTuple(uid, tuple));
      }
    }

    // 2. Apply deletions & visibility revocations BEFORE upserts
    if (delta.d && delta.d.length > 0) {
      for (const id of delta.d) {
        if (this.pins.delete(id)) {
          changed = true;
        }
      }
      // Clear filtered cluster summaries if any pin was deleted/revoked
      if (changed) {
        this.filteredClusters.clear();
      }
    }

    // 3. Apply created/edited pin upserts
    if (delta.u && delta.u.length > 0) {
      for (const tuple of delta.u) {
        const pin = pinFromTuple(tuple);
        this.pins.set(pin.id, pin);
        changed = true;

        // If this pin landed inside a previously EMPTY ('e') tile, upgrade that tile to 'p'!
        this.tiles.forEach((rec) => {
          if (rec.mode === 'e') {
            const { lo, hi } = getTileCodeRange(rec.z, rec.x, rec.y);
            if (pin.tile_code >= lo && pin.tile_code <= hi) {
              rec.mode = 'p';
              rec.lastUsedAt = now;
            }
          }
        });
      }
      this.filteredClusters.clear();
    }

    // 4. Apply updated dense server cluster summaries (or cluster -> pins / empty promotions!)
    if (delta.c && delta.c.length > 0) {
      for (const item of delta.c) {
        this.applyGlobalTileItem(item, now);
        // Drop stale filtered summaries for that tile
        const k = tileKey(item.z, item.x, item.y);
        this.filteredClusters.delete(`connections:${k}`);
        this.filteredClusters.delete(`mine:${k}`);
        this.filteredClusters.delete(`locked:${k}`);
        changed = true;
      }
    }

    // Always advance cursor to server-issued timestamp
    this.syncCursor = delta.cursor;
    if (changed) {
      this.schedulePersist();
    }

    return { needsResync: false, connectionsChanged: false, changed };
  }

  /**
   * Optimistically adds a newly created artifact to local cache without refetching.
   * Intentionally does NOT advance syncCursor so delta check still catches concurrent updates.
   */
  applyLocalCreate(params: {
    id: string;
    lat: number;
    lng: number;
    visibility_mode: ArtifactVisibilityMode;
    is_geo_locked: boolean;
    unlock_radius_meters: number;
    created_at?: string;
    updated_at?: string;
    author?: ArtifactAuthor;
  }) {
    const nowIso = new Date().toISOString();
    const tile_code = computeTileCode(params.lat, params.lng);
    const pin: CachedArtifactPin = {
      id: params.id,
      user_id: this.userId,
      lat: params.lat,
      lng: params.lng,
      visibility_mode: params.visibility_mode,
      is_geo_locked: params.is_geo_locked,
      unlock_radius_meters: params.unlock_radius_meters,
      is_conn: false,
      created_at: params.created_at || nowIso,
      updated_at: params.updated_at || nowIso,
      tile_code,
    };

    if (params.author) {
      this.authors.set(params.author.id, params.author);
    }

    let leafTile: ArtifactTileRecord | null = null;
    let denseTile: ArtifactTileRecord | null = null;
    this.tiles.forEach((rec) => {
      const { lo, hi } = getTileCodeRange(rec.z, rec.x, rec.y);
      if (tile_code < lo || tile_code > hi) return;
      if (rec.mode === 'p' || rec.mode === 'e') {
        if (!leafTile || rec.z > leafTile.z) leafTile = rec;
      } else if (rec.mode === 'c') {
        if (!denseTile || rec.z > denseTile.z) denseTile = rec;
      }
    });

    // Always insert into pins when a leaf/empty tile covers it (or when no tile covers it yet)
    if (leafTile) {
      this.pins.set(pin.id, pin);
      if (leafTile.mode === 'e') {
        leafTile.mode = 'p';
      }
    } else if (denseTile && denseTile.cluster) {
      // Only dense server cluster covers this spot: bump its summary in place
      const c = denseTile.cluster;
      const nextCount = c.count + 1;
      c.lat = (c.lat * c.count + pin.lat) / nextCount;
      c.lng = (c.lng * c.count + pin.lng) / nextCount;
      c.count = nextCount;
      c.minLat = Math.min(c.minLat, pin.lat);
      c.minLng = Math.min(c.minLng, pin.lng);
      c.maxLat = Math.max(c.maxLat, pin.lat);
      c.maxLng = Math.max(c.maxLng, pin.lng);
      c.hasLocked = c.hasLocked || pin.is_geo_locked;
      this.filteredClusters.delete(`mine:${denseTile.key}`);
      this.filteredClusters.delete(`locked:${denseTile.key}`);
    } else {
      this.pins.set(pin.id, pin);
    }

    this.schedulePersist();
  }

  /**
   * Optimistically patches an edited artifact (immutable location).
   * Intentionally does NOT advance syncCursor.
   */
  applyLocalEdit(
    id: string,
    patch: {
      visibility_mode?: ArtifactVisibilityMode;
      is_geo_locked?: boolean;
      unlock_radius_meters?: number;
      updated_at?: string;
    }
  ) {
    const existing = this.pins.get(id);
    if (!existing) return;
    this.pins.set(id, {
      ...existing,
      visibility_mode: patch.visibility_mode ?? existing.visibility_mode,
      is_geo_locked: patch.is_geo_locked ?? existing.is_geo_locked,
      unlock_radius_meters: patch.unlock_radius_meters ?? existing.unlock_radius_meters,
      updated_at: patch.updated_at ?? new Date().toISOString(),
    });
    this.filteredClusters.clear();
    this.schedulePersist();
  }

  /**
   * Optimistically removes a deleted/missing artifact from local cache.
   * Intentionally does NOT advance syncCursor.
   */
  applyLocalDelete(id: string) {
    const removed = this.pins.get(id);
    if (removed) {
      this.pins.delete(id);
      this.filteredClusters.clear();
      this.schedulePersist();
      return;
    }
    this.filteredClusters.clear();
  }

  private evictLru() {
    if (this.tiles.size <= MAX_CACHED_TILES) return;
    const sorted = Array.from(this.tiles.values()).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const toRemove = sorted.length - MAX_CACHED_TILES;
    for (let i = 0; i < toRemove; i++) {
      this.tiles.delete(sorted[i].key);
    }

    // Prune pins no longer covered by any remaining 'p' tile
    const leafRanges: Array<{ lo: number; hi: number }> = [];
    this.tiles.forEach((rec) => {
      if (rec.mode === 'p') {
        leafRanges.push(getTileCodeRange(rec.z, rec.x, rec.y));
      }
    });

    this.pins.forEach((pin, id) => {
      let covered = false;
      for (let i = 0; i < leafRanges.length; i++) {
        const r = leafRanges[i];
        if (pin.tile_code >= r.lo && pin.tile_code <= r.hi) {
          covered = true;
          break;
        }
      }
      if (!covered) this.pins.delete(id);
    });
  }
}
