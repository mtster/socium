import React, { useEffect, useRef } from 'react';

interface VideoPlayerProps {
  stream: MediaStream | null;
  muted?: boolean;
  mirror?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

export function VideoPlayer({ stream, muted = false, mirror = false, className = "", style }: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    if (stream) {
      const currentStream = videoEl.srcObject instanceof MediaStream ? videoEl.srcObject : null;
      const nextTrackId = stream.getVideoTracks()[0]?.id;
      const currentTrackId = currentStream?.getVideoTracks()[0]?.id;

      if (currentStream !== stream && (!nextTrackId || nextTrackId !== currentTrackId)) {
        try {
          videoEl.srcObject = stream;
        } catch (e) {
          console.warn("Error assigning stream to video element:", e);
        }
      }
      if (videoEl.paused) {
        videoEl.play().catch(err => {
          console.warn("Autoplay was caught/blocked - awaiting user interaction:", err);
        });
      }
    } else if (videoEl.srcObject !== null) {
      videoEl.srcObject = null;
    }
  }, [stream]);

  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      muted={muted}
      disablePictureInPicture
      className={`${mirror ? '-scale-x-100 ' : ''}${className}`}
      style={style}
    />
  );
}
