import { useEffect, useRef, useState, useCallback } from 'react';
import { useSyncController } from './useSyncController';
import { useHlsPlayer } from './useHlsPlayer';
import { useStore } from '../store';

// Tiny silent WAV base64 for Safari audio-context unlock
const SILENT_AUDIO = 'data:audio/wav;base64,UklGRigAAABXQVZFRm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAAAAP8A/w==';

export function useRoomHlsController() {
  const { room, skipSong, controlPlayback, socket } = useStore();
  const hlsPlayer = useHlsPlayer();
  const sync = useSyncController(hlsPlayer.audioRef);

  const [localCurrentTime, setLocalCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [songLoading, setSongLoading] = useState(false);
  const [needsAudioActivation, setNeedsAudioActivation] = useState(false);
  const [hlsUrl, setHlsUrl] = useState('');

  const audioUnlockedRef = useRef(false);
  const pendingPlayRef = useRef(false);
  const loadedSongmidRef = useRef<string | null>(null);

  /**
   * Try to play the current audio with activation tracking.
   */
  const playWithActivationTracking = useCallback(async () => {
    if (!hlsPlayer.audioRef.current) return false;
    if (hlsPlayer.audioRef.current.src === window.location.href) return false;

    try {
      await hlsPlayer.audioRef.current.play();
      audioUnlockedRef.current = true;
      setNeedsAudioActivation(false);
      pendingPlayRef.current = false;
      return true;
    } catch {
      if (import.meta.env.DEV) {
        console.warn('[HlsPlayer] audio playback requires user activation or failed to start');
      }
      setNeedsAudioActivation(true);
      return false;
    }
  }, [hlsPlayer.audioRef]);

  // Passive unlock: attempt to unlock on first interaction
  useEffect(() => {
    const handleFirstInteraction = () => {
      if (!audioUnlockedRef.current && hlsPlayer.audioRef.current) {
        const audio = hlsPlayer.audioRef.current;
        audio.muted = true;
        if (!audio.src || audio.src === window.location.href) {
          audio.src = SILENT_AUDIO;
        }
        audio.play().then(() => {
          audio.pause();
          audio.muted = false;
        }).catch(() => {
          audio.muted = false;
        });
        audioUnlockedRef.current = true;
      }
    };
    document.addEventListener('click', handleFirstInteraction, { once: true });
    document.addEventListener('touchend', handleFirstInteraction, { once: true });
    return () => {
      document.removeEventListener('click', handleFirstInteraction);
      document.removeEventListener('touchend', handleFirstInteraction);
    };
  }, [hlsPlayer.audioRef]);

  // Resume audio after background suspend (iOS)
  useEffect(() => {
    const handleResume = () => {
      if (document.visibilityState !== 'visible') return;
      if (!hlsPlayer.audioRef.current || !room?.isPlaying) return;
      if (hlsPlayer.audioRef.current.paused && hlsPlayer.audioRef.current.readyState >= 2) {
        void playWithActivationTracking();
      }
    };
    document.addEventListener('visibilitychange', handleResume);
    return () => document.removeEventListener('visibilitychange', handleResume);
  }, [room?.isPlaying, playWithActivationTracking]);

  // Track local time from room state
  useEffect(() => {
    if (room) {
      setLocalCurrentTime(room.currentTime);
    }
  }, [room?.currentTime]);

  // When currentSong changes, update URL state
  useEffect(() => {
    if (room?.currentSong) {
      if (room.currentSong.playUrl && room.currentSong.songmid !== loadedSongmidRef.current) {
        setHlsUrl(room.currentSong.playUrl);
        setSongLoading(false);
        loadedSongmidRef.current = room.currentSong.songmid;
      } else if (!room.currentSong.playUrl) {
        setHlsUrl('');
        setSongLoading(true);
      }
    } else {
      setHlsUrl('');
      setSongLoading(false);
      setNeedsAudioActivation(false);
      pendingPlayRef.current = false;
      loadedSongmidRef.current = null;
    }
  }, [room?.currentSong?.songmid, room?.currentSong?.playUrl]);

  // When hlsUrl arrives and we have pending play, auto-play
  useEffect(() => {
    if (hlsUrl && pendingPlayRef.current) {
      pendingPlayRef.current = false;
      void playWithActivationTracking();
    }
  }, [hlsUrl, playWithActivationTracking]);

  // When hlsUrl changes, load it into hls.js
  useEffect(() => {
    if (hlsUrl) {
      hlsPlayer.loadSource(hlsUrl);
    } else if (loadedSongmidRef.current) {
      // Song removed, destroy HLS
      hlsPlayer.destroy();
      loadedSongmidRef.current = null;
    }
  }, [hlsUrl]);

  // Audio timeupdate → update local currentTime
  useEffect(() => {
    const audio = hlsPlayer.audioRef.current;
    if (!audio) return;

    const onTimeUpdate = () => {
      setLocalCurrentTime(audio.currentTime);
    };
    audio.addEventListener('timeupdate', onTimeUpdate);
    return () => audio.removeEventListener('timeupdate', onTimeUpdate);
  }, [hlsPlayer.audioRef, hlsUrl]);

  // Sync leader periodic sync
  useEffect(() => {
    let timer: number;
    if (sync.isSyncLeader) {
      timer = window.setInterval(() => {
        if (hlsPlayer.audioRef.current) {
          const now = Date.now();
          if (now - sync.lastSyncRef.current > 3000) {
            const { syncPlayer } = useStore.getState();
            syncPlayer(hlsPlayer.audioRef.current.currentTime, !hlsPlayer.audioRef.current.paused);
            sync.lastSyncRef.current = now;
          }
        }
      }, 2000);
    }
    return () => window.clearInterval(timer);
  }, [sync.isSyncLeader, hlsPlayer.audioRef]);

  // loadedmetadata
  const handleLoadedMetadata = useCallback(() => {
    if (hlsPlayer.audioRef.current) {
      const d = hlsPlayer.audioRef.current.duration;
      if (!isNaN(d)) {
        setDuration(d);
      }
      if ('mediaSession' in navigator) {
        try {
          navigator.mediaSession.setPositionState({
            duration: hlsPlayer.audioRef.current.duration || 0,
            playbackRate: 1,
            position: 0,
          });
        } catch {}
      }
    }
  }, [hlsPlayer.audioRef]);

  // Follower sync
  useEffect(() => {
    if (!sync.isSyncLeader && hlsPlayer.audioRef.current && room) {
      if (Date.now() < sync.takeoverTimeoutRef.current) return;

      const audio = hlsPlayer.audioRef.current;
      const diff = Math.abs(audio.currentTime - room.currentTime);
      sync.suppressSyncRef.current = true;

      if (diff > 0.8 && audio.readyState >= 2) {
        audio.currentTime = room.currentTime;
      }

      if (room.isPlaying && audio.paused && !audio.ended) {
        void playWithActivationTracking();
      } else if (!room.isPlaying && !audio.paused) {
        audio.pause();
        setNeedsAudioActivation(false);
      }

      sync.releaseSuppressSyncSoon();
    }
  }, [room?.currentSong?.songmid, room?.currentTime, room?.isPlaying, room?.syncVersion, sync.isSyncLeader, playWithActivationTracking]);

  // Leader autoplay
  useEffect(() => {
    if (hlsPlayer.audioRef.current && room?.currentSong && sync.isSyncLeader) {
      setSongLoading(true);
      playWithActivationTracking().finally(() => {
        setSongLoading(false);
      });
    }
  }, [hlsUrl, sync.isSyncLeader, room?.currentSong?.songmid, playWithActivationTracking]);

  const togglePlay = useCallback(() => {
    if (!hlsPlayer.audioRef.current) return;

    const nextIsPlaying = hlsPlayer.audioRef.current.paused;
    sync.takeoverTimeoutRef.current = Date.now() + 1500;
    sync.suppressSyncRef.current = true;

    if (nextIsPlaying) {
      void playWithActivationTracking();
    } else {
      hlsPlayer.audioRef.current.pause();
      setNeedsAudioActivation(false);
    }

    controlPlayback(hlsPlayer.audioRef.current.currentTime, nextIsPlaying);
    sync.releaseSuppressSyncSoon();
  }, [hlsPlayer.audioRef, controlPlayback, sync, playWithActivationTracking]);


  const handleSkip = useCallback((isAuto = false) => {
    sync.takeoverTimeoutRef.current = Date.now() + 500;
    loadedSongmidRef.current = null;
    skipSong(isAuto);
  }, [skipSong, sync]);

  const handleEnded = useCallback(() => {
    if (sync.isSyncLeader) {
      loadedSongmidRef.current = null;
      handleSkip(true);
    }
  }, [sync.isSyncLeader, handleSkip]);

  const activateAudio = useCallback(async () => {
    if (!hlsPlayer.audioRef.current) return;

    const audio = hlsPlayer.audioRef.current;
    audio.muted = true;

    if (!audio.src || audio.src === window.location.href) {
      audio.src = SILENT_AUDIO;
    }

    try {
      await audio.play();
      audio.pause();
      audio.muted = false;
    } catch (err) {
      if (import.meta.env.DEV) console.warn('[HlsPlayer] activateAudio unlock failed:', err);
    }

    audioUnlockedRef.current = true;

    if (!hlsUrl) {
      pendingPlayRef.current = true;
    }

    setNeedsAudioActivation(false);
  }, [hlsPlayer.audioRef, hlsUrl]);

  // Media Session API
  useEffect(() => {
    if ('mediaSession' in navigator && room?.currentSong) {
      const song = room.currentSong;
      let singerName = '未知歌手';
      if (Array.isArray(song.singer)) {
        singerName = song.singer.map((s: any) => s.name).join(' / ');
      } else if (typeof song.singer === 'string') {
        singerName = song.singer;
      }

      const albummid = song.albummid || (song.album as any)?.mid || '';
      const artwork = albummid
        ? [{ src: `https://y.qq.com/music/photo_new/T002R300x300M000${albummid}.jpg`, sizes: '300x300', type: 'image/jpeg' }]
        : [];

      navigator.mediaSession.metadata = new MediaMetadata({
        title: song.songname,
        artist: singerName,
        album: song.albumname || (song.album as any)?.name || 'Echo Music',
        artwork,
      });

      navigator.mediaSession.setActionHandler('play', () => {
        if (!room.isPlaying) togglePlay();
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        if (room.isPlaying) togglePlay();
      });
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        handleSkip(false);
      });
    }

    return () => {
      if ('mediaSession' in navigator) {
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('nexttrack', null);
      }
    };
  }, [room?.currentSong, room?.isPlaying, togglePlay, handleSkip]);

  return {
    room,
    hlsUrl,
    localCurrentTime,
    duration,
    songLoading,
    needsAudioActivation,
    hlsLoading: hlsPlayer.isLoading,
    hlsError: hlsPlayer.error,
    hlsSupported: hlsPlayer.isSupported,
    audioRef: hlsPlayer.audioRef,
    isSyncLeader: sync.isSyncLeader,
    handleTimeUpdate: sync.handleTimeUpdate,
    handleLoadedMetadata,
    handlePlayPause: sync.handlePlayPause,
    handleEnded,
    togglePlay,

    handleSkip,
    activateAudio,
  };
}
