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
const BOUNDS_PAD_RATIO = 0.4;
const MOVEEND_DEBOUNCE_MS = 220;
const LAST_COORDS_STORAGE_KEY = 'socium_artifacts_last_coords';
const MAP_THEME_STORAGE_KEY = 'socium_artifacts_map_theme';

const OPENFREEMAP_DARK_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

const SATELLITE_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    'esri-satellite': {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 19,
    },
  },
  layers: [
    {
      id: 'satellite-base',
      type: 'raster',
      source: 'esri-satellite',
      paint: {
        'raster-brightness-max': 0.92,
        'raster-contrast': 0.08,
        'raster-saturation': -0.06,
      },
    },
  ],
};

const FILTERS: { id: ArtifactFilter; label: string }[] = [
  { id: 'global', label: 'Global' },
  { id: 'connections', label: 'Connections' },
  { id: 'mine', label: 'Mine' },
  { id: 'locked', label: 'Locked' },
];

let cachedDarkStylePromise: Promise<maplibregl.StyleSpecification> | null = null;

/**
 * Restyles OpenFreeMap's dark vector JSON once before handing it to MapLibre so
 * continents, oceans, parks, building footprints, road tiers, borders, and SDF
 * labels look ultra-refined and unmistakably crisp on dark OLED screens.
 */
function applySociumDarkPalette(rawStyle: maplibregl.StyleSpecification): maplibregl.StyleSpecification {
  const layers = Array.isArray(rawStyle.layers) ? rawStyle.layers : [];
  const nextLayers = layers.map((layer: any) => {
    const paint = { ...(layer.paint || {}) };
    const id: string = layer.id || '';

    if (layer.type === 'background') {
      paint['background-color'] = '#0d1016';
    } else if (id === 'water' && layer.type === 'fill') {
      paint['fill-color'] = '#172334';
    } else if (id === 'waterway' && layer.type === 'line') {
      paint['line-color'] = '#203147';
    } else if (id === 'landcover_ice_shelf' && layer.type === 'fill') {
      paint['fill-color'] = '#1a202a';
    } else if (id === 'landcover_glacier' && layer.type === 'fill') {
      paint['fill-color'] = '#202632';
    } else if (id === 'landuse_residential' && layer.type === 'fill') {
      paint['fill-color'] = '#131720';
      paint['fill-opacity'] = 0.7;
    } else if (id === 'landuse_park' && layer.type === 'fill') {
      paint['fill-color'] = '#131f1a';
    } else if (id === 'landcover_wood' && layer.type === 'fill') {
      paint['fill-color'] = '#111b16';
    } else if (id === 'building' && layer.type === 'fill') {
      paint['fill-color'] = '#191e27';
      paint['fill-outline-color'] = '#28303e';
    } else if (id === 'aeroway-area' && layer.type === 'fill') {
      paint['fill-color'] = '#151922';
    } else if (id === 'aeroway-taxiway' && layer.type === 'line') {
      paint['line-color'] = '#343c4a';
    } else if (id === 'aeroway-runway-casing' && layer.type === 'line') {
      paint['line-color'] = '#242b36';
    } else if (id === 'aeroway-runway' && layer.type === 'line') {
      paint['line-color'] = '#465063';
    } else if (id === 'road_area_pier' && layer.type === 'fill') {
      paint['fill-color'] = '#191e27';
    } else if (id === 'road_pier' && layer.type === 'line') {
      paint['line-color'] = '#343d4c';
    } else if (id === 'highway_path' && layer.type === 'line') {
      paint['line-color'] = '#2c3340';
    } else if (id === 'highway_minor' && layer.type === 'line') {
      paint['line-color'] = '#343c49';
      paint['line-opacity'] = 0.96;
    } else if (id === 'highway_major_casing' && layer.type === 'line') {
      paint['line-color'] = '#202631';
    } else if (id === 'highway_major_inner' && layer.type === 'line') {
      paint['line-color'] = '#4b5566';
    } else if (id === 'highway_major_subtle' && layer.type === 'line') {
      paint['line-color'] = '#454f60';
    } else if (id === 'highway_motorway_casing' && layer.type === 'line') {
      paint['line-color'] = '#262d3a';
    } else if (id === 'highway_motorway_inner' && layer.type === 'line') {
      paint['line-color'] = '#626e82';
    } else if (id === 'highway_motorway_subtle' && layer.type === 'line') {
      paint['line-color'] = '#4d586b';
    } else if (id.startsWith('railway') && !id.includes('dashline') && layer.type === 'line') {
      paint['line-color'] = '#384152';
    } else if (id === 'boundary_state' && layer.type === 'line') {
      paint['line-color'] = '#495466';
    } else if (id.startsWith('boundary_country') && layer.type === 'line') {
      paint['line-color'] = '#606d82';
    } else if (layer.type === 'symbol' && id.startsWith('place_country')) {
      paint['text-color'] = '#e2e8f0';
      paint['text-halo-color'] = 'rgba(10,13,18,0.92)';
    } else if (layer.type === 'symbol' && id.startsWith('place_')) {
      paint['text-color'] = '#cbd5e1';
      paint['text-halo-color'] = 'rgba(10,13,18,0.92)';
    } else if (layer.type === 'symbol' && id.startsWith('highway_name_')) {
      paint['text-color'] = '#9ea9bc';
      paint['text-halo-color'] = 'rgba(10,13,18,0.92)';
    } else if (id === 'water_name' && layer.type === 'symbol') {
      paint['text-color'] = '#7f9bc0';
      paint['text-halo-color'] = 'rgba(10,13,18,0.85)';
    }

    return { ...layer, paint };
  });

  // Keep only sources referenced by active layers so unused raster fetches never stall load
  const usedSources = new Set(nextLayers.map((l: any) => l.source).filter(Boolean));
  const nextSources: Record<string, any> = {};
  for (const [key, value] of Object.entries(rawStyle.sources || {})) {
    if (usedSources.has(key)) nextSources[key] = value;
  }

  return {
    ...rawStyle,
    sources: nextSources,
    layers: nextLayers as maplibregl.StyleSpecification['layers'],
  };
}

function loadDarkMapStyle(): Promise<maplibregl.StyleSpecification> {
  if (!cachedDarkStylePromise) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 12000);
    cachedDarkStylePromise = fetch(OPENFREEMAP_DARK_STYLE_URL, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`Map style request failed (${res.status})`);
        return res.json();
      })
      .then((json) => applySociumDarkPalette(json as maplibregl.StyleSpecification))
      .catch((err) => {
        cachedDarkStylePromise = null;
        throw err;
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
      });
  }
  return cachedDarkStylePromise;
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
  const [styleRevision, setStyleRevision] = useState(0);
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

  // Fetch artifacts for padded bounding box with zero redundant calls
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

  // Acquire GPS coordinates smoothly
  const requestUserLocation = useCallback(
    async (opts?: { flyTo?: boolean; zoom?: number; silent?: boolean }): Promise<{ lat: number; lng: number } | null> => {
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
          requestUserLocation({ flyTo: true, zoom: DEFAULT_USER_ZOOM, silent: true }).then((coords) => {
            if (coords && mounted) fetchArtifactsRef.current({ force: true });
          });
        })
        .catch(() => {
          if (!mounted) return;
          requestUserLocation({ flyTo: true, zoom: DEFAULT_USER_ZOOM, silent: true }).then((coords) => {
            if (coords && mounted) fetchArtifactsRef.current({ force: true });
          });
        });
    } else {
      requestUserLocation({ flyTo: true, zoom: DEFAULT_USER_ZOOM, silent: true }).then((coords) => {
        if (coords && mounted) fetchArtifactsRef.current({ force: true });
      });
    }

    return () => {
      mounted = false;
    };
  }, [isActive, requestUserLocation]);

  // Initialize MapLibre GL JS v4.7.1 once with full gestures, sprite guard, self-healing listeners, and strict cleanup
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

    setMapError(null);

    const stylePromise =
      mapThemeRef.current === 'satellite' ? Promise.resolve(SATELLITE_STYLE) : loadDarkMapStyle();

    stylePromise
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

        const syncOnStyleReady = () => {
          if (cancelled || !mapRef.current) return;
          if (!mapRef.current.isStyleLoaded()) return;
          mapRef.current.resize();
          setMapReady(true);
          setStyleRevision((n) => n + 1);
          fetchArtifactsRef.current({ force: true });
        };

        // Dual load + style.load mounting + lightweight styledata/idle safety net
        map.on('load', syncOnStyleReady);
        map.on('style.load', syncOnStyleReady);
        map.on('styledata', () => {
          if (!cancelled && mapRef.current?.isStyleLoaded()) {
            setMapReady((prev) => (prev ? prev : true));
          }
        });
        map.on('idle', () => {
          if (!cancelled && mapRef.current?.isStyleLoaded()) {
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

  // Switch between Dark Vector and Satellite styles smoothly
  const handleToggleTheme = async () => {
    const nextTheme: MapTheme = mapThemeRef.current === 'dark' ? 'satellite' : 'dark';
    setMapTheme(nextTheme);
    mapThemeRef.current = nextTheme;
    try {
      localStorage.setItem(MAP_THEME_STORAGE_KEY, nextTheme);
    } catch {}

    const map = mapRef.current;
    if (!map) return;

    try {
      const nextStyle = nextTheme === 'satellite' ? SATELLITE_STYLE : await loadDarkMapStyle();
      if (mapRef.current && mapThemeRef.current === nextTheme) {
        mapRef.current.setStyle(nextStyle, { diff: false });
      }
    } catch {
      toast.error('Could not switch map style.');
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

  // Render pulsing current-user locator marker (re-attached safely after style switches)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !userCoords) return;

    if (userMarkerRef.current) {
      userMarkerRef.current.remove();
      userMarkerRef.current = null;
    }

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
  }, [userCoords, mapReady, styleRevision]);

  // Render cluster & artifact pin markers safely via DOM nodes
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    items.forEach((item) => {
      if (item.kind === 'cluster') {
        const cluster = item as ArtifactClusterItem;
        const size = cluster.count >= 100 ? 48 : cluster.count >= 20 ? 44 : 38;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('aria-label', `${cluster.count} artifacts cluster`);
        btn.style.width = `${size}px`;
        btn.style.height = `${size}px`;
        btn.className =
          'relative rounded-full bg-black/85 border border-white/35 backdrop-blur-md text-white text-xs font-semibold tabular-nums flex items-center justify-center shadow-[0_6px_22px_rgba(0,0,0,0.75)] active:scale-95 transition-transform cursor-pointer';

        const countSpan = document.createElement('span');
        countSpan.textContent = formatClusterCount(cluster.count);
        btn.appendChild(countSpan);

        if (cluster.has_locked) {
          const lockBadge = document.createElement('div');
          lockBadge.className =
            'absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-zinc-950 border border-white/35 flex items-center justify-center text-white/90';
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

        const marker = new maplibregl.Marker({ element: btn, anchor: 'center' })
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

        let rootEl: HTMLElement = btn;

        if (pin.is_geo_locked && !pin.is_unlocked) {
          btn.className =
            'relative w-9 h-9 rounded-full bg-zinc-950/92 border border-white/30 backdrop-blur-md text-white/90 flex items-center justify-center shadow-[0_6px_18px_rgba(0,0,0,0.85)] active:scale-95 transition-transform cursor-pointer';
          btn.appendChild(createLockSvgElement(false, 15));
        } else {
          btn.className = isOwn
            ? 'relative w-9 h-9 rounded-full overflow-hidden bg-zinc-900 border-2 border-white shadow-[0_6px_18px_rgba(0,0,0,0.8)] flex items-center justify-center active:scale-95 transition-transform cursor-pointer'
            : 'relative w-9 h-9 rounded-full overflow-hidden bg-zinc-900 border border-white/65 shadow-[0_6px_18px_rgba(0,0,0,0.8)] flex items-center justify-center active:scale-95 transition-transform cursor-pointer';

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

          if (pin.is_geo_locked && pin.is_unlocked) {
            const wrap = document.createElement('div');
            wrap.className = 'relative flex items-center justify-center';
            wrap.appendChild(btn);

            const unlockBadge = document.createElement('div');
            unlockBadge.className =
              'absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full bg-white text-black border border-black flex items-center justify-center pointer-events-none';
            unlockBadge.appendChild(createLockSvgElement(true, 9));
            wrap.appendChild(unlockBadge);

            rootEl = wrap;
          }
        }

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          setSelectedArtifactId(pin.id);
        });

        const marker = new maplibregl.Marker({ element: rootEl, anchor: 'center' })
          .setLngLat([pin.lng, pin.lat])
          .addTo(map);
        markersRef.current.push(marker);
      }
    });
  }, [items, mapReady, currentUserId, styleRevision]);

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

  const handleRecenter = async () => {
    const coords = await requestUserLocation({
      flyTo: true,
      zoom: Math.max(DEFAULT_USER_ZOOM, mapRef.current?.getZoom() || DEFAULT_USER_ZOOM),
    });
    if (coords) {
      fetchArtifactsRef.current({ force: true });
    }
  };

  const handleSavedArtifact = ({ lat, lng, id }: { lat: number; lng: number; id?: string }) => {
    cachedFetchRef.current = null;
    if (!editingArtifact && mapRef.current) {
      mapRef.current.flyTo({
        center: [lng, lat],
        zoom: Math.max(mapRef.current.getZoom(), 14.5),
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
    <div className="relative w-full h-full bg-[#0d1016] overflow-hidden">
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
            className="w-8 h-8 rounded-full bg-black/75 border border-white/12 backdrop-blur-xl text-white/70 hover:text-white flex items-center justify-center shadow-[0_8px_24px_rgba(0,0,0,0.65)] active:scale-95 transition-transform"
          >
            <Info size={15} />
          </button>

          <AnimatePresence>
            {showInfoPopover && (
              <motion.div
                initial={{ opacity: 0, y: -6, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.96 }}
                transition={{ duration: 0.16 }}
                className="absolute top-10 left-0 w-56 rounded-2xl bg-black/88 border border-white/15 backdrop-blur-xl p-3 text-[11px] text-white/70 leading-relaxed shadow-[0_14px_38px_rgba(0,0,0,0.75)]"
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
          className={`pointer-events-auto shrink-0 w-8 h-8 rounded-full border backdrop-blur-xl flex items-center justify-center shadow-[0_8px_24px_rgba(0,0,0,0.65)] active:scale-95 transition-all ${
            mapTheme === 'satellite'
              ? 'bg-white text-black border-white'
              : 'bg-black/75 text-white/70 hover:text-white border-white/12'
          }`}
        >
          <Layers size={15} />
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
                cachedDarkStylePromise = null;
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
          aria-label="Center on my location"
          className="w-11 h-11 rounded-full bg-black/80 border border-white/15 backdrop-blur-xl text-white/85 flex items-center justify-center shadow-[0_8px_24px_rgba(0,0,0,0.65)] active:scale-95 transition-transform disabled:opacity-60"
        >
          <LocateFixed size={19} className={locating ? 'animate-pulse' : ''} />
        </button>

        <button
          type="button"
          onClick={handleOpenCreate}
          aria-label="Add artifact"
          className="w-13 h-13 rounded-full bg-white text-black flex items-center justify-center shadow-[0_10px_28px_rgba(0,0,0,0.75)] active:scale-95 transition-transform"
        >
          <Plus size={24} strokeWidth={2.4} />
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
