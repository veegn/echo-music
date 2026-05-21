import { useRef, useState, useEffect, useCallback } from 'react';
import type { SongInfo } from '../store';

/**
 * Manages the HTML5 Audio element and direct audio playback.
 * Returns controls and reactive state consumed by the Player UI.
 */
export function useAudioPlayer() {
  const audioRef = useRef<HTMLAudioElement>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [audioLoading, setAudioLoading] = useState(false);
  const [needsActivation, setNeedsActivation] = useState(false);
  const [playUrl, setPlayUrl] = useState('');

  // When playUrl changes, load it into native audio.
  useEffect(() => {
    if (!playUrl || !audioRef.current) return;

    let cancelled = false;
    const audio = audioRef.current;
    setAudioLoading(true);
    audio.src = playUrl;
    audio.load();
    audio.play().then(() => {
      if (cancelled) return;
      setAudioLoading(false);
      setIsPlaying(true);
      setNeedsActivation(false);
    }).catch(() => {
      if (cancelled) return;
      setAudioLoading(false);
      setNeedsActivation(true);
    });

    return () => {
      cancelled = true;
    };
  }, [playUrl]);

  // Toggle play/pause
  const togglePlay = useCallback(() => {
    if (!audioRef.current) return;
    if (audioRef.current.paused) {
      audioRef.current.play().then(() => setIsPlaying(true)).catch(() => setNeedsActivation(true));
    } else {
      audioRef.current.pause();
      setIsPlaying(false);
    }
  }, []);

  // iOS audio activation
  const activateAudio = useCallback(async (currentSong: SongInfo | null, playSong: (song: SongInfo) => void) => {
    if (!audioRef.current) return;
    const a = audioRef.current;
    a.muted = true;
    a.src = 'data:audio/wav;base64,UklGRigAAABXQVZFRm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAAAAP8A/w==';
    try { await a.play(); a.pause(); a.muted = false; } catch {}
    if (currentSong) playSong(currentSong);
    setNeedsActivation(false);
  }, []);

  // Clean up on playback reset
  const resetPlayback = useCallback(() => {
    setPlayUrl('');
    setCurrentTime(0);
    setIsPlaying(false);
  }, []);

  return {
    audioRef,
    isPlaying,
    setIsPlaying,
    currentTime,
    setCurrentTime,
    audioLoading,
    needsActivation,
    playUrl,
    setPlayUrl,
    togglePlay,
    activateAudio,
    resetPlayback,
  };
}
