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
