/**
 * Utility functions for music data processing and formatting
 */

import type { SingerField, Track, PlaylistEntry } from '../types';

export function formatSinger(singer: SingerField | unknown): string {
  if (Array.isArray(singer)) {
    return singer.map((s) => formatSinger(s)).filter(Boolean).join(', ') || '未知歌手';
  }
  if (typeof singer === 'string') return singer;
  if (singer && typeof singer === 'object') {
    const obj = singer as Record<string, unknown>;
    const name = obj.name || obj.title || obj.singer_name || obj.artist_name || obj.mid;
    return typeof name === 'string' && name.trim() ? name : '未知歌手';
  }
  return '未知歌手';
}

export function firstArray<T = unknown>(...candidates: unknown[]): T[] {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate as T[];
  }
  return [];
}

/** Normalize a raw QQ Music API track entry into a consistent shape */
export function normalizeTrack(entry: Record<string, unknown>): Track {
  const singer =
    (entry?.singer as SingerField) ||
    (entry?.ar as SingerField) ||
    (entry?.artists as SingerField) ||
    (entry?.artist as SingerField) ||
    (entry?.singer_name as string) ||
    (entry?.artist_name as string) ||
    '未知歌手';

  return {
    ...entry,
    id: String(entry?.id || entry?.songid || entry?.songmid || entry?.mid || ''),
    songmid: String(entry?.songmid || entry?.mid || entry?.strMediaMid || ''),
    songname: String(
      entry?.songname ||
      entry?.name ||
      entry?.title ||
      entry?.songTitle ||
      (entry?.songInfo as Record<string, unknown>)?.name ||
      (entry?.songInfo as Record<string, unknown>)?.title ||
      '',
    ),
    singer: formatSinger(singer),
    albummid: String(
      entry?.albummid ||
      (entry?.album as Record<string, unknown>)?.mid ||
      entry?.albumMid ||
      (entry?.songInfo as Record<string, unknown> | undefined)?.album &&
        ((entry?.songInfo as Record<string, unknown>).album as Record<string, unknown>)?.mid ||
      '',
    ),
  };
}

/** Normalize a raw playlist entry from QQ Music API */
export function normalizePlaylistEntry(entry: Record<string, unknown>): PlaylistEntry {
  const subtitle = String(entry?.subtitle || '');
  const subtitleMatch = subtitle.match(/\d+/);
  return {
    ...entry,
    id: String(entry?.dissid || entry?.tid || entry?.dirid || ''),
    playlistId: String(entry?.dissid || entry?.tid || entry?.dirid || ''),
    playlistName: String(entry?.title || entry?.diss_name || entry?.dissname || '未命名歌单'),
    playlistCover: String(entry?.picurl || entry?.diss_cover || entry?.imgurl || ''),
    playlistSongCount: Number(entry?.song_cnt || entry?.songnum || subtitleMatch?.[0] || 0),
    name: String(entry?.title || entry?.diss_name || entry?.dissname || '未命名歌单'),
    coverUrl: String(entry?.picurl || entry?.diss_cover || entry?.imgurl || ''),
    trackCount: Number(entry?.song_cnt || entry?.songnum || subtitleMatch?.[0] || 0),
  };
}

// ── Extraction helpers (defensive against varying API shapes) ──

export function extractPlaylistEntries(payload: Record<string, unknown>): Record<string, unknown>[] {
  return firstArray<Record<string, unknown>>(
    (payload?.list),
    (payload?.data as Record<string, unknown>)?.list,
    ((payload?.data as Record<string, unknown>)?.response as Record<string, unknown>)?.data &&
      (((payload?.data as Record<string, unknown>)?.response as Record<string, unknown>)?.data as Record<string, unknown>)?.playlists,
    ((payload?.data as Record<string, unknown>)?.data as Record<string, unknown>)?.playlists,
    (payload?.response as Record<string, unknown>)?.data &&
      ((payload?.response as Record<string, unknown>)?.data as Record<string, unknown>)?.playlists,
    payload,
  );
}

export function extractRadioStations(payload: Record<string, unknown>): Record<string, unknown>[] {
  const data = payload?.data as Record<string, unknown> | undefined;
  const dataData = data?.data as Record<string, unknown> | undefined;
  const dataDataData = dataData?.data as Record<string, unknown> | undefined;

  const flatMap = (groups: unknown) =>
    Array.isArray(groups) ? groups.flatMap((group: Record<string, unknown>) => (group?.radioList as unknown[]) || []) : undefined;

  return firstArray<Record<string, unknown>>(
    payload?.stations,
    data?.stations,
    flatMap(dataDataData?.groupList),
    flatMap(dataData?.groupList),
    flatMap(data?.groupList),
  );
}

export function extractRadioTracks(payload: Record<string, unknown>): Record<string, unknown>[] {
  const data = payload?.data as Record<string, unknown> | undefined;
  const dataData = data?.data as Record<string, unknown> | undefined;
  return firstArray<Record<string, unknown>>(
    payload?.tracks,
    data?.tracks,
    data?.songlist,
    payload?.songlist,
    (data?.new_song as Record<string, unknown>)?.data &&
      ((data?.new_song as Record<string, unknown>)?.data as Record<string, unknown>)?.songlist,
    dataData?.tracks,
    dataData?.songlist,
    data as unknown,
  );
}

export function extractPlaylistSongs(payload: Record<string, unknown>): Record<string, unknown>[] {
  const data = payload?.data as Record<string, unknown> | undefined;
  const dataData = data?.data as Record<string, unknown> | undefined;

  const cdlist = (obj: Record<string, unknown> | undefined) =>
    Array.isArray(obj?.cdlist) ? (obj!.cdlist as Record<string, unknown>[])[0]?.songlist : undefined;

  return firstArray<Record<string, unknown>>(
    cdlist(payload),
    cdlist(data),
    cdlist(dataData),
    payload?.songlist,
    data?.songlist,
    dataData?.songlist,
    payload?.tracks,
    data?.tracks,
    dataData?.tracks,
  );
}

export function formatSize(size: number): string {
  if (!size) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = size;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function formatTime(value: string): string {
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "-";
}

export function formatDuration(seconds: number): string {
  if (!seconds || Number.isNaN(seconds)) return "0:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}
