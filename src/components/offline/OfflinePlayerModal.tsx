import React, { useRef, useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, Pause, Play, RefreshCw, Trash2, Disc3, Loader2 } from "lucide-react";

type OfflineTrack = {
  songmid: string;
  songname: string;
  singer: string;
  albumname: string;
  intro: string;
  cachedAt: string;
  lastPlayedAt: string;
  audioSize: number;
  audioQuality: string;
  audioUrl: string;
  coverUrl: string;
};

const formatSize = (size: number) => {
  if (!size) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = size;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
};

const formatTime = (value: string) =>
  value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "-";



interface OfflinePlayerModalProps {
  track: OfflineTrack | null;
  busy: "refresh" | "delete" | null;
  onClose: () => void;
  onRecache: () => void;
  onDelete: () => void;
}

const formatDuration = (sec: number) => {
  if (isNaN(sec) || sec === Infinity) return "0:00";
  const minutes = Math.floor(sec / 60);
  const seconds = Math.floor(sec % 60);
  return `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
};

const OfflinePlayerModal: React.FC<OfflinePlayerModalProps> = ({
  track,
  busy,
  onClose,
  onRecache,
  onDelete,
}) => {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [autoPlayFailed, setAutoPlayFailed] = useState(false);
  const [audioLoading, setAudioLoading] = useState(false);

  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setAutoPlayFailed(false);
    setAudioLoading(false);
  }, [track?.songmid]);

  useEffect(() => {
    if (!track || !audioRef.current) return;

    let cancelled = false;
    const audio = audioRef.current;
    setAudioLoading(true);
    audio.src = track.audioUrl;
    audio.load();
    audio.play().then(() => {
      if (cancelled) return;
      setAudioLoading(false);
      setIsPlaying(true);
      setAutoPlayFailed(false);
    }).catch(() => {
      if (cancelled) return;
      setAudioLoading(false);
      setIsPlaying(false);
      setAutoPlayFailed(true);
    });
    return () => { cancelled = true; };
  }, [track?.songmid, track?.audioUrl]);

  const handleSeekChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const seekTo = parseFloat(e.target.value);
    if (audioRef.current) {
      audioRef.current.currentTime = seekTo;
      setCurrentTime(seekTo);
    }
  };

  if (!track) return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-md sm:p-8"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <motion.div
          initial={{ opacity: 0, y: 24, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 12, scale: 0.96 }}
          transition={{ type: "spring", damping: 25, stiffness: 200 }}
          className="relative w-full max-w-5xl overflow-hidden rounded-[40px] bg-[#0A080F]/90 shadow-2xl border border-white/5 text-md-on-surface"
        >
          {/* Dynamic Spinning Glow Background Mesh */}
          <div className="pointer-events-none absolute -inset-40 -z-10 overflow-hidden opacity-30">
            <div className="absolute top-1/4 left-1/4 h-[70%] w-[70%] rounded-full bg-[radial-gradient(circle,rgba(16,185,129,0.2),transparent_60%)] blur-[80px] animate-pulse" />
            <div className="absolute bottom-1/4 right-1/4 h-[70%] w-[70%] rounded-full bg-[radial-gradient(circle,rgba(96,165,250,0.15),transparent_60%)] blur-[80px] animate-pulse" />
            <motion.img
              key={track.songmid}
              initial={{ opacity: 0, scale: 1.15 }}
              animate={{ opacity: 0.2, scale: isPlaying ? 1.3 : 1.15 }}
              exit={{ opacity: 0, scale: 1.1 }}
              transition={{ duration: 0.6 }}
              src={track.coverUrl}
              alt=""
              className="absolute inset-0 h-full w-full object-cover blur-[120px] saturate-150"
            />
          </div>

          <motion.button
            onClick={onClose}
            whileHover={{ scale: 1.08 }}
            whileTap={{ scale: 0.92 }}
            className="absolute right-6 top-6 z-20 flex h-10 w-10 items-center justify-center rounded-full bg-white/5 text-md-on-surface hover:bg-white/10 hover:text-md-primary border border-white/10 transition-colors backdrop-blur-md shadow-lg cursor-pointer"
            title="关闭播放器"
          >
            <X className="h-5 w-5" />
          </motion.button>

          <div className="relative z-10 p-5 sm:p-8">
            <div className="flex flex-col overflow-hidden rounded-[32px] glass-panel shadow-xl backdrop-blur-xl lg:min-h-[420px] lg:flex-row">
              <div className="flex flex-1 flex-col justify-between p-6 sm:p-10">
                <div>
                  <div className="mb-4 text-[11px] font-bold uppercase tracking-[0.24em] text-md-primary">
                    Offline Library Player
                  </div>
                  <h2 className="text-[32px] font-black leading-tight tracking-tight text-md-on-surface sm:text-[40px] bg-clip-text text-transparent bg-gradient-to-r from-white via-white to-white/75">
                    {track.songname}
                  </h2>
                  <p className="mt-3 text-[18px] font-semibold text-md-primary">{track.singer}</p>
                  <p className="mt-1 text-[14px] text-md-on-surface-variant font-medium opacity-85">{track.albumname}</p>
                </div>

                <div className="mt-8">
                  {/* Seekbar duration progress slider */}
                  <div className="space-y-2 mt-4 mb-6">
                    <div className="relative group flex items-center">
                      <input
                        type="range"
                        min="0"
                        max={duration || 100}
                        value={currentTime}
                        onChange={handleSeekChange}
                        className="w-full h-1.5 rounded-full bg-white/10 outline-none appearance-none cursor-pointer accent-md-primary hover:h-2 transition-all shadow-inner"
                        style={{
                          background: `linear-gradient(to right, var(--color-md-primary) 0%, var(--color-md-primary) ${
                            duration ? (currentTime / duration) * 100 : 0
                          }%, rgba(255, 255, 255, 0.1) ${
                            duration ? (currentTime / duration) * 100 : 0
                          }%, rgba(255, 255, 255, 0.1) 100%)`,
                        }}
                      />
                    </div>
                    <div className="flex justify-between text-xs font-bold text-md-on-surface-variant/60">
                      <span>{formatDuration(currentTime)}</span>
                      <span>{formatDuration(duration)}</span>
                    </div>
                  </div>

                  {/* Audio loading indicator */}
                  {audioLoading && (
                    <div className="mb-6 flex items-center justify-center gap-3 text-[13px] font-medium text-md-tertiary px-4 py-2 bg-md-tertiary-container/30 rounded-full w-fit">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      正在加载音频...
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-6">
                    <div className="flex items-center gap-6">
                      <motion.button
                        onClick={() => {
                          if (!audioRef.current) return;
                          if (audioRef.current.paused) {
                            audioRef.current.play().then(() => {
                              setIsPlaying(true);
                              setAutoPlayFailed(false);
                            }).catch(() => setAutoPlayFailed(true));
                          } else {
                            audioRef.current.pause();
                            setIsPlaying(false);
                          }
                        }}
                        whileHover={{ scale: 1.08 }}
                        whileTap={{ scale: 0.92 }}
                        className="flex h-16 w-16 cursor-pointer items-center justify-center rounded-full bg-md-primary text-md-on-primary shadow-lg shadow-md-primary/10 hover:bg-md-primary/95 transition-colors"
                        title={isPlaying ? "暂停" : "播放"}
                      >
                        {isPlaying ? (
                          <Pause className="h-7 w-7 fill-current" />
                        ) : (
                          <Play className="h-7 w-7 fill-current ml-1" />
                        )}
                      </motion.button>
                      <div className="text-[13px] font-semibold text-md-on-surface-variant bg-white/5 border border-white/5 px-3 py-1.5 rounded-full shadow-inner">
                        缓存体积 {formatSize(track.audioSize)}
                      </div>
                      <div className="text-[13px] font-semibold text-md-primary bg-md-primary/10 border border-md-primary/15 px-3 py-1.5 rounded-full shadow-inner">
                        {track.audioQuality || "未知音质"}
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <motion.button
                        onClick={onRecache}
                        disabled={busy !== null}
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.98 }}
                        className="flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-5 py-2.5 text-[14px] font-bold text-md-on-surface hover:bg-white/10 disabled:opacity-50 transition-colors shadow-md cursor-pointer"
                      >
                        <RefreshCw className={`h-4 w-4 ${busy === "refresh" ? "animate-spin" : ""}`} />
                        重新缓存
                      </motion.button>
                      <motion.button
                        onClick={onDelete}
                        disabled={busy !== null}
                        whileHover={{ scale: 1.02 }}
                        whileTap={{ scale: 0.98 }}
                        className="flex items-center gap-2 rounded-full border border-md-error/20 bg-md-error/10 px-5 py-2.5 text-[14px] font-bold text-md-error hover:bg-md-error/20 disabled:opacity-50 transition-colors shadow-md cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                        删除缓存
                      </motion.button>
                    </div>
                  </div>

                  <audio
                    ref={audioRef}
                    preload="metadata"
                    onTimeUpdate={() => {
                      if (audioRef.current) setCurrentTime(audioRef.current.currentTime);
                    }}
                    onDurationChange={() => {
                      if (audioRef.current) setDuration(audioRef.current.duration);
                    }}
                    onLoadedMetadata={() => {
                      if (audioRef.current) {
                        setCurrentTime(audioRef.current.currentTime);
                        setDuration(audioRef.current.duration);
                      }
                    }}
                    onPlay={() => setIsPlaying(true)}
                    onPause={() => setIsPlaying(false)}
                    onEnded={() => setIsPlaying(false)}
                    className="hidden"
                  />
                </div>
              </div>

              {/* Album art cover floating frame */}
              <div className="relative flex items-center justify-center p-6 lg:p-10 lg:w-80 xl:w-96 shrink-0 bg-white/2 border-l border-white/5">
                <motion.div 
                  className="relative aspect-square w-full max-w-[260px] overflow-hidden rounded-[24px] shadow-2xl border border-white/10"
                >
                  <motion.img
                    src={track.coverUrl}
                    alt={track.songname}
                    className="h-full w-full object-cover"
                    animate={{ scale: isPlaying ? 1.06 : 1 }}
                    transition={{ duration: 0.8, ease: "easeOut" }}
                  />
                </motion.div>
                <div className="absolute inset-0 bg-md-surface-dim/10 mix-blend-overlay pointer-events-none" />
              </div>
            </div>

            <div className="mt-8 rounded-[28px] glass-panel p-6 sm:p-8 shadow-inner">
              <div className="mb-4 flex items-center gap-2 text-[15px] font-bold text-md-primary">
                <Disc3 className="h-5 w-5" />
                离线简介
              </div>
              <p className="text-[14px] leading-relaxed text-md-on-surface-variant font-medium">
                {track.intro || "暂无离线简介。"}
              </p>
              <div className="mt-6 grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <div className="glass-panel rounded-[20px] p-5 shadow-sm hover:scale-[1.02] hover:bg-white/5 hover:border-white/15 transition-all duration-300">
                  <div className="text-[11px] font-bold uppercase tracking-widest text-md-on-surface-variant opacity-80">缓存时间</div>
                  <div className="mt-2 font-semibold text-md-on-surface">{formatTime(track.cachedAt)}</div>
                </div>
                <div className="glass-panel rounded-[20px] p-5 shadow-sm hover:scale-[1.02] hover:bg-white/5 hover:border-white/15 transition-all duration-300">
                  <div className="text-[11px] font-bold uppercase tracking-widest text-md-on-surface-variant opacity-80">最近播放</div>
                  <div className="mt-2 font-semibold text-md-on-surface">{formatTime(track.lastPlayedAt)}</div>
                </div>
                <div className="glass-panel rounded-[20px] p-5 shadow-sm hover:scale-[1.02] hover:bg-white/5 hover:border-white/15 transition-all duration-300">
                  <div className="text-[11px] font-bold uppercase tracking-widest text-md-on-surface-variant opacity-80">音频质量</div>
                  <div className="mt-2 font-semibold text-md-on-surface">{track.audioQuality || "未知音质"}</div>
                </div>
                <div className="glass-panel rounded-[20px] p-5 shadow-sm hover:scale-[1.02] hover:bg-white/5 hover:border-white/15 transition-all duration-300">
                  <div className="text-[11px] font-bold uppercase tracking-widest text-md-on-surface-variant opacity-80">歌曲 MID</div>
                  <div className="mt-2 break-all font-semibold text-md-on-surface">{track.songmid}</div>
                </div>
              </div>
            </div>

            {autoPlayFailed && (
              <div className="mt-6 rounded-[16px] bg-md-error-container text-md-on-error-container px-5 py-4 text-[14px] font-bold shadow-md animate-pulse">
                浏览器拦截了自动播放，请点击播放按钮继续。
              </div>
            )}
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
};

export default OfflinePlayerModal;
