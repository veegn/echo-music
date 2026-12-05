import React from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { X, Play, RefreshCw, Trash2, Disc3 } from "lucide-react";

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
  onPlay: () => void;
  onRecache: () => void;
  onDelete: () => void;
}

const OfflinePlayerModal: React.FC<OfflinePlayerModalProps> = ({
  track,
  busy,
  onClose,
  onPlay,
  onRecache,
  onDelete,
}) => {
  if (!track || typeof document === "undefined") return null;

  return createPortal(
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.15 }}
        className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md sm:p-6 md:p-8"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <motion.div
          initial={{ opacity: 0, y: 16, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, scale: 0.98 }}
          transition={{ duration: 0.2 }}
          className="relative w-full max-w-4xl max-h-[calc(100dvh_-_1.5rem)] sm:max-h-[calc(100dvh_-_3rem)] overflow-y-auto custom-scrollbar rounded-2xl bg-md-surface-container-low shadow-2xl border border-white/[0.08] text-md-on-surface"
        >
          <button
            onClick={onClose}
            className="absolute right-3.5 top-3.5 sm:right-5 sm:top-5 z-20 flex h-9 w-9 items-center justify-center rounded-full bg-white/[0.05] text-md-on-surface-variant hover:bg-white/[0.1] hover:text-md-on-surface border border-white/[0.08] transition-colors cursor-pointer"
            title="关闭播放器"
          >
            <X className="h-4 w-4" />
          </button>

          <div className="relative z-10 p-3.5 sm:p-6 md:p-7">
            <div className="flex flex-col-reverse md:flex-row overflow-hidden rounded-xl border border-white/[0.06] bg-white/[0.02]">
              <div className="flex flex-1 min-w-0 flex-col justify-between p-4 sm:p-6 md:p-8">
                <div>
                  <h2 className="text-xl font-semibold leading-tight tracking-tight text-md-on-surface sm:text-2xl md:text-3xl md:pr-8">
                    {track.songname}
                  </h2>
                  <p className="mt-1.5 sm:mt-2 text-sm sm:text-base font-medium text-md-on-surface-variant">{track.singer}</p>
                  <p className="mt-1 text-xs sm:text-sm text-md-on-surface-variant/70">{track.albumname}</p>
                </div>

                <div className="mt-5 sm:mt-7">
                  <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        onClick={onPlay}
                        className="flex items-center gap-2 h-10 px-5 cursor-pointer rounded-full bg-md-primary text-md-on-primary text-sm font-medium hover:bg-white transition-colors"
                        title="在播放器中播放"
                      >
                        <Play className="h-4 w-4 fill-current" />
                        立即播放
                      </button>
                      <div className="text-xs font-medium text-md-on-surface-variant bg-white/[0.04] border border-white/[0.06] px-3 py-1.5 rounded-full">
                        {formatSize(track.audioSize)}
                      </div>
                      <div className="text-xs font-medium text-md-on-surface-variant bg-white/[0.04] border border-white/[0.06] px-3 py-1.5 rounded-full">
                        {track.audioQuality || "未知音质"}
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        onClick={onRecache}
                        disabled={busy !== null}
                        className="flex items-center gap-1.5 rounded-full border border-white/[0.08] bg-white/[0.03] px-4 py-2 text-xs font-medium text-md-on-surface hover:bg-white/[0.08] disabled:opacity-50 transition-colors cursor-pointer"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
                        重新缓存
                      </button>
                      <button
                        onClick={onDelete}
                        disabled={busy !== null}
                        className="flex items-center gap-1.5 rounded-full border border-md-error/25 bg-md-error/10 px-4 py-2 text-xs font-medium text-md-error hover:bg-md-error/20 disabled:opacity-50 transition-colors cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        删除缓存
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Album art cover frame */}
              <div className="relative flex items-center justify-center p-4 sm:p-6 md:p-8 md:w-64 lg:w-72 shrink-0 border-b md:border-b-0 md:border-l border-white/[0.06]">
                <div className="relative aspect-square w-full max-w-[150px] sm:max-w-[190px] md:max-w-[220px] overflow-hidden rounded-xl ring-1 ring-white/[0.08]">
                  <img
                    src={track.coverUrl}
                    alt={track.songname}
                    className="h-full w-full object-cover"
                  />
                </div>
              </div>
            </div>

            <div className="mt-4 sm:mt-5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-4 sm:p-6">
              <div className="mb-3 flex items-center gap-2 text-sm font-medium text-md-on-surface">
                <Disc3 className="h-4 w-4 text-md-on-surface-variant" />
                离线简介
              </div>
              <p className="text-xs sm:text-sm leading-relaxed text-md-on-surface-variant">
                {track.intro || "暂无离线简介。"}
              </p>
              <div className="mt-5 grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-xl border border-white/[0.05] bg-white/[0.015] p-3.5">
                  <div className="text-[11px] font-medium text-md-on-surface-variant">缓存时间</div>
                  <div className="mt-1.5 font-medium text-md-on-surface">{formatTime(track.cachedAt)}</div>
                </div>
                <div className="rounded-xl border border-white/[0.05] bg-white/[0.015] p-3.5">
                  <div className="text-[11px] font-medium text-md-on-surface-variant">最近播放</div>
                  <div className="mt-1.5 font-medium text-md-on-surface">{formatTime(track.lastPlayedAt)}</div>
                </div>
                <div className="rounded-xl border border-white/[0.05] bg-white/[0.015] p-3.5">
                  <div className="text-[11px] font-medium text-md-on-surface-variant">音频质量</div>
                  <div className="mt-1.5 font-medium text-md-on-surface">{track.audioQuality || "未知音质"}</div>
                </div>
                <div className="rounded-xl border border-white/[0.05] bg-white/[0.015] p-3.5">
                  <div className="text-[11px] font-medium text-md-on-surface-variant">歌曲 MID</div>
                  <div className="mt-1.5 break-all font-medium text-md-on-surface">{track.songmid}</div>
                </div>
              </div>
            </div>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>,
    document.body
  );
};

export default OfflinePlayerModal;
