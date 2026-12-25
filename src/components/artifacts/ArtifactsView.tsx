import React, { useEffect, useRef, useState, useCallback } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { motion, AnimatePresence } from 'motion/react';
import { Plus, LocateFixed, Info, Layers } from 'lucide-react';
import toast from 'react-hot-toast';
import { supabase } from '@/src/lib/supabase';
import {
  ArtifactDetail,
  ArtifactFilter,
  ArtifactMapItem,
  ArtifactPinItem,
  ArtifactTileBatchResponse,
  ArtifactTileCoord,
  ArtifactDeltaResponse,
  ArtifactVisibilityMode,
} from '@/src/types';
import { formatClusterCount, isValidHttpUrl, stripEmail } from '@/src/lib/artifacts';
import { GeoBounds, getViewportTiles, haversineMeters, tileKey } from '@/src/lib/artifactTiles';
import { ArtifactCacheStore } from '@/src/lib/artifactCache';
import {
  buildRenderableMapItems,
  isRenderableCluster,
  quantizeClusterZoom,
  RenderableClusterItem,
  RenderableMapItem,
} from '@/src/lib/artifactClusterer';
import CreateArtifactModal, { ArtifactDraft } from './CreateArtifactModal';
import ArtifactDetailSheet from './ArtifactDetailSheet';

interface ArtifactsViewProps {
  currentUserId: string;
  isActive: boolean;
  onUserClick: (userId: string) => void;
}

type MapTheme = 'dark' | 'satellite';

const DEFAULT_CENTER: [number, number] = [0, 20];
const DEFAULT_USER_ZOOM = 13.5;
const DEFAULT_WORLD_ZOOM = 2.4;
const LEGACY_BOUNDS_PAD_RATIO = 0.6;
const LOCAL_RENDER_PAD_RATIO = 0.45;
const MOVEEND_DEBOUNCE_MS = 120;
const LAST_COORDS_STORAGE_KEY = 'socium_artifacts_last_coords';
const MAP_THEME_STORAGE_KEY = 'socium_artifacts_map_theme';
const SATELLITE_LAYER_ID = 'socium-satellite-base';
const SATELLITE_SOURCE_ID = 'socium-esri-satellite';

const OPENFREEMAP_DARK_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

const FILTERS: { id: ArtifactFilter; label: string }[] = [
  { id: 'global', label: 'Global' },
  { id: 'connections', label: 'Connections' },
  { id: 'mine', label: 'Mine' },
  { id: 'locked', label: 'Locked' },
];

let cachedBaseStylePromise: Promise<maplibregl.StyleSpecification> | null = null;

/**
 * Loads the authentic OpenFreeMap dark vector style (exact rgb(12,12,12) base,
 * rgb(27,27,29) water, rgb(32,32,32) parks, rgb(10,10,10) buildings, casing+core
 * roads, and muted gray typography) and mounts the Esri satellite raster layer
 * inside the same style with visibility toggled on demand. This avoids calling
 * setStyle() on theme switches, eliminating redundant tile/sprite/glyph fetches.
 */
function loadUnifiedMapStyle(initialTheme: MapTheme): Promise<maplibregl.StyleSpecification> {
  if (!cachedBaseStylePromise) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 12000);
    cachedBaseStylePromise = fetch(OPENFREEMAP_DARK_STYLE_URL, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`Map style request failed (${res.status})`);
        return res.json();
      })
      .then((raw: maplibregl.StyleSpecification) => {
        const removedDashedLayers = new Set([
          'highway_path',
          'railway_transit',
          'railway_transit_dashline',
          'railway_minor',
          'railway_minor_dashline',
          'railway',
          'railway_dashline',
        ]);
        const layers = (Array.isArray(raw.layers) ? raw.layers : [])
          .filter((layer: any) => !removedDashedLayers.has(layer?.id))
          .map((layer: any) => {
            if (layer?.paint && 'line-dasharray' in layer.paint && layer?.['source-layer'] === 'transportation') {
              const nextPaint = { ...layer.paint };
              delete nextPaint['line-dasharray'];
              return { ...layer, paint: nextPaint };
            }
            return layer;
          });
        const usedSources = new Set(layers.map((l: any) => l.source).filter(Boolean));
        const sources: Record<string, any> = {};
        for (const [key, value] of Object.entries(raw.sources || {})) {
          if (usedSources.has(key)) sources[key] = value;
        }

        sources[SATELLITE_SOURCE_ID] = {
          type: 'raster',
          tiles: [
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
          ],
          tileSize: 256,
          maxzoom: 19,
        };

        return {
          ...raw,
          sources,
          layers: [
            ...layers,
            {
              id: SATELLITE_LAYER_ID,
              type: 'raster',
              source: SATELLITE_SOURCE_ID,
              layout: {
                visibility: 'none',
              },
              paint: {
                'raster-brightness-max': 0.92,
                'raster-contrast': 0.08,
                'raster-saturation': -0.06,
              },
            },
          ] as maplibregl.StyleSpecification['layers'],
        };
      })
      .catch((err) => {
        cachedBaseStylePromise = null;
        throw err;
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
      });
  }

  return cachedBaseStylePromise.then((base) => ({
    ...base,
    layers: base.layers.map((layer) =>
      layer.id === SATELLITE_LAYER_ID
        ? {
            ...layer,
            layout: {
              ...(layer as any).layout,
              visibility: initialTheme === 'satellite' ? 'visible' : 'none',
            },
          }
        : layer
    ) as maplibregl.StyleSpecification['layers'],
  }));
}

function readCachedCoords(): { lat: number; lng: number } | null {
  try {
    const raw = localStorage.getItem(LAST_COORDS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.lat === 'number' &&
      typeof parsed?.lng === 'number' &&
      parsed.lat >= -90 &&
      parsed.lat <= 90 &&
      parsed.lng >= -180 &&
      parsed.lng <= 180
    ) {
      return { lat: parsed.lat, lng: parsed.lng };
    }
  } catch {}
  return null;
}

function saveCachedCoords(coords: { lat: number; lng: number }) {
  try {
    localStorage.setItem(LAST_COORDS_STORAGE_KEY, JSON.stringify(coords));
  } catch {}
}

function readSavedTheme(): MapTheme {
  try {
    const raw = localStorage.getItem(MAP_THEME_STORAGE_KEY);
    if (raw === 'satellite') return 'satellite';
  } catch {}
  return 'dark';
}

function getViewportBounds(map: maplibregl.Map): GeoBounds {
  const b = map.getBounds();
  return {
    minLat: Math.max(-85, b.getSouth()),
    maxLat: Math.min(85, b.getNorth()),
    minLng: b.getWest(),
    maxLng: b.getEast(),
  };
}

function padBounds(bounds: GeoBounds, ratio: number): GeoBounds {
  const latSpan = Math.max(0.002, bounds.maxLat - bounds.minLat);
  const lngSpan = Math.max(0.002, bounds.maxLng - bounds.minLng);
  const latPad = latSpan * ratio;
  const lngPad = lngSpan * ratio;
  const minLng = bounds.minLng - lngPad;
  const maxLng = bounds.maxLng + lngPad;

  const normalizedSpan = maxLng - minLng;
  return {
    minLat: Math.max(-85, bounds.minLat - latPad),
    maxLat: Math.min(85, bounds.maxLat + latPad),
    minLng: normalizedSpan >= 358 ? -180 : Math.max(-180, minLng),
    maxLng: normalizedSpan >= 358 ? 180 : Math.min(180, maxLng),
  };
}

function isLegacyBoundsContained(inner: GeoBounds, outer: GeoBounds): boolean {
  if (outer.minLng <= -179.9 && outer.maxLng >= 179.9) {
    return inner.minLat >= outer.minLat && inner.maxLat <= outer.maxLat;
  }
  return (
    inner.minLat >= outer.minLat &&
    inner.maxLat <= outer.maxLat &&
    inner.minLng >= outer.minLng &&
    inner.maxLng <= outer.maxLng
  );
}

function isRpcMissingError(error: any): boolean {
  return error?.code === '42883' || error?.code === '42P01' || error?.code === 'PGRST202';
}

function makeRenderSignature(item: RenderableMapItem, currentUserId: string): { key: string; sig: string } {
  if (isRenderableCluster(item)) {
    return {
      key: `c:${item.cluster_id}`,
      sig: `c|${item.count}|${item.has_locked ? 1 : 0}|${item.is_server_cluster ? 1 : 0}|${item.lat.toFixed(5)}|${item.lng.toFixed(5)}`,
    };
  }
  const isOwn = item.user_id === currentUserId ? 1 : 0;
  const avatar = item.author?.avatar_url || '';
  const name = item.author?.full_name || item.author?.username || '';
  return {
    key: `p:${item.id}`,
    sig: `p|${isOwn}|${item.is_geo_locked ? 1 : 0}|${item.is_unlocked ? 1 : 0}|${avatar}|${name}|${item.lat.toFixed(6)}|${item.lng.toFixed(6)}`,
  };
}

function createLockSvgElement(isUnlocked: boolean, size = 14): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('x', '3');
  rect.setAttribute('y', '11');
  rect.setAttribute('width', '18');
  rect.setAttribute('height', '11');
  rect.setAttribute('rx', '2');
  rect.setAttribute('ry', '2');
  svg.appendChild(rect);

  const path = document.createElementNS(ns, 'path');
  path.setAttribute(
    'd',
    isUnlocked ? 'M7 11V7a5 5 0 0 1 9.9-1' : 'M7 11V7a5 5 0 0 1 10 0v4'
  );
  svg.appendChild(path);

  return svg;
}

const TRANSPARENT_PIXEL = {
  width: 1,
  height: 1,
  data: new Uint8Array([0, 0, 0, 0]),
};

export default function ArtifactsView({
  currentUserId,
  isActive,
  onUserClick,
}: ArtifactsViewProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markerMapRef = useRef<
    Map<
      string,
      {
        marker: maplibregl.Marker;
        sig: string;
        countSpan?: HTMLSpanElement;
        btn?: HTMLButtonElement;
        lockBadge?: HTMLDivElement | null;
        clusterRef?: { current: RenderableClusterItem };
      }
    >
  >(new Map());
  const userMarkerRef = useRef<maplibregl.Marker | null>(null);
  const moveDebounceRef = useRef<number | null>(null);
  const liveRenderRafRef = useRef<number | null>(null);
  const lastLiveRenderRef = useRef<{ bounds: GeoBounds; zoomStep: number; filter: ArtifactFilter } | null>(null);
  const hasInitialFetchedRef = useRef(false);
  const infoPopoverRef = useRef<HTMLDivElement | null>(null);

  // Hybrid quadtree cache & sync refs
  const cacheRef = useRef<ArtifactCacheStore>(new ArtifactCacheStore(currentUserId));
  const hydratedUserRef = useRef<string | null>(null);
  const inFlightGlobalTilesRef = useRef<Set<string>>(new Set());
  const inFlightFilteredTilesRef = useRef<Set<string>>(new Set());
  const activeTileRequestsRef = useRef(0);
  const deltaInFlightRef = useRef(false);
  const pendingDeltaSyncRef = useRef(false);
  const useLegacyRpcRef = useRef(false);
  const legacyCachedRef = useRef<{ bounds: GeoBounds; zoomBucket: number; filter: ArtifactFilter } | null>(null);
  const legacyRequestIdRef = useRef(0);
  const wasActiveRef = useRef(isActive);

  const [filter, setFilter] = useState<ArtifactFilter>('global');
  const filterRef = useRef<ArtifactFilter>('global');
  filterRef.current = filter;

  const [mapTheme, setMapTheme] = useState<MapTheme>(() => readSavedTheme());
  const mapThemeRef = useRef<MapTheme>(mapTheme);
  mapThemeRef.current = mapTheme;

  const [showInfoPopover, setShowInfoPopover] = useState(false);

  const [items, setItems] = useState<RenderableMapItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [setupMissing, setSetupMissing] = useState(false);
  const [userCoords, setUserCoords] = useState<{ lat: number; lng: number } | null>(() => readCachedCoords());
  const userCoordsRef = useRef<{ lat: number; lng: number } | null>(userCoords);
  userCoordsRef.current = userCoords;

  const [permissionState, setPermissionState] = useState<'checking' | 'prompt' | 'granted' | 'denied'>('checking');
  const [locating, setLocating] = useState(false);
  const promptedOnVisitRef = useRef(false);

  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [detailReloadToken, setDetailReloadToken] = useState(0);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createSnapshotCoords, setCreateSnapshotCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [artifactDraft, setArtifactDraft] = useState<ArtifactDraft | null>(null);
  const [editingArtifact, setEditingArtifact] = useState<ArtifactDetail | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);
  const [mapRetryKey, setMapRetryKey] = useState(0);

  // Close attribution popover when tapping outside
  useEffect(() => {
    if (!showInfoPopover) return;
    const handleOutside = (e: PointerEvent) => {
      if (infoPopoverRef.current && !infoPopoverRef.current.contains(e.target as Node)) {
        setShowInfoPopover(false);
      }
    };
    document.addEventListener('pointerdown', handleOutside);
    return () => document.removeEventListener('pointerdown', handleOutside);
  }, [showInfoPopover]);

  // Reset user-scoped cache cleanly if account switches
  useEffect(() => {
    if (cacheRef.current.userId !== currentUserId) {
      cacheRef.current = new ArtifactCacheStore(currentUserId);
      hydratedUserRef.current = null;
      inFlightGlobalTilesRef.current.clear();
      inFlightFilteredTilesRef.current.clear();
      legacyCachedRef.current = null;
      setItems([]);
    }
  }, [currentUserId]);

  const setTileLoading = useCallback((delta: number) => {
    activeTileRequestsRef.current = Math.max(0, activeTileRequestsRef.current + delta);
    setLoading(activeTileRequestsRef.current > 0 || deltaInFlightRef.current);
  }, []);

  /**
   * Recomputes on-screen clusters + pins purely from local normalized cache (0 RPCs).
   * Uses a single unified zoom step (quantizeClusterZoom) for BOTH live pinch-zoom and
   * post-gesture moveend so clusters NEVER jump or rearrange when fingers lift.
   */
  const renderFromCache = useCallback(
    (options?: { filterOverride?: ArtifactFilter; live?: boolean }) => {
      const map = mapRef.current;
      if (!map || useLegacyRpcRef.current) return;

      const activeFilter = options?.filterOverride ?? filterRef.current;
      const viewport = getViewportBounds(map);
      const clusterZoom = quantizeClusterZoom(map.getZoom());

      if (options?.live && lastLiveRenderRef.current) {
        const last = lastLiveRenderRef.current;
        if (
          last.filter === activeFilter &&
          last.zoomStep === clusterZoom &&
          isLegacyBoundsContained(viewport, last.bounds)
        ) {
          return;
        }
      }

      const renderBounds = padBounds(viewport, LOCAL_RENDER_PAD_RATIO);
      const { tiles } = getViewportTiles(renderBounds, clusterZoom, 36);
      const resolution = cacheRef.current.resolveViewport(tiles, activeFilter);

      lastLiveRenderRef.current = {
        bounds: renderBounds,
        zoomStep: clusterZoom,
        filter: activeFilter,
      };

      const renderable = buildRenderableMapItems({
        pins: resolution.coveredPins,
        serverClusters: resolution.serverClusters,
        authors: cacheRef.current.authors,
        mapZoom: clusterZoom,
        currentUserId,
        userCoords: userCoordsRef.current,
      });
      setItems(renderable);
    },
    [currentUserId]
  );

  /**
   * Legacy fallback only if MIGRATION_ARTIFACTS_SYNC.sql has not been executed yet.
   */
  const fetchLegacyBounds = useCallback(
    async (options?: { force?: boolean; filterOverride?: ArtifactFilter }) => {
      const map = mapRef.current;
      if (!map) return;

      const activeFilter = options?.filterOverride ?? filterRef.current;
      const viewport = getViewportBounds(map);
      const zoomBucket = Math.max(1, Math.min(20, Math.round(map.getZoom())));
      const cached = legacyCachedRef.current;

      if (
        !options?.force &&
        cached &&
        cached.filter === activeFilter &&
        cached.zoomBucket === zoomBucket &&
        isLegacyBoundsContained(viewport, cached.bounds)
      ) {
        return;
      }

      const padded = padBounds(viewport, LEGACY_BOUNDS_PAD_RATIO);
      const reqId = ++legacyRequestIdRef.current;
      setLoading(true);

      try {
        const coords = userCoordsRef.current;
        const { data, error } = await supabase.rpc('get_artifacts_in_bounds', {
          p_min_lat: padded.minLat,
          p_min_lng: padded.minLng,
          p_max_lat: padded.maxLat,
          p_max_lng: padded.maxLng,
          p_zoom: zoomBucket,
          p_filter: activeFilter,
          p_user_lat: coords?.lat ?? null,
          p_user_lng: coords?.lng ?? null,
        });

        if (reqId !== legacyRequestIdRef.current) return;

        if (error) {
          if (isRpcMissingError(error)) {
            setSetupMissing(true);
            setItems([]);
            return;
          }
          console.error('Error fetching artifacts:', error);
          return;
        }

        setSetupMissing(false);
        legacyCachedRef.current = { bounds: padded, zoomBucket, filter: activeFilter };
        const raw = Array.isArray(data) ? (data as ArtifactMapItem[]) : [];
        setItems(
          raw.map((item) =>
            item.kind === 'cluster'
              ? ({ ...item, is_server_cluster: true } as RenderableClusterItem)
              : item
          )
        );
      } catch (err) {
        if (reqId === legacyRequestIdRef.current) {
          console.error('Artifacts fetch failed:', err);
        }
      } finally {
        if (reqId === legacyRequestIdRef.current) {
          setLoading(false);
        }
      }
    },
    []
  );

  /**
   * Fetches ONLY uncached quadtree tiles inside the current viewport.
   * Sparse leaf tiles (<=16 pins) cache permanently so zooming deeper uses 0 RPCs.
   * Dense tiles (>16 pins) return ONE compact server cluster summary and split on zoom-in.
   */
  const fetchArtifactsForMap = useCallback(
    async (options?: { force?: boolean; filterOverride?: ArtifactFilter }) => {
      const map = mapRef.current;
      if (!map) return;

      if (useLegacyRpcRef.current) {
        await fetchLegacyBounds(options);
        return;
      }

      const activeFilter = options?.filterOverride ?? filterRef.current;
      const viewport = getViewportBounds(map);
      const mapZoom = map.getZoom();
      const { tiles } = getViewportTiles(viewport, mapZoom);

      const resolution = cacheRef.current.resolveViewport(tiles, activeFilter);

      // Instant 0ms overscanned render of whatever is already cached (never fetches padded tiles!)
      renderFromCache({ filterOverride: activeFilter });

      // Deduplicate against tiles already in flight
      const toFetchGlobal = resolution.missingGlobalTiles.filter((t) => {
        const k = tileKey(t.z, t.x, t.y);
        return options?.force || !inFlightGlobalTilesRef.current.has(k);
      });

      const toFetchFiltered =
        activeFilter !== 'global'
          ? resolution.missingFilteredTiles.filter((t) => {
              const fk = `${activeFilter}:${tileKey(t.z, t.x, t.y)}`;
              return options?.force || !inFlightFilteredTilesRef.current.has(fk);
            })
          : [];

      if (toFetchGlobal.length === 0 && toFetchFiltered.length === 0) {
        return;
      }

      const runTileBatch = async (batchTiles: ArtifactTileCoord[], batchFilter: ArtifactFilter) => {
        const inFlightSet =
          batchFilter === 'global' ? inFlightGlobalTilesRef.current : inFlightFilteredTilesRef.current;
        const keys = batchTiles.map((t) =>
          batchFilter === 'global' ? tileKey(t.z, t.x, t.y) : `${batchFilter}:${tileKey(t.z, t.x, t.y)}`
        );
        keys.forEach((k) => inFlightSet.add(k));
        setTileLoading(1);

        try {
          const payload = batchTiles.map((t) => [t.z, t.x, t.y]);
          const { data, error } = await supabase.rpc('get_artifacts_in_tiles', {
            p_tiles: payload,
            p_filter: batchFilter,
          });

          if (error) {
            if (isRpcMissingError(error)) {
              // Seamless fallback until MIGRATION_ARTIFACTS_SYNC.sql is run in Supabase
              useLegacyRpcRef.current = true;
              await fetchLegacyBounds({ force: true, filterOverride: filterRef.current });
              return;
            }
            console.error('Error fetching artifact tiles:', error);
            return;
          }

          setSetupMissing(false);
          if (data) {
            // Always merge downloaded tile data even if user panned away so bandwidth is never wasted
            cacheRef.current.applyTileBatch(data as ArtifactTileBatchResponse, batchFilter);
            renderFromCache();
          }
        } catch (err) {
          console.error('Artifacts tile fetch failed:', err);
        } finally {
          keys.forEach((k) => inFlightSet.delete(k));
          setTileLoading(-1);
        }
      };

      const promises: Promise<void>[] = [];
      if (toFetchGlobal.length > 0) {
        promises.push(runTileBatch(toFetchGlobal, 'global'));
      }
      if (toFetchFiltered.length > 0) {
        promises.push(runTileBatch(toFetchFiltered, activeFilter));
      }
      await Promise.all(promises);
    },
    [currentUserId, fetchLegacyBounds, renderFromCache, setTileLoading]
  );

  /**
   * Always-on lightweight delta sync triggered every time the user returns to Artifacts
   * or resumes the app while on Artifacts. NO cooldown — guarantees fresh data on return.
   */
  const runDeltaSync = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;

    if (useLegacyRpcRef.current) {
      await fetchLegacyBounds({ force: true });
      return;
    }

    const cache = cacheRef.current;
    if (!cache.syncCursor || !cache.hasData) {
      await fetchArtifactsForMap();
      return;
    }

    if (deltaInFlightRef.current) {
      pendingDeltaSyncRef.current = true;
      return;
    }

    deltaInFlightRef.current = true;
    setLoading(true);

    try {
      const { pinTiles, clusterTiles } = cache.getSyncTileLists();
      const { data, error } = await supabase.rpc('sync_artifacts_delta', {
        p_since: cache.syncCursor,
        p_conn_hash: cache.connHash,
        p_pin_tiles: pinTiles,
        p_cluster_tiles: clusterTiles,
      });

      if (error) {
        if (isRpcMissingError(error)) {
          useLegacyRpcRef.current = true;
          await fetchLegacyBounds({ force: true });
          return;
        }
        console.error('Artifacts delta sync error:', error);
        return;
      }

      if (data) {
        const result = cache.applyDelta(data as ArtifactDeltaResponse);
        if (result.needsResync) {
          // Retention window exceeded (>29 days) or connections list changed:
          // fetch ONLY currently visible tiles cleanly.
          await fetchArtifactsForMap({ force: true });
        } else if (result.changed) {
          renderFromCache();
        }
      }
    } catch (err) {
      console.error('Artifacts delta sync failed:', err);
    } finally {
      deltaInFlightRef.current = false;
      setLoading(activeTileRequestsRef.current > 0);

      if (pendingDeltaSyncRef.current) {
        pendingDeltaSyncRef.current = false;
        void runDeltaSync();
      }
    }
  }, [fetchArtifactsForMap, fetchLegacyBounds, renderFromCache]);

  // Mutable refs so MapLibre listeners always invoke latest callbacks
  const fetchArtifactsRef = useRef(fetchArtifactsForMap);
  fetchArtifactsRef.current = fetchArtifactsForMap;
  const runDeltaSyncRef = useRef(runDeltaSync);
  runDeltaSyncRef.current = runDeltaSync;
  const renderFromCacheRef = useRef(renderFromCache);
  renderFromCacheRef.current = renderFromCache;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  // Acquire fresh GPS coordinates smoothly and optionally center with north-up reset
  const requestUserLocation = useCallback(
    async (opts?: {
      flyTo?: boolean;
      zoom?: number;
      resetNorth?: boolean;
      silent?: boolean;
      maximumAge?: number;
    }): Promise<{ lat: number; lng: number } | null> => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        if (!opts?.silent) toast.error('Location is not supported on this device.');
        setPermissionState('denied');
        return null;
      }

      setLocating(true);
      return new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            const coords = {
              lat: pos.coords.latitude,
              lng: pos.coords.longitude,
            };
            setLocating(false);
            setPermissionState('granted');
            setUserCoords(coords);
            userCoordsRef.current = coords;
            saveCachedCoords(coords);

            if (opts?.flyTo && mapRef.current) {
              const targetZoom = opts.zoom ?? DEFAULT_USER_ZOOM;
              mapRef.current.flyTo({
                center: [coords.lng, coords.lat],
                zoom: targetZoom,
                ...(opts.resetNorth ? { bearing: 0, pitch: 0 } : {}),
                duration: 650,
                essential: true,
              });
            }
            resolve(coords);
          },
          (err) => {
            setLocating(false);
            if (err.code === err.PERMISSION_DENIED) {
              setPermissionState('denied');
              if (!opts?.silent) {
                toast.error('Location is blocked. Allow it in your browser or device settings, then tap again.');
              }
            } else if (!opts?.silent) {
              toast.error('Could not determine your location.');
            }
            resolve(null);
          },
          {
            enableHighAccuracy: true,
            timeout: 12000,
            maximumAge: opts?.maximumAge ?? 0,
          }
        );
      });
    },
    []
  );

  // Live GPS tracking while Artifacts is active + instant refresh on app reopen / foreground
  useEffect(() => {
    if (!isActive) {
      promptedOnVisitRef.current = false;
      return;
    }

    let mounted = true;
    let watchId: number | null = null;

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setPermissionState('denied');
      return;
    }

    const applyLiveCoords = (pos: GeolocationPosition) => {
      if (!mounted) return;
      const coords = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
      };
      setPermissionState('granted');
      setUserCoords(coords);
      userCoordsRef.current = coords;
      saveCachedCoords(coords);
    };

    const startWatch = () => {
      if (!mounted || watchId !== null) return;
      try {
        watchId = navigator.geolocation.watchPosition(
          applyLiveCoords,
          (err) => {
            if (!mounted) return;
            if (err.code === err.PERMISSION_DENIED) {
              setPermissionState('denied');
            }
          },
          {
            enableHighAccuracy: true,
            maximumAge: 1000,
            timeout: 15000,
          }
        );
      } catch {}
    };

    const triggerInitialLocate = () => {
      if (!mounted) return;
      if (!promptedOnVisitRef.current) {
        promptedOnVisitRef.current = true;
        requestUserLocation({ flyTo: true, zoom: DEFAULT_USER_ZOOM, silent: true, maximumAge: 0 });
      }
      startWatch();
    };

    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      navigator.permissions
        .query({ name: 'geolocation' as PermissionName })
        .then((status) => {
          if (!mounted) return;
          setPermissionState(status.state);
          status.onchange = () => {
            if (!mounted) return;
            setPermissionState(status.state);
            if (status.state === 'granted') {
              requestUserLocation({ flyTo: false, silent: true, maximumAge: 0 });
              startWatch();
            }
          };
          triggerInitialLocate();
        })
        .catch(triggerInitialLocate);
    } else {
      triggerInitialLocate();
    }

    // Force fresh GPS fix when reopening/foregrounding app after moving physically
    const handleVisibility = () => {
      if (!mounted || document.visibilityState !== 'visible' || !isActiveRef.current) return;
      requestUserLocation({ flyTo: false, silent: true, maximumAge: 0 });
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      if (watchId !== null) {
        try {
          navigator.geolocation.clearWatch(watchId);
        } catch {}
      }
    };
  }, [isActive, requestUserLocation]);

  // Initialize MapLibre GL JS v4.7.1 once with unified dark+satellite style, full gestures, sprite guard, and strict cleanup
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container || mapRef.current) return;

    let cancelled = false;
    let mapInstance: maplibregl.Map | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let canvasEl: HTMLCanvasElement | null = null;
    let handleContextLost: ((e: Event) => void) | null = null;
    let handleContextRestored: (() => void) | null = null;
    let handleVisibilityChange: (() => void) | null = null;
    let handleViewportResize: (() => void) | null = null;

    hasInitialFetchedRef.current = false;
    setMapError(null);

    loadUnifiedMapStyle(mapThemeRef.current)
      .then((initialStyle) => {
        if (cancelled || !mapContainerRef.current || mapRef.current) return;

        const initialCoords = userCoordsRef.current || readCachedCoords();
        const map = new maplibregl.Map({
          container: mapContainerRef.current,
          style: initialStyle,
          center: initialCoords ? [initialCoords.lng, initialCoords.lat] : DEFAULT_CENTER,
          zoom: initialCoords ? DEFAULT_USER_ZOOM : DEFAULT_WORLD_ZOOM,
          minZoom: 1.5,
          maxZoom: 19,
          pitchWithRotate: true,
          dragRotate: true,
          touchPitch: true,
          touchZoomRotate: true,
          attributionControl: false,
        });

        mapInstance = map;
        mapRef.current = map;

        // Gracefully handle missing sprite icons so symbol rendering never aborts or spams warnings
        map.on('styleimagemissing', (e) => {
          const id = e?.id;
          if (!id || map.hasImage(id)) return;
          try {
            map.addImage(id, TRANSPARENT_PIXEL);
          } catch {}
        });

        // Recover smoothly from WebGL context loss on iOS Safari / PWAs
        canvasEl = map.getCanvas();
        handleContextLost = (e: Event) => {
          e.preventDefault();
        };
        handleContextRestored = () => {
          if (mapRef.current) {
            mapRef.current.resize();
            mapRef.current.triggerRepaint();
          }
        };
        canvasEl.addEventListener('webglcontextlost', handleContextLost, false);
        canvasEl.addEventListener('webglcontextrestored', handleContextRestored, false);

        const ensureSatelliteVisibility = () => {
          if (!mapRef.current || !mapRef.current.isStyleLoaded()) return;
          if (mapRef.current.getLayer(SATELLITE_LAYER_ID)) {
            const desired = mapThemeRef.current === 'satellite' ? 'visible' : 'none';
            const current = mapRef.current.getLayoutProperty(SATELLITE_LAYER_ID, 'visibility');
            if (current !== desired) {
              mapRef.current.setLayoutProperty(SATELLITE_LAYER_ID, 'visibility', desired);
            }
          }
        };

        const syncOnStyleReady = () => {
          if (cancelled || !mapRef.current) return;
          if (!mapRef.current.isStyleLoaded()) return;
          ensureSatelliteVisibility();
          mapRef.current.resize();
          setMapReady(true);
          if (!hasInitialFetchedRef.current) {
            hasInitialFetchedRef.current = true;
            const boot = async () => {
              if (hydratedUserRef.current !== currentUserId) {
                hydratedUserRef.current = currentUserId;
                const hadSnapshot = await cacheRef.current.hydrate();
                if (cancelled) return;
                if (hadSnapshot) {
                  // Render persisted cache immediately, then verify freshness via delta RPC
                  renderFromCacheRef.current();
                  void fetchArtifactsRef.current();
                  void runDeltaSyncRef.current();
                  return;
                }
              }
              void fetchArtifactsRef.current();
            };
            void boot();
          }
        };

        // Dual load + style.load mounting + lightweight styledata/idle safety net
        map.on('load', syncOnStyleReady);
        map.on('style.load', syncOnStyleReady);
        map.on('styledata', () => {
          if (!cancelled && mapRef.current?.isStyleLoaded()) {
            ensureSatelliteVisibility();
            setMapReady((prev) => (prev ? prev : true));
          }
        });
        map.on('idle', () => {
          if (!cancelled && mapRef.current?.isStyleLoaded()) {
            ensureSatelliteVisibility();
            setMapReady((prev) => (prev ? prev : true));
          }
        });

        map.on('error', (e) => {
          const msg = e?.error?.message || String(e?.error || '');
          if (/webgl|failed to initialize/i.test(msg)) {
            setMapError('Unable to initialize hardware map rendering. Tap to retry.');
          }
        });

        // Live 60fps local cache rendering while panning & pinch-zooming (0 RPCs!)
        const handleLiveGesture = () => {
          if (useLegacyRpcRef.current || !hasInitialFetchedRef.current) return;
          if (liveRenderRafRef.current !== null) return;
          liveRenderRafRef.current = window.requestAnimationFrame(() => {
            liveRenderRafRef.current = null;
            renderFromCacheRef.current({ live: true });
          });
        };

        const handleMoveEnd = () => {
          if (liveRenderRafRef.current !== null) {
            window.cancelAnimationFrame(liveRenderRafRef.current);
            liveRenderRafRef.current = null;
          }
          // Immediate exact final render from cache before debounced missing-tile check
          if (!useLegacyRpcRef.current && hasInitialFetchedRef.current) {
            renderFromCacheRef.current();
          }
          if (moveDebounceRef.current) {
            window.clearTimeout(moveDebounceRef.current);
          }
          moveDebounceRef.current = window.setTimeout(() => {
            fetchArtifactsRef.current();
          }, MOVEEND_DEBOUNCE_MS);
        };

        map.on('move', handleLiveGesture);
        map.on('zoom', handleLiveGesture);
        map.on('moveend', handleMoveEnd);

        handleViewportResize = () => {
          if (mapRef.current) {
            mapRef.current.resize();
          }
        };

        if (typeof ResizeObserver !== 'undefined' && mapContainerRef.current) {
          resizeObserver = new ResizeObserver(handleViewportResize);
          resizeObserver.observe(mapContainerRef.current);
        }

        window.addEventListener('resize', handleViewportResize, { passive: true });
        if (window.visualViewport) {
          window.visualViewport.addEventListener('resize', handleViewportResize, { passive: true });
        }

        handleVisibilityChange = () => {
          if (document.visibilityState === 'visible' && mapRef.current) {
            mapRef.current.resize();
            mapRef.current.triggerRepaint();
            // Always run delta check on foreground return while Artifacts is active (no cooldown)
            if (isActiveRef.current) {
              void runDeltaSyncRef.current();
            }
          }
        };
        document.addEventListener('visibilitychange', handleVisibilityChange);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('Failed to load map style:', err);
        setMapError('Could not load map tiles. Check your connection and retry.');
      });

    return () => {
      cancelled = true;
      if (liveRenderRafRef.current !== null) {
        window.cancelAnimationFrame(liveRenderRafRef.current);
        liveRenderRafRef.current = null;
      }
      if (moveDebounceRef.current) {
        window.clearTimeout(moveDebounceRef.current);
        moveDebounceRef.current = null;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (handleViewportResize) {
        window.removeEventListener('resize', handleViewportResize);
        window.visualViewport?.removeEventListener('resize', handleViewportResize);
      }
      if (handleVisibilityChange) {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (canvasEl && handleContextLost) {
        canvasEl.removeEventListener('webglcontextlost', handleContextLost, false);
      }
      if (canvasEl && handleContextRestored) {
        canvasEl.removeEventListener('webglcontextrestored', handleContextRestored, false);
      }
      markerMapRef.current.forEach(({ marker }) => marker.remove());
      markerMapRef.current.clear();
      if (userMarkerRef.current) {
        userMarkerRef.current.remove();
        userMarkerRef.current = null;
      }
      if (mapInstance) {
        mapInstance.remove();
      }
      mapRef.current = null;
      setMapReady(false);
    };
  }, [mapRetryKey]);

  // Instant 0ms layer visibility toggle: zero setStyle wipe, zero re-fetching vector/sprite/glyph files
  const handleToggleTheme = () => {
    const nextTheme: MapTheme = mapThemeRef.current === 'dark' ? 'satellite' : 'dark';
    setMapTheme(nextTheme);
    mapThemeRef.current = nextTheme;
    try {
      localStorage.setItem(MAP_THEME_STORAGE_KEY, nextTheme);
    } catch {}

    const map = mapRef.current;
    if (map && map.getLayer(SATELLITE_LAYER_ID)) {
      map.setLayoutProperty(
        SATELLITE_LAYER_ID,
        'visibility',
        nextTheme === 'satellite' ? 'visible' : 'none'
      );
    }
  };

  // Ensure crisp canvas sizing AND ALWAYS run delta sync when returning from another tab (no cooldown)
  useEffect(() => {
    const returnedToArtifacts = !wasActiveRef.current && isActive;
    wasActiveRef.current = isActive;

    if (isActive && mapRef.current) {
      if (returnedToArtifacts && hasInitialFetchedRef.current) {
        void runDeltaSyncRef.current();
      }
      const rafId = window.requestAnimationFrame(() => {
        mapRef.current?.resize();
        mapRef.current?.triggerRepaint();
      });
      const timerId = window.setTimeout(() => {
        mapRef.current?.resize();
        mapRef.current?.triggerRepaint();
      }, 280);
      return () => {
        window.cancelAnimationFrame(rafId);
        window.clearTimeout(timerId);
      };
    }
  }, [isActive]);

  // Switch filter locally with 0 RPCs on cached leaf tiles; fetch only unsplit dense cluster summaries if needed
  const handleFilterChange = (nextFilter: ArtifactFilter) => {
    if (nextFilter === filter) return;
    setFilter(nextFilter);
    filterRef.current = nextFilter;
    if (useLegacyRpcRef.current) {
      void fetchLegacyBounds({ force: true, filterOverride: nextFilter });
      return;
    }
    void fetchArtifactsRef.current({ filterOverride: nextFilter });
  };

  // Render pulsing current-user locator marker
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !userCoords) return;

    if (!userMarkerRef.current) {
      const el = document.createElement('div');
      el.className = 'relative flex items-center justify-center w-6 h-6 pointer-events-none';

      const halo = document.createElement('div');
      halo.className = 'artifact-user-pulse absolute w-6 h-6 rounded-full bg-white/35';
      el.appendChild(halo);

      const dot = document.createElement('div');
      dot.className =
        'relative w-3 h-3 rounded-full bg-white border-2 border-black shadow-[0_0_10px_rgba(255,255,255,0.75)]';
      el.appendChild(dot);

      userMarkerRef.current = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([userCoords.lng, userCoords.lat])
        .addTo(map);
    } else {
      userMarkerRef.current.setLngLat([userCoords.lng, userCoords.lat]);
    }
    // Recompute local distance/unlock badges instantly while walking (0 RPCs)
    if (hasInitialFetchedRef.current && !useLegacyRpcRef.current) {
      renderFromCacheRef.current();
    }
  }, [userCoords, mapReady]);

  // Diff-based marker rendering: avoids destroying/recreating unchanged DOM pins on pan/zoom
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const existingMap = markerMapRef.current;
    const nextKeys = new Set<string>();

    items.forEach((item) => {
      const { key, sig } = makeRenderSignature(item, currentUserId);
      nextKeys.add(key);

      const prev = existingMap.get(key);
      if (prev && prev.sig === sig) {
        return;
      }

      // Fast in-place cluster update during live pinch-zoom / pan (zero DOM recreation!)
      if (prev && isRenderableCluster(item) && prev.btn && prev.countSpan) {
        const size = item.count >= 100 ? 48 : item.count >= 20 ? 44 : 38;
        prev.btn.style.width = `${size}px`;
        prev.btn.style.height = `${size}px`;
        prev.btn.setAttribute('aria-label', `${item.count} artifacts cluster`);
        prev.countSpan.textContent = formatClusterCount(item.count);
        if (item.has_locked && !prev.lockBadge) {
          const lockBadge = document.createElement('div');
          lockBadge.className =
            'absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-zinc-950 border border-white/35 flex items-center justify-center text-white/90 pointer-events-none';
          lockBadge.appendChild(createLockSvgElement(false, 9));
          prev.btn.appendChild(lockBadge);
          prev.lockBadge = lockBadge;
        } else if (!item.has_locked && prev.lockBadge) {
          prev.lockBadge.remove();
          prev.lockBadge = null;
        }
        if (prev.clusterRef) {
          prev.clusterRef.current = item;
        }
        prev.marker.setLngLat([item.lng, item.lat]);
        prev.sig = sig;
        return;
      }

      if (prev) {
        prev.marker.remove();
        existingMap.delete(key);
      }

      // Static wrapper div owned by MapLibre's inline transform positioning.
      // Never put transition-transform or active:scale-* on this root element,
      // otherwise tapping twitches the pin and can drop click events on mobile WebKit.
      const markerRoot = document.createElement('div');
      markerRoot.className = 'relative flex items-center justify-center';

      if (isRenderableCluster(item)) {
        const cluster = item;
        const clusterRef = { current: cluster };
        const size = cluster.count >= 100 ? 48 : cluster.count >= 20 ? 44 : 38;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('aria-label', `${cluster.count} artifacts cluster`);
        btn.style.width = `${size}px`;
        btn.style.height = `${size}px`;
        btn.className =
          'artifact-pin-enter relative rounded-full bg-black/85 border border-white/35 backdrop-blur-md text-white text-xs font-semibold tabular-nums flex items-center justify-center shadow-[0_6px_22px_rgba(0,0,0,0.75)] touch-manipulation active:scale-95 transition-transform cursor-pointer';

        const countSpan = document.createElement('span');
        countSpan.className = 'pointer-events-none';
        countSpan.textContent = formatClusterCount(cluster.count);
        btn.appendChild(countSpan);

        let lockBadge: HTMLDivElement | null = null;
        if (cluster.has_locked) {
          lockBadge = document.createElement('div');
          lockBadge.className =
            'absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-zinc-950 border border-white/35 flex items-center justify-center text-white/90 pointer-events-none';
          lockBadge.appendChild(createLockSvgElement(false, 9));
          btn.appendChild(lockBadge);
        }

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const latest = clusterRef.current;
          const currentZoom = map.getZoom();
          const latDiff = Math.abs(latest.max_lat - latest.min_lat);
          const lngDiff = Math.abs(latest.max_lng - latest.min_lng);

          if (latDiff > 0.0004 || lngDiff > 0.0004) {
            // Client-only clusters split with 0 RPCs; server clusters step deeper to split child tiles
            map.fitBounds(
              [
                [latest.min_lng, latest.min_lat],
                [latest.max_lng, latest.max_lat],
              ],
              {
                padding: 84,
                maxZoom: latest.is_server_cluster
                  ? Math.min(18, Math.max(currentZoom + 2, 16))
                  : Math.min(18, Math.max(currentZoom + 2.2, 17.5)),
                duration: 450,
              }
            );
          } else {
            map.easeTo({
              center: [latest.lng, latest.lat],
              zoom: Math.min(18.5, currentZoom + 2.2),
              duration: 450,
            });
          }
        });

        markerRoot.appendChild(btn);

        const marker = new maplibregl.Marker({ element: markerRoot, anchor: 'center' })
          .setLngLat([cluster.lng, cluster.lat])
          .addTo(map);
        existingMap.set(key, { marker, sig, btn, countSpan, lockBadge, clusterRef });
      } else {
        const pin = item as ArtifactPinItem;
        const isOwn = pin.user_id === currentUserId;
        const btn = document.createElement('button');
        btn.type = 'button';
        const authorName = stripEmail(pin.author?.full_name || pin.author?.username) || 'Artifact';
        btn.setAttribute(
          'aria-label',
          pin.is_geo_locked && !pin.is_unlocked ? 'Locked artifact' : `Artifact by ${authorName}`
        );

        if (pin.is_geo_locked && !pin.is_unlocked) {
          btn.className =
            'artifact-pin-enter relative w-9 h-9 rounded-full bg-zinc-950/92 border border-white/30 backdrop-blur-md text-white/90 flex items-center justify-center shadow-[0_6px_18px_rgba(0,0,0,0.85)] touch-manipulation active:scale-95 transition-transform cursor-pointer';
          btn.appendChild(createLockSvgElement(false, 15));
          markerRoot.appendChild(btn);
        } else {
          btn.className = isOwn
            ? 'artifact-pin-enter relative w-9 h-9 rounded-full overflow-hidden bg-zinc-900 border-2 border-white shadow-[0_6px_18px_rgba(0,0,0,0.8)] flex items-center justify-center touch-manipulation active:scale-95 transition-transform cursor-pointer'
            : 'artifact-pin-enter relative w-9 h-9 rounded-full overflow-hidden bg-zinc-900 border border-white/65 shadow-[0_6px_18px_rgba(0,0,0,0.8)] flex items-center justify-center touch-manipulation active:scale-95 transition-transform cursor-pointer';

          if (pin.author?.avatar_url && isValidHttpUrl(pin.author.avatar_url)) {
            const img = document.createElement('img');
            img.src = pin.author.avatar_url;
            img.alt = authorName;
            img.decoding = 'async';
            img.referrerPolicy = 'no-referrer';
            img.className = 'w-full h-full object-cover pointer-events-none';
            btn.appendChild(img);
          } else {
            const initial = document.createElement('span');
            initial.className = 'text-xs font-semibold text-white/85 uppercase pointer-events-none';
            initial.textContent = authorName.charAt(0);
            btn.appendChild(initial);
          }

          markerRoot.appendChild(btn);

          if (pin.is_geo_locked && pin.is_unlocked) {
            const unlockBadge = document.createElement('div');
            unlockBadge.className =
              'absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full bg-white text-black border border-black flex items-center justify-center pointer-events-none';
            unlockBadge.appendChild(createLockSvgElement(true, 9));
            markerRoot.appendChild(unlockBadge);
          }
        }

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          setSelectedArtifactId(pin.id);
        });

        const marker = new maplibregl.Marker({ element: markerRoot, anchor: 'center' })
          .setLngLat([pin.lng, pin.lat])
          .addTo(map);
        existingMap.set(key, { marker, sig });
      }
    });

    // Remove only markers no longer in view
    existingMap.forEach((entry, key) => {
      if (!nextKeys.has(key)) {
        entry.marker.remove();
        existingMap.delete(key);
      }
    });
  }, [items, mapReady, currentUserId]);

  const handleOpenCreate = () => {
    setEditingArtifact(null);
    // Open instantly with the live GPS coordinate snapshot from the exact moment "+" was tapped
    const liveSnap = userCoordsRef.current;
    if (liveSnap) {
      setCreateSnapshotCoords({ lat: liveSnap.lat, lng: liveSnap.lng });
    } else {
      setCreateSnapshotCoords(null);
      // Only fetch GPS in the background if we haven't acquired any location yet
      requestUserLocation({ flyTo: false, silent: true, maximumAge: 0 }).then((coords) => {
        if (coords) {
          setCreateSnapshotCoords({ lat: coords.lat, lng: coords.lng });
        } else if (permissionState === 'denied') {
          toast.error('Enable location access to place an artifact.');
        }
      });
    }
    setShowCreateModal(true);
  };

  // Recenter IMMEDIATELY using live coordinates, then refine in background only if moved noticeably
  const handleRecenter = () => {
    const map = mapRef.current;
    const live = userCoordsRef.current;
    const targetZoom = Math.max(DEFAULT_USER_ZOOM, map?.getZoom() || DEFAULT_USER_ZOOM);

    if (map && live) {
      map.flyTo({
        center: [live.lng, live.lat],
        zoom: targetZoom,
        bearing: 0,
        pitch: 0,
        duration: 420,
        essential: true,
      });
      requestUserLocation({ flyTo: false, silent: true, maximumAge: 0 }).then((fresh) => {
        if (!fresh || !mapRef.current) return;
        const movedMeters = haversineMeters(live.lat, live.lng, fresh.lat, fresh.lng);
        if (movedMeters > 15) {
          mapRef.current.flyTo({
            center: [fresh.lng, fresh.lat],
            zoom: Math.max(DEFAULT_USER_ZOOM, mapRef.current.getZoom()),
            bearing: 0,
            pitch: 0,
            duration: 380,
            essential: true,
          });
        }
      });
      return;
    }

    if (map && (Math.abs(map.getBearing()) > 0.5 || Math.abs(map.getPitch()) > 0.5)) {
      map.easeTo({ bearing: 0, pitch: 0, duration: 280 });
    }
    void requestUserLocation({
      flyTo: true,
      zoom: targetZoom,
      resetNorth: true,
      maximumAge: 0,
    });
  };

  const handleSavedArtifact = (saved: {
    id: string;
    lat: number;
    lng: number;
    visibility_mode: ArtifactVisibilityMode;
    is_geo_locked: boolean;
    unlock_radius_meters: number;
    created_at?: string;
    updated_at?: string;
    isEdit: boolean;
  }) => {
    if (useLegacyRpcRef.current) {
      legacyCachedRef.current = null;
      if (!saved.isEdit && mapRef.current) {
        mapRef.current.flyTo({
          center: [saved.lng, saved.lat],
          zoom: Math.max(mapRef.current.getZoom(), 14.5),
          bearing: 0,
          pitch: 0,
          duration: 500,
        });
      }
      void fetchLegacyBounds({ force: true });
    } else if (saved.isEdit) {
      cacheRef.current.applyLocalEdit(saved.id, {
        visibility_mode: saved.visibility_mode,
        is_geo_locked: saved.is_geo_locked,
        unlock_radius_meters: saved.unlock_radius_meters,
        updated_at: saved.updated_at,
      });
      renderFromCache();
    } else {
      const existingAuthor = cacheRef.current.authors.get(currentUserId);
      cacheRef.current.applyLocalCreate({
        id: saved.id,
        lat: saved.lat,
        lng: saved.lng,
        visibility_mode: saved.visibility_mode,
        is_geo_locked: saved.is_geo_locked,
        unlock_radius_meters: saved.unlock_radius_meters,
        created_at: saved.created_at,
        updated_at: saved.updated_at,
        author: existingAuthor,
      });

      // Lazily hydrate own author profile once if not yet in cache
      if (!existingAuthor) {
        void supabase
          .from('profiles')
          .select('id, full_name, username, avatar_url')
          .eq('id', currentUserId)
          .single()
          .then(({ data }) => {
            if (data) {
              cacheRef.current.authors.set(data.id, data);
              cacheRef.current.schedulePersist();
              renderFromCache();
            }
          });
      }

      if (mapRef.current) {
        mapRef.current.flyTo({
          center: [saved.lng, saved.lat],
          zoom: Math.max(mapRef.current.getZoom(), 14.5),
          bearing: 0,
          pitch: 0,
          duration: 500,
        });
      }
      renderFromCache();
    }

    if (saved.isEdit && selectedArtifactId === saved.id) {
      setDetailReloadToken((n) => n + 1);
    }
    setEditingArtifact(null);
  };

  const handleDeletedArtifact = (deletedId: string) => {
    if (useLegacyRpcRef.current) {
      legacyCachedRef.current = null;
      setItems((prev) => prev.filter((item) => item.kind !== 'artifact' || item.id !== deletedId));
      void fetchLegacyBounds({ force: true });
      return;
    }
    cacheRef.current.applyLocalDelete(deletedId);
    renderFromCache();
  };

  const handleMissingArtifact = useCallback(
    (missingId: string) => {
      if (useLegacyRpcRef.current) {
        setItems((prev) => prev.filter((item) => item.kind !== 'artifact' || item.id !== missingId));
        return;
      }
      cacheRef.current.applyLocalDelete(missingId);
      renderFromCache();
    },
    [renderFromCache]
  );

  return (
    <div className="relative w-full h-full bg-[#0c0c0c] overflow-hidden">
      {/* Hardware-Accelerated MapLibre GL v4.7.1 Vector / Satellite Canvas */}
      <div ref={mapContainerRef} className="absolute inset-0 w-full h-full" />

      {/* Sleek Top Breathing Halo Loader */}
      <AnimatePresence>
        {loading && (
          <motion.div
            key="artifacts-breathing-loader"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="absolute top-0 left-0 right-0 z-20 pointer-events-none"
          >
            <div className="feed-breathing-loader" role="status" aria-label="Loading artifacts">
              <div className="feed-breathing-halo" />
              <div className="feed-breathing-crest" />
              <div className="feed-breathing-edge" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Top Floating Controls: Attribution Info (Left) + Filter Bar (Center) + Style Switch (Right) */}
      <div className="absolute top-3 left-3 right-3 z-20 flex items-center justify-between gap-2 pointer-events-none">
        <div ref={infoPopoverRef} className="relative pointer-events-auto shrink-0">
          <button
            type="button"
            onClick={() => setShowInfoPopover((prev) => !prev)}
            aria-label="Map attribution info"
            className="w-8 h-8 rounded-full bg-black/75 border border-white/12 backdrop-blur-xl text-white/70 hover:text-white flex items-center justify-center p-0 leading-none shadow-[0_8px_24px_rgba(0,0,0,0.65)] active:scale-95 transition-transform"
          >
            <Info size={16} strokeWidth={1.9} className="block shrink-0" />
          </button>

          <AnimatePresence>
            {showInfoPopover && (
              <motion.div
                initial={{ opacity: 0, y: -6, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.96 }}
                transition={{ duration: 0.16 }}
                className="absolute top-10 left-0 w-56 rounded-2xl bg-zinc-950/95 border border-white/15 backdrop-blur-xl p-3 text-[11px] text-white/70 leading-relaxed shadow-[0_14px_38px_rgba(0,0,0,0.75)]"
              >
                <p className="font-semibold text-white/90 mb-1">Map Data</p>
                {mapTheme === 'satellite' ? (
                  <p>
                    Imagery by{' '}
                    <a
                      href="https://www.esri.com"
                      target="_blank"
                      rel="noreferrer"
                      className="text-white underline underline-offset-2"
                    >
                      Esri
                    </a>
                    , Maxar, Earthstar Geographics.
                  </p>
                ) : (
                  <p>
                    Vector tiles by{' '}
                    <a
                      href="https://openfreemap.org"
                      target="_blank"
                      rel="noreferrer"
                      className="text-white underline underline-offset-2"
                    >
                      OpenFreeMap
                    </a>{' '}
                    ©{' '}
                    <a
                      href="https://www.openstreetmap.org/copyright"
                      target="_blank"
                      rel="noreferrer"
                      className="text-white underline underline-offset-2"
                    >
                      OpenStreetMap
                    </a>{' '}
                    contributors.
                  </p>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <div className="pointer-events-auto inline-flex items-center gap-0.5 p-1 rounded-full bg-black/75 border border-white/12 backdrop-blur-xl shadow-[0_8px_30px_rgba(0,0,0,0.65)] max-w-full overflow-x-auto no-scrollbar">
          {FILTERS.map((f) => {
            const active = filter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => handleFilterChange(f.id)}
                className={`px-3 py-1 rounded-full text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-white text-black'
                    : 'text-white/60 hover:text-white'
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={handleToggleTheme}
          aria-label={mapTheme === 'dark' ? 'Switch to satellite view' : 'Switch to dark vector map'}
          className={`pointer-events-auto shrink-0 w-8 h-8 rounded-full border backdrop-blur-xl flex items-center justify-center p-0 leading-none shadow-[0_8px_24px_rgba(0,0,0,0.65)] active:scale-95 transition-all ${
            mapTheme === 'satellite'
              ? 'bg-white text-black border-white'
              : 'bg-black/75 text-white/70 hover:text-white border-white/12'
          }`}
        >
          <Layers size={16} strokeWidth={1.9} className="block shrink-0" />
        </button>
      </div>

      {/* Recoverable notice if map style or WebGL fails */}
      {mapError && (
        <div className="absolute inset-x-6 top-1/2 -translate-y-1/2 z-20 flex justify-center">
          <div className="max-w-xs rounded-2xl bg-zinc-950/92 border border-white/15 backdrop-blur-xl px-5 py-4 text-center shadow-2xl">
            <p className="text-xs font-medium text-white/90">{mapError}</p>
            <button
              type="button"
              onClick={() => {
                cachedBaseStylePromise = null;
                setMapError(null);
                setMapRetryKey((n) => n + 1);
              }}
              className="mt-3 px-4 py-1.5 rounded-full bg-white text-black text-xs font-semibold active:scale-95 transition-transform"
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {/* Calm empty / setup notice if SQL migration hasn't been executed yet */}
      {setupMissing && !mapError && (
        <div className="absolute top-14 left-4 right-4 z-20 pointer-events-none flex justify-center">
          <div className="pointer-events-auto max-w-sm rounded-2xl bg-zinc-950/92 border border-white/15 backdrop-blur-xl px-4 py-3 text-center">
            <p className="text-xs font-medium text-white/90">Database setup required</p>
            <p className="text-[11px] text-white/50 mt-1 leading-relaxed">
              Run <span className="font-mono text-white/75">MIGRATION_ARTIFACTS.sql</span> in your Supabase SQL Editor to activate Artifacts.
            </p>
          </div>
        </div>
      )}

      {/* Subtle quiet empty hint when zoomed in with no results */}
      {!loading && !setupMissing && !mapError && mapReady && items.length === 0 && (
        <div className="absolute top-14 left-1/2 -translate-x-1/2 z-10 pointer-events-none">
          <div className="px-3.5 py-1.5 rounded-full bg-black/70 border border-white/10 backdrop-blur-md text-[11px] text-white/45 whitespace-nowrap">
            No artifacts in this area
          </div>
        </div>
      )}

      {/* Floating Bottom-Right Controls (Thumb Zone) */}
      <div className="absolute bottom-7 right-4 z-20 flex flex-col items-center gap-3">
        <button
          type="button"
          onClick={handleRecenter}
          disabled={locating}
          aria-label="Center on my location and reset north"
          className="w-11 h-11 rounded-full bg-black/80 border border-white/15 backdrop-blur-xl text-white/85 flex items-center justify-center p-0 leading-none shadow-[0_8px_24px_rgba(0,0,0,0.65)] active:scale-95 transition-transform disabled:opacity-60"
        >
          <LocateFixed size={19} className={locating ? 'animate-pulse block shrink-0' : 'block shrink-0'} />
        </button>

        <button
          type="button"
          onClick={handleOpenCreate}
          aria-label={artifactDraft ? 'Resume artifact draft' : 'Add artifact'}
          className="relative w-13 h-13 rounded-full bg-white text-black flex items-center justify-center p-0 leading-none shadow-[0_10px_28px_rgba(0,0,0,0.75)] active:scale-95 transition-transform"
        >
          <Plus size={24} strokeWidth={2.4} className="block shrink-0" />
          {artifactDraft && (
            <span
              aria-hidden="true"
              className="absolute top-[14.64%] right-[14.64%] -translate-y-1/2 translate-x-1/2 w-3 h-3 rounded-full bg-white ring-2 ring-black shadow-md pointer-events-none"
            />
          )}
        </button>
      </div>

      {/* Artifact Detail / Unlock Sheet */}
      <ArtifactDetailSheet
        artifactId={selectedArtifactId}
        currentUserId={currentUserId}
        userCoords={userCoords}
        onRequestLocation={() => requestUserLocation({ silent: true, maximumAge: 0 })}
        onClose={() => setSelectedArtifactId(null)}
        onUserClick={onUserClick}
        onEdit={(detail) => {
          setSelectedArtifactId(null);
          setEditingArtifact(detail);
          setShowCreateModal(true);
        }}
        onDeleted={handleDeletedArtifact}
        onMissing={handleMissingArtifact}
        reloadToken={detailReloadToken}
      />

      {/* Create / Edit Artifact Sheet */}
      <CreateArtifactModal
        isOpen={showCreateModal}
        onClose={() => {
          setShowCreateModal(false);
          setEditingArtifact(null);
          setCreateSnapshotCoords(null);
        }}
        userId={currentUserId}
        userCoords={createSnapshotCoords}
        liveUserCoords={userCoords}
        onRequestLocation={() => requestUserLocation({ silent: true, maximumAge: 0 })}
        editingArtifact={editingArtifact}
        draft={editingArtifact ? null : artifactDraft}
        onSaveDraft={setArtifactDraft}
        onSaved={handleSavedArtifact}
      />
    </div>
  );
}
