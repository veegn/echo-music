import { useRef, useState, useEffect, useCallback } from 'react';
import type { SongInfo } from '../store';

/**
 * Manages offline random playback: loads offline track list,
 * picks random tracks, and preloads the next one.
 */
export function useOfflineRandom(cookie: string) {
  const offlineTracksRef = useRef<SongInfo[]>([]);
  const [nextOfflineTrack, setNextOfflineTrack] = useState<SongInfo | null>(null);

  // Preload offline tracks list when no cookie
  useEffect(() => {
    if (!cookie) {
      fetch('/api/offline-library/tracks?page=1&pageSize=1000')
        .then(res => res.json())
        .then(data => {
          if (data.list && data.list.length > 0) {
            offlineTracksRef.current = data.list;
            const track = data.list[Math.floor(Math.random() * data.list.length)];
            setNextOfflineTrack(track);
          }
        });
    }
  }, [cookie]);

  /** Pick a random track from the preloaded list */
  const pickRandom = useCallback((): SongInfo | null => {
    const list = offlineTracksRef.current;
    if (list.length === 0) return null;
    return list[Math.floor(Math.random() * list.length)];
  }, []);

  /** Advance: play current nextOfflineTrack and queue a new random one */
  const advanceNext = useCallback(() => {
    setNextOfflineTrack(pickRandom());
  }, [pickRandom]);

  return {
    offlineTracksRef,
    nextOfflineTrack,
    pickRandom,
    advanceNext,
  };
}
