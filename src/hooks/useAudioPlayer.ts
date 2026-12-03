import { useRef, useState, useEffect, useCallback } from 'react';

/**
 * Manages the HTML5 Audio element and direct audio playback.
 * Returns controls and reactive state consumed by the Player UI.
 */
export function useAudioPlayer() {
  const audioRef = useRef<HTMLAudioElement>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [audioLoading, setAudioLoading] = useState(false);
  const [playUrl, setPlayUrl] = useState('');
  const [playVersion, setPlayVersion] = useState(0);
  const autoPlayRef = useRef(true);
  const currentTimeRef = useRef(0);
  const timeListenersRef = useRef(new Set<(time: number) => void>());

  const setCurrentTime = useCallback((time: number) => {
    const safe = Number.isFinite(time) ? Math.max(0, time) : 0;
    currentTimeRef.current = safe;
    for (const listener of timeListenersRef.current) {
      listener(safe);
    }
  }, []);

  const getCurrentTime = useCallback(() => currentTimeRef.current, []);

  const subscribeTime = useCallback((listener: (time: number) => void) => {
    timeListenersRef.current.add(listener);
    listener(currentTimeRef.current);
    return () => {
      timeListenersRef.current.delete(listener);
    };
  }, []);

  const loadPlayUrl = useCallback((url: string, options: { autoPlay?: boolean } = {}) => {
    autoPlayRef.current = options.autoPlay !== false;
    setPlayUrl(url);
    setPlayVersion((v) => v + 1);
  }, []);

  const playAudio = useCallback(async () => {
    if (!audioRef.current) return false;
    try {
      await audioRef.current.play();
      setIsPlaying(true);
      return true;
    } catch {
      setIsPlaying(false);
      return false;
    }
  }, []);

  const pauseAudio = useCallback(() => {
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
    }
    setIsPlaying(false);
  }, []);

  const setPlaybackRate = useCallback((rate: number) => {
    if (!audioRef.current) return;
    if (Math.abs(audioRef.current.playbackRate - rate) > 0.005) {
      audioRef.current.playbackRate = rate;
    }
  }, []);

  const seekTo = useCallback((time: number) => {
    if (!audioRef.current || !Number.isFinite(time)) return;
    const duration = audioRef.current.duration;
    const clamped = Number.isFinite(duration) && duration > 0
      ? Math.max(0, Math.min(time, Math.max(0, duration - 0.5)))
      : Math.max(0, time);
    audioRef.current.currentTime = clamped;
    setCurrentTime(clamped);
  }, []);

  // When playUrl or playVersion changes, load it into native audio.
  useEffect(() => {
    if (!playUrl || !audioRef.current) return;

    let cancelled = false;
    const audio = audioRef.current;
    audio.playbackRate = 1;
    setAudioLoading(true);
    const resolvedSrc =
      playUrl.startsWith('/api/offline-library/audio/') && !playUrl.includes('?')
        ? `${playUrl}?v=2`
        : playUrl;
    audio.src = resolvedSrc;
    audio.load();

    if (!autoPlayRef.current) {
      setAudioLoading(false);
      setIsPlaying(false);
      return () => {
        cancelled = true;
      };
    }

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
      audioRef.current.playbackRate = 1;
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
    getCurrentTime,
    setCurrentTime,
    subscribeTime,
    audioLoading,
    playUrl,
    loadPlayUrl,
    playAudio,
    pauseAudio,
    setPlaybackRate,
    seekTo,
    togglePlay,
    resetPlayback,
  };
}
