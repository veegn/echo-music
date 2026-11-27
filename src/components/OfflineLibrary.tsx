import React, { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowLeft,
  Library,
  RefreshCw,
  Search,
} from "lucide-react";
import { formatSize, formatTime } from "../utils/music";
import OfflinePlayerModal from "./offline/OfflinePlayerModal";
import OfflineTrackItem from "./offline/OfflineTrackItem";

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

type OfflineLibraryStats = {
  totalTracks: number;
  totalAudioSize: number;
  totalCoverSize: number;
  totalSize: number;
  latestCachedAt: string;
  cacheWritesPaused: boolean;
  cacheWriteError: string;
  cacheWriteUpdatedAt: string;
  cacheLimit?: number;
  storageBackend?: "s3" | "local";
  storageBucket?: string;
};

type OfflineTrackListResponse = {
  list: OfflineTrack[];
  total: number;
  page: number;
  pageSize: number;
};

type CacheJobInfo = {
  id: string;
  songmid: string;
  type: "cache" | "recache" | "delete" | "deleteMany";
  status: "pending" | "running" | "succeeded" | "failed";
  error?: string;
  updatedAt: string;
};

const PAGE_SIZE = 20;

const getSongmidFromPathname = (pathname: string) => {
  const match = pathname.match(/^\/offline-library\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
};

function updateSeoMeta(selectedTrack: OfflineTrack | null) {
  const title = selectedTrack
    ? `${selectedTrack.songname} - ${selectedTrack.singer} | Echo Music 离线曲库`
    : "Echo Music 离线曲库 - 免登录搜索和播放缓存音乐";
  const description = selectedTrack
    ? `${selectedTrack.songname}，歌手 ${selectedTrack.singer}，专辑 ${selectedTrack.albumname}。${selectedTrack.intro || "离线曲库详情与播放器页面。"}`
    : "Echo Music 离线曲库，支持免登录搜索、浏览和播放已缓存到本地的歌曲、封面与简介。";
  const canonical = selectedTrack
    ? `${window.location.origin}/offline-library/${encodeURIComponent(selectedTrack.songmid)}`
    : `${window.location.origin}/offline-library`;
  const image = selectedTrack?.coverUrl
    ? `${window.location.origin}${selectedTrack.coverUrl}`
    : `${window.location.origin}/favicon.ico`;

  document.title = title;

  const setMeta = (selector: string, attr: "content" | "href", value: string) => {
    const element = document.querySelector(selector);
    if (element) element.setAttribute(attr, value);
  };

  setMeta('meta[name="description"]', "content", description);
  setMeta('meta[property="og:title"]', "content", title);
  setMeta('meta[property="og:description"]', "content", description);
  setMeta('meta[property="og:url"]', "content", canonical);
  setMeta('meta[property="og:image"]', "content", image);
  setMeta('meta[name="twitter:title"]', "content", title);
  setMeta('meta[name="twitter:description"]', "content", description);
  setMeta('meta[name="twitter:image"]', "content", image);
  setMeta('link[rel="canonical"]', "href", canonical);
}

export default function OfflineLibrary({ onClose }: { isOpen: boolean; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [tracks, setTracks] = useState<OfflineTrack[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [selectedTrack, setSelectedTrack] = useState<OfflineTrack | null>(null);
  const [stats, setStats] = useState<OfflineLibraryStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<"refresh" | "delete" | null>(null);
  const [selectedSongmid, setSelectedSongmid] = useState<string | null>(() => getSongmidFromPathname(window.location.pathname));
  const [selectedSongmids, setSelectedSongmids] = useState<string[]>([]);

  const endpoint = useMemo(() => (
    query.trim()
      ? `/api/offline-library/search?q=${encodeURIComponent(query.trim())}&page=${page}&pageSize=${PAGE_SIZE}`
      : `/api/offline-library/tracks?page=${page}&pageSize=${PAGE_SIZE}`
  ), [page, query]);

  const loadStats = async () => {
    try {
      const res = await fetch("/api/offline-library/stats");
      const data = await res.json();
      setStats(data);
    } catch (err) {
      console.error("Failed to load stats:", err);
    }
  };

  const loadTrackDetail = async (songmid: string): Promise<OfflineTrack | null> => {
    try {
      const res = await fetch(`/api/offline-library/tracks/${encodeURIComponent(songmid)}`);
      if (!res.ok) return null;
      return res.json();
    } catch {
      return null;
    }
  };

  const waitForCacheJob = async (jobId: string): Promise<CacheJobInfo> => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const res = await fetch(`/api/offline-library/jobs/${encodeURIComponent(jobId)}`);
      const data: CacheJobInfo & { error?: string } = await res.json();
      if (!res.ok) throw new Error(data?.error || "缓存任务查询失败");
      if (data.status === "succeeded" || data.status === "failed") {
        return data;
      }
      await new Promise((resolve) => { window.setTimeout(resolve, 1000); });
    }
    throw new Error("缓存任务执行超时");
  };

  const loadTracks = async () => {
    setLoading(true);
    try {
      const res = await fetch(endpoint);
      const data: OfflineTrackListResponse = await res.json();
      const nextList = Array.isArray(data?.list) ? data.list : [];
      setTracks(nextList);
      setTotal(Number(data?.total || 0));

      if (selectedSongmid) {
        const nextTrack = nextList.find((item) => item.songmid === selectedSongmid)
          || await loadTrackDetail(selectedSongmid);
        setSelectedTrack(nextTrack);
      } else {
        setSelectedTrack(null);
      }
    } catch (err) {
      console.error("Failed to load tracks:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadTracks();
  }, [endpoint, selectedSongmid]);

  useEffect(() => {
    setSelectedSongmids((current) => current.filter((songmid) => tracks.some((track) => track.songmid === songmid)));
  }, [tracks]);

  useEffect(() => {
    setPage(1);
  }, [query]);

  useEffect(() => {
    void loadStats();
  }, []);

  useEffect(() => {
    const handlePopState = () => setSelectedSongmid(getSongmidFromPathname(window.location.pathname));
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  useEffect(() => {
    updateSeoMeta(selectedTrack);
  }, [selectedTrack]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const selectTrack = (track: OfflineTrack) => {
    setSelectedTrack(track);
    setSelectedSongmid(track.songmid);
    window.history.pushState({}, "", `/offline-library/${encodeURIComponent(track.songmid)}`);
  };

  const closeTrackModal = () => {
    setSelectedTrack(null);
    setSelectedSongmid(null);
    window.history.pushState({}, "", "/offline-library");
  };

  const toggleTrackSelection = (songmid: string) => {
    setSelectedSongmids((current) => (
      current.includes(songmid)
        ? current.filter((item) => item !== songmid)
        : [...current, songmid]
    ));
  };

  const handleRecache = async () => {
    if (!selectedTrack) return;
    setBusy("refresh");

    try {
      const res = await fetch(`/api/offline-library/tracks/${encodeURIComponent(selectedTrack.songmid)}/recache`, {
        method: "POST",
      });
      const data: { error?: string; job?: CacheJobInfo } = await res.json();
      if (!res.ok || !data?.job?.id) {
        throw new Error(data?.error || "重新缓存失败");
      }

      const job = await waitForCacheJob(data.job.id);
      if (job.status === "failed") {
        throw new Error(job.error || "重新缓存失败");
      }

      await loadTracks();
      await loadStats();

      const refreshed = await loadTrackDetail(selectedTrack.songmid);
      if (refreshed) {
        setSelectedTrack(refreshed);
      }
    } catch (error) {
      window.alert((error as Error).message || "重新缓存失败");
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async () => {
    if (!selectedTrack) return;
    if (!window.confirm(`确认删除离线缓存《${selectedTrack.songname}》吗？`)) return;

    setBusy("delete");
    try {
      const res = await fetch(`/api/offline-library/tracks/${encodeURIComponent(selectedTrack.songmid)}`, {
        method: "DELETE",
      });
      const data: { error?: string; job?: CacheJobInfo } = await res.json();
      if (!res.ok || !data?.job?.id) throw new Error(data?.error || "删除缓存失败");

      const job = await waitForCacheJob(data.job.id);
      if (job.status === "failed") {
        throw new Error(job.error || "删除缓存失败");
      }

      setSelectedSongmids((current) => current.filter((songmid) => songmid !== selectedTrack.songmid));
      closeTrackModal();
      await loadTracks();
      await loadStats();
    } catch (error) {
      window.alert((error as Error).message || "删除缓存失败");
    } finally {
      setBusy(null);
    }
  };

  const handleBulkDelete = async () => {
    if (selectedSongmids.length === 0) return;
    if (!window.confirm(`确认删除选中的 ${selectedSongmids.length} 首离线缓存音乐吗？`)) return;

    setBusy("delete");
    try {
      const res = await fetch("/api/offline-library/tracks/bulk-delete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ songmids: selectedSongmids }),
      });
      const data: { error?: string; job?: CacheJobInfo } = await res.json();
      if (!res.ok || !data?.job?.id) throw new Error(data?.error || "批量删除缓存失败");

      const job = await waitForCacheJob(data.job.id);
      if (job.status === "failed") {
        throw new Error(job.error || "批量删除缓存失败");
      }

      if (selectedTrack && selectedSongmids.includes(selectedTrack.songmid)) {
        closeTrackModal();
      }
      setSelectedSongmids([]);
      await loadTracks();
      await loadStats();
    } catch (error) {
      window.alert((error as Error).message || "批量删除缓存失败");
    } finally {
      setBusy(null);
    }
  };

  const handleRefreshLibrary = async () => {
    setBusy("refresh");
    try {
      const res = await fetch("/api/offline-library/refresh", {
        method: "POST",
      });
      const data: { error?: string; job?: CacheJobInfo } = await res.json();
      if (!res.ok || !data?.job?.id) {
        throw new Error(data?.error || "启动曲库刷新任务失败");
      }

      const job = await waitForCacheJob(data.job.id);
      if (job.status === "failed") {
        throw new Error(job.error || "曲库刷新任务失败");
      }

      await loadTracks();
      await loadStats();
    } catch (error) {
      window.alert((error as Error).message || "刷新曲库失败");
    } finally {
      setBusy(null);
    }
  };

  const handleSetCacheLimit = async (limitBytes: number) => {
    try {
      const res = await fetch("/api/offline-library/settings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxCacheSize: limitBytes }),
      });
      if (!res.ok) throw new Error("设置缓存上限失败");
      await loadStats();
    } catch (error) {
      window.alert((error as Error).message || "设置缓存上限失败");
    }
  };

  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-[#0A080F]/95 text-md-on-surface overflow-hidden">
      {/* Dynamic Glowing Ambient Mesh Background */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden opacity-30">
        <div className="absolute -left-1/4 -top-1/4 h-[80%] w-[80%] rounded-full bg-[radial-gradient(circle,rgba(16,185,129,0.15),transparent_60%)] blur-[80px] animate-pulse" />
        <div className="absolute -right-1/4 -bottom-1/4 h-[80%] w-[80%] rounded-full bg-[radial-gradient(circle,rgba(96,165,250,0.15),transparent_60%)] blur-[80px] animate-pulse" />
      </div>

      <div className="relative flex-1 overflow-y-auto custom-scrollbar z-10">
        <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-10">
          <div className="glass-panel mb-8 flex flex-col gap-6 rounded-[32px] p-6 shadow-xl relative overflow-hidden">
            <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-center">
              <div className="flex items-center gap-4">
                <motion.button
                  onClick={onClose}
                  whileHover={{ scale: 1.05 }}
                  whileTap={{ scale: 0.95 }}
                  className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/10 bg-white/5 text-md-on-surface transition-colors hover:bg-white/10 hover:text-md-primary shadow-lg cursor-pointer"
                  title="返回大厅"
                >
                  <ArrowLeft className="h-5 w-5" />
                </motion.button>
                <div>
                  <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.24em] text-md-primary">
                    <Library className="h-4 w-4" />
                    Offline Library
                  </div>
                  <h1 className="mt-1 text-2xl font-black tracking-tight sm:text-3xl bg-clip-text text-transparent bg-gradient-to-r from-white via-white to-white/70">
                    离线曲库
                  </h1>
                  <p className="mt-1 text-sm text-md-on-surface-variant/80">
                    查看缓存统计，管理离线缓存，并直接播放离线音乐。
                  </p>
                </div>
              </div>

              <div className="relative w-full max-w-md">
                <Search className="absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-md-on-surface-variant opacity-60" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索歌曲、歌手、专辑、简介"
                  className="w-full rounded-2xl border border-white/10 bg-white/5 py-3 pl-11 pr-4 text-sm text-md-on-surface outline-none focus:border-md-primary/60 focus:bg-white/10 transition-all placeholder:text-md-on-surface-variant/40 shadow-inner"
                />
              </div>
            </div>

            <div className="grid gap-6 lg:grid-cols-[1.3fr_1fr]">
              <div className="glass-panel rounded-[24px] p-6 shadow-inner relative overflow-hidden">
                <div className="mb-4 flex items-center justify-between gap-2">
                  <div className="text-[11px] font-bold uppercase tracking-[0.2em] text-md-primary">
                    曲库概览
                  </div>
                  {stats?.storageBackend && (
                    <div className="rounded-full border border-md-primary/20 bg-md-primary/10 px-3 py-1 text-[11px] font-semibold text-md-primary">
                      {stats.storageBackend === "s3"
                        ? `对象存储 · ${stats.storageBucket || "S3"}`
                        : "本地存储"}
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
                  <div className="glass-panel rounded-2xl p-4 transition-all duration-300 hover:scale-[1.03] hover:shadow-lg hover:shadow-md-primary/5 hover:border-white/15">
                    <div className="text-[11px] font-medium tracking-wider text-md-on-surface-variant opacity-75 uppercase">离线歌曲</div>
                    <div className="mt-2 text-2xl font-extrabold text-md-on-surface">{stats?.totalTracks ?? 0}</div>
                  </div>
                  <div className="glass-panel rounded-2xl p-4 transition-all duration-300 hover:scale-[1.03] hover:shadow-lg hover:shadow-md-primary/5 hover:border-white/15">
                    <div className="text-[11px] font-medium tracking-wider text-md-on-surface-variant opacity-75 uppercase">音频体积</div>
                    <div className="mt-2 text-2xl font-extrabold text-md-on-surface">{formatSize(stats?.totalAudioSize ?? 0)}</div>
                  </div>
                  <div className="glass-panel rounded-2xl p-4 transition-all duration-300 hover:scale-[1.03] hover:shadow-lg hover:shadow-md-primary/5 hover:border-white/15">
                    <div className="text-[11px] font-medium tracking-wider text-md-on-surface-variant opacity-75 uppercase">封面体积</div>
                    <div className="mt-2 text-2xl font-extrabold text-md-on-surface">{formatSize(stats?.totalCoverSize ?? 0)}</div>
                  </div>
                  <div className="glass-panel rounded-2xl p-4 transition-all duration-300 hover:scale-[1.03] hover:shadow-lg hover:shadow-md-primary/5 hover:border-white/15">
                    <div className="text-[11px] font-medium tracking-wider text-md-on-surface-variant opacity-75 uppercase">总缓存</div>
                    <div className="mt-2 text-2xl font-extrabold text-md-on-surface">{formatSize(stats?.totalSize ?? 0)}</div>
                  </div>
                </div>
              </div>

              <div className="glass-panel rounded-[24px] p-6 flex flex-col justify-between shadow-inner relative overflow-hidden">
                <div>
                  <div className="mb-4 text-[11px] font-bold uppercase tracking-[0.2em] text-md-primary">
                    曲库操作
                  </div>
                  <div className="space-y-4">
                    <motion.button
                      onClick={() => void handleRefreshLibrary()}
                      disabled={busy !== null}
                      whileHover={busy === null ? { scale: 1.01 } : {}}
                      whileTap={busy === null ? { scale: 0.99 } : {}}
                      className="w-full rounded-2xl bg-md-primary/10 border border-md-primary/20 hover:bg-md-primary/20 text-md-primary px-4 py-3.5 text-left transition-colors flex items-start gap-3.5 cursor-pointer shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <RefreshCw className={`h-5 w-5 shrink-0 mt-0.5 text-md-primary ${busy === "refresh" ? "animate-spin" : ""}`} />
                      <div>
                        <div className="font-bold text-[14px]">
                          {busy === "refresh" ? "正在刷新并校验缓存..." : "刷新曲库索引"}
                        </div>
                        <div className="text-[12px] text-md-on-surface-variant/80 mt-0.5 font-medium">
                          {busy === "refresh" ? "检查歌词和封面文件，恢复缺失的缓存..." : "重新读取离线缓存目录并校验歌词封面"}
                        </div>
                      </div>
                    </motion.button>

                    <div className="rounded-2xl border border-white/5 bg-white/3 px-4 py-3.5 flex items-center justify-between">
                      <div>
                        <div className="text-[13px] font-bold text-md-on-surface">最近缓存时间</div>
                        <div className="text-[12px] text-md-on-surface-variant font-medium mt-0.5">{formatTime(stats?.latestCachedAt || "")}</div>
                      </div>
                      {stats?.cacheWritesPaused && (
                        <div className="text-right">
                          <div className="text-[13px] font-bold text-md-error">写入已暂停</div>
                          <div className="text-[12px] text-md-error/85 font-medium mt-0.5">空间不足</div>
                        </div>
                      )}
                    </div>

                    <div className="rounded-2xl border border-white/5 bg-white/3 px-4 py-3.5 flex items-center justify-between">
                      <div>
                        <div className="text-[13px] font-bold text-md-on-surface">缓存上限</div>
                        <div className="text-[12px] text-md-on-surface-variant/80 font-medium mt-0.5">达到上限后不再写入新缓存</div>
                      </div>
                      <div>
                        <select
                          value={stats?.cacheLimit ?? 0}
                          onChange={(e) => void handleSetCacheLimit(Number(e.target.value))}
                          disabled={busy !== null}
                          className="bg-[#15111E] border border-white/10 text-md-on-surface rounded-xl px-3 py-1.5 text-xs outline-none focus:border-md-primary/60 cursor-pointer transition-colors hover:bg-[#1E1929] disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          <option value={0}>无限制</option>
                          <option value={500 * 1024 * 1024}>500 MB</option>
                          <option value={1024 * 1024 * 1024}>1 GB</option>
                          <option value={2 * 1024 * 1024 * 1024}>2 GB</option>
                          <option value={5 * 1024 * 1024 * 1024}>5 GB</option>
                          <option value={10 * 1024 * 1024 * 1024}>10 GB</option>
                          <option value={20 * 1024 * 1024 * 1024}>20 GB</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <section className="glass-panel min-h-[640px] rounded-[32px] p-6 shadow-xl border border-white/5">
            <div className="mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/5 pb-5">
              <div>
                <h2 className="text-lg font-bold tracking-tight text-md-on-surface">离线曲库列表</h2>
                <p className="mt-1 text-[13px] text-md-on-surface-variant/70 font-medium">
                  {loading
                    ? "正在读取离线缓存..."
                    : `共 ${total} 首离线歌曲，当前第 ${page}/${totalPages} 页`}
                </p>
              </div>
              <div className="flex items-center gap-4">
                <div className="text-[13px] font-semibold text-md-on-surface-variant bg-white/5 border border-white/5 px-3 py-1.5 rounded-full shadow-inner">
                  已选 {selectedSongmids.length} 首
                </div>
                <motion.button
                  onClick={() => void handleBulkDelete()}
                  disabled={busy !== null || selectedSongmids.length === 0}
                  whileHover={selectedSongmids.length > 0 ? { scale: 1.02 } : {}}
                  whileTap={selectedSongmids.length > 0 ? { scale: 0.98 } : {}}
                  className="rounded-full bg-md-error/15 border border-md-error/20 hover:bg-md-error/25 text-md-error px-5 py-2 text-[13px] font-bold disabled:cursor-not-allowed disabled:opacity-40 transition-colors shadow-lg cursor-pointer"
                >
                  批量删除
                </motion.button>
              </div>
            </div>

            <div className="grid gap-3">
              {tracks.map((track) => (
                <OfflineTrackItem 
                  key={track.songmid} 
                  track={track} 
                  isSelected={selectedSongmids.includes(track.songmid)}
                  onToggleSelection={() => toggleTrackSelection(track.songmid)}
                  onSelect={() => selectTrack(track)}
                />
              ))}

              {!loading && tracks.length === 0 && (
                <div className="py-24 text-center">
                  <div className="w-16 h-16 bg-white/5 rounded-2xl flex items-center justify-center mx-auto mb-4 border border-white/5 shadow-inner">
                    <Library className="w-8 h-8 text-md-on-surface-variant opacity-60" />
                  </div>
                  <p className="text-[15px] font-semibold text-md-on-surface-variant opacity-80">当前还没有离线缓存音乐</p>
                </div>
              )}
            </div>

            {total > PAGE_SIZE && (
              <div className="mt-8 flex items-center justify-between rounded-[20px] bg-white/3 px-6 py-4 border border-white/5 shadow-inner">
                <div className="text-xs text-md-on-surface-variant/80 font-medium">每页 {PAGE_SIZE} 首，共 {totalPages} 页</div>
                <div className="flex items-center gap-3">
                  <motion.button
                    onClick={() => setPage((current) => Math.max(1, current - 1))}
                    disabled={page <= 1}
                    whileHover={page > 1 ? { scale: 1.03 } : {}}
                    whileTap={page > 1 ? { scale: 0.97 } : {}}
                    className="rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-sm text-md-on-surface hover:bg-white/10 disabled:opacity-40 transition-colors cursor-pointer"
                  >
                    上一页
                  </motion.button>
                  <motion.button
                    onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                    disabled={page >= totalPages}
                    whileHover={page < totalPages ? { scale: 1.03 } : {}}
                    whileTap={page < totalPages ? { scale: 0.97 } : {}}
                    className="rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-sm text-md-on-surface hover:bg-white/10 disabled:opacity-40 transition-colors cursor-pointer"
                  >
                    下一页
                  </motion.button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      <OfflinePlayerModal
        track={selectedTrack}
        busy={busy}
        onClose={closeTrackModal}
        onRecache={handleRecache}
        onDelete={handleDelete}
      />
    </div>
  );
}
