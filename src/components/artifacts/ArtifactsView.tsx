import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { motion, AnimatePresence } from 'motion/react';
import { Plus, LocateFixed, Compass, Navigation } from 'lucide-react';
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

const DEFAULT_CENTER: [number, number] = [0, 20];
const DEFAULT_USER_ZOOM = 13;
const DEFAULT_WORLD_ZOOM = 2.4;
const BOUNDS_PAD_RATIO = 0.4;
const MOVEEND_DEBOUNCE_MS = 220;
const LAST_COORDS_STORAGE_KEY = 'socium_artifacts_last_coords';

const FILTERS: { id: ArtifactFilter; label: string }[] = [
  { id: 'global', label: 'Global' },
  { id: 'connections', label: 'Connections' },
  { id: 'mine', label: 'Mine' },
  { id: 'locked', label: 'Locked' },
];

const TRUE_BLACK_MAP_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    'carto-dark': {
      type: 'raster',
      tiles: [
        'https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
        'https://b.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
        'https://c.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
        'https://d.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
      ],
      tileSize: 256,
      maxzoom: 19,
      attribution: '&copy; OpenStreetMap &copy; CARTO',
    },
  },
  layers: [
    {
      id: 'background',
      type: 'background',
      paint: { 'background-color': '#000000' },
    },
    {
      id: 'carto-dark-layer',
      type: 'raster',
      source: 'carto-dark',
      paint: {
        'raster-brightness-min': 0,
        'raster-brightness-max': 0.86,
        'raster-contrast': 0.24,
        'raster-saturation': -1,
        'raster-fade-duration': 180,
      },
    },
  ],
};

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

  // Clamp normalized world-wide pans so Postgres envelope stays clean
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

  const [filter, setFilter] = useState<ArtifactFilter>('global');
  const filterRef = useRef<ArtifactFilter>('global');
  filterRef.current = filter;

  const [items, setItems] = useState<ArtifactMapItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [setupMissing, setSetupMissing] = useState(false);
  const [userCoords, setUserCoords] = useState<{ lat: number; lng: number } | null>(() => readCachedCoords());
  const userCoordsRef = useRef<{ lat: number; lng: number } | null>(userCoords);
  userCoordsRef.current = userCoords;

  const [permissionState, setPermissionState] = useState<'checking' | 'prompt' | 'granted' | 'denied'>('checking');
  const [showPermissionCard, setShowPermissionCard] = useState(false);
  const [hasDismissedPrompt, setHasDismissedPrompt] = useState(false);
  const [locating, setLocating] = useState(false);

  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [detailReloadToken, setDetailReloadToken] = useState(0);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingArtifact, setEditingArtifact] = useState<ArtifactDetail | null>(null);
  const [mapReady, setMapReady] = useState(false);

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
            setShowPermissionCard(false);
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
                toast.error('Location permission was denied.');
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

  // Check geolocation permission on mount
  useEffect(() => {
    let mounted = true;
    const checkPermission = async () => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        if (mounted) setPermissionState('denied');
        return;
      }

      if (navigator.permissions && typeof navigator.permissions.query === 'function') {
        try {
          const status = await navigator.permissions.query({ name: 'geolocation' as PermissionName });
          if (!mounted) return;
          setPermissionState(status.state);
          if (status.state === 'granted') {
            setShowPermissionCard(false);
            requestUserLocation({ flyTo: true, zoom: DEFAULT_USER_ZOOM, silent: true });
          } else if (!hasDismissedPrompt) {
            setShowPermissionCard(true);
          }
          status.onchange = () => {
            if (!mounted) return;
            setPermissionState(status.state);
            if (status.state === 'granted') {
              setShowPermissionCard(false);
            }
          };
          return;
        } catch {}
      }

      if (mounted) {
        setPermissionState('prompt');
        if (!hasDismissedPrompt) setShowPermissionCard(true);
      }
    };

    checkPermission();
    return () => {
      mounted = false;
    };
  }, [hasDismissedPrompt, requestUserLocation]);

  // Initialize MapLibre once
  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;

    const initialCoords = readCachedCoords();
    const map = new maplibregl.Map({
      container: mapContainerRef.current,
      style: TRUE_BLACK_MAP_STYLE,
      center: initialCoords ? [initialCoords.lng, initialCoords.lat] : DEFAULT_CENTER,
      zoom: initialCoords ? DEFAULT_USER_ZOOM : DEFAULT_WORLD_ZOOM,
      minZoom: 1.5,
      maxZoom: 19,
      pitchWithRotate: false,
      dragRotate: false,
      touchPitch: false,
      attributionControl: { compact: false },
    });

    map.touchZoomRotate.disableRotation();
    mapRef.current = map;

    map.on('load', () => {
      setMapReady(true);
      fetchArtifactsForMap({ force: true });
    });

    const handleMoveEnd = () => {
      if (moveDebounceRef.current) {
        window.clearTimeout(moveDebounceRef.current);
      }
      moveDebounceRef.current = window.setTimeout(() => {
        fetchArtifactsForMap();
      }, MOVEEND_DEBOUNCE_MS);
    };

    map.on('moveend', handleMoveEnd);

    return () => {
      if (moveDebounceRef.current) {
        window.clearTimeout(moveDebounceRef.current);
        moveDebounceRef.current = null;
      }
      markersRef.current.forEach((m) => m.remove());
      markersRef.current = [];
      if (userMarkerRef.current) {
        userMarkerRef.current.remove();
        userMarkerRef.current = null;
      }
      map.remove();
      mapRef.current = null;
      setMapReady(false);
    };
  }, [fetchArtifactsForMap]);

  // Ensure crisp canvas sizing whenever tab becomes active
  useEffect(() => {
    if (isActive && mapRef.current) {
      const id = window.requestAnimationFrame(() => {
        mapRef.current?.resize();
      });
      return () => window.cancelAnimationFrame(id);
    }
  }, [isActive]);

  // Re-fetch when filter changes
  const handleFilterChange = (nextFilter: ArtifactFilter) => {
    if (nextFilter === filter) return;
    setFilter(nextFilter);
    filterRef.current = nextFilter;
    fetchArtifactsForMap({ force: true, filterOverride: nextFilter });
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
      dot.className = 'relative w-3 h-3 rounded-full bg-white border-2 border-black shadow-[0_0_10px_rgba(255,255,255,0.65)]';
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

            btn.addEventListener('click', (e) => {
              e.stopPropagation();
              setSelectedArtifactId(pin.id);
            });

            const marker = new maplibregl.Marker({ element: wrap, anchor: 'center' })
              .setLngLat([pin.lng, pin.lat])
              .addTo(map);
            markersRef.current.push(marker);
            return;
          }
        }

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          setSelectedArtifactId(pin.id);
        });

        const marker = new maplibregl.Marker({ element: btn, anchor: 'center' })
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

  const handleRecenter = async () => {
    const coords = await requestUserLocation({ flyTo: true, zoom: Math.max(DEFAULT_USER_ZOOM, mapRef.current?.getZoom() || DEFAULT_USER_ZOOM) });
    if (coords) {
      fetchArtifactsForMap({ force: true });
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
    fetchArtifactsForMap({ force: true });
    if (editingArtifact && id && selectedArtifactId === id) {
      setDetailReloadToken((n) => n + 1);
    }
    setEditingArtifact(null);
  };

  const handleDeletedArtifact = (deletedId: string) => {
    cachedFetchRef.current = null;
    setItems((prev) => prev.filter((item) => item.kind !== 'artifact' || item.id !== deletedId));
    fetchArtifactsForMap({ force: true });
  };

  return (
    <div className="relative w-full h-full bg-black overflow-hidden">
      {/* Live True-Black MapLibre Canvas */}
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

      {/* Subtle Floating Filter Bar */}
      <div className="absolute top-3 left-3 right-3 z-20 flex justify-center pointer-events-none">
        <div className="pointer-events-auto inline-flex items-center gap-0.5 p-1 rounded-full bg-black/75 border border-white/12 backdrop-blur-xl shadow-[0_8px_30px_rgba(0,0,0,0.65)] max-w-full overflow-x-auto no-scrollbar">
          {FILTERS.map((f) => {
            const active = filter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => handleFilterChange(f.id)}
                className={`px-3.5 py-1.5 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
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
      </div>

      {/* Calm empty / setup notice if SQL migration hasn't been executed yet */}
      {setupMissing && (
        <div className="absolute top-16 left-4 right-4 z-20 pointer-events-none flex justify-center">
          <div className="pointer-events-auto max-w-sm rounded-2xl bg-zinc-950/92 border border-white/15 backdrop-blur-xl px-4 py-3 text-center">
            <p className="text-xs font-medium text-white/90">Database setup required</p>
            <p className="text-[11px] text-white/50 mt-1 leading-relaxed">
              Run <span className="font-mono text-white/75">MIGRATION_ARTIFACTS.sql</span> in your Supabase SQL Editor to activate Artifacts.
            </p>
          </div>
        </div>
      )}

      {/* Subtle quiet empty hint when zoomed in with no results */}
      {!loading && !setupMissing && mapReady && !showPermissionCard && items.length === 0 && (
        <div className="absolute top-16 left-1/2 -translate-x-1/2 z-10 pointer-events-none">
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

      {/* Inline Location Permission Sheet (before triggering native browser prompt) */}
      <AnimatePresence>
        {showPermissionCard && permissionState !== 'granted' && (
          <motion.div
            key="artifacts-location-prompt"
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 18 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-x-4 bottom-6 z-30 flex justify-center"
          >
            <div className="w-full max-w-sm rounded-3xl bg-zinc-950/95 border border-white/12 backdrop-blur-xl p-5 shadow-[0_20px_50px_rgba(0,0,0,0.85)]">
              <div className="flex items-start gap-3.5">
                <div className="w-10 h-10 rounded-full bg-white/[0.08] border border-white/10 flex items-center justify-center shrink-0 text-white/85">
                  <Compass size={20} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-white">Discover nearby artifacts</h3>
                  <p className="text-xs text-white/50 mt-1 leading-relaxed">
                    Allow location access to jump to your area, place memories, and unlock geo-locked artifacts around you.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2.5 mt-4">
                <button
                  type="button"
                  onClick={() => {
                    setHasDismissedPrompt(true);
                    setShowPermissionCard(false);
                  }}
                  className="flex-1 py-2.5 rounded-full bg-white/[0.07] text-xs font-medium text-white/70 hover:text-white active:scale-95 transition-all"
                >
                  Browse map
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const coords = await requestUserLocation({ flyTo: true, zoom: DEFAULT_USER_ZOOM });
                    if (coords) {
                      fetchArtifactsForMap({ force: true });
                    } else {
                      setHasDismissedPrompt(true);
                      setShowPermissionCard(false);
                    }
                  }}
                  disabled={locating}
                  className="flex-1 py-2.5 rounded-full bg-white text-black text-xs font-semibold flex items-center justify-center gap-1.5 active:scale-95 transition-transform disabled:opacity-60"
                >
                  <Navigation size={12} />
                  <span>{locating ? 'Locating...' : 'Enable location'}</span>
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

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
