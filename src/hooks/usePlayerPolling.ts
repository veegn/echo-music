import type { MutableRefObject } from 'react';
import { useRef, useEffect } from 'react';
import type { SongInfo } from '../store';

interface UsePlayerPollingOptions {
  clientId: string;
  playSong: (song: SongInfo) => void;
  setCurrentSong: (song: SongInfo | null) => void;
  setPlayUrl: (url: string) => void;
  cookieRef: MutableRefObject<string>;
  offlineTracks: MutableRefObject<SongInfo[]>;
  onStatus?: (data: any) => boolean;
}

/**
 * Polls /api/player/status every 5 seconds. On first poll with no
 * current song and no cookie, auto-starts random offline playback.
 */
export function usePlayerPolling({
  clientId,
  playSong,
  setCurrentSong,
  setPlayUrl,
  cookieRef,
  offlineTracks,
  onStatus,
}: UsePlayerPollingOptions) {
  const hasAutoPlayed = useRef(false);

  useEffect(() => {
    const poll = async () => {
      try {
        const res = await fetch('/api/player/status', {
          headers: { 'X-Echo-Client-Id': clientId },
        });
        const data = await res.json();
        if (onStatus?.(data)) return;
        if (data.currentSong) {
          setCurrentSong(data.currentSong);
          if (data.currentSong.playUrl) {
            setPlayUrl(data.currentSong.playUrl);
          }
          hasAutoPlayed.current = true;
        } else if (!cookieRef.current && !hasAutoPlayed.current) {
          hasAutoPlayed.current = true;
          if (offlineTracks.current.length > 0) {
            const track = offlineTracks.current[Math.floor(Math.random() * offlineTracks.current.length)];
            playSong(track);
          } else {
            const offRes = await fetch('/api/offline-library/tracks?page=1&pageSize=100');
            const offData = await offRes.json();
            if (offData.list && offData.list.length > 0) {
              const track = offData.list[Math.floor(Math.random() * offData.list.length)];
              playSong(track);
            }
          }
        }
      } catch (error) {
        console.warn('Failed to poll player status', error);
      }
    };
    poll();
    const t = setInterval(poll, 5000);
    return () => clearInterval(t);
  }, [clientId, playSong, setCurrentSong, setPlayUrl, cookieRef, offlineTracks, onStatus]);
}
