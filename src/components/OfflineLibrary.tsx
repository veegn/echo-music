import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Library,
  RefreshCw,
  Search,
} from "lucide-react";
import { formatSize, formatTime } from "../utils/music";
import { useStore } from "../store";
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

const toFriendlyErrorMessage = (error: unknown, fallback: string) => {
  const raw = error instanceof Error ? error.message : String(error || "");
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const lower = trimmed.toLowerCase();
  if (
    lower.includes("@aws-sdk") ||
    lower.includes("deserialization error") ||
    lower.includes("unknownerror") ||
    lower.includes("<html")
  ) {
    return "对象存储服务暂时不可用，请检查存储服务状态或稍后重试";
  }
  return trimmed;
};

const getSongmidFromPathname = (pathname: string) => {
  const match = pathname.match(/^\/offline-library\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : null;
};

export default function OfflineLibrary({ onClose }: { isOpen: boolean; onClose: () => void }) {
  const { requestPlay, showToast } = useStore();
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
      showToast("缓存已更新", "success");
    } catch (error) {
      showToast(toFriendlyErrorMessage(error, "重新缓存失败"), "error");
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
      showToast("已删除离线缓存", "success");
    } catch (error) {
      showToast(toFriendlyErrorMessage(error, "删除缓存失败"), "error");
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
      showToast("批量删除完成", "success");
    } catch (error) {
      showToast(toFriendlyErrorMessage(error, "批量删除缓存失败"), "error");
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
      showToast("曲库索引已刷新", "success");
    } catch (error) {
      showToast(toFriendlyErrorMessage(error, "刷新曲库失败"), "error");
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
      showToast("缓存上限已更新", "success");
    } catch (error) {
      showToast(toFriendlyErrorMessage(error, "设置缓存上限失败"), "error");
    }
  };

  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-md-surface text-md-on-surface overflow-hidden">
      <div className="relative flex-1 overflow-y-auto custom-scrollbar z-10">
        <div className="mx-auto max-w-6xl px-3.5 pt-4 pb-24 sm:px-6 sm:py-8 sm:pb-24">
          <div className="mb-6 flex flex-col gap-6 rounded-2xl border border-white/[0.06] bg-white/[0.02] p-5 sm:p-6">
            <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-center">
              <div className="flex items-center gap-4">
                <button
                  onClick={onClose}
                  className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-md-on-surface transition-colors hover:bg-white/[0.08] cursor-pointer"
                  title="返回大厅"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <div>
                  <h1 className="text-xl font-semibold tracking-tight sm:text-2xl text-md-on-surface">
                    离线曲库
                  </h1>
                  <p className="mt-0.5 text-xs sm:text-sm text-md-on-surface-variant">
                    查看缓存统计，管理离线缓存，并直接播放离线音乐。
                  </p>
                </div>
              </div>

              <div className="relative w-full max-w-md">
                <Search className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-md-on-surface-variant/60" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索歌曲、歌手、专辑、简介"
                  className="w-full rounded-xl border border-white/[0.08] bg-white/[0.03] py-2.5 pl-10 pr-4 text-sm text-md-on-surface outline-none focus:border-white/25 focus:bg-white/[0.05] transition-colors placeholder:text-md-on-surface-variant/45"
                />
              </div>
            </div>

            <div className="grid gap-4 lg:grid-cols-[1.3fr_1fr]">
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.015] p-5">
                <div className="mb-4 flex items-center justify-between gap-2">
                  <div className="text-xs font-medium tracking-wide text-md-on-surface-variant">
                    曲库概览
                  </div>
                  {stats?.storageBackend && (
                    <div className="rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-0.5 text-[11px] font-medium text-md-on-surface-variant">
                      {stats.storageBackend === "s3"
                        ? `对象存储 · ${stats.storageBucket || "S3"}`
                        : "本地存储"}
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4 gap-2.5 sm:gap-3">
                  <div className="rounded-xl border border-white/[0.05] bg-white/[0.02] p-3.5">
                    <div className="text-[11px] font-medium text-md-on-surface-variant">离线歌曲</div>
                    <div className="mt-1.5 text-xl font-semibold text-md-on-surface">{stats?.totalTracks ?? 0}</div>
                  </div>
                  <div className="rounded-xl border border-white/[0.05] bg-white/[0.02] p-3.5">
                    <div className="text-[11px] font-medium text-md-on-surface-variant">音频体积</div>
                    <div className="mt-1.5 text-xl font-semibold text-md-on-surface">{formatSize(stats?.totalAudioSize ?? 0)}</div>
                  </div>
                  <div className="rounded-xl border border-white/[0.05] bg-white/[0.02] p-3.5">
                    <div className="text-[11px] font-medium text-md-on-surface-variant">封面体积</div>
                    <div className="mt-1.5 text-xl font-semibold text-md-on-surface">{formatSize(stats?.totalCoverSize ?? 0)}</div>
                  </div>
                  <div className="rounded-xl border border-white/[0.05] bg-white/[0.02] p-3.5">
                    <div className="text-[11px] font-medium text-md-on-surface-variant">总缓存</div>
                    <div className="mt-1.5 text-xl font-semibold text-md-on-surface">{formatSize(stats?.totalSize ?? 0)}</div>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-white/[0.06] bg-white/[0.015] p-3.5 sm:p-5 flex flex-col justify-between">
                <div>
                  <div className="mb-3.5 text-xs font-medium tracking-wide text-md-on-surface-variant">
                    曲库操作
                  </div>
                  <div className="space-y-2.5">
                    <button
                      onClick={() => void handleRefreshLibrary()}
                      disabled={busy !== null}
                      className="w-full rounded-xl bg-white/[0.05] border border-white/[0.08] hover:bg-white/[0.09] text-md-on-surface px-4 py-3 text-left transition-colors flex items-start gap-3 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <RefreshCw className={`h-4 w-4 shrink-0 mt-0.5 text-md-on-surface ${busy === "refresh" ? "animate-spin" : ""}`} />
                      <div>
                        <div className="font-medium text-[13px]">
                          {busy === "refresh" ? "正在刷新并校验缓存..." : "刷新曲库索引"}
                        </div>
                        <div className="text-[12px] text-md-on-surface-variant mt-0.5">
                          {busy === "refresh" ? "检查歌词和封面文件，恢复缺失的缓存..." : "重新读取离线缓存目录并校验歌词封面"}
                        </div>
                      </div>
                    </button>

                    <div className="rounded-xl border border-white/[0.05] bg-white/[0.02] px-3 sm:px-4 py-2.5 sm:py-3 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-[13px] font-medium text-md-on-surface">最近缓存时间</div>
                        <div className="text-[12px] text-md-on-surface-variant mt-0.5">{formatTime(stats?.latestCachedAt || "")}</div>
                      </div>
                      {stats?.cacheWritesPaused && (
                        <div className="text-right">
                          <div className="text-[13px] font-medium text-md-error">写入已暂停</div>
                          <div className="text-[12px] text-md-error/85 mt-0.5">空间不足</div>
                        </div>
                      )}
                    </div>

                    <div className="rounded-xl border border-white/[0.05] bg-white/[0.02] px-3 sm:px-4 py-2.5 sm:py-3 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-[13px] font-medium text-md-on-surface">缓存上限</div>
                        <div className="text-[12px] text-md-on-surface-variant mt-0.5">达到上限后不再写入新缓存</div>
                      </div>
                      <div>
                        <select
                          value={stats?.cacheLimit ?? 0}
                          onChange={(e) => void handleSetCacheLimit(Number(e.target.value))}
                          disabled={busy !== null}
                          className="bg-md-surface-container border border-white/[0.08] text-md-on-surface rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-white/25 cursor-pointer transition-colors hover:bg-md-surface-container-high disabled:opacity-50 disabled:cursor-not-allowed"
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

          <section className="min-h-[380px] sm:min-h-[540px] rounded-2xl p-3.5 sm:p-6 border border-white/[0.06] bg-white/[0.02]">
            <div className="mb-4 sm:mb-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 border-b border-white/[0.06] pb-3.5 sm:pb-4">
              <div>
                <h2 className="text-base font-semibold tracking-tight text-md-on-surface">离线曲库列表</h2>
                <p className="mt-0.5 text-xs text-md-on-surface-variant">
                  {loading
                    ? "正在读取离线缓存..."
                    : `共 ${total} 首离线歌曲，当前第 ${page}/${totalPages} 页`}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                <div className="text-xs font-medium text-md-on-surface-variant bg-white/[0.04] border border-white/[0.06] px-3 py-1.5 rounded-full">
                  已选 {selectedSongmids.length} 首
                </div>
                <button
                  onClick={() => void handleBulkDelete()}
                  disabled={busy !== null || selectedSongmids.length === 0}
                  className="rounded-full bg-md-error/15 border border-md-error/25 hover:bg-md-error/25 text-md-error px-4 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-40 transition-colors cursor-pointer"
                >
                  批量删除
                </button>
              </div>
            </div>

            <div className="grid gap-2.5">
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
                <div className="py-20 text-center">
                  <div className="w-12 h-12 bg-white/[0.04] rounded-xl flex items-center justify-center mx-auto mb-3 border border-white/[0.06]">
                    <Library className="w-6 h-6 text-md-on-surface-variant/60" />
                  </div>
                  <p className="text-sm font-medium text-md-on-surface-variant">当前还没有离线缓存音乐</p>
                </div>
              )}
            </div>

            {total > PAGE_SIZE && (
              <div className="mt-5 sm:mt-6 flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-white/[0.02] px-3.5 sm:px-5 py-3 sm:py-3.5 border border-white/[0.06]">
                <div className="text-xs text-md-on-surface-variant">每页 {PAGE_SIZE} 首，共 {totalPages} 页</div>
                <div className="flex items-center gap-2.5">
                  <button
                    onClick={() => setPage((current) => Math.max(1, current - 1))}
                    disabled={page <= 1}
                    className="rounded-lg border border-white/[0.08] bg-white/[0.03] px-3.5 py-1.5 text-xs font-medium text-md-on-surface hover:bg-white/[0.08] disabled:opacity-40 transition-colors cursor-pointer"
                  >
                    上一页
                  </button>
                  <button
                    onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                    disabled={page >= totalPages}
                    className="rounded-lg border border-white/[0.08] bg-white/[0.03] px-3.5 py-1.5 text-xs font-medium text-md-on-surface hover:bg-white/[0.08] disabled:opacity-40 transition-colors cursor-pointer"
                  >
                    下一页
                  </button>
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
        onPlay={() => {
          if (!selectedTrack) return;
          requestPlay({
            songmid: selectedTrack.songmid,
            songname: selectedTrack.songname,
            singer: selectedTrack.singer,
            albumname: selectedTrack.albumname,
            playUrl: selectedTrack.audioUrl,
          });
          closeTrackModal();
        }}
        onRecache={handleRecache}
        onDelete={handleDelete}
      />
    </div>
  );
}
