import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { X, Camera, Lock, MapPin, RefreshCw, ChevronRight, Globe, Users, ShieldCheck, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { supabase } from '@/src/lib/supabase';
import { ArtifactDetail, ArtifactVisibilityMode } from '@/src/types';
import { optimizePostOrChatImage } from '@/src/lib/cropImage';
import {
  DEFAULT_UNLOCK_RADIUS_METERS,
  UNLOCK_RADIUS_OPTIONS,
  formatArtifactVisibilityLabel,
  uploadArtifactImage,
  isValidHttpUrl,
} from '@/src/lib/artifacts';
import PostVisibilityModal from '@/src/components/PostVisibilityModal';
import { FullscreenImageViewer } from '@/src/components/chat/FullscreenImageViewer';

export interface ArtifactDraft {
  content: string;
  rawImageFile: File | null;
  previewUrl: string | null;
  visibilityMode: ArtifactVisibilityMode;
  audience: string[];
  isGeoLocked: boolean;
  unlockRadius: number;
  coords: { lat: number; lng: number } | null;
}

interface CreateArtifactModalProps {
  isOpen: boolean;
  onClose: () => void;
  userId: string;
  userCoords: { lat: number; lng: number } | null;
  liveUserCoords?: { lat: number; lng: number } | null;
  onRequestLocation: () => Promise<{ lat: number; lng: number } | null>;
  editingArtifact?: ArtifactDetail | null;
  draft?: ArtifactDraft | null;
  onSaveDraft?: (draft: ArtifactDraft | null) => void;
  onSaved: (artifact: {
    id: string;
    lat: number;
    lng: number;
    visibility_mode: ArtifactVisibilityMode;
    is_geo_locked: boolean;
    unlock_radius_meters: number;
    created_at?: string;
    updated_at?: string;
    isEdit: boolean;
  }) => void;
}

function isMeaningfulDraft(d: ArtifactDraft): boolean {
  return Boolean(
    d.content.trim() ||
      d.rawImageFile ||
      d.previewUrl ||
      d.isGeoLocked ||
      d.visibilityMode !== 'public' ||
      d.audience.length > 0 ||
      d.unlockRadius !== DEFAULT_UNLOCK_RADIUS_METERS
  );
}

export default function CreateArtifactModal({
  isOpen,
  onClose,
  userId,
  userCoords,
  liveUserCoords = null,
  onRequestLocation,
  editingArtifact = null,
  draft = null,
  onSaveDraft,
  onSaved,
}: CreateArtifactModalProps) {
  const isEditing = Boolean(editingArtifact);
  const [content, setContent] = useState('');
  const [rawImageFile, setRawImageFile] = useState<File | null>(null);
  const [existingImageUrl, setExistingImageUrl] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [visibilityMode, setVisibilityMode] = useState<ArtifactVisibilityMode>('public');
  const [audience, setAudience] = useState<string[]>([]);
  const [showVisibilityModal, setShowVisibilityModal] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [isPreviewFullscreen, setIsPreviewFullscreen] = useState(false);
  const [isGeoLocked, setIsGeoLocked] = useState(false);
  const [unlockRadius, setUnlockRadius] = useState<number>(DEFAULT_UNLOCK_RADIUS_METERS);
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const initialCoordsRef = useRef<{ lat: number; lng: number } | null>(userCoords);
  initialCoordsRef.current = userCoords;
  const liveCoordsRef = useRef<{ lat: number; lng: number } | null>(liveUserCoords || userCoords);
  liveCoordsRef.current = liveUserCoords || userCoords;
  const draftRef = useRef<ArtifactDraft | null>(draft);
  draftRef.current = draft;

  // Populate modal ONLY when opening (never reset mid-session on GPS/parent ticks)
  useEffect(() => {
    if (!isOpen) return;

    if (editingArtifact) {
      setContent(editingArtifact.content || '');
      setRawImageFile(null);
      setExistingImageUrl(editingArtifact.image_url || null);
      setPreviewUrl(editingArtifact.image_url || null);
      setVisibilityMode(editingArtifact.visibility_mode || 'all_connections');
      setAudience(editingArtifact.audience || []);
      setIsGeoLocked(Boolean(editingArtifact.is_geo_locked));
      setUnlockRadius(editingArtifact.unlock_radius_meters || DEFAULT_UNLOCK_RADIUS_METERS);
      setCoords({ lat: editingArtifact.lat, lng: editingArtifact.lng });
    } else if (draftRef.current) {
      const d = draftRef.current;
      setContent(d.content);
      setRawImageFile(d.rawImageFile);
      setExistingImageUrl(null);
      setPreviewUrl(d.previewUrl);
      setVisibilityMode(d.visibilityMode);
      setAudience(d.audience);
      setIsGeoLocked(d.isGeoLocked);
      setUnlockRadius(d.unlockRadius);
      // Keep the draft's pinned spot if present; otherwise use the tap-time snapshot
      const snap = d.coords || initialCoordsRef.current;
      setCoords(snap ? { lat: snap.lat, lng: snap.lng } : null);
    } else {
      setContent('');
      setRawImageFile(null);
      setExistingImageUrl(null);
      setPreviewUrl(null);
      setVisibilityMode('public');
      setAudience([]);
      setIsGeoLocked(false);
      setUnlockRadius(DEFAULT_UNLOCK_RADIUS_METERS);
      const snap = initialCoordsRef.current;
      setCoords(snap ? { lat: snap.lat, lng: snap.lng } : null);
    }
  }, [isOpen, editingArtifact]);

  // If the modal opened immediately before the very first GPS lock existed, fill it in once it arrives
  useEffect(() => {
    if (!isOpen || isEditing || coords || !userCoords) return;
    setCoords({ lat: userCoords.lat, lng: userCoords.lng });
  }, [isOpen, isEditing, coords, userCoords]);

  const handleCloseWithDraft = () => {
    setShowClearConfirm(false);
    setIsPreviewFullscreen(false);
    if (!isEditing && onSaveDraft) {
      const nextDraft: ArtifactDraft = {
        content,
        rawImageFile,
        previewUrl,
        visibilityMode,
        audience,
        isGeoLocked,
        unlockRadius,
        coords,
      };
      if (isMeaningfulDraft(nextDraft)) {
        onSaveDraft(nextDraft);
      } else {
        onSaveDraft(null);
      }
    }
    onClose();
  };

  const handleConfirmClearDraft = () => {
    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl);
    }
    const live = liveCoordsRef.current;
    setContent('');
    setRawImageFile(null);
    setExistingImageUrl(null);
    setPreviewUrl(null);
    setVisibilityMode('public');
    setAudience([]);
    setIsGeoLocked(false);
    setUnlockRadius(DEFAULT_UNLOCK_RADIUS_METERS);
    setCoords(live ? { lat: live.lat, lng: live.lng } : null);
    setShowClearConfirm(false);
    setIsPreviewFullscreen(false);
    onSaveDraft?.(null);
  };

  // Overwrite pinned coords INSTANTLY with the live background GPS position (0ms wait),
  // then give a brief crisp spinner feedback while requesting a silent refresh if needed.
  const handleRefreshCoords = async () => {
    if (isEditing || locating) return;
    const live = liveCoordsRef.current;
    if (live) {
      setCoords({ lat: live.lat, lng: live.lng });
      setLocating(true);
      // Silently nudge a quick fresh fix in the background; cap spinner so it never lingers
      const spinnerTimer = window.setTimeout(() => setLocating(false), 450);
      try {
        const next = await Promise.race([
          onRequestLocation(),
          new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 2500)),
        ]);
        if (next) {
          setCoords({ lat: next.lat, lng: next.lng });
        }
      } finally {
        window.clearTimeout(spinnerTimer);
        setLocating(false);
      }
      return;
    }

    setLocating(true);
    try {
      const next = await onRequestLocation();
      if (next) {
        setCoords({ lat: next.lat, lng: next.lng });
      } else {
        toast.error('Unable to read your current location.');
      }
    } finally {
      setLocating(false);
    }
  };

  // Zero encoding on photo selection! Show instant raw preview; encode to WebP ONLY when user taps Place/Save.
  const handlePickImage = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    // Revoke previous unpersisted object URL if replacing a picked image
    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl);
    }

    const nextPreview = URL.createObjectURL(file);
    setRawImageFile(file);
    setExistingImageUrl(null);
    setPreviewUrl(nextPreview);
  };

  const handleRemoveImage = () => {
    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl);
    }
    setRawImageFile(null);
    setExistingImageUrl(null);
    setPreviewUrl(null);
  };

  const hasMediaOrText = Boolean(content.trim() || rawImageFile || existingImageUrl);
  const hasDraftToClear =
    !isEditing &&
    (Boolean(draft) ||
      isMeaningfulDraft({
        content,
        rawImageFile,
        previewUrl,
        visibilityMode,
        audience,
        isGeoLocked,
        unlockRadius,
        coords,
      }));
  const canSave = hasMediaOrText && Boolean(coords) && !saving;

  const handleSubmit = async () => {
    if (!canSave || !coords) return;

    try {
      setSaving(true);
      let finalImageUrl: string | null = existingImageUrl;

      if (rawImageFile) {
        // Encode to WebP exactly ONCE right when the user clicks Place/Save
        const optimized = await optimizePostOrChatImage(rawImageFile, `artifact_${Date.now()}.webp`);
        finalImageUrl = await uploadArtifactImage(optimized);
      }

      const cleanAudience =
        (visibilityMode === 'allowed_list' || visibilityMode === 'except_list') && audience.length > 0
          ? audience
          : null;

      const resolvedMode: ArtifactVisibilityMode =
        (visibilityMode === 'allowed_list' || visibilityMode === 'except_list') && !cleanAudience
          ? 'all_connections'
          : visibilityMode;

      if (isEditing && editingArtifact) {
        const { error } = await supabase
          .from('artifacts')
          .update({
            content: content.trim() || null,
            image_url: finalImageUrl,
            visibility_mode: resolvedMode,
            audience: cleanAudience,
            is_geo_locked: isGeoLocked,
            unlock_radius_meters: unlockRadius,
          })
          .eq('id', editingArtifact.id)
          .eq('user_id', userId);

        if (error) throw error;
        onSaved({
          id: editingArtifact.id,
          lat: editingArtifact.lat,
          lng: editingArtifact.lng,
          visibility_mode: resolvedMode,
          is_geo_locked: isGeoLocked,
          unlock_radius_meters: unlockRadius,
          created_at: editingArtifact.created_at,
          updated_at: new Date().toISOString(),
          isEdit: true,
        });
      } else {
        const { data, error } = await supabase
          .from('artifacts')
          .insert({
            user_id: userId,
            content: content.trim() || null,
            image_url: finalImageUrl,
            lat: coords.lat,
            lng: coords.lng,
            visibility_mode: resolvedMode,
            audience: cleanAudience,
            is_geo_locked: isGeoLocked,
            unlock_radius_meters: unlockRadius,
          })
          .select('id, lat, lng, created_at, updated_at')
          .single();

        if (error) throw error;

        // Clean up draft & preview URL after successful publish
        if (previewUrl && previewUrl.startsWith('blob:')) {
          URL.revokeObjectURL(previewUrl);
        }
        onSaveDraft?.(null);

        onSaved({
          id: data.id,
          lat: data.lat,
          lng: data.lng,
          visibility_mode: resolvedMode,
          is_geo_locked: isGeoLocked,
          unlock_radius_meters: unlockRadius,
          created_at: data.created_at,
          updated_at: data.updated_at,
          isEdit: false,
        });
      }

      onClose();
    } catch (err: any) {
      console.error('Failed to save artifact:', err);
      toast.error(err?.message || 'Could not save artifact.');
    } finally {
      setSaving(false);
    }
  };

  const visibilityIcon =
    visibilityMode === 'public' ? (
      <Globe size={16} className="text-white/75" />
    ) : visibilityMode === 'all_connections' ? (
      <Users size={16} className="text-white/75" />
    ) : (
      <ShieldCheck size={16} className="text-white/75" />
    );

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key="create-artifact-modal"
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', damping: 28, stiffness: 260 }}
          className="absolute inset-0 bg-black z-30 flex flex-col"
        >
          {/* Header */}
          <div className="shrink-0 border-b border-white/10 bg-black/95">
            <div className="relative flex items-center justify-between px-4 h-14">
              <button
                type="button"
                onClick={handleCloseWithDraft}
                className="min-w-[44px] min-h-[44px] -ml-2 flex items-center justify-center text-white/65 hover:text-white active:scale-95 transition-transform z-10"
                aria-label="Close"
              >
                <X size={22} />
              </button>
              <h2 className="absolute left-1/2 -translate-x-1/2 pointer-events-none text-[15px] font-semibold tracking-tight text-white whitespace-nowrap">
                {isEditing ? 'Edit Artifact' : 'New Artifact'}
              </h2>
              <div className="flex items-center gap-1 -mr-1 z-10">
                <AnimatePresence initial={false}>
                  {hasDraftToClear && (
                    <motion.button
                      key="new-draft-btn"
                      type="button"
                      initial={{ opacity: 0, scale: 0.88, x: 6 }}
                      animate={{ opacity: 1, scale: 1, x: 0 }}
                      exit={{ opacity: 0, scale: 0.88, x: 6 }}
                      transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                      onClick={() => setShowClearConfirm(true)}
                      disabled={saving}
                      className="min-h-[44px] px-2 flex items-center justify-center text-sm font-medium text-white/55 hover:text-white active:scale-95 transition-colors disabled:opacity-30"
                    >
                      New
                    </motion.button>
                  )}
                </AnimatePresence>
                <button
                  type="button"
                  onClick={handleSubmit}
                  disabled={!canSave}
                  className="min-h-[44px] px-2 flex items-center justify-center text-sm font-semibold text-white disabled:opacity-30 active:scale-95 transition-all"
                >
                  {saving ? (
                    <Loader2 size={18} className="animate-spin" />
                  ) : isEditing ? (
                    'Save'
                  ) : (
                    'Place'
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto px-4 pt-0 pb-5 space-y-6">
            {/* Location readout */}
            <div className="flex items-center justify-between py-3 border-b border-white/10">
              <div className="flex items-center gap-2.5 min-w-0">
                <MapPin size={16} className="text-white/60 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs font-medium text-white/85">
                    {coords ? 'Pinned to your location' : 'Locating...'}
                  </p>
                  {coords ? (
                    <p className="text-[11px] text-white/40 font-mono tabular-nums truncate mt-0.5">
                      {coords.lat.toFixed(5)}, {coords.lng.toFixed(5)}
                    </p>
                  ) : (
                    <p className="text-[11px] text-white/40 mt-0.5">
                      Enable GPS to place this artifact here
                    </p>
                  )}
                </div>
              </div>
              {!isEditing && (
                <button
                  type="button"
                  onClick={handleRefreshCoords}
                  disabled={locating}
                  aria-label="Update coordinates to current location"
                  className="p-1.5 -mr-1 text-white/75 hover:text-white active:scale-90 transition-all flex items-center justify-center shrink-0"
                >
                  <RefreshCw size={17} className={locating ? 'animate-spin' : ''} />
                </button>
              )}
            </div>

            {/* Text Input */}
            <div>
              <textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                maxLength={1000}
                rows={4}
                placeholder="Leave a thought or memory at this spot..."
                className="w-full bg-transparent text-white placeholder:text-white/35 text-[16px] leading-relaxed resize-none focus:outline-none"
              />
            </div>

            {/* Photo Picker / Preview */}
            <div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handlePickImage}
                className="hidden"
              />
              {previewUrl && (previewUrl.startsWith('blob:') || isValidHttpUrl(previewUrl)) ? (
                <div className="relative rounded-2xl overflow-hidden bg-zinc-950 border border-white/10">
                  <button
                    type="button"
                    onClick={() => setIsPreviewFullscreen(true)}
                    aria-label="View photo fullscreen"
                    className="block w-full active:opacity-90 transition-opacity"
                  >
                    <img
                      src={previewUrl}
                      alt="Artifact preview"
                      referrerPolicy="no-referrer"
                      className="w-full max-h-72 object-cover"
                    />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRemoveImage();
                    }}
                    aria-label="Remove photo"
                    className="absolute top-3 right-3 w-8 h-8 rounded-full bg-black/75 border border-white/20 backdrop-blur-md flex items-center justify-center text-white active:scale-95 transition-transform"
                  >
                    <X size={15} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="w-full py-6 rounded-2xl bg-white/[0.04] border border-dashed border-white/15 hover:border-white/25 hover:bg-white/[0.06] active:scale-[0.99] transition-all flex flex-col items-center justify-center gap-2 text-white/60"
                >
                  <Camera size={22} className="text-white/55" />
                  <span className="text-xs font-medium">Add a photo</span>
                </button>
              )}
            </div>

            {/* Controls */}
            <div className="space-y-3 pt-2 border-t border-white/10">
              {/* Visibility Rules */}
              <button
                type="button"
                onClick={() => setShowVisibilityModal(true)}
                className="w-full flex items-center justify-between py-3 px-3.5 rounded-2xl bg-white/[0.05] border border-white/10 active:scale-[0.99] transition-all"
              >
                <div className="flex items-center gap-3">
                  {visibilityIcon}
                  <div className="text-left">
                    <p className="text-sm font-medium text-white">Visibility</p>
                    <p className="text-xs text-white/45 mt-0.5">
                      {formatArtifactVisibilityLabel(visibilityMode, audience)}
                    </p>
                  </div>
                </div>
                <ChevronRight size={16} className="text-white/35" />
              </button>

              {/* Geo-Lock Toggle */}
              <div className="rounded-2xl bg-white/[0.05] border border-white/10 p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <Lock size={16} className="text-white/75 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white">Lock to this location</p>
                      <p className="text-xs text-white/45 mt-0.5">
                        Others must be within {unlockRadius} m to unlock and view
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isGeoLocked}
                    onClick={() => setIsGeoLocked((prev) => !prev)}
                    className={`w-12 h-7 rounded-full p-0.5 transition-colors shrink-0 ${
                      isGeoLocked ? 'bg-white' : 'bg-white/15'
                    }`}
                  >
                    <div
                      className={`w-6 h-6 rounded-full transition-transform ${
                        isGeoLocked ? 'bg-black translate-x-5' : 'bg-white/80 translate-x-0'
                      }`}
                    />
                  </button>
                </div>

                {isGeoLocked && (
                  <div className="pt-2 border-t border-white/10">
                    <p className="text-[11px] text-white/40 mb-2">Unlock radius</p>
                    <div className="grid grid-cols-4 gap-1.5">
                      {UNLOCK_RADIUS_OPTIONS.map((radius) => {
                        const active = unlockRadius === radius;
                        return (
                          <button
                            key={radius}
                            type="button"
                            onClick={() => setUnlockRadius(radius)}
                            className={`py-2 rounded-xl text-xs font-medium tabular-nums transition-colors ${
                              active
                                ? 'bg-white text-black'
                                : 'bg-white/[0.06] text-white/60 hover:text-white'
                            }`}
                          >
                            {radius} m
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          <PostVisibilityModal
            isOpen={showVisibilityModal}
            onClose={() => setShowVisibilityModal(false)}
            userId={userId}
            initialMode={visibilityMode}
            initialAudience={audience}
            allowPublic={true}
            contained={true}
            itemLabel="artifact"
            onSave={(mode: ArtifactVisibilityMode, nextAudience: string[]) => {
              setVisibilityMode(mode);
              setAudience(nextAudience);
            }}
          />

          {/* Discard Draft Confirmation Modal (matches Delete Post modal language) */}
          <AnimatePresence>
            {showClearConfirm && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="fixed inset-0 z-[560] bg-black/80 backdrop-blur-md flex items-center justify-center p-6"
                onClick={() => setShowClearConfirm(false)}
              >
                <motion.div
                  initial={{ scale: 0.95, opacity: 0, y: 10 }}
                  animate={{ scale: 1, opacity: 1, y: 0 }}
                  exit={{ scale: 0.95, opacity: 0, y: 10 }}
                  onClick={(e) => e.stopPropagation()}
                  className="w-full max-w-xs bg-[#1A1A1A] border border-white/10 rounded-[28px] overflow-hidden shadow-2xl p-8 text-center"
                >
                  <h3 className="text-white text-base font-bold mb-2 tracking-tight">
                    Start a new artifact?
                  </h3>
                  <p className="text-white/40 text-[13px] mb-8 leading-relaxed font-medium">
                    Your current draft will be discarded.
                  </p>
                  <div className="flex gap-3">
                    <button
                      type="button"
                      onClick={() => setShowClearConfirm(false)}
                      className="flex-1 bg-white/5 text-white/70 font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:bg-white/10 text-sm"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleConfirmClearDraft}
                      className="flex-1 bg-red-500 text-white font-bold py-3.5 rounded-2xl active:scale-[0.98] transition-all hover:brightness-110 text-sm shadow-[0_4px_12px_rgba(239,68,68,0.25)]"
                    >
                      New
                    </button>
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Fullscreen preview of uploaded/draft photo */}
          {typeof document !== 'undefined' &&
            isPreviewFullscreen &&
            previewUrl &&
            createPortal(
              <FullscreenImageViewer
                src={previewUrl}
                onClose={() => setIsPreviewFullscreen(false)}
              />,
              document.body
            )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
