import React, { useRef, useState, useEffect, useCallback } from 'react';
import { motion } from 'framer-motion';
import { Music, Play, Pause, SkipForward, Loader2, Users, Link2, Check, LogOut } from 'lucide-react';
import { useStore, createRandomRoomId } from '../store';
import type { SongInfo } from '../store';
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useOfflineRandom } from '../hooks/useOfflineRandom';
import { usePlayerPolling } from '../hooks/usePlayerPolling';
import { useMediaSession } from '../hooks/useMediaSession';
import { extractRadioTracks, formatSinger, normalizeTrack } from '../utils/music';
import Lyrics from './Lyrics';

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
const FALLBACK_COVER =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300"><rect width="300" height="300" fill="#1f2937"/><circle cx="150" cy="130" r="58" fill="#10b981" opacity=".45"/><path d="M114 195c44 26 85 10 102-28" fill="none" stroke="#d1fae5" stroke-width="14" stroke-linecap="round"/><circle cx="124" cy="122" r="10" fill="#ecfdf5"/><circle cx="176" cy="122" r="10" fill="#ecfdf5"/></svg>');

export default function Player({ activeTab, setActiveTab }: PlayerProps) {
  const { clientId, roomId, cookie, showToast, pendingPlaySong, consumePlayRequest, joinRoom, leaveRoom } = useStore();
  const [currentSong, setCurrentSong] = useState<SongInfo | null>(null);
  const [duration, setDuration] = useState(0);
  const [resolvingPlay, setResolvingPlay] = useState(false);
  const [skipLocked, setSkipLocked] = useState(false);
  const [roomPreviewOnly, setRoomPreviewOnly] = useState(false);
  const [roomSeq, setRoomSeq] = useState(0);
  const [roomPresence, setRoomPresence] = useState<RoomPresence>({ online: 0, listening: 0, previewing: 0 });
  const [roomStatusHintVisible, setRoomStatusHintVisible] = useState(false);
  const [showJoinInput, setShowJoinInput] = useState(false);
  const [roomInput, setRoomInput] = useState('');
  const [copiedRoomLink, setCopiedRoomLink] = useState(false);
  const playRequestSeq = useRef(0);
  const resolvingPlayRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const lastRoomStatusKeyRef = useRef('');
  const roomStatusHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset progress when song changes
  useEffect(() => {
    setDuration(0);
    setCurrentTime(0);
  }, [currentSong?.songmid]);

  // ── 播放状态与逻辑 Hooks ──
  const {
    audioRef, isPlaying, setIsPlaying, currentTime, setCurrentTime,
    audioLoading, playUrl, loadPlayUrl, pauseAudio,
    togglePlay, resetPlayback,
  } = useAudioPlayer();

  const { nextOfflineTrack, pickRandom, advanceNext } = useOfflineRandom(cookie);

  const albumCoverUrl = useCallback((song?: SongInfo | null, size = 300) => {
    const albumMid = song?.albummid?.trim();
    const songmid = song?.songmid?.trim();
    return songmid
      ? `/api/offline-library/cover/${encodeURIComponent(songmid)}${albumMid ? `?albummid=${encodeURIComponent(albumMid)}` : ''}`
      : FALLBACK_COVER;
  }, []);

  useEffect(() => () => {
    if (roomStatusHintTimerRef.current) {
      clearTimeout(roomStatusHintTimerRef.current);
    }
  }, []);

  useEffect(() => {
    if (!roomId) {
      setRoomPreviewOnly(false);
      setRoomSeq(0);
      setRoomPresence({ online: 0, listening: 0, previewing: 0 });
      lastRoomStatusKeyRef.current = '';
      setRoomStatusHintVisible(false);
    }
  }, [roomId]);

  useEffect(() => {
    if (!roomId || !currentSong) {
      lastRoomStatusKeyRef.current = '';
      setRoomStatusHintVisible(false);
      return;
    }

    const roomStatusKey = `${roomId}:${currentSong.songmid}:${roomSeq}:${roomPreviewOnly ? 'preview' : 'sync'}`;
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
  }, [currentSong, roomId, roomPreviewOnly, roomSeq]);

  const commitPlayingSong = useCallback((song: SongInfo) => {
    setCurrentSong(song);
    setDuration(Number(song.interval || 0));
    setRoomPreviewOnly(false);
    setRoomSeq(Number(song.roomSeq || 0));
  }, []);

  const getRoomSeekTime = useCallback((song: SongInfo | null, serverTime?: number) => {
    const roomStartedAt = Number(song?.roomStartedAt || 0);
    if (!roomStartedAt) return 0;
    const now = Number(serverTime || Date.now());
    const offset = Math.max(0, (now - roomStartedAt) / 1000);
    const maxDuration = Number(song?.interval || duration || 0);
    if (maxDuration > 0) return Math.min(offset, Math.max(0, maxDuration - 2));
    return offset;
  }, [duration]);

  const handlePlayerStatus = useCallback((data: any) => {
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

    if (!data.currentSong) {
      setRoomPreviewOnly(false);
      setRoomSeq(0);
      if (!playUrl) {
        setCurrentSong(null);
      }
      return true;
    }

    if (resolvingPlayRef.current) {
      return true;
    }

    const nextRoomSeq = Number(data.roomSeq || data.currentSong.roomSeq || 0);
    const previewOnly = Boolean(data.previewOnly);
    setRoomPreviewOnly(previewOnly || !playUrl);
    setRoomSeq(nextRoomSeq);

    const nextSongmid = data.currentSong.songmid;
    const currentSongmid = currentSong?.songmid;
    const currentRoomSeq = Number(currentSong?.roomSeq || roomSeq || 0);
    setCurrentSong(data.currentSong);
    if (
      playUrl &&
      data.currentSong.playUrl &&
      nextSongmid &&
      (nextSongmid !== currentSongmid || (nextRoomSeq && nextRoomSeq !== currentRoomSeq))
    ) {
      pendingSeekRef.current = getRoomSeekTime(data.currentSong, data.serverTime);
      loadPlayUrl(data.currentSong.playUrl);
      setCurrentTime(0);
      setRoomPreviewOnly(false);
    }
    return true;
  }, [currentSong?.roomSeq, currentSong?.songmid, getRoomSeekTime, loadPlayUrl, playUrl, roomId, roomSeq, setCurrentTime]);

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
            listening: Boolean(playUrl && isPlaying),
            previewOnly: Boolean(currentSong && roomPreviewOnly),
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

    reportPresence();
    const t = setInterval(reportPresence, 10000);
    return () => clearInterval(t);
  }, [clientId, currentSong?.songmid, isPlaying, playUrl, roomId, roomPreviewOnly]);

  // ── 核心播放控制 actions ──
  const playSong = useCallback(async (song: SongInfo, overrideRoomId?: string) => {
    const targetRoomId = overrideRoomId !== undefined ? overrideRoomId : roomId;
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
      if (res.status === 202) {
        return;
      }
      if (!res.ok) {
        showToast(data?.error || '播放链接解析失败', 'error');
        return;
      }
      if (data.playUrl) {
        pendingSeekRef.current = 0;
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
  }, [clientId, commitPlayingSong, cookie, loadPlayUrl, pauseAudio, roomId, setCurrentTime, showToast]);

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

  const playRadioTrack = useCallback(async () => {
    if (!cookie) return false;
    try {
      const res = await fetch('/api/qqmusic/radio/songs?id=99', {
        headers: { 'X-QQMusic-Cookie': cookie },
      });
      if (!res.ok) return false;
      const data = await res.json();
      const raw = data.data || data;
      const tracks = extractRadioTracks(raw).map(normalizeTrack).filter((track) => track.songmid);
      if (tracks.length === 0) return false;
      const track = tracks[Math.floor(Math.random() * tracks.length)];
      playSong({ ...track, singer: formatSinger(track.singer) });
      return true;
    } catch (error) {
      console.warn('Failed to load radio track', error);
      return false;
    }
  }, [cookie, playSong]);

  const continuePlayback = useCallback(async () => {
    if (cookie) {
      const playedRadio = await playRadioTrack();
      if (playedRadio) return true;

      const playedOffline = await playRandomOfflineTrack();
      if (playedOffline) {
        showToast('电台加载失败，已随机播放本地曲库', 'info');
        return true;
      }

      showToast('电台加载失败，本地曲库暂无可播放音乐', 'error');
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
      if (await continuePlayback()) {
        return;
      }

      playRequestSeq.current += 1;
      setResolvingPlay(false);
      await fetch('/api/player/skip', {
        method: 'POST',
        headers: {
          'X-Echo-Client-Id': clientId,
          ...(roomId ? { 'X-Echo-Room-Id': roomId } : {}),
        },
      });
      setCurrentSong(null);
      resetPlayback();
    } catch (error) {
      showToast('跳过失败', 'error');
      console.warn('Failed to skip current song', error);
    }
  }, [clientId, continuePlayback, resetPlayback, roomId, skipLocked, showToast]);

  const handlePrimaryPlay = useCallback(async () => {
    if (currentSong) {
      if (!playUrl && currentSong.playUrl) {
        pendingSeekRef.current = roomId ? getRoomSeekTime(currentSong) : 0;
        loadPlayUrl(currentSong.playUrl);
        setRoomPreviewOnly(false);
        return;
      }
      togglePlay();
      return;
    }

    if (resolvingPlay || audioLoading) return;
    await continuePlayback();
  }, [audioLoading, continuePlayback, currentSong, getRoomSeekTime, loadPlayUrl, playUrl, resolvingPlay, roomId, togglePlay]);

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
    await copyRoomShareLink(nextRoomId);
    if (currentSong && playUrl) {
      void playSong(currentSong, nextRoomId);
    }
  }, [copyRoomShareLink, currentSong, joinRoom, playSong, playUrl]);

  const handleJoinRoomSubmit = useCallback((e: React.FormEvent) => {
    e.preventDefault();
    if (!joinRoom(roomInput)) {
      showToast('房间号仅支持字母、数字、._-', 'error');
      return;
    }
    setRoomInput('');
    setShowJoinInput(false);
    showToast('已加入一起听房间', 'success');
  }, [joinRoom, roomInput, showToast]);

  const handleLeaveRoom = useCallback(() => {
    if (roomPreviewOnly && !playUrl) {
      setCurrentSong(null);
    }
    leaveRoom();
    showToast('已退出一起听，切换为独立播放', 'info');
  }, [leaveRoom, playUrl, roomPreviewOnly, showToast]);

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
      playSong(pendingPlaySong.song);
      consumePlayRequest();
    }
  }, [pendingPlaySong, playSong, consumePlayRequest]);

  // ── 系统媒体控制 Media Session ──
  useMediaSession(currentSong, togglePlay, skipSong);

  // ── 进度条拖动逻辑 Seek logic ──
  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (resolvingPlay) return;
    const time = parseFloat(e.target.value);
    setCurrentTime(time);
    if (audioRef.current) {
      audioRef.current.currentTime = time;
    }
  };

  const formatProgressTime = (time: number) => {
    if (isNaN(time) || !isFinite(time)) return '0:00';
    const mins = Math.floor(time / 60);
    const secs = Math.floor(time % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  const showMiniPlayer = activeTab !== 'player' && !!currentSong;

  return (
    <div className={`flex flex-col min-h-0 overflow-hidden bg-transparent text-md-on-surface transition-all duration-300 ${
      activeTab === 'player'
        ? 'flex-1 relative pointer-events-auto'
        : 'absolute inset-0 z-40 pointer-events-none'
    }`}>
      {/* ============ AMBIENT GLOW MESH ============ */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none z-0">
        <motion.div
          animate={isPlaying ? {
            scale: [1, 1.25, 0.9, 1],
            x: ['-20%', '-10%', '-30%', '-20%'],
            y: ['-30%', '-40%', '-20%', '-30%'],
          } : { scale: 1 }}
          transition={{ duration: 18, repeat: Infinity, ease: 'easeInOut' }}
          className="absolute top-1/2 left-1/2 w-[550px] h-[550px] -translate-x-1/2 -translate-y-1/2 bg-md-primary/10 rounded-full mix-blend-screen filter blur-[120px]"
        />
        <motion.div
          animate={isPlaying ? {
            scale: [1.1, 0.95, 1.2, 1.1],
            x: ['-40%', '-50%', '-30%', '-40%'],
            y: ['-20%', '-10%', '-30%', '-20%'],
          } : { scale: 1 }}
          transition={{ duration: 22, repeat: Infinity, ease: 'easeInOut' }}
          className="absolute top-1/2 left-1/2 w-[480px] h-[480px] -translate-x-1/2 -translate-y-1/2 bg-indigo-500/10 rounded-full mix-blend-screen filter blur-[100px]"
        />
      </div>

      {/* Full screen Player content container */}
      <div 
        className={`flex-1 w-full overflow-y-auto flex flex-col items-center p-4 pb-20 lg:pb-[calc(1rem_+_env(safe-area-inset-bottom))] sm:p-8 relative z-10 transition-all duration-300 ${
          activeTab === 'player' 
            ? 'opacity-100 pointer-events-auto scale-100' 
            : 'opacity-0 pointer-events-none scale-[0.98] invisible absolute inset-0'
        }`}
      >
        <div className="w-full max-w-4xl flex flex-col items-center gap-6 sm:gap-10 relative z-10 my-auto py-4">
          {/* Audio element for playback */}
          <audio
            ref={audioRef}
            playsInline
            preload="metadata"
            onTimeUpdate={() => { if (audioRef.current) setCurrentTime(audioRef.current.currentTime); }}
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
            onEnded={skipSong}
            className="absolute h-0 w-0 opacity-0 pointer-events-none"
          />

          {/* Listen-Together Room Bar */}
          <div className="w-full flex flex-wrap items-center justify-between gap-2 px-1">
            {roomId ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-2 rounded-full border border-md-primary/30 bg-md-primary/10 px-3.5 py-1.5 text-xs font-medium text-md-primary">
                  <Users className="w-3.5 h-3.5" />
                  一起听 · {roomId}
                  <span className="text-md-on-surface-variant/80">
                    ({roomPresence.online || 1} 在线 · {roomPresence.listening} 收听)
                  </span>
                </span>
                <button
                  onClick={() => void copyRoomShareLink(roomId)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 px-3 py-1.5 text-xs font-medium text-md-on-surface transition-colors cursor-pointer"
                >
                  {copiedRoomLink ? <Check className="w-3.5 h-3.5 text-md-primary" /> : <Link2 className="w-3.5 h-3.5" />}
                  {copiedRoomLink ? '已复制链接' : '分享邀请'}
                </button>
                <button
                  onClick={handleLeaveRoom}
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 hover:bg-white/10 px-3 py-1.5 text-xs font-medium text-md-on-surface-variant hover:text-md-on-surface transition-colors cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  退出房间
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => void handleCreateRoom()}
                  className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] hover:bg-white/[0.08] px-3.5 py-1.5 text-xs font-medium text-md-on-surface-variant hover:text-md-on-surface transition-colors cursor-pointer"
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
                    className="rounded-full px-2.5 py-1.5 text-xs text-md-on-surface-variant/80 hover:text-md-on-surface transition-colors cursor-pointer"
                  >
                    加入房间
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Main Glass Player Card */}
          <div className="w-full flex flex-col md:flex-row md:items-stretch bg-white/3 backdrop-blur-2xl rounded-[32px] overflow-hidden shadow-[0_32px_60px_-15px_rgba(0,0,0,0.6)] border border-white/5 md:h-[340px]">
            <div className="flex-1 p-6 sm:p-8 flex flex-col justify-between w-full relative z-10">
              <div>
                {currentSong ? (
                  <>
                    <h2 className="text-[28px] sm:text-[32px] font-semibold tracking-tight text-md-on-surface truncate leading-tight">{currentSong.songname}</h2>
                    <p className="text-[16px] sm:text-[18px] text-md-on-surface-variant mt-2 tracking-wide font-medium">{formatSinger(currentSong.singer)}</p>
                    {Boolean(roomId) && !resolvingPlay && roomStatusHintVisible && (
                      <motion.div
                        initial={{ opacity: 0, y: -4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        aria-live="polite"
                        className="mt-4 inline-flex max-w-full flex-col gap-1 rounded-full border border-white/10 bg-white/[0.04] px-3.5 py-2 text-xs font-medium text-md-on-surface-variant shadow-none backdrop-blur sm:flex-row sm:items-center sm:gap-3"
                      >
                        <span className="truncate">
                          {roomPreviewOnly
                            ? '房间正在播放，点击播放加入'
                            : '已同步房间播放'}
                        </span>
                        <span className="whitespace-nowrap opacity-65">
                          {roomPresence.online} 在线 · {roomPresence.listening} 收听 · {roomPresence.previewing} 预览
                        </span>
                      </motion.div>
                    )}
                  </>
                ) : (
                  <div className="text-md-on-surface-variant py-6 flex flex-col">
                    <div className="w-16 h-16 rounded-[20px] bg-white/5 border border-white/5 flex items-center justify-center mb-4">
                      <Music className="w-8 h-8 opacity-50" />
                    </div>
                    <p className="text-xl font-medium tracking-tight text-md-on-surface">点击播放开始随机音乐</p>
                    <p className="text-sm opacity-80 mt-1">已授权时随机电台，未授权时随机本地曲库</p>
                  </div>
                )}
              </div>

              {/* Progress Slider */}
              {currentSong && (
                <div className="w-full mt-6 space-y-1.5">
                  <div className="relative group/slider w-full flex items-center">
                    <input
                      type="range"
                      min={0}
                      max={duration || 100}
                      value={currentTime}
                      onChange={handleSeek}
                      disabled={resolvingPlay}
                      className="w-full h-1 bg-white/10 rounded-lg appearance-none cursor-pointer accent-md-primary focus:outline-none transition-all group-hover/slider:h-1.5 disabled:cursor-wait disabled:opacity-60"
                      style={{
                        background: `linear-gradient(to right, var(--color-md-primary) 0%, var(--color-md-primary) ${duration ? (currentTime / duration) * 100 : 0}%, rgba(255,255,255,0.1) ${duration ? (currentTime / duration) * 100 : 0}%, rgba(255,255,255,0.1) 100%)`
                      }}
                    />
                  </div>
                  <div className="flex justify-between text-[11px] text-md-on-surface-variant font-mono tracking-wide">
                    <span>{formatProgressTime(currentTime)}</span>
                    <span>{formatProgressTime(duration)}</span>
                  </div>
                </div>
              )}

              <div className="pt-4">
                <div className="flex items-center justify-between">
                  <motion.button
                    whileHover={{ scale: 1.1 }}
                    whileTap={{ scale: 0.9 }}
                    onClick={skipSong}
                    disabled={skipLocked || !currentSong}
                    className="w-12 h-12 flex items-center justify-center rounded-full text-md-on-surface-variant hover:text-md-on-surface hover:bg-white/5 disabled:opacity-30 transition-all shrink-0 cursor-pointer"
                  >
                    <SkipForward className="w-6 h-6" />
                  </motion.button>

                  <motion.button
                    whileHover={{ scale: 1.05 }}
                    whileTap={{ scale: 0.95 }}
                    onClick={handlePrimaryPlay}
                    disabled={resolvingPlay || audioLoading}
                    className="w-[72px] h-[72px] rounded-[24px] bg-md-primary hover:bg-md-primary/90 text-md-on-primary flex items-center justify-center shadow-lg shadow-md-primary/20 disabled:opacity-50 disabled:shadow-none transition-all shrink-0 cursor-pointer"
                  >
                    {resolvingPlay || audioLoading
                      ? <Loader2 className="w-8 h-8 animate-spin" />
                      : isPlaying
                        ? <Pause className="w-8 h-8 fill-current" />
                        : <Play className="w-8 h-8 fill-current ml-1" />}
                  </motion.button>

                  <div className="w-12" />
                </div>
              </div>
            </div>

            {/* Album cover */}
            <div className="w-full max-w-[320px] sm:max-w-[360px] mx-auto md:max-w-none md:mx-0 md:w-80 lg:w-96 aspect-square md:aspect-auto md:h-full shrink-0 bg-white/2 relative overflow-hidden flex-none md:border-l md:border-white/5">
              {currentSong ? (
                <img
                  src={albumCoverUrl(currentSong, 300)}
                  alt="album cover"
                  className="w-full h-full object-cover transition-transform duration-[2000ms] ease-out z-10 relative"
                  style={{ transform: isPlaying ? 'scale(1.08)' : 'scale(1)' }}
                  onError={(e) => { (e.target as HTMLImageElement).src = FALLBACK_COVER; }}
                />
              ) : (
                <div className="w-full h-full flex flex-col items-center justify-center">
                  <Music className="w-16 h-16 text-md-on-surface-variant opacity-20" />
                </div>
              )}
              {isPlaying && <div className="absolute inset-0 bg-black/10 transition-colors z-20" />}
            </div>
          </div>

          {/* Lyrics */}
          <div className="w-full max-w-2xl px-2 sm:px-6 text-center h-40 sm:h-56 flex flex-col justify-center">
            {currentSong ? (
              <Lyrics songmid={currentSong.songmid} currentTime={currentTime} />
            ) : (
              <p className="text-md-on-surface-variant text-[15px] font-semibold opacity-60">暂无播放中的歌词</p>
            )}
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
          className="w-full bg-white/6 hover:bg-white/10 border border-white/10 backdrop-blur-2xl rounded-2xl px-4 py-3 flex items-center justify-between shadow-[0_12px_40px_-12px_rgba(0,0,0,0.6)] cursor-pointer active:scale-[0.99] transition-all"
        >
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <img
              src={albumCoverUrl(currentSong, 80)}
              alt="mini album cover"
              className="w-10 h-10 rounded-full object-cover bg-white/5 transition-transform"
              style={{ animation: isPlaying ? 'spin 12s linear infinite' : 'none' }}
              onError={(e) => { (e.target as HTMLImageElement).src = FALLBACK_COVER; }}
            />
            <div className="min-w-0 flex-1">
              <h4 className="text-sm font-semibold tracking-tight text-md-on-surface truncate">{currentSong?.songname}</h4>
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
