export interface Profile {
  id: string;
  username: string;
  full_name: string | null;
  avatar_url: string | null;
  avatar_hd_url?: string | null;
  bio: string | null;
  base_timestamp?: string | null;
  created_at?: string;
  updated_at: string;
}

export type PostVisibilityMode = 'all_connections' | 'allowed_list' | 'except_list';
export type ArtifactVisibilityMode = 'public' | 'all_connections' | 'allowed_list' | 'except_list';
export type ArtifactFilter = 'global' | 'connections' | 'mine' | 'locked';

export interface Post {
  id: string;
  user_id: string;
  image_url: string | null;
  caption: string | null;
  visibility_mode?: PostVisibilityMode;
  audience?: string[] | null;
  visible_to?: string[] | null;
  is_profile_picture_update?: boolean;
  created_at: string;
  profiles: Profile;
  likes_count?: number;
  has_liked?: boolean;
  comments_count?: number;
}

export interface Comment {
  id: string;
  post_id: string;
  user_id: string;
  content: string;
  created_at: string;
  profiles: Profile;
}

export interface Connection {
  id: string;
  requester_id: string;
  receiver_id: string;
  status: 'pending' | 'accepted';
  created_at: string;
  profiles?: Profile;
}

export interface ArtifactAuthor {
  id: string;
  full_name: string | null;
  username: string | null;
  avatar_url: string | null;
}

export interface ArtifactClusterItem {
  kind: 'cluster';
  cluster_id: string;
  count: number;
  lat: number;
  lng: number;
  min_lat: number;
  min_lng: number;
  max_lat: number;
  max_lng: number;
  has_locked: boolean;
}

export interface ArtifactPinItem {
  kind: 'artifact';
  id: string;
  user_id: string;
  lat: number;
  lng: number;
  visibility_mode: ArtifactVisibilityMode;
  is_geo_locked: boolean;
  unlock_radius_meters: number;
  is_unlocked: boolean;
  distance_meters: number | null;
  created_at: string;
  author: ArtifactAuthor;
}

export type ArtifactMapItem = ArtifactClusterItem | ArtifactPinItem;

export interface ArtifactDetail {
  id: string;
  user_id: string;
  lat: number;
  lng: number;
  visibility_mode: ArtifactVisibilityMode;
  audience?: string[] | null;
  is_geo_locked: boolean;
  unlock_radius_meters: number;
  is_unlocked: boolean;
  distance_meters: number | null;
  content: string | null;
  image_url: string | null;
  has_image: boolean;
  created_at: string;
  updated_at: string;
  author: ArtifactAuthor;
}

export interface ArtifactTileCoord {
  z: number;
  x: number;
  y: number;
}

export type ArtifactTileMode = 'e' | 'p' | 'c';

/**
 * Compact pin tuple returned by get_artifacts_in_tiles and sync_artifacts_delta:
 * [id, user_id, lat, lng, vis_code, is_locked(0|1), unlock_radius_m, is_conn(0|1), created_at, updated_at]
 */
export type ArtifactPinTuple = [
  id: string,
  user_id: string,
  lat: number,
  lng: number,
  vis_code: number,
  is_locked: number,
  unlock_radius_meters: number,
  is_conn: number,
  created_at: string,
  updated_at: string,
];

/**
 * Compact author tuple: [full_name, username, avatar_url]
 */
export type ArtifactAuthorTuple = [
  full_name: string | null,
  username: string | null,
  avatar_url: string | null,
];

export interface CachedArtifactPin {
  id: string;
  user_id: string;
  lat: number;
  lng: number;
  visibility_mode: ArtifactVisibilityMode;
  is_geo_locked: boolean;
  unlock_radius_meters: number;
  is_conn: boolean;
  created_at: string;
  updated_at: string;
  /** Z16 Morton tile_code computed locally for instant exact tile lookup */
  tile_code: number;
}

export interface ArtifactTileClusterSummary {
  z: number;
  x: number;
  y: number;
  key: string;
  count: number;
  lat: number;
  lng: number;
  minLat: number;
  minLng: number;
  maxLat: number;
  maxLng: number;
  hasLocked: boolean;
}

export interface ArtifactTileRecord {
  z: number;
  x: number;
  y: number;
  key: string;
  mode: ArtifactTileMode;
  /** True only when mode === 'p' at max zoom Z16 and server hit the 120-pin safety cap */
  capped?: boolean;
  /** Present when mode === 'c' */
  cluster?: ArtifactTileClusterSummary;
  lastUsedAt: number;
}

export interface ArtifactTileResponseItem {
  z: number;
  x: number;
  y: number;
  m: ArtifactTileMode;
  cap?: boolean;
  pins?: ArtifactPinTuple[];
  c?: number;
  lat?: number;
  lng?: number;
  minLat?: number;
  minLng?: number;
  maxLat?: number;
  maxLng?: number;
  hl?: boolean;
}

export interface ArtifactTileBatchResponse {
  cursor: string;
  ch: string;
  t: ArtifactTileResponseItem[];
  a: Record<string, ArtifactAuthorTuple>;
}

export interface ArtifactDeltaResponse {
  mode: 'delta' | 'resync';
  cursor: string;
  ch: string;
  cc: boolean;
  u?: ArtifactPinTuple[];
  d?: string[];
  c?: ArtifactTileResponseItem[];
  a?: Record<string, ArtifactAuthorTuple>;
}

