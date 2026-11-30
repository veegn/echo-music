import { useRef, useState, useEffect, useCallback } from 'react';

/**
 * Manages the HTML5 Audio element and direct audio playback.
 * Returns controls and reactive state consumed by the Player UI.
 */
export function useAudioPlayer() {
  const audioRef = useRef<HTMLAudioElement>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [audioLoading, setAudioLoading] = useState(false);
  const [playUrl, setPlayUrl] = useState('');
  const [playVersion, setPlayVersion] = useState(0);

  const loadPlayUrl = useCallback((url: string) => {
    setPlayUrl(url);
    setPlayVersion((v) => v + 1);
  }, []);

  const pauseAudio = useCallback(() => {
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
    }
    setIsPlaying(false);
  }, []);

  // When playUrl or playVersion changes, load it into native audio.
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
    }).catch(() => {
      if (cancelled) return;
      setAudioLoading(false);
      setIsPlaying(false);
    });

    return () => {
      cancelled = true;
    };
  }, [playUrl, playVersion]);

  // Toggle play/pause
  const togglePlay = useCallback(() => {
    if (!audioRef.current) return;
    if (audioRef.current.paused) {
      audioRef.current.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false));
    } else {
      audioRef.current.pause();
      setIsPlaying(false);
    }
  }, []);

  // Clean up on playback reset
  const resetPlayback = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
      audioRef.current.load();
    }
    setPlayUrl('');
    setCurrentTime(0);
    setIsPlaying(false);
    setAudioLoading(false);
  }, []);

  return {
    audioRef,
    isPlaying,
    setIsPlaying,
    currentTime,
    setCurrentTime,
    audioLoading,
    playUrl,
    loadPlayUrl,
    pauseAudio,
    togglePlay,
    resetPlayback,
  };
}
