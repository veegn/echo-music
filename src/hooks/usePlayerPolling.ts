import { useEffect, useRef } from 'react';
import type { SongInfo } from '../store';

interface UsePlayerPollingOptions {
  clientId: string;
  roomId: string;
  setCurrentSong: (song: SongInfo | null) => void;
  onStatus?: (data: any) => boolean;
}

/**
 * When roomId is present, syncs Listen-Together room status via SSE (/api/player/events).
 * When roomId is empty (default standalone mode), stays completely idle.
 */
export function usePlayerPolling({
  clientId,
  roomId,
  setCurrentSong,
  onStatus,
}: UsePlayerPollingOptions) {
  const onStatusRef = useRef(onStatus);
  const setCurrentSongRef = useRef(setCurrentSong);
  onStatusRef.current = onStatus;
  setCurrentSongRef.current = setCurrentSong;

  useEffect(() => {
    if (!roomId) return;

    const applyStatus = (data: any) => {
      if (onStatusRef.current?.(data)) return;
      if (data.currentSong) {
        setCurrentSongRef.current(data.currentSong);
      } else {
        setCurrentSongRef.current(null);
      }
    };

    const fetchInitialStatus = async () => {
      try {
        const res = await fetch(`/api/player/status?roomId=${encodeURIComponent(roomId)}`, {
          headers: {
            'X-Echo-Client-Id': clientId,
            'X-Echo-Room-Id': roomId,
          },
        });
        const data = await res.json();
        applyStatus(data);
      } catch (error) {
        console.warn('Failed to fetch player status', error);
      }
    };

    let events: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      events = new EventSource(
        `/api/player/events?clientId=${encodeURIComponent(clientId)}&roomId=${encodeURIComponent(roomId)}`,
      );
      events.addEventListener('status', (event) => {
        try {
          applyStatus(JSON.parse((event as MessageEvent).data));
        } catch (error) {
          console.warn('Failed to parse player event', error);
        }
      });
    } else {
      void fetchInitialStatus();
    }

    return () => {
      events?.close();
    };
  }, [clientId, roomId]);
}
