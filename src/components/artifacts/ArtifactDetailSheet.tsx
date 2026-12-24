import React, { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { X, Lock, RefreshCw, Edit2, Trash2, Loader2, Navigation } from 'lucide-react';
import toast from 'react-hot-toast';
import { supabase } from '@/src/lib/supabase';
import { ArtifactDetail } from '@/src/types';
import { renderClickableAndMentionText } from '@/src/lib/utils';
import {
  formatArtifactVisibilityLabel,
  formatDistanceMeters,
  formatRelativeTime,
  stripEmail,
  isValidHttpUrl,
} from '@/src/lib/artifacts';

interface ArtifactDetailSheetProps {
  artifactId: string | null;
  currentUserId: string;
  userCoords: { lat: number; lng: number } | null;
  onRequestLocation: () => Promise<{ lat: number; lng: number } | null>;
  onClose: () => void;
  onUserClick: (userId: string) => void;
  onEdit: (detail: ArtifactDetail) => void;
  onDeleted: (artifactId: string) => void;
  onMissing?: (artifactId: string) => void;
  reloadToken?: number;
}

export default function ArtifactDetailSheet({
  artifactId,
  currentUserId,
  userCoords,
  onRequestLocation,
  onClose,
  onUserClick,
  onEdit,
  onDeleted,
  onMissing,
  reloadToken = 0,
}: ArtifactDetailSheetProps) {
  const [detail, setDetail] = useState<ArtifactDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [fullscreenImage, setFullscreenImage] = useState<string | null>(null);

  const fetchDetail = useCallback(
    async (coordsOverride?: { lat: number; lng: number } | null) => {
      if (!artifactId) return;
      const activeCoords = coordsOverride !== undefined ? coordsOverride : userCoords;
      setErrorMsg(null);
      try {
        const { data, error } = await supabase.rpc('get_artifact_detail', {
          p_artifact_id: artifactId,
          p_user_lat: activeCoords?.lat ?? null,
          p_user_lng: activeCoords?.lng ?? null,
        });

        if (error) throw error;
        if (!data) {
          setDetail(null);
          setErrorMsg('This artifact is no longer available.');
          onMissing?.(artifactId);
          return;
        }
        setDetail(data as ArtifactDetail);
      } catch (err: any) {
        console.error('Error fetching artifact detail:', err);
        setErrorMsg('Could not load this artifact.');
      }
    },
    [artifactId, userCoords, onMissing]
  );

  useEffect(() => {
    if (!artifactId) {
      setDetail(null);
      setConfirmDelete(false);
      setFullscreenImage(null);
      setErrorMsg(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setConfirmDelete(false);

    fetchDetail().finally(() => {
      if (!cancelled) setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [artifactId, reloadToken]);

  const handleRecheckDistance = async () => {
    if (rechecking) return;
    setRechecking(true);
    try {
      const freshCoords = await onRequestLocation();
      await fetchDetail(freshCoords);
    } finally {
      setRechecking(false);
    }
  };

  const handleDelete = async () => {
    if (!detail || deleting) return;
    setDeleting(true);
    try {
      const { data: rpcData, error: rpcError } = await supabase.rpc('soft_delete_artifact', {
        p_artifact_id: detail.id,
      });

      if (rpcError) {
        // Fallback if MIGRATION_ARTIFACTS_SYNC.sql has not been executed yet
        if (rpcError.code === '42883' || rpcError.code === 'PGRST202') {
          const { error: delError } = await supabase
            .from('artifacts')
            .delete()
            .eq('id', detail.id)
            .eq('user_id', currentUserId);
          if (delError) throw delError;
        } else {
          throw rpcError;
        }
      } else if (rpcData && rpcData.ok === false && rpcData.error !== 'not_found') {
        throw new Error('Could not delete artifact.');
      }

      toast.success('Artifact deleted');
      onDeleted(detail.id);
      onClose();
    } catch (err: any) {
      console.error('Error deleting artifact:', err);
      toast.error(err?.message || 'Could not delete artifact.');
    } finally {
      setDeleting(false);
    }
  };

  const isOwner = Boolean(detail && detail.user_id === currentUserId);
  const authorName = detail
    ? stripEmail(detail.author?.full_name || detail.author?.username) || 'Someone'
    : '';
  const distanceLabel = formatDistanceMeters(detail?.distance_meters);
  const remainingMeters =
    detail && detail.distance_meters !== null
      ? Math.max(0, detail.distance_meters - detail.unlock_radius_meters)
      : null;
  const proximityRatio =
    detail && detail.distance_meters !== null && detail.distance_meters > 0
      ? Math.max(0.06, Math.min(1, detail.unlock_radius_meters / detail.distance_meters))
      : 0;

  return (
    <>
      <AnimatePresence>
        {artifactId && (
          <motion.div
            key="artifact-sheet-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, pointerEvents: 'auto' }}
            exit={{ opacity: 0, pointerEvents: 'none', transition: { duration: 0.16, ease: 'easeOut' } }}
            transition={{ duration: 0.18 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/60 z-30 flex items-end justify-center"
          >
            <motion.div
              key="artifact-sheet-panel"
              initial={{ y: '100%' }}
              animate={{ y: 0, pointerEvents: 'auto' }}
              exit={{ y: '100%', pointerEvents: 'none', transition: { duration: 0.18, ease: [0.32, 0.72, 0, 1] } }}
              transition={{ type: 'spring', damping: 30, stiffness: 300 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-lg bg-zinc-950 border-t border-white/10 rounded-t-3xl max-h-[88%] flex flex-col overflow-hidden"
            >
              {/* Drag Handle */}
              <div className="pt-3 pb-1 flex justify-center shrink-0">
                <div className="w-9 h-1 rounded-full bg-white/20" />
              </div>

              {loading && !detail ? (
                <div className="py-16 flex flex-col items-center justify-center gap-3 text-white/45">
                  <Loader2 size={20} className="animate-spin" />
                </div>
              ) : errorMsg ? (
                <div className="px-6 py-12 text-center space-y-4">
                  <p className="text-sm text-white/60">{errorMsg}</p>
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-5 py-2 rounded-full bg-white/10 text-xs font-medium text-white"
                  >
                    Close
                  </button>
                </div>
              ) : detail ? (
                <>
                  {/* Header */}
                  <div className="px-5 pt-2 pb-3 flex items-center justify-between gap-3 border-b border-white/[0.08] shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onUserClick(detail.author.id);
                      }}
                      className="flex items-center gap-3 min-w-0 text-left active:opacity-75 transition-opacity"
                    >
                      <div className="w-9 h-9 rounded-full overflow-hidden bg-white/10 border border-white/10 shrink-0 flex items-center justify-center">
                        {detail.author.avatar_url && isValidHttpUrl(detail.author.avatar_url) ? (
                          <img
                            src={detail.author.avatar_url}
                            alt={authorName}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <span className="text-xs font-semibold text-white/75 uppercase">
                            {authorName.charAt(0)}
                          </span>
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-white truncate">{authorName}</p>
                        <div className="flex items-center gap-1.5 text-[11px] text-white/45 tabular-nums">
                          <span>{formatRelativeTime(detail.created_at)}</span>
                          {isOwner && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{formatArtifactVisibilityLabel(detail.visibility_mode, detail.audience)}</span>
                            </>
                          )}
                          {distanceLabel && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{distanceLabel} away</span>
                            </>
                          )}
                        </div>
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      {isOwner && (
                        <>
                          <button
                            type="button"
                            onClick={() => onEdit(detail)}
                            aria-label="Edit artifact"
                            className="w-9 h-9 rounded-full flex items-center justify-center text-white/55 hover:text-white hover:bg-white/[0.08] transition-colors"
                          >
                            <Edit2 size={16} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelete((prev) => !prev)}
                            aria-label="Delete artifact"
                            className="w-9 h-9 rounded-full flex items-center justify-center text-white/55 hover:text-red-400 hover:bg-white/[0.08] transition-colors"
                          >
                            <Trash2 size={16} />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={onClose}
                        aria-label="Close"
                        className="w-9 h-9 rounded-full flex items-center justify-center text-white/55 hover:text-white hover:bg-white/[0.08] transition-colors"
                      >
                        <X size={18} />
                      </button>
                    </div>
                  </div>

                  {/* Inline Delete Confirmation */}
                  {confirmDelete && isOwner && (
                    <div className="px-5 py-3 bg-red-500/10 border-b border-red-500/20 flex items-center justify-between gap-3 shrink-0">
                      <p className="text-xs text-red-200/90 font-medium">Delete this artifact?</p>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(false)}
                          className="px-3 py-1.5 rounded-full bg-white/10 text-xs text-white/80 font-medium"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={handleDelete}
                          disabled={deleting}
                          className="px-3.5 py-1.5 rounded-full bg-red-500 text-xs text-white font-semibold disabled:opacity-50"
                        >
                          {deleting ? 'Deleting...' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Body */}
                  <div className="px-5 py-5 overflow-y-auto space-y-4">
                    {!detail.is_unlocked ? (
                      <div className="py-6 flex flex-col items-center text-center space-y-4">
                        <div className="w-14 h-14 rounded-full bg-white/[0.06] border border-white/15 flex items-center justify-center">
                          <Lock size={22} className="text-white/85" />
                        </div>
                        <div className="space-y-1">
                          <p className="text-base font-semibold text-white">Location locked</p>
                          <p className="text-xs text-white/50 max-w-[260px] leading-relaxed tabular-nums">
                            {remainingMeters !== null
                              ? `Move ${formatDistanceMeters(remainingMeters)} closer to unlock this memory (within ${detail.unlock_radius_meters} m).`
                              : `Enable location and move within ${detail.unlock_radius_meters} m to unlock this memory.`}
                          </p>
                        </div>

                        {detail.distance_meters !== null && (
                          <div className="w-full max-w-[240px] space-y-1.5">
                            <div className="h-1 w-full rounded-full bg-white/10 overflow-hidden">
                              <div
                                className="h-full bg-white rounded-full transition-all duration-300"
                                style={{ width: `${Math.round(proximityRatio * 100)}%` }}
                              />
                            </div>
                            <p className="text-[11px] text-white/35 tabular-nums flex items-center justify-center gap-1">
                              <Navigation size={10} />
                              <span>{distanceLabel} away · {detail.unlock_radius_meters} m unlock radius</span>
                            </p>
                          </div>
                        )}

                        <button
                          type="button"
                          onClick={handleRecheckDistance}
                          disabled={rechecking}
                          className="mt-1 px-5 py-2.5 rounded-full bg-white text-black text-xs font-semibold flex items-center gap-2 active:scale-95 transition-transform disabled:opacity-50"
                        >
                          <RefreshCw size={13} className={rechecking ? 'animate-spin' : ''} />
                          <span>{rechecking ? 'Checking...' : 'Check distance'}</span>
                        </button>
                      </div>
                    ) : (
                      <>
                        {detail.image_url && isValidHttpUrl(detail.image_url) && (
                          <button
                            type="button"
                            onClick={() => setFullscreenImage(detail.image_url)}
                            className="block w-full rounded-2xl overflow-hidden bg-black border border-white/10 active:opacity-90 transition-opacity"
                          >
                            <img
                              src={detail.image_url}
                              alt="Artifact photo"
                              referrerPolicy="no-referrer"
                              className="w-full max-h-[380px] object-cover"
                            />
                          </button>
                        )}
                        {detail.content && (
                          <p className="text-[15px] leading-relaxed text-white/90 whitespace-pre-wrap break-words">
                            {renderClickableAndMentionText(detail.content, (uid) => {
                              onClose();
                              onUserClick(uid);
                            })}
                          </p>
                        )}
                        {detail.is_geo_locked && (
                          <p className="text-[11px] text-white/40 pt-1 tabular-nums">
                            Locked within {detail.unlock_radius_meters} m of this spot
                          </p>
                        )}
                      </>
                    )}
                  </div>
                </>
              ) : null}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Fullscreen Photo Preview (portaled above header and navbar) */}
      {typeof document !== 'undefined' && createPortal(
        <AnimatePresence>
          {fullscreenImage && (
            <motion.div
              key="artifact-photo-viewer"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setFullscreenImage(null)}
              className="fixed inset-0 bg-black z-[140] flex items-center justify-center p-4"
            >
              <button
                type="button"
                onClick={() => setFullscreenImage(null)}
                aria-label="Close photo"
                className="absolute top-[calc(1rem+env(safe-area-inset-top))] right-4 w-10 h-10 rounded-full bg-white/10 flex items-center justify-center text-white"
              >
                <X size={20} />
              </button>
              <img
                src={fullscreenImage}
                alt="Artifact fullscreen"
                referrerPolicy="no-referrer"
                className="max-w-full max-h-full object-contain rounded-lg"
              />
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </>
  );
}
