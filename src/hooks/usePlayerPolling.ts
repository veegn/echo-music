import { useEffect, useRef } from 'react';
import type { SongInfo } from '../store';

interface UsePlayerPollingOptions {
  clientId: string;
  roomId: string;
  setCurrentSong: (song: SongInfo | null) => void;
  onStatus?: (data: any, clockOffsetMs: number) => boolean;
}

/**
 * When roomId is present, syncs Listen-Together room status via SSE (/api/player/events)
 * and maintains a calibrated client-to-server clock offset.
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
  const clockOffsetRef = useRef(0);
  onStatusRef.current = onStatus;
  setCurrentSongRef.current = setCurrentSong;

  useEffect(() => {
    if (!roomId) {
      clockOffsetRef.current = 0;
      return;
    }

    let disposed = false;

    const applyStatus = (data: any, measuredOffset?: number) => {
      if (disposed) return;
      if (typeof measuredOffset === 'number' && Number.isFinite(measuredOffset)) {
        clockOffsetRef.current = measuredOffset;
      } else if (typeof data?.serverTime === 'number' && Number.isFinite(data.serverTime)) {
        const rough = data.serverTime - Date.now();
        clockOffsetRef.current = clockOffsetRef.current === 0
          ? rough
          : Math.round(clockOffsetRef.current * 0.7 + rough * 0.3);
      }

      if (onStatusRef.current?.(data, clockOffsetRef.current)) return;
      if (data.currentSong) {
        setCurrentSongRef.current(data.currentSong);
      } else {
        setCurrentSongRef.current(null);
      }
    };

    const calibrateAndFetchStatus = async () => {
      try {
        const t0 = Date.now();
        const res = await fetch(`/api/player/status?roomId=${encodeURIComponent(roomId)}`, {
          headers: {
            'X-Echo-Client-Id': clientId,
            'X-Echo-Room-Id': roomId,
          },
        });
        const t1 = Date.now();
        const data = await res.json();
        const rttOffset = typeof data?.serverTime === 'number'
          ? data.serverTime - Math.round((t0 + t1) / 2)
          : undefined;
        applyStatus(data, rttOffset);
      } catch (error) {
        console.warn('Failed to fetch player status', error);
      }
    };

    let events: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      void calibrateAndFetchStatus();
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
      void calibrateAndFetchStatus();
    }

    return () => {
      disposed = true;
      events?.close();
    };
  }, [clientId, roomId]);
}
