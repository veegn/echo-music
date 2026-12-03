import React, { useRef, useState, useEffect, useCallback } from 'react';
import { motion } from 'framer-motion';
import {
  Music, Play, Pause, SkipForward, Loader2, Users, Link2, Check, LogOut,
  ListMusic, Crown, Lock, Unlock, RefreshCw, ArrowUp, X,
  HardDrive, Disc3, Radio, Globe,
} from 'lucide-react';
import { useStore, createRandomRoomId } from '../store';
import type { RoomStateInfo, SongInfo } from '../store';
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useOfflineRandom } from '../hooks/useOfflineRandom';
import { usePlayerPolling } from '../hooks/usePlayerPolling';
import { useMediaSession } from '../hooks/useMediaSession';
import { extractRadioTracks, formatSinger, normalizeTrack } from '../utils/music';
import Lyrics from './Lyrics';
import MusicLightParticles from './MusicLightParticles';
import PlaybackProgressBar from './PlaybackProgressBar';

interface PlayerProps {
  activeTab: 'player' | 'panel' | 'library';
  setActiveTab: (tab: 'player' | 'panel' | 'library') => void;
}

interface RoomPresence {
  online: number;
  listening: number;
  previewing: number;
}

const ROOM_STATUS_HINT_MS = 3200;
const DRIFT_CHECK_INTERVAL_MS = 4000;
const DRIFT_RATE_THRESHOLD_SEC = 0.6;
const DRIFT_SEEK_THRESHOLD_SEC = 2.5;
const FALLBACK_COVER =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300"><rect width="300" height="300" fill="#1f2937"/><circle cx="150" cy="130" r="58" fill="#10b981" opacity=".45"/><path d="M114 195c44 26 85 10 102-28" fill="none" stroke="#d1fae5" stroke-width="14" stroke-linecap="round"/><circle cx="124" cy="122" r="10" fill="#ecfdf5"/><circle cx="176" cy="122" r="10" fill="#ecfdf5"/></svg>');

interface AudioSourceBadgeMeta {
  id: string;
  label: string;
  qualityLabel: string;
  badgeClass: string;
  Icon: typeof HardDrive;
}

function getAudioSourceMeta(song: SongInfo | null): AudioSourceBadgeMeta | null {
  if (!song) return null;

  let sourceId = String(song.playSource || '').trim().toLowerCase();
  if (!sourceId && song.playUrl) {
    if (song.playUrl.startsWith('/api/offline-library/audio/')) {
      sourceId = 'cache';
    } else {
      const streamMatch = /^\/api\/player\/stream\/([^/]+)\//.exec(song.playUrl);
      if (streamMatch) {
        sourceId = decodeURIComponent(streamMatch[1]).toLowerCase();
      } else if (/qq\.com|qqmusic/i.test(song.playUrl)) {
        sourceId = 'qqmusic';
      }
    }
  }
  if (!sourceId && typeof song.playQuality === 'string') {
    if (song.playQuality === 'local-cache') sourceId = 'cache';
    else if (song.playQuality.startsWith('ytmusic-')) sourceId = 'youtube';
  }
  if (!sourceId) return null;

  const rawQuality = song.playQuality !== undefined && song.playQuality !== null ? String(song.playQuality) : '';
  let qualityLabel = '';
  if (rawQuality && rawQuality !== 'local-cache') {
    qualityLabel = rawQuality.startsWith('ytmusic-')
      ? rawQuality.slice('ytmusic-'.length).toUpperCase()
      : rawQuality.toUpperCase();
  }

  switch (sourceId) {
    case 'cache':
      return {
        id: sourceId,
        label: song.playSourceLabel || '离线缓存',
        qualityLabel,
        badgeClass: 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300',
        Icon: HardDrive,
      };
    case 'qqmusic':
      return {
        id: sourceId,
        label: song.playSourceLabel || 'QQ 音乐',
        qualityLabel,
        badgeClass: 'border-sky-400/25 bg-sky-500/10 text-sky-300',
        Icon: Disc3,
      };
    case 'youtube':
      return {
        id: sourceId,
        label: song.playSourceLabel || 'YouTube Music',
        qualityLabel,
        badgeClass: 'border-rose-400/25 bg-rose-500/10 text-rose-300',
        Icon: Radio,
      };
    default:
      return {
        id: sourceId,
        label: song.playSourceLabel || sourceId.toUpperCase(),
        qualityLabel,
        badgeClass: 'border-indigo-400/25 bg-indigo-500/10 text-indigo-300',
        Icon: Globe,
      };
  }
}

export default function Player({ activeTab, setActiveTab }: PlayerProps) {
  const {
    clientId,
    roomId,
    cookie,
    showToast,
    pendingPlaySong,
    consumePlayRequest,
    joinRoom,
    leaveRoom,
    reportAuthExpired,
    clearAuthExpired,
  } = useStore();

  const applyAuthAlerts = useCallback((payload: any) => {
    const alerts = Array.isArray(payload?.authAlerts) ? payload.authAlerts : [];
    for (const alert of alerts) {
      if ((alert?.platform === 'qqmusic' || alert?.platform === 'youtube') && typeof alert?.message === 'string') {
        reportAuthExpired(alert.platform, alert.message);
      }
    }
    if (payload?.song?.playSource === 'youtube') {
      clearAuthExpired('youtube');
    }
  }, [clearAuthExpired, reportAuthExpired]);
  const [currentSong, setCurrentSong] = useState<SongInfo | null>(null);
  const [duration, setDuration] = useState(0);
  const [resolvingPlay, setResolvingPlay] = useState(false);
  const [skipLocked, setSkipLocked] = useState(false);
  const [roomPreviewOnly, setRoomPreviewOnly] = useState(false);
  const [roomSeq, setRoomSeq] = useState(0);
  const [roomState, setRoomState] = useState<RoomStateInfo | null>(null);
  const [isDetached, setIsDetached] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [roomPresence, setRoomPresence] = useState<RoomPresence>({ online: 0, listening: 0, previewing: 0 });
  const [roomStatusHintVisible, setRoomStatusHintVisible] = useState(false);
  const [showJoinInput, setShowJoinInput] = useState(false);
  const [roomInput, setRoomInput] = useState('');
  const [copiedRoomLink, setCopiedRoomLink] = useState(false);
  const [lyricsHasLines, setLyricsHasLines] = useState(false);
  const playRequestSeq = useRef(0);
  const resolvingPlayRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const clockOffsetRef = useRef(0);
  const isSeekingRef = useRef(false);
  const isDetachedRef = useRef(false);
  const lastRoomStatusKeyRef = useRef('');
  const roomStatusHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isDetachedRef.current = isDetached;
  }, [isDetached]);

  // Reset progress when song changes
  useEffect(() => {
    setDuration(0);
    setCurrentTime(0);
    if (!currentSong?.songmid) {
      setLyricsHasLines(false);
    }
  }, [currentSong?.songmid]);

  // ── 播放状态与逻辑 Hooks ──
  const {
    audioRef, isPlaying, setIsPlaying, getCurrentTime, setCurrentTime, subscribeTime,
    audioLoading, playUrl, loadPlayUrl, playAudio, pauseAudio,
    setPlaybackRate, seekTo, togglePlay, resetPlayback,
  } = useAudioPlayer();

  const { nextOfflineTrack, pickRandom, advanceNext } = useOfflineRandom(cookie);

  const albumCoverUrl = useCallback((song?: SongInfo | null, size = 300) => {
    const albumMid = song?.albummid?.trim();
    const songmid = song?.songmid?.trim();
    return songmid
      ? `/api/offline-library/cover/${encodeURIComponent(songmid)}${albumMid ? `?albummid=${encodeURIComponent(albumMid)}` : ''}`
      : FALLBACK_COVER;
  }, []);

  const notifyRoomLeave = useCallback((targetRoomId: string, useBeacon = false) => {
    if (!targetRoomId) return;
    const payload = JSON.stringify({ roomId: targetRoomId, clientId });
    if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([payload], { type: 'application/json' });
      navigator.sendBeacon('/api/player/leave', blob);
      return;
    }
    void fetch('/api/player/leave', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Echo-Client-Id': clientId,
        'X-Echo-Room-Id': targetRoomId,
      },
      body: payload,
      keepalive: true,
    }).catch(() => {});
  }, [clientId]);

  useEffect(() => () => {
    if (roomStatusHintTimerRef.current) {
      clearTimeout(roomStatusHintTimerRef.current);
    }
  }, []);

  useEffect(() => {
    if (!roomId) {
      setRoomPreviewOnly(false);
      setRoomSeq(0);
      setRoomState(null);
      setIsDetached(false);
      setShowQueue(false);
      setPlaybackRate(1);
      setRoomPresence({ online: 0, listening: 0, previewing: 0 });
      lastRoomStatusKeyRef.current = '';
      setRoomStatusHintVisible(false);
    }
  }, [roomId, setPlaybackRate]);

  useEffect(() => {
    if (!roomId) return;
    const handlePageHide = () => {
      notifyRoomLeave(roomId, true);
    };
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
    };
  }, [notifyRoomLeave, roomId]);

  useEffect(() => {
    if (!roomId || !currentSong) {
      lastRoomStatusKeyRef.current = '';
      setRoomStatusHintVisible(false);
      return;
    }

    const modeTag = roomPreviewOnly ? 'preview' : isDetached ? 'detached' : roomState?.status || 'sync';
    const roomStatusKey = `${roomId}:${currentSong.songmid}:${roomSeq}:${modeTag}`;
    if (roomStatusKey === lastRoomStatusKeyRef.current) return;

    lastRoomStatusKeyRef.current = roomStatusKey;
    setRoomStatusHintVisible(true);
    if (roomStatusHintTimerRef.current) {
      clearTimeout(roomStatusHintTimerRef.current);
    }
    roomStatusHintTimerRef.current = setTimeout(() => {
      setRoomStatusHintVisible(false);
      roomStatusHintTimerRef.current = null;
    }, ROOM_STATUS_HINT_MS);
  }, [currentSong, isDetached, roomId, roomPreviewOnly, roomSeq, roomState?.status]);

  const commitPlayingSong = useCallback((song: SongInfo) => {
    setCurrentSong(song);
    const nextInterval = Number(song.interval || 0);
    if (nextInterval > 0) {
      setDuration(nextInterval);
    } else if (audioRef.current && Number.isFinite(audioRef.current.duration) && audioRef.current.duration > 0) {
      setDuration(audioRef.current.duration);
    }
    setRoomPreviewOnly(false);
    setRoomSeq(Number(song.roomSeq || 0));
  }, [audioRef]);

  const getExpectedRoomPosition = useCallback((
    room: RoomStateInfo | null,
    song: SongInfo | null,
    serverTimeOverride?: number,
    clockOffsetOverride?: number,
  ) => {
    const maxDuration = Number(song?.interval || duration || 0);
    const clampPosition = (pos: number) => {
      const nonNegative = Math.max(0, pos);
      if (maxDuration > 0) return Math.min(nonNegative, Math.max(0, maxDuration - 1));
      return nonNegative;
    };

    if (room) {
      const base = Number(room.anchorPositionSec || 0);
      if (room.status === 'paused') {
        return clampPosition(base);
      }
      const offsetMs = clockOffsetOverride ?? clockOffsetRef.current;
      const estimatedServerNow = serverTimeOverride ? Number(serverTimeOverride) : Date.now() + offsetMs;
      const anchorTime = Number(room.anchorServerTimeMs || estimatedServerNow);
      const rate = Number(room.playbackRate || 1) || 1;
      const elapsedSec = Math.max(0, (estimatedServerNow - anchorTime) / 1000) * rate;
      return clampPosition(base + elapsedSec);
    }

    const roomStartedAt = Number(song?.roomStartedAt || 0);
    if (!roomStartedAt) return 0;
    const offsetMs = clockOffsetOverride ?? clockOffsetRef.current;
    const now = serverTimeOverride ? Number(serverTimeOverride) : Date.now() + offsetMs;
    return clampPosition((now - roomStartedAt) / 1000);
  }, [duration]);

  const applyRoomStatus = useCallback((data: any, clockOffsetMs: number, forceSync = false) => {
    clockOffsetRef.current = clockOffsetMs;
    if (!roomId || data.roomId !== roomId) {
      return true;
    }

    if (data.presence) {
      setRoomPresence({
        online: Number(data.presence.online || 0),
        listening: Number(data.presence.listening || 0),
        previewing: Number(data.presence.previewing || 0),
      });
    }

    const nextRoom: RoomStateInfo | null = data.room ?? null;
    if (data.room !== undefined) {
      setRoomState(nextRoom);
    }

    if (!data.currentSong) {
      setRoomPreviewOnly(false);
      setRoomSeq(0);
      setIsDetached(false);
      setPlaybackRate(1);
      if (!playUrl) {
        setCurrentSong(null);
      }
      return true;
    }

    if (resolvingPlayRef.current) {
      return true;
    }

    const detached = forceSync ? false : isDetachedRef.current;
    if (detached) {
      return true;
    }

    const nextTrackSeq = Number(data.roomSeq || data.currentSong.roomSeq || 0);
    const previewOnly = Boolean(data.previewOnly);
    setRoomPreviewOnly(previewOnly || !playUrl);
    setRoomSeq(nextTrackSeq);

    const nextSongmid = data.currentSong.songmid;
    const currentSongmid = currentSong?.songmid;
    const currentTrackSeq = Number(currentSong?.roomSeq || roomSeq || 0);
    const isNewTrack = Boolean(
      nextSongmid && (nextSongmid !== currentSongmid || (nextTrackSeq && nextTrackSeq !== currentTrackSeq)),
    );
    setCurrentSong(data.currentSong);

    if (!playUrl || !data.currentSong.playUrl) {
      return true;
    }

    setRoomPreviewOnly(false);
    const shouldPlay = nextRoom ? nextRoom.status !== 'paused' : true;
    const targetPos = getExpectedRoomPosition(nextRoom, data.currentSong, data.serverTime, clockOffsetMs);

    if (isNewTrack) {
      pendingSeekRef.current = targetPos;
      setPlaybackRate(1);
      loadPlayUrl(data.currentSong.playUrl, { autoPlay: shouldPlay });
      setCurrentTime(targetPos);
      return true;
    }

    if (!nextRoom) return true;

    const audio = audioRef.current;
    if (!audio) return true;

    if (nextRoom.status === 'paused') {
      if (!audio.paused) {
        pauseAudio();
      }
      setPlaybackRate(1);
      if (Math.abs((audio.currentTime || 0) - targetPos) > 0.35) {
        seekTo(targetPos);
        setCurrentTime(targetPos);
      }
      return true;
    }

    // Room status is 'playing'
    const diff = Math.abs((audio.currentTime || 0) - targetPos);
    if (audio.paused) {
      if (diff > 0.6) {
        seekTo(targetPos);
        setCurrentTime(targetPos);
      }
      playAudio();
    } else if (diff > 2.0 && !isSeekingRef.current) {
      seekTo(targetPos);
      setCurrentTime(targetPos);
      setPlaybackRate(1);
    }

    return true;
  }, [
    audioRef, currentSong?.roomSeq, currentSong?.songmid, getExpectedRoomPosition,
    loadPlayUrl, pauseAudio, playAudio, playUrl, roomId, roomSeq, seekTo,
    setCurrentTime, setPlaybackRate,
  ]);

  const handlePlayerStatus = useCallback((data: any, clockOffsetMs: number) => {
    return applyRoomStatus(data, clockOffsetMs, false);
  }, [applyRoomStatus]);

  useEffect(() => {
    if (!roomId || !roomState || !playUrl || roomPreviewOnly || isDetached || roomState.isHost || roomState.status !== 'playing') {
      setPlaybackRate(1);
      return;
    }

    const timer = setInterval(() => {
      const audio = audioRef.current;
      if (!audio || audio.paused || resolvingPlayRef.current || isSeekingRef.current) {
        return;
      }
      const expected = getExpectedRoomPosition(roomState, currentSong);
      const diff = expected - audio.currentTime;
      const absDiff = Math.abs(diff);

      if (absDiff > DRIFT_SEEK_THRESHOLD_SEC) {
        setPlaybackRate(1);
        seekTo(expected);
        setCurrentTime(expected);
      } else if (absDiff > DRIFT_RATE_THRESHOLD_SEC) {
        setPlaybackRate(diff > 0 ? 1.04 : 0.96);
      } else if (audio.playbackRate !== 1) {
        setPlaybackRate(1);
      }
    }, DRIFT_CHECK_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      setPlaybackRate(1);
    };
  }, [
    audioRef, currentSong, getExpectedRoomPosition, isDetached, playUrl,
    roomId, roomPreviewOnly, roomState, seekTo, setCurrentTime, setPlaybackRate,
  ]);

  const roomListeningFlag = Boolean(playUrl && isPlaying && !isDetached);
  const roomPreviewFlag = Boolean(currentSong && roomPreviewOnly);

  useEffect(() => {
    if (!roomId) return;

    const reportPresence = async () => {
      try {
        const res = await fetch('/api/player/heartbeat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Echo-Client-Id': clientId,
            'X-Echo-Room-Id': roomId,
          },
          body: JSON.stringify({
            listening: roomListeningFlag,
            previewOnly: roomPreviewFlag,
          }),
        });
        const data = await res.json();
        if (data.presence) {
          setRoomPresence({
            online: Number(data.presence.online || 0),
            listening: Number(data.presence.listening || 0),
            previewing: Number(data.presence.previewing || 0),
          });
        }
      } catch (error) {
        console.warn('Failed to report player presence', error);
      }
    };

    // Report immediately when state flags change; SSE keeps online presence alive so backup interval stays sparse
    void reportPresence();
    const t = setInterval(reportPresence, 45000);
    return () => clearInterval(t);
  }, [clientId, roomId, roomListeningFlag, roomPreviewFlag]);

  // ── 核心播放控制 actions ──
  const playSong = useCallback(async (song: SongInfo, overrideRoomId?: string) => {
    const targetRoomId = overrideRoomId !== undefined ? overrideRoomId : (isDetachedRef.current ? '' : roomId);
    const requestSeq = ++playRequestSeq.current;
    resolvingPlayRef.current = true;
    pauseAudio();
    setResolvingPlay(true);
    setCurrentSong(song);
    setDuration(Number(song.interval || 0));
    setCurrentTime(0);
    try {
      const res = await fetch('/api/player/play', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Echo-Client-Id': clientId,
          ...(targetRoomId ? { 'X-Echo-Room-Id': targetRoomId } : {}),
          ...(cookie ? { 'X-QQMusic-Cookie': cookie } : {}),
        },
        body: JSON.stringify(song),
      });
      const data = await res.json();
      if (requestSeq !== playRequestSeq.current) return;
      resolvingPlayRef.current = false;
      setResolvingPlay(false);
      applyAuthAlerts(data);
      if (data.room) {
        setRoomState(data.room);
      }
      if (res.status === 202) {
        return;
      }
      if (!res.ok) {
        showToast(data?.error || '播放链接解析失败', 'error');
        return;
      }
      if (data.playUrl) {
        pendingSeekRef.current = 0;
        setPlaybackRate(1);
        commitPlayingSong(data.song || song);
        loadPlayUrl(data.playUrl);
      } else {
        showToast(data?.error || '播放链接解析失败', 'error');
      }
    } catch {
      if (requestSeq === playRequestSeq.current) {
        resolvingPlayRef.current = false;
        setResolvingPlay(false);
        showToast('播放解析失败', 'error');
      }
    }
  }, [clientId, commitPlayingSong, cookie, loadPlayUrl, pauseAudio, roomId, setCurrentTime, setPlaybackRate, showToast]);

  const publishCurrentPlaybackToRoom = useCallback(async (targetRoomId: string) => {
    if (!currentSong || !playUrl) return;
    const currentPos = audioRef.current?.currentTime ?? getCurrentTime();
    const knownDuration = Number(currentSong.interval || audioRef.current?.duration || duration || 0);
    const status = isPlaying ? 'playing' : 'paused';
    try {
      const res = await fetch('/api/player/play', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Echo-Client-Id': clientId,
          'X-Echo-Room-Id': targetRoomId,
          ...(cookie ? { 'X-QQMusic-Cookie': cookie } : {}),
        },
        body: JSON.stringify({
          ...currentSong,
          ...(knownDuration > 0 ? { interval: Math.round(knownDuration) } : {}),
          playUrl,
          initialPositionSec: currentPos,
          status,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '同步房间当前曲目失败', 'error');
        return;
      }
      if (data.room) {
        setRoomState(data.room);
      }
      if (data.song) {
        commitPlayingSong(data.song);
      }
    } catch {
      showToast('创建房间后同步曲目失败', 'error');
    }
  }, [audioRef, clientId, commitPlayingSong, cookie, currentSong, duration, getCurrentTime, isPlaying, playUrl, showToast]);

  const enqueueRoomSong = useCallback(async (song: SongInfo, playNext = false) => {
    if (!roomId) {
      await playSong(song);
      return;
    }
    try {
      const res = await fetch('/api/player/queue', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Echo-Client-Id': clientId,
          'X-Echo-Room-Id': roomId,
          ...(cookie ? { 'X-QQMusic-Cookie': cookie } : {}),
        },
        body: JSON.stringify({ action: 'add', song, playNext }),
      });
      const data = await res.json();
      applyAuthAlerts(data);
      if (data.room) {
        setRoomState(data.room);
      }
      if (!res.ok) {
        showToast(data?.error || '加入队列失败', 'error');
        return;
      }
      if (data.startedImmediately) {
        if (data.playUrl) {
          pendingSeekRef.current = 0;
          setIsDetached(false);
          setPlaybackRate(1);
          commitPlayingSong(data.song || song);
          loadPlayUrl(data.playUrl);
        } else {
          showToast(data?.error || '播放链接解析失败', 'error');
        }
        return;
      }
      showToast(`已加入房间队列（第 ${data.positionInQueue || 1} 首）`, 'success');
    } catch {
      showToast('加入队列失败', 'error');
    }
  }, [clientId, commitPlayingSong, cookie, loadPlayUrl, playSong, roomId, setPlaybackRate, showToast]);

  const manageQueueAction = useCallback(async (action: 'remove' | 'promote' | 'clear', queueId?: string) => {
    if (!roomId) return;
    try {
      const res = await fetch('/api/player/queue', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Echo-Client-Id': clientId,
          'X-Echo-Room-Id': roomId,
        },
        body: JSON.stringify({ action, queueId }),
      });
      const data = await res.json();
      applyAuthAlerts(data);
      if (data.room) {
        setRoomState(data.room);
      }
      if (!res.ok) {
        showToast(data?.error || '队列操作失败', 'error');
      }
    } catch {
      showToast('队列操作失败', 'error');
    }
  }, [clientId, roomId, showToast]);

  const syncRoomPlayback = useCallback(async (action: 'pause' | 'resume' | 'seek', positionSec: number) => {
    if (!roomId) return;
    try {
      const res = await fetch('/api/player/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Echo-Client-Id': clientId,
          'X-Echo-Room-Id': roomId,
        },
        body: JSON.stringify({ action, positionSec }),
      });
      const data = await res.json();
      if (res.ok && data.room) {
        setRoomState(data.room);
      } else if (res.status === 403 && data?.error) {
        showToast(data.error, 'error');
      }
    } catch (error) {
      console.warn('Failed to sync room playback', error);
    }
  }, [clientId, roomId, showToast]);

  const playRandomOfflineTrack = useCallback(async () => {
    const cachedTrack = nextOfflineTrack || pickRandom();
    if (cachedTrack) {
      playSong(cachedTrack);
      advanceNext();
      return true;
    }

    try {
      const offRes = await fetch('/api/offline-library/tracks?page=1&pageSize=1000');
      const offData = await offRes.json();
      if (Array.isArray(offData.list) && offData.list.length > 0) {
        const track = offData.list[Math.floor(Math.random() * offData.list.length)];
        playSong(track);
        return true;
      }
    } catch (error) {
      console.warn('Failed to load random offline track', error);
    }

    return false;
  }, [advanceNext, nextOfflineTrack, pickRandom, playSong]);

  const playRadioTrack = useCallback(async (): Promise<{ played: boolean; authExpired: boolean }> => {
    if (!cookie) return { played: false, authExpired: false };
    try {
      const res = await fetch('/api/qqmusic/radio/songs?id=99', {
        headers: { 'X-QQMusic-Cookie': cookie },
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        const authExpired = Boolean(errData?.authExpired || res.status === 401);
        if (authExpired) {
          reportAuthExpired('qqmusic', errData?.error || 'QQ 音乐登录已过期，请重新扫码授权');
        }
        return { played: false, authExpired };
      }
      clearAuthExpired('qqmusic');
      const data = await res.json();
      const raw = data.data || data;
      const tracks = extractRadioTracks(raw).map(normalizeTrack).filter((track) => track.songmid);
      if (tracks.length === 0) return { played: false, authExpired: false };
      const track = tracks[Math.floor(Math.random() * tracks.length)];
      playSong({ ...track, singer: formatSinger(track.singer) });
      return { played: true, authExpired: false };
    } catch (error) {
      console.warn('Failed to load radio track', error);
      return { played: false, authExpired: false };
    }
  }, [cookie, playSong]);

  const continuePlayback = useCallback(async () => {
    if (cookie) {
      const radioResult = await playRadioTrack();
      if (radioResult.played) return true;

      const playedOffline = await playRandomOfflineTrack();
      if (playedOffline) {
        showToast(
          radioResult.authExpired ? 'QQ 音乐登录已过期，已随机播放本地曲库' : '电台加载失败，已随机播放本地曲库',
          'info',
        );
        return true;
      }

      showToast(
        radioResult.authExpired ? 'QQ 音乐登录已过期，本地曲库暂无可播放音乐' : '电台加载失败，本地曲库暂无可播放音乐',
        'error',
      );
      return false;
    }

    const playedOffline = await playRandomOfflineTrack();
    if (!playedOffline) {
      showToast('本地曲库暂无可播放音乐', 'info');
    }
    return playedOffline;
  }, [cookie, playRadioTrack, playRandomOfflineTrack, showToast]);

  const skipSong = useCallback(async () => {
    if (skipLocked) return;
    setSkipLocked(true);
    window.setTimeout(() => setSkipLocked(false), 600);
    try {
      if (roomId && !isDetachedRef.current) {
        if (roomState && !roomState.isHost && roomState.mode === 'host-only') {
          showToast('仅房主模式下仅房主可切歌，可点击“接管房主”', 'info');
          return;
        }
        const nextRes = await fetch('/api/player/next', {
          method: 'POST',
          headers: {
            'X-Echo-Client-Id': clientId,
            'X-Echo-Room-Id': roomId,
            ...(cookie ? { 'X-QQMusic-Cookie': cookie } : {}),
          },
        });
        const nextData = await nextRes.json();
        applyAuthAlerts(nextData);
        if (nextRes.status === 403) {
          showToast(nextData?.error || '当前仅房主可切歌', 'error');
          return;
        }
        if (nextData.room) {
          setRoomState(nextData.room);
        }
        if (nextRes.ok && !nextData.empty) {
          if (nextData.playUrl) {
            pendingSeekRef.current = 0;
            setPlaybackRate(1);
            commitPlayingSong(nextData.song);
            loadPlayUrl(nextData.playUrl);
            return;
          }
          showToast(nextData?.error || '队列下一首暂不可播，切换随机曲目', 'info');
        }
      }

      if (await continuePlayback()) {
        return;
      }

      playRequestSeq.current += 1;
      setResolvingPlay(false);
      const activeSyncRoomId = roomId && !isDetachedRef.current ? roomId : '';
      await fetch('/api/player/skip', {
        method: 'POST',
        headers: {
          'X-Echo-Client-Id': clientId,
          ...(activeSyncRoomId ? { 'X-Echo-Room-Id': activeSyncRoomId } : {}),
        },
      });
      setCurrentSong(null);
      resetPlayback();
    } catch (error) {
      showToast('跳过失败', 'error');
      console.warn('Failed to skip current song', error);
    }
  }, [
    clientId, commitPlayingSong, continuePlayback, cookie, loadPlayUrl,
    resetPlayback, roomId, roomState, setPlaybackRate, showToast, skipLocked,
  ]);

  const handleTogglePlay = useCallback(() => {
    if (!roomId || isDetachedRef.current) {
      togglePlay();
      return;
    }

    if (roomState && !roomState.isHost) {
      if (isPlaying) {
        pauseAudio();
        setIsDetached(true);
        setPlaybackRate(1);
        showToast('已暂停并切换为自由听，点击“回到同步”恢复', 'info');
      } else {
        playAudio();
        setIsDetached(true);
        setPlaybackRate(1);
        showToast('房间暂停中，已为你切换为自由听播放', 'info');
      }
      return;
    }

    const positionSec = audioRef.current?.currentTime ?? getCurrentTime();
    const nextAction = isPlaying ? 'pause' : 'resume';
    togglePlay();
    void syncRoomPlayback(nextAction, positionSec);
  }, [
    audioRef, getCurrentTime, isPlaying, pauseAudio, playAudio, roomId,
    roomState, setPlaybackRate, showToast, syncRoomPlayback, togglePlay,
  ]);

  const handlePrimaryPlay = useCallback(async () => {
    if (currentSong) {
      if (!playUrl && currentSong.playUrl) {
        const targetPos = roomId ? getExpectedRoomPosition(roomState, currentSong) : 0;
        const shouldPlay = !roomState || roomState.status !== 'paused';
        pendingSeekRef.current = targetPos;
        loadPlayUrl(currentSong.playUrl, { autoPlay: shouldPlay });
        setRoomPreviewOnly(false);
        setIsDetached(false);
        setPlaybackRate(1);
        if (roomState?.status === 'paused') {
          showToast('已加入房间（当前房主暂停中）', 'info');
        }
        return;
      }
      handleTogglePlay();
      return;
    }

    if (resolvingPlay || audioLoading) return;
    await continuePlayback();
  }, [
    audioLoading, continuePlayback, currentSong, getExpectedRoomPosition,
    handleTogglePlay, loadPlayUrl, playUrl, resolvingPlay, roomId, roomState,
    setPlaybackRate, showToast,
  ]);

  const copyRoomShareLink = useCallback(async (targetRoomId: string) => {
    const shareUrl = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(targetRoomId)}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedRoomLink(true);
      window.setTimeout(() => setCopiedRoomLink(false), 1800);
      showToast('已复制一起听房间链接', 'success');
    } catch {
      showToast(`房间号：${targetRoomId}`, 'info');
    }
  }, [showToast]);

  const handleCreateRoom = useCallback(async () => {
    const nextRoomId = createRandomRoomId();
    if (!joinRoom(nextRoomId)) return;
    setShowJoinInput(false);
    setIsDetached(false);
    await copyRoomShareLink(nextRoomId);
    if (currentSong && playUrl) {
      void publishCurrentPlaybackToRoom(nextRoomId);
    }
  }, [copyRoomShareLink, currentSong, joinRoom, playUrl, publishCurrentPlaybackToRoom]);

  const handleJoinRoomSubmit = useCallback((e: React.FormEvent) => {
    e.preventDefault();
    if (!joinRoom(roomInput)) {
      showToast('房间号仅支持字母、数字、._-', 'error');
      return;
    }
    setRoomInput('');
    setShowJoinInput(false);
    setIsDetached(false);
    showToast('已加入一起听房间', 'success');
  }, [joinRoom, roomInput, showToast]);

  const handleLeaveRoom = useCallback(() => {
    const activeRoomId = roomId;
    if (roomPreviewOnly && !playUrl) {
      setCurrentSong(null);
    }
    setIsDetached(false);
    setShowQueue(false);
    setPlaybackRate(1);
    setRoomState(null);
    leaveRoom();
    if (activeRoomId) {
      notifyRoomLeave(activeRoomId, false);
    }
    showToast('已退出一起听，切换为独立播放', 'info');
  }, [leaveRoom, notifyRoomLeave, playUrl, roomId, roomPreviewOnly, setPlaybackRate, showToast]);

  const handleResync = useCallback(async () => {
    setIsDetached(false);
    isDetachedRef.current = false;
    setPlaybackRate(1);
    if (!roomId) return;
    try {
      const startMs = Date.now();
      const res = await fetch('/api/player/status', {
        headers: {
          'X-Echo-Client-Id': clientId,
          'X-Echo-Room-Id': roomId,
        },
      });
      const rtt = Date.now() - startMs;
      const data = await res.json();
      const offsetMs = typeof data?.serverTime === 'number'
        ? data.serverTime - (startMs + rtt / 2)
        : clockOffsetRef.current;
      applyRoomStatus(data, offsetMs, true);
      showToast('已回到房间同步播放', 'success');
    } catch {
      showToast('同步房间状态失败，请稍后重试', 'error');
    }
  }, [applyRoomStatus, clientId, roomId, setPlaybackRate, showToast]);

  const handleToggleMode = useCallback(async () => {
    if (!roomId || !roomState?.isHost) return;
    const nextMode = roomState.mode === 'host-only' ? 'collaborative' : 'host-only';
    try {
      const res = await fetch('/api/player/mode', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Echo-Client-Id': clientId,
          'X-Echo-Room-Id': roomId,
        },
        body: JSON.stringify({ mode: nextMode }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '切换房间模式失败', 'error');
        return;
      }
      if (data.room) setRoomState(data.room);
      showToast(nextMode === 'host-only' ? '已切换为仅房主点歌切歌' : '已切换为全员可点歌协作模式', 'success');
    } catch {
      showToast('切换房间模式失败', 'error');
    }
  }, [clientId, roomId, roomState?.isHost, roomState?.mode, showToast]);

  const handleTakeover = useCallback(async () => {
    if (!roomId) return;
    try {
      const res = await fetch('/api/player/takeover', {
        method: 'POST',
        headers: {
          'X-Echo-Client-Id': clientId,
          'X-Echo-Room-Id': roomId,
        },
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '接管房主失败', 'error');
        return;
      }
      if (data.room) setRoomState(data.room);
      setIsDetached(false);
      setPlaybackRate(1);
      showToast('已接管房主控制权', 'success');
    } catch {
      showToast('接管房主失败', 'error');
    }
  }, [clientId, roomId, setPlaybackRate, showToast]);

  const handleAudioEnded = useCallback(() => {
    if (roomId && roomState && !roomState.isHost && !isDetachedRef.current) {
      return;
    }
    void skipSong();
  }, [roomId, roomState, skipSong]);

  // ── 播放状态同步 SSE（仅在加入房间时启用） ──
  usePlayerPolling({
    clientId,
    roomId,
    setCurrentSong,
    onStatus: handlePlayerStatus,
  });

  // ── 监听 Store 待播放请求 ──
  const lastConsumedSeq = useRef(0);
  useEffect(() => {
    if (pendingPlaySong && pendingPlaySong.seq !== lastConsumedSeq.current) {
      lastConsumedSeq.current = pendingPlaySong.seq;
      const shouldQueue = Boolean(roomId && !isDetachedRef.current && pendingPlaySong.preferQueue !== false);
      consumePlayRequest();
      if (shouldQueue) {
        void enqueueRoomSong(pendingPlaySong.song);
      } else {
        void playSong(pendingPlaySong.song);
      }
    }
  }, [pendingPlaySong, playSong, enqueueRoomSong, consumePlayRequest, roomId]);

  // ── 系统媒体控制 Media Session ──
  useMediaSession(currentSong, handleTogglePlay, skipSong);

  // ── 进度条拖动逻辑 Seek logic ──
  const handleSeekDrag = useCallback((time: number) => {
    if (resolvingPlay) return;
    isSeekingRef.current = true;
    setCurrentTime(time);
    if (audioRef.current) {
      audioRef.current.currentTime = time;
    }
  }, [audioRef, resolvingPlay, setCurrentTime]);

  const handleSeekCommit = useCallback((draggedTime: number) => {
    isSeekingRef.current = false;
    const time = audioRef.current?.currentTime ?? draggedTime;
    if (!roomId || isDetachedRef.current) return;
    if (roomState && !roomState.isHost) {
      setIsDetached(true);
      setPlaybackRate(1);
      showToast('已自由跳转进度，点击“回到同步”恢复房间同步', 'info');
      return;
    }
    if (roomState?.isHost) {
      void syncRoomPlayback('seek', time);
    }
  }, [audioRef, roomId, roomState, setPlaybackRate, showToast, syncRoomPlayback]);

  const handleLyricSeek = useCallback((targetTime: number) => {
    if (resolvingPlay) return;
    seekTo(targetTime);
    if (!roomId || isDetachedRef.current) return;
    if (roomState && !roomState.isHost) {
      setIsDetached(true);
      setPlaybackRate(1);
      showToast('已自由跳转进度，点击“回到同步”恢复房间同步', 'info');
      return;
    }
    if (roomState?.isHost) {
      void syncRoomPlayback('seek', targetTime);
    }
  }, [resolvingPlay, roomId, roomState, seekTo, setPlaybackRate, showToast, syncRoomPlayback]);

  const showMiniPlayer = activeTab !== 'player' && !!currentSong;
  const audioSourceMeta = getAudioSourceMeta(currentSong);
  // Hibernate background particle RAF whenever the center-stage particle visualizer is active
  const backgroundParticlesActive = activeTab === 'player' && Boolean(currentSong && lyricsHasLines);

  return (
    <div className={`flex flex-col min-h-0 overflow-hidden bg-transparent text-md-on-surface transition-all duration-300 ${
      activeTab === 'player'
        ? 'flex-1 relative pointer-events-auto'
        : 'absolute inset-0 z-40 pointer-events-none'
    }`}>
      {/* ============ AMBIENT GLOW MESH + REACTIVE LIGHT PARTICLES ============ */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none z-0">
        <div
          className={`absolute top-1/2 left-1/2 w-[560px] h-[560px] -translate-x-1/2 -translate-y-1/2 rounded-full transition-opacity duration-700 ${
            isPlaying && activeTab === 'player' ? 'opacity-100' : 'opacity-45'
          }`}
          style={{ background: 'radial-gradient(circle, rgba(16, 185, 129, 0.14) 0%, transparent 68%)' }}
        />
        <div
          className={`absolute top-1/2 left-1/2 w-[500px] h-[500px] -translate-x-1/3 -translate-y-1/3 rounded-full transition-opacity duration-700 ${
            isPlaying && activeTab === 'player' ? 'opacity-100' : 'opacity-45'
          }`}
          style={{ background: 'radial-gradient(circle, rgba(99, 102, 241, 0.12) 0%, transparent 68%)' }}
        />
        <MusicLightParticles
          variant="background"
          active={backgroundParticlesActive}
          isPlaying={isPlaying}
          seedKey={currentSong?.songmid || 'idle'}
          audioRef={audioRef}
          audioSrc={playUrl}
          subscribeTime={subscribeTime}
          className="absolute inset-0"
        />
      </div>

      {/* Full screen Player content container (single-screen fit without page scrolling) */}
      <div 
        className={`flex-1 min-h-0 w-full overflow-hidden flex flex-col items-center p-3 sm:p-5 lg:p-6 relative z-10 transition-all duration-300 ${
          activeTab === 'player' 
            ? 'opacity-100 pointer-events-auto scale-100' 
            : 'opacity-0 pointer-events-none scale-[0.98] invisible absolute inset-0'
        }`}
      >
        <div className="w-full max-w-6xl flex-1 min-h-0 flex flex-col gap-3 sm:gap-4 relative z-10">
          {/* Audio element for playback */}
          <audio
            ref={audioRef}
            playsInline
            preload="metadata"
            onTimeUpdate={() => {
              if (audioRef.current && !isSeekingRef.current) {
                setCurrentTime(audioRef.current.currentTime);
              }
            }}
            onDurationChange={() => { if (audioRef.current) setDuration(audioRef.current.duration); }}
            onLoadedMetadata={() => {
              if (!audioRef.current) return;
              setDuration(audioRef.current.duration);
              const targetTime = pendingSeekRef.current;
              if (targetTime !== null && Number.isFinite(targetTime) && targetTime > 0) {
                const safeTime = Math.min(targetTime, Math.max(0, (audioRef.current.duration || targetTime) - 1));
                audioRef.current.currentTime = safeTime;
                setCurrentTime(safeTime);
              }
              pendingSeekRef.current = null;
            }}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={handleAudioEnded}
            className="absolute h-0 w-0 opacity-0 pointer-events-none"
          />

          {/* Listen-Together Room Bar */}
          <div className="w-full shrink-0 flex flex-col gap-2 px-0.5 relative z-30">
            <div className="w-full flex flex-wrap items-center justify-between gap-2">
              {roomId ? (
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                  <span className="inline-flex items-center gap-1.5 sm:gap-2 rounded-full border border-md-primary/30 bg-md-primary/10 px-3 py-1 text-xs font-medium text-md-primary">
                    <Users className="w-3.5 h-3.5" />
                    一起听 · {roomId}
                    <span className="text-md-on-surface-variant/80">
                      ({roomPresence.online || 1} 在线 · {roomPresence.listening} 收听)
                    </span>
                    {roomState && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                          roomState.isHost
                            ? 'bg-md-primary/20 text-md-primary'
                            : isDetached
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-white/10 text-md-on-surface-variant'
                        }`}
                      >
                        {roomState.isHost ? (
                          <>
                            <Crown className="w-3 h-3" />
                            房主
                          </>
                        ) : isDetached ? (
                          '自由听'
                        ) : (
                          '同步中'
                        )}
                      </span>
                    )}
                  </span>

                  {roomState?.isHost ? (
                    <button
                      onClick={() => void handleToggleMode()}
                      title="切换房间点歌与控制权限"
                      className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 px-2.5 sm:px-3 py-1 text-xs font-medium text-md-on-surface transition-colors cursor-pointer"
                    >
                      {roomState.mode === 'host-only' ? <Lock className="w-3.5 h-3.5 text-amber-300" /> : <Unlock className="w-3.5 h-3.5 text-md-primary" />}
                      {roomState.mode === 'host-only' ? '仅房主控制' : '全员可点'}
                    </button>
                  ) : roomState && roomState.canTakeover !== false && (
                    <button
                      onClick={() => void handleTakeover()}
                      title="接管当前房间房主权限"
                      className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 px-2.5 sm:px-3 py-1 text-xs font-medium text-md-on-surface-variant hover:text-md-on-surface transition-colors cursor-pointer"
                    >
                      <Crown className="w-3.5 h-3.5" />
                      接管房主
                    </button>
                  )}

                  <button
                    onClick={() => setShowQueue((prev) => !prev)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 sm:px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
                      showQueue
                        ? 'border-md-primary/40 bg-md-primary/15 text-md-primary'
                        : 'border-white/10 bg-white/5 hover:bg-white/10 text-md-on-surface'
                    }`}
                  >
                    <ListMusic className="w-3.5 h-3.5" />
                    队列 ({roomState?.queue.length || 0})
                  </button>

                  {!roomState?.isHost && (
                    isDetached ? (
                      <button
                        onClick={() => void handleResync()}
                        className="inline-flex items-center gap-1.5 rounded-full border border-md-primary/40 bg-md-primary/15 hover:bg-md-primary/25 px-2.5 sm:px-3 py-1 text-xs font-medium text-md-primary transition-colors cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        回到同步
                      </button>
                    ) : !roomPreviewOnly && playUrl ? (
                      <button
                        onClick={() => {
                          setIsDetached(true);
                          setPlaybackRate(1);
                          showToast('已切换为自由听，可独立控制播放与进度', 'info');
                        }}
                        className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 px-2.5 sm:px-3 py-1 text-xs font-medium text-md-on-surface-variant hover:text-md-on-surface transition-colors cursor-pointer"
                      >
                        自由听
                      </button>
                    ) : null
                  )}

                  <button
                    onClick={() => void copyRoomShareLink(roomId)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 px-2.5 sm:px-3 py-1 text-xs font-medium text-md-on-surface transition-colors cursor-pointer"
                  >
                    {copiedRoomLink ? <Check className="w-3.5 h-3.5 text-md-primary" /> : <Link2 className="w-3.5 h-3.5" />}
                    {copiedRoomLink ? '已复制链接' : '分享邀请'}
                  </button>
                  <button
                    onClick={handleLeaveRoom}
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 px-2.5 sm:px-3 py-1 text-xs font-medium text-md-on-surface-variant hover:text-md-on-surface transition-colors cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    退出房间
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => void handleCreateRoom()}
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] px-3 py-1 text-xs font-medium text-md-on-surface-variant hover:text-md-on-surface transition-colors cursor-pointer"
                  >
                    <Users className="w-3.5 h-3.5" />
                    开启一起听
                  </button>
                  {showJoinInput ? (
                    <form onSubmit={handleJoinRoomSubmit} className="inline-flex items-center gap-1.5">
                      <input
                        value={roomInput}
                        onChange={(e) => setRoomInput(e.target.value)}
                        placeholder="输入房间号"
                        className="w-28 rounded-full border border-white/15 bg-white/5 px-3 py-1 text-xs text-md-on-surface outline-none focus:border-md-primary/60"
                        autoFocus
                      />
                      <button
                        type="submit"
                        className="rounded-full bg-md-primary px-3 py-1 text-xs font-medium text-md-on-primary cursor-pointer"
                      >
                        加入
                      </button>
                      <button
                        type="button"
                        onClick={() => { setShowJoinInput(false); setRoomInput(''); }}
                        className="rounded-full px-2 py-1 text-xs text-md-on-surface-variant hover:text-md-on-surface cursor-pointer"
                      >
                        取消
                      </button>
                    </form>
                  ) : (
                    <button
                      onClick={() => setShowJoinInput(true)}
                      className="rounded-full px-2.5 py-1 text-xs text-md-on-surface-variant/80 hover:text-md-on-surface transition-colors cursor-pointer"
                    >
                      加入房间
                    </button>
                  )}
                </div>
              )}
            </div>

            {roomId && showQueue && (
              <div className="absolute left-0 right-0 top-full mt-2 lg:max-w-xl rounded-2xl border border-white/12 bg-md-surface-container/95 backdrop-blur-2xl p-3.5 sm:p-4 shadow-[0_24px_50px_-12px_rgba(0,0,0,0.85)] z-40">
                <div className="flex items-center justify-between mb-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-md-on-surface">
                    <ListMusic className="w-4 h-4 text-md-primary" />
                    <span>房间待播队列 ({roomState?.queue.length || 0})</span>
                  </div>
                  <div className="flex items-center gap-2">
                    {roomState && roomState.queue.length > 0 && roomState.isHost && (
                      <button
                        onClick={() => void manageQueueAction('clear')}
                        className="rounded-full px-2.5 py-1 text-[11px] text-md-on-surface-variant hover:text-md-on-surface hover:bg-white/5 transition-colors cursor-pointer"
                      >
                        清空队列
                      </button>
                    )}
                    <button
                      onClick={() => setShowQueue(false)}
                      aria-label="收起队列"
                      className="rounded-full p-1 text-md-on-surface-variant hover:text-md-on-surface hover:bg-white/5 transition-colors cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {!roomState || roomState.queue.length === 0 ? (
                  <p className="text-xs text-md-on-surface-variant/75 py-2">
                    队列为空 — 在搜索或本地曲库点歌将自动加入待播队列
                  </p>
                ) : (
                  <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1 custom-scrollbar">
                    {roomState.queue.map((item, idx) => {
                      const canPromote = Boolean(roomState.isHost || roomState.mode === 'collaborative');
                      const canRemove = Boolean(roomState.isHost || item.addedByClientId === clientId);
                      return (
                        <div
                          key={item.queueId}
                          className="flex items-center justify-between gap-3 rounded-xl bg-white/[0.03] hover:bg-white/[0.06] px-3 py-2 text-xs transition-colors"
                        >
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <span className="w-5 text-center font-mono text-[11px] text-md-on-surface-variant/70 shrink-0">
                              {idx + 1}
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="truncate font-medium text-md-on-surface">{item.songname}</p>
                              <p className="truncate text-[11px] text-md-on-surface-variant">
                                {formatSinger(item.singer)}
                              </p>
                            </div>
                          </div>
                          {(canPromote || canRemove) && (
                            <div className="flex items-center gap-1 shrink-0">
                              {canPromote && idx > 0 && (
                                <button
                                  onClick={() => void manageQueueAction('promote', item.queueId)}
                                  title="顶置到下一首"
                                  className="rounded-lg p-1.5 text-md-on-surface-variant hover:text-md-primary hover:bg-white/10 transition-colors cursor-pointer"
                                >
                                  <ArrowUp className="w-3.5 h-3.5" />
                                </button>
                              )}
                              {canRemove && (
                                <button
                                  onClick={() => void manageQueueAction('remove', item.queueId)}
                                  title="移除"
                                  className="rounded-lg p-1.5 text-md-on-surface-variant hover:text-rose-400 hover:bg-white/10 transition-colors cursor-pointer"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Single-screen Player + Lyrics Split Stage */}
          <div className="w-full flex-1 min-h-0 flex flex-col lg:grid lg:grid-cols-12 gap-3 sm:gap-4 lg:gap-6">
            {/* Player Card: compact horizontal header on mobile/tablet, full balanced column on desktop */}
            <div className="shrink-0 lg:col-span-5 lg:h-full lg:min-h-0 flex flex-col justify-between lg:justify-evenly bg-white/[0.04] backdrop-blur-md rounded-[26px] lg:rounded-[32px] p-4 sm:p-5 lg:p-6 xl:p-7 shadow-[0_24px_50px_-15px_rgba(0,0,0,0.6)] border border-white/5 overflow-hidden">
              <div className="flex items-center gap-3.5 sm:gap-4 lg:flex-col lg:items-center lg:text-center lg:gap-4 min-w-0">
                {/* Album cover */}
                <div className="w-20 h-20 sm:w-24 sm:h-24 lg:w-[min(264px,32dvh)] lg:h-[min(264px,32dvh)] xl:w-[min(304px,36dvh)] xl:h-[min(304px,36dvh)] rounded-2xl lg:rounded-[26px] shrink-0 bg-white/[0.03] relative overflow-hidden border border-white/10 shadow-xl">
                  {currentSong ? (
                    <img
                      src={albumCoverUrl(currentSong, 300)}
                      alt="album cover"
                      className="w-full h-full object-cover transition-transform duration-[2000ms] ease-out z-10 relative"
                      style={{ transform: isPlaying ? 'scale(1.06)' : 'scale(1)' }}
                      onError={(e) => { (e.target as HTMLImageElement).src = FALLBACK_COVER; }}
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center">
                      <Music className="w-8 h-8 lg:w-14 lg:h-14 text-md-on-surface-variant opacity-25" />
                    </div>
                  )}
                  {isPlaying && <div className="absolute inset-0 bg-black/10 transition-colors z-20" />}
                </div>

                {/* Track Info */}
                <div className="min-w-0 flex-1 lg:w-full">
                  {currentSong ? (
                    <>
                      <h2 className="text-lg sm:text-2xl lg:text-[26px] font-semibold tracking-tight text-md-on-surface truncate leading-tight">
                        {currentSong.songname}
                      </h2>
                      <div className="mt-1 sm:mt-1.5 flex flex-wrap items-center lg:justify-center gap-2">
                        <p className="text-xs sm:text-sm lg:text-[15px] text-md-on-surface-variant tracking-wide font-medium truncate">
                          {formatSinger(currentSong.singer)}
                        </p>
                        {audioSourceMeta && (
                          <span
                            data-audio-source={audioSourceMeta.id}
                            title={`当前音源：${audioSourceMeta.label}${audioSourceMeta.qualityLabel ? ` (${audioSourceMeta.qualityLabel})` : ''}`}
                            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] sm:text-[11px] font-medium tracking-wide shrink-0 ${audioSourceMeta.badgeClass}`}
                          >
                            <audioSourceMeta.Icon className="w-3 h-3 shrink-0" />
                            <span>{audioSourceMeta.label}</span>
                            {audioSourceMeta.qualityLabel && (
                              <span className="opacity-75 font-mono text-[10px]">{audioSourceMeta.qualityLabel}</span>
                            )}
                          </span>
                        )}
                      </div>
                      {Boolean(roomId) && !resolvingPlay && roomStatusHintVisible && (
                        <motion.div
                          initial={{ opacity: 0, y: -4 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -4 }}
                          aria-live="polite"
                          className="mt-2 inline-flex max-w-full flex-wrap items-center lg:justify-center gap-x-2.5 gap-y-0.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-md-on-surface-variant"
                        >
                          <span className="truncate">
                            {roomPreviewOnly
                              ? (roomState?.status === 'paused' ? '房间已暂停，点击播放加入' : '房间正在播放，点击播放加入')
                              : isDetached
                                ? '当前处于自由听模式'
                                : roomState?.status === 'paused'
                                  ? '房主已暂停同步播放'
                                  : '已同步房间播放'}
                          </span>
                          <span className="whitespace-nowrap opacity-65">
                            {roomPresence.online} 在线 · {roomPresence.listening} 收听 · {roomPresence.previewing} 预览
                          </span>
                        </motion.div>
                      )}
                    </>
                  ) : (
                    <div className="text-md-on-surface-variant py-1 lg:py-2 flex flex-col lg:items-center">
                      <p className="text-base sm:text-lg lg:text-xl font-medium tracking-tight text-md-on-surface">
                        点击播放开始随机音乐
                      </p>
                      <p className="text-xs sm:text-sm opacity-75 mt-1">
                        已授权时随机电台，未授权时随机本地曲库
                      </p>
                    </div>
                  )}
                </div>
              </div>

              <div className="w-full">
                {/* Progress Slider */}
                {currentSong && (
                  <PlaybackProgressBar
                    duration={duration}
                    disabled={resolvingPlay}
                    active={activeTab === 'player'}
                    subscribeTime={subscribeTime}
                    onSeekDrag={handleSeekDrag}
                    onSeekCommit={handleSeekCommit}
                  />
                )}

                {/* Playback Controls */}
                <div className="pt-3 lg:pt-4">
                  <div className="flex items-center justify-between max-w-[260px] lg:max-w-[280px] mx-auto">
                    <div className="w-11 lg:w-12" />

                    <motion.button
                      whileHover={{ scale: 1.05 }}
                      whileTap={{ scale: 0.95 }}
                      onClick={handlePrimaryPlay}
                      disabled={resolvingPlay || audioLoading}
                      className="w-14 h-14 sm:w-16 sm:h-16 rounded-[20px] lg:rounded-[22px] bg-md-primary hover:bg-md-primary/90 text-md-on-primary flex items-center justify-center shadow-lg shadow-md-primary/20 disabled:opacity-50 disabled:shadow-none transition-all shrink-0 cursor-pointer"
                    >
                      {resolvingPlay || audioLoading
                        ? <Loader2 className="w-6 h-6 lg:w-7 lg:h-7 animate-spin" />
                        : isPlaying
                          ? <Pause className="w-6 h-6 lg:w-7 lg:h-7 fill-current" />
                          : <Play className="w-6 h-6 lg:w-7 lg:h-7 fill-current ml-0.5" />}
                    </motion.button>

                    <motion.button
                      whileHover={{ scale: 1.08 }}
                      whileTap={{ scale: 0.92 }}
                      onClick={skipSong}
                      disabled={skipLocked || !currentSong}
                      title="下一首"
                      aria-label="下一首"
                      className="w-11 h-11 lg:w-12 lg:h-12 flex items-center justify-center rounded-full text-md-on-surface-variant hover:text-md-on-surface hover:bg-white/5 disabled:opacity-30 transition-all shrink-0 cursor-pointer"
                    >
                      <SkipForward className="w-5 h-5 lg:w-6 lg:h-6" />
                    </motion.button>
                  </div>
                </div>
              </div>
            </div>

            {/* Lyrics Stage: occupies all remaining screen height seamlessly */}
            <div className="relative flex-1 min-h-0 lg:col-span-7 lg:h-full rounded-[26px] lg:rounded-[32px] bg-white/[0.025] border border-white/5 backdrop-blur-md flex flex-col justify-center overflow-hidden">
              {currentSong ? (
                <Lyrics
                  songmid={currentSong.songmid}
                  subscribeTime={subscribeTime}
                  active={activeTab === 'player'}
                  isPlaying={isPlaying}
                  audioRef={audioRef}
                  audioSrc={playUrl}
                  canSeek={!resolvingPlay && Boolean(playUrl)}
                  onSeek={handleLyricSeek}
                  onLyricsPresenceChange={setLyricsHasLines}
                />
              ) : (
                <div className="relative h-full w-full flex items-center justify-center overflow-hidden">
                  <MusicLightParticles
                    variant="stage"
                    active={activeTab === 'player'}
                    isPlaying={false}
                    seedKey="idle"
                    subscribeTime={subscribeTime}
                    className="absolute inset-0"
                  />
                  <p className="relative z-10 text-md-on-surface-variant text-[15px] font-medium opacity-75 text-center px-5 py-2 rounded-full bg-md-surface/35 border border-white/5 backdrop-blur-sm">
                    暂无播放中的歌词
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Floating Mini Player Bar */}
      <div
        className={`absolute bottom-4 left-1/2 -translate-x-1/2 w-[calc(100%-2rem)] max-w-md lg:max-w-xl z-50 transition-all duration-300 ${
          showMiniPlayer
            ? 'opacity-100 pointer-events-auto translate-y-0 visible scale-100'
            : 'opacity-0 pointer-events-none translate-y-10 invisible scale-95 absolute'
        }`}
      >
        <div 
          onClick={() => setActiveTab('player')}
          className="w-full bg-white/[0.08] hover:bg-white/[0.12] border border-white/10 backdrop-blur-md rounded-2xl px-4 py-3 flex items-center justify-between shadow-[0_12px_40px_-12px_rgba(0,0,0,0.6)] cursor-pointer active:scale-[0.99] transition-all"
        >
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <img
              src={albumCoverUrl(currentSong, 80)}
              alt="mini album cover"
              className="w-10 h-10 rounded-full object-cover bg-white/5 transition-transform"
              style={{ animation: isPlaying && showMiniPlayer ? 'spin 12s linear infinite' : 'none' }}
              onError={(e) => { (e.target as HTMLImageElement).src = FALLBACK_COVER; }}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h4 className="text-sm font-semibold tracking-tight text-md-on-surface truncate">{currentSong?.songname}</h4>
                {audioSourceMeta && (
                  <span
                    className={`hidden sm:inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium shrink-0 ${audioSourceMeta.badgeClass}`}
                  >
                    <audioSourceMeta.Icon className="w-2.5 h-2.5" />
                    <span>{audioSourceMeta.label}</span>
                  </span>
                )}
              </div>
              <p className="text-xs text-md-on-surface-variant truncate mt-0.5">
                {resolvingPlay ? `即将播放 · ${formatSinger(currentSong?.singer)}` : formatSinger(currentSong?.singer)}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            <button
              onClick={handlePrimaryPlay}
              disabled={resolvingPlay || audioLoading}
              className="w-10 h-10 rounded-xl bg-md-primary hover:bg-md-primary/90 text-md-on-primary flex items-center justify-center shadow-md shadow-md-primary/10 disabled:opacity-50 transition-colors cursor-pointer"
            >
              {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
            </button>
            <button
              onClick={skipSong}
              disabled={skipLocked}
              className="w-10 h-10 rounded-xl bg-white/5 hover:bg-white/10 text-md-on-surface flex items-center justify-center transition-colors cursor-pointer"
            >
              <SkipForward className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
