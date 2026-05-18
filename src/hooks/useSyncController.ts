import { useRef, useCallback, type RefObject } from 'react';
import { useStore } from '../store';

/**
 * Shared sync leader/follower logic used by both native and HLS player controllers.
 */
export function useSyncController(audioRef: RefObject<HTMLAudioElement | null>) {
  const { room, socket, syncPlayer, controlPlayback } = useStore();

  const lastSyncRef = useRef(0);
  const suppressSyncRef = useRef(false);
  const takeoverTimeoutRef = useRef(0);
  const isSyncLeader = !!room?.syncLeaderId && room.syncLeaderId === socket?.id;

  const releaseSuppressSyncSoon = useCallback(() => {
    window.setTimeout(() => {
      suppressSyncRef.current = false;
    }, 250);
  }, []);

  /**
   * Sync leader: periodic sync via Socket.IO.
   */
  const handleTimeUpdate = useCallback(() => {
    if (isSyncLeader && audioRef.current) {
      const now = Date.now();
      if (now - lastSyncRef.current > 1000) {
        syncPlayer(audioRef.current.currentTime, !audioRef.current.paused);
        lastSyncRef.current = now;
      }
    }
  }, [isSyncLeader, syncPlayer, audioRef]);

  /**
   * onPlay/onPause event handler.
   */
  const handlePlayPause = useCallback(() => {
    if (audioRef.current && !suppressSyncRef.current) {
      if (!isSyncLeader) {
        takeoverTimeoutRef.current = Date.now() + 1500;
        controlPlayback(audioRef.current.currentTime, !audioRef.current.paused);
      } else {
        syncPlayer(audioRef.current.currentTime, !audioRef.current.paused);
      }
    }
  }, [isSyncLeader, syncPlayer, controlPlayback, audioRef]);

  /**
   * Follower drift correction: align local audio with room state.
   */
  const getTakeoverTimeoutRef = useCallback(() => takeoverTimeoutRef, []);

  return {
    isSyncLeader,
    lastSyncRef,
    suppressSyncRef,
    takeoverTimeoutRef,
    releaseSuppressSyncSoon,
    handleTimeUpdate,
    handlePlayPause,
    getTakeoverTimeoutRef,
  };
}
