import { useEffect } from 'react';
import type { SongInfo } from '../store';

interface UsePlayerPollingOptions {
  clientId: string;
  setCurrentSong: (song: SongInfo | null) => void;
  onStatus?: (data: any) => boolean;
  fast?: boolean;
}

/**
 * Polls /api/player/status every 5 seconds and syncs visible song state.
 * Audio playback is intentionally gated behind a local user gesture.
 */
export function usePlayerPolling({
  clientId,
  setCurrentSong,
  onStatus,
  fast = false,
}: UsePlayerPollingOptions) {
  useEffect(() => {
    const applyStatus = (data: any) => {
      if (onStatus?.(data)) return;
      if (data.currentSong) {
        setCurrentSong(data.currentSong);
      } else {
        setCurrentSong(null);
      }
    };

    const poll = async () => {
      try {
        const res = await fetch('/api/player/status', {
          headers: { 'X-Echo-Client-Id': clientId },
        });
        const data = await res.json();
        applyStatus(data);
      } catch (error) {
        console.warn('Failed to poll player status', error);
      }
    };

    let events: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      events = new EventSource(`/api/player/events?clientId=${encodeURIComponent(clientId)}`);
      events.addEventListener('status', (event) => {
        try {
          applyStatus(JSON.parse((event as MessageEvent).data));
        } catch (error) {
          console.warn('Failed to parse player event', error);
        }
      });
    }

    poll();
    const t = setInterval(poll, fast ? 3000 : 10000);
    return () => {
      events?.close();
      clearInterval(t);
    };
  }, [clientId, fast, setCurrentSong, onStatus]);
}
