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
  ArtifactClusterItem,
  ArtifactPinItem,
} from '@/src/types';
import { formatClusterCount, isValidHttpUrl, stripEmail } from '@/src/lib/artifacts';
import CreateArtifactModal from './CreateArtifactModal';
import ArtifactDetailSheet from './ArtifactDetailSheet';

interface ArtifactsViewProps {
  currentUserId: string;
  isActive: boolean;
  onUserClick: (userId: string) => void;
}

interface GeoBounds {
  minLat: number;
  minLng: number;
  maxLat: number;
  maxLng: number;
}

interface CachedFetchState {
  bounds: GeoBounds;
  zoomBucket: number;
  filter: ArtifactFilter;
}

type MapTheme = 'dark' | 'satellite';

const DEFAULT_CENTER: [number, number] = [0, 20];
const DEFAULT_USER_ZOOM = 13.5;
const DEFAULT_WORLD_ZOOM = 2.4;
const BOUNDS_PAD_RATIO = 0.6;
const MOVEEND_DEBOUNCE_MS = 420;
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

function isBoundsContained(inner: GeoBounds, outer: GeoBounds): boolean {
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

function makeRequestKey(bounds: GeoBounds, zoomBucket: number, filter: ArtifactFilter): string {
  const r = (n: number) => n.toFixed(3);
  return `${filter}|${zoomBucket}|${r(bounds.minLat)},${r(bounds.minLng)},${r(bounds.maxLat)},${r(bounds.maxLng)}`;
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
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const userMarkerRef = useRef<maplibregl.Marker | null>(null);
  const moveDebounceRef = useRef<number | null>(null);
  const requestIdRef = useRef(0);
  const inFlightKeyRef = useRef<string | null>(null);
  const hasInitialFetchedRef = useRef(false);
  const cachedFetchRef = useRef<CachedFetchState | null>(null);
  const infoPopoverRef = useRef<HTMLDivElement | null>(null);

  const [filter, setFilter] = useState<ArtifactFilter>('global');
  const filterRef = useRef<ArtifactFilter>('global');
  filterRef.current = filter;

  const [mapTheme, setMapTheme] = useState<MapTheme>(() => readSavedTheme());
  const mapThemeRef = useRef<MapTheme>(mapTheme);
  mapThemeRef.current = mapTheme;

  const [showInfoPopover, setShowInfoPopover] = useState(false);

  const [items, setItems] = useState<ArtifactMapItem[]>([]);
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

  // Fetch artifacts for padded bounding box with in-flight & viewport deduplication
  const fetchArtifactsForMap = useCallback(
    async (options?: { force?: boolean; filterOverride?: ArtifactFilter }) => {
      const map = mapRef.current;
      if (!map) return;

      const activeFilter = options?.filterOverride ?? filterRef.current;
      const viewport = getViewportBounds(map);
      const zoomBucket = Math.max(1, Math.min(20, Math.round(map.getZoom())));
      const cached = cachedFetchRef.current;

      if (
        !options?.force &&
        cached &&
        cached.filter === activeFilter &&
        cached.zoomBucket === zoomBucket &&
        isBoundsContained(viewport, cached.bounds)
      ) {
        return;
      }

      const padded = padBounds(viewport, BOUNDS_PAD_RATIO);
      const reqKey = makeRequestKey(padded, zoomBucket, activeFilter);

      // Prevent identical back-to-back / concurrent RPC calls during map settle
      if (!options?.force && inFlightKeyRef.current === reqKey) {
        return;
      }

      inFlightKeyRef.current = reqKey;
      const reqId = ++requestIdRef.current;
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

        if (reqId !== requestIdRef.current) return;

        if (error) {
          if (error.code === '42883' || error.code === '42P01' || error.code === 'PGRST202') {
            setSetupMissing(true);
            setItems([]);
            return;
          }
          console.error('Error fetching artifacts:', error);
          return;
        }

        setSetupMissing(false);
        cachedFetchRef.current = {
          bounds: padded,
          zoomBucket,
          filter: activeFilter,
        };
        setItems(Array.isArray(data) ? (data as ArtifactMapItem[]) : []);
      } catch (err) {
        if (reqId === requestIdRef.current) {
          console.error('Artifacts fetch failed:', err);
        }
      } finally {
        if (inFlightKeyRef.current === reqKey) {
          inFlightKeyRef.current = null;
        }
        if (reqId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    []
  );

  // Mutable ref so MapLibre event handlers always read latest fetch function without re-registering listeners
  const fetchArtifactsRef = useRef(fetchArtifactsForMap);
  fetchArtifactsRef.current = fetchArtifactsForMap;

  // Acquire GPS coordinates smoothly and optionally center with north-up reset
  const requestUserLocation = useCallback(
    async (opts?: {
      flyTo?: boolean;
      zoom?: number;
      resetNorth?: boolean;
      silent?: boolean;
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
            maximumAge: 15000,
          }
        );
      });
    },
    []
  );

  // Immediately request native location permission whenever user opens Artifacts
  // (flyTo triggers moveend once settled, avoiding duplicate back-to-back RPC calls)
  useEffect(() => {
    if (!isActive) {
      promptedOnVisitRef.current = false;
      return;
    }
    if (promptedOnVisitRef.current) return;
    promptedOnVisitRef.current = true;

    let mounted = true;
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setPermissionState('denied');
      return;
    }

    const triggerInitialLocate = () => {
      if (!mounted) return;
      requestUserLocation({ flyTo: true, zoom: DEFAULT_USER_ZOOM, silent: true });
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
          };
          triggerInitialLocate();
        })
        .catch(triggerInitialLocate);
    } else {
      triggerInitialLocate();
    }

    return () => {
      mounted = false;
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
            fetchArtifactsRef.current({ force: true });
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

        const handleMoveEnd = () => {
          if (moveDebounceRef.current) {
            window.clearTimeout(moveDebounceRef.current);
          }
          moveDebounceRef.current = window.setTimeout(() => {
            fetchArtifactsRef.current();
          }, MOVEEND_DEBOUNCE_MS);
        };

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
      markersRef.current.forEach((m) => m.remove());
      markersRef.current = [];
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

  // Ensure crisp canvas sizing immediately and after the slide-in animation settles
  useEffect(() => {
    if (isActive && mapRef.current) {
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

  // Re-fetch when filter changes
  const handleFilterChange = (nextFilter: ArtifactFilter) => {
    if (nextFilter === filter) return;
    setFilter(nextFilter);
    filterRef.current = nextFilter;
    fetchArtifactsRef.current({ force: true, filterOverride: nextFilter });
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
  }, [userCoords, mapReady]);

  // Render cluster & artifact pin markers safely via DOM nodes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    items.forEach((item) => {
      // Static wrapper div owned by MapLibre's inline transform positioning.
      // Never put transition-transform or active:scale-* on this root element,
      // otherwise tapping twitches the pin and can drop click events on mobile WebKit.
      const markerRoot = document.createElement('div');
      markerRoot.className = 'relative flex items-center justify-center';

      if (item.kind === 'cluster') {
        const cluster = item as ArtifactClusterItem;
        const size = cluster.count >= 100 ? 48 : cluster.count >= 20 ? 44 : 38;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('aria-label', `${cluster.count} artifacts cluster`);
        btn.style.width = `${size}px`;
        btn.style.height = `${size}px`;
        btn.className =
          'relative rounded-full bg-black/85 border border-white/35 backdrop-blur-md text-white text-xs font-semibold tabular-nums flex items-center justify-center shadow-[0_6px_22px_rgba(0,0,0,0.75)] touch-manipulation active:scale-95 transition-transform cursor-pointer';

        const countSpan = document.createElement('span');
        countSpan.className = 'pointer-events-none';
        countSpan.textContent = formatClusterCount(cluster.count);
        btn.appendChild(countSpan);

        if (cluster.has_locked) {
          const lockBadge = document.createElement('div');
          lockBadge.className =
            'absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-zinc-950 border border-white/35 flex items-center justify-center text-white/90 pointer-events-none';
          lockBadge.appendChild(createLockSvgElement(false, 9));
          btn.appendChild(lockBadge);
        }

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const currentZoom = map.getZoom();
          if (
            Math.abs(cluster.max_lat - cluster.min_lat) > 0.0004 ||
            Math.abs(cluster.max_lng - cluster.min_lng) > 0.0004
          ) {
            map.fitBounds(
              [
                [cluster.min_lng, cluster.min_lat],
                [cluster.max_lng, cluster.max_lat],
              ],
              {
                padding: 84,
                maxZoom: Math.min(18, Math.max(currentZoom + 2, 17)),
                duration: 450,
              }
            );
          } else {
            map.easeTo({
              center: [cluster.lng, cluster.lat],
              zoom: Math.min(18, currentZoom + 2.2),
              duration: 450,
            });
          }
        });

        markerRoot.appendChild(btn);

        const marker = new maplibregl.Marker({ element: markerRoot, anchor: 'center' })
          .setLngLat([cluster.lng, cluster.lat])
          .addTo(map);
        markersRef.current.push(marker);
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
            'relative w-9 h-9 rounded-full bg-zinc-950/92 border border-white/30 backdrop-blur-md text-white/90 flex items-center justify-center shadow-[0_6px_18px_rgba(0,0,0,0.85)] touch-manipulation active:scale-95 transition-transform cursor-pointer';
          btn.appendChild(createLockSvgElement(false, 15));
          markerRoot.appendChild(btn);
        } else {
          btn.className = isOwn
            ? 'relative w-9 h-9 rounded-full overflow-hidden bg-zinc-900 border-2 border-white shadow-[0_6px_18px_rgba(0,0,0,0.8)] flex items-center justify-center touch-manipulation active:scale-95 transition-transform cursor-pointer'
            : 'relative w-9 h-9 rounded-full overflow-hidden bg-zinc-900 border border-white/65 shadow-[0_6px_18px_rgba(0,0,0,0.8)] flex items-center justify-center touch-manipulation active:scale-95 transition-transform cursor-pointer';

          if (pin.author?.avatar_url && isValidHttpUrl(pin.author.avatar_url)) {
            const img = document.createElement('img');
            img.src = pin.author.avatar_url;
            img.alt = authorName;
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
        markersRef.current.push(marker);
      }
    });
  }, [items, mapReady, currentUserId]);

  const handleOpenCreate = async () => {
    setEditingArtifact(null);
    if (!userCoordsRef.current) {
      const coords = await requestUserLocation({ flyTo: true, zoom: DEFAULT_USER_ZOOM, silent: true });
      if (!coords && permissionState === 'denied') {
        toast.error('Enable location access to place an artifact.');
      }
    }
    setShowCreateModal(true);
  };

  // Recenter smoothly on user and reset map rotation/pitch back to North-up
  const handleRecenter = async () => {
    const map = mapRef.current;
    if (map && (Math.abs(map.getBearing()) > 0.5 || Math.abs(map.getPitch()) > 0.5)) {
      map.easeTo({ bearing: 0, pitch: 0, duration: 280 });
    }
    await requestUserLocation({
      flyTo: true,
      zoom: Math.max(DEFAULT_USER_ZOOM, map?.getZoom() || DEFAULT_USER_ZOOM),
      resetNorth: true,
    });
  };

  const handleSavedArtifact = ({ lat, lng, id }: { lat: number; lng: number; id?: string }) => {
    cachedFetchRef.current = null;
    if (!editingArtifact && mapRef.current) {
      mapRef.current.flyTo({
        center: [lng, lat],
        zoom: Math.max(mapRef.current.getZoom(), 14.5),
        bearing: 0,
        pitch: 0,
        duration: 500,
      });
    }
    fetchArtifactsRef.current({ force: true });
    if (editingArtifact && id && selectedArtifactId === id) {
      setDetailReloadToken((n) => n + 1);
    }
    setEditingArtifact(null);
  };

  const handleDeletedArtifact = (deletedId: string) => {
    cachedFetchRef.current = null;
    setItems((prev) => prev.filter((item) => item.kind !== 'artifact' || item.id !== deletedId));
    fetchArtifactsRef.current({ force: true });
  };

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
          aria-label="Add artifact"
          className="w-13 h-13 rounded-full bg-white text-black flex items-center justify-center p-0 leading-none shadow-[0_10px_28px_rgba(0,0,0,0.75)] active:scale-95 transition-transform"
        >
          <Plus size={24} strokeWidth={2.4} className="block shrink-0" />
        </button>
      </div>

      {/* Artifact Detail / Unlock Sheet */}
      <ArtifactDetailSheet
        artifactId={selectedArtifactId}
        currentUserId={currentUserId}
        userCoords={userCoords}
        onRequestLocation={() => requestUserLocation({ silent: true })}
        onClose={() => setSelectedArtifactId(null)}
        onUserClick={onUserClick}
        onEdit={(detail) => {
          setSelectedArtifactId(null);
          setEditingArtifact(detail);
          setShowCreateModal(true);
        }}
        onDeleted={handleDeletedArtifact}
        reloadToken={detailReloadToken}
      />

      {/* Create / Edit Artifact Sheet */}
      <CreateArtifactModal
        isOpen={showCreateModal}
        onClose={() => {
          setShowCreateModal(false);
          setEditingArtifact(null);
        }}
        userId={currentUserId}
        userCoords={userCoords}
        onRequestLocation={() => requestUserLocation({ silent: true })}
        editingArtifact={editingArtifact}
        onSaved={handleSavedArtifact}
      />
    </div>
  );
}
