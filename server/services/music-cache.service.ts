import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { pipeline } from "stream";
import { promisify } from "util";
import axios from "axios";
import Database, { Database as DBType } from "better-sqlite3";
import { Song } from "../types.js";
import { logError, logInfo, logWarn } from "../logger.js";
import * as qqMusicService from "./qqmusic.service.js";

const TAG = "MusicCacheService";
const STORAGE_DIR = process.env.ECHO_MUSIC_STORAGE_DIR
    ? path.resolve(process.env.ECHO_MUSIC_STORAGE_DIR)
    : path.join(process.cwd(), "server", "storage");
const CACHE_ROOT = path.join(STORAGE_DIR, "music-cache");
const AUDIO_DIR = path.join(CACHE_ROOT, "audio");
const COVER_DIR = path.join(CACHE_ROOT, "cover");
const LYRIC_DIR = path.join(CACHE_ROOT, "lyric");
const PODCAST_AUDIO_DIR = path.join(CACHE_ROOT, "podcast-audio");
const DB_FILE = path.join(CACHE_ROOT, "index.sqlite");
const LOCAL_CACHE_AUDIO_SOURCE_PREFIX = "local-cache://";
const AUDIO_FILE_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".flac", ".ape", ".wav", ".ogg"]);
const PODCAST_DIRECT_AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac"]);
const PODCAST_TRANSCODE_BITRATE = process.env.ECHO_MUSIC_PODCAST_MP3_BITRATE || "192k";

export interface CachedTrackRecord {
    songmid: string;
    songname: string;
    singer: string;
    albumname: string;
    albummid: string;
    intro: string;
    audioSourceUrl: string;
    audioLocalPath: string;
    audioSize: number;
    /** 音频时长 (秒) */
    duration: number;
    coverSourceUrl: string;
    coverLocalPath: string;
    requestedBy: string;
    cachedAt: string;
    lastPlayedAt: string;
}

export interface CachedTrackStats {
    totalTracks: number;
    totalAudioSize: number;
    totalCoverSize: number;
    totalLyricSize: number;
    totalPodcastAudioSize: number;
    totalSize: number;
    latestCachedAt: string;
    cacheWritesPaused: boolean;
    cacheWriteError: string;
    cacheWriteUpdatedAt: string;
    cacheLimit: number;
}

export interface CachedTrackQueryResult {
    list: ReturnType<typeof toPublicRecord>[];
    total: number;
    page: number;
    pageSize: number;
}

export interface PodcastTrackRecord extends ReturnType<typeof toPublicRecord> {
    podcastAudioUrl: string;
    podcastAudioSize: number;
    podcastAudioMimeType: string;
}

export interface CacheJobInfo {
    id: string;
    songmid: string;
    type: "cache" | "recache" | "delete" | "deleteMany" | "refreshLibrary";
    status: "pending" | "running" | "succeeded" | "failed";
    error?: string;
    updatedAt: string;
}

type CacheWriteState = {
    writesPaused: boolean;
    error: string;
    updatedAt: string;
};

const streamPipeline = promisify(pipeline);

let db: DBType;
const cacheJobs = new Map<string, CacheJobInfo>();
const jobKeys = new Map<string, string>();
const jobQueue: string[] = [];
const podcastTranscodeJobs = new Map<string, Promise<string>>();
let jobRunning = false;
let cacheWriteState: CacheWriteState = {
    writesPaused: false,
    error: "",
    updatedAt: "",
};

function ensureCacheDirs(): void {
    for (const dir of [CACHE_ROOT, AUDIO_DIR, COVER_DIR, LYRIC_DIR, PODCAST_AUDIO_DIR]) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }
}


function fileExists(filePath: string): boolean {
    return !!filePath && fs.existsSync(filePath);
}

function sanitizeFileSegment(value: string): string {
    return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getAudioExtension(sourceUrl: string): string {
    try {
        const pathname = new URL(sourceUrl).pathname;
        const ext = path.extname(pathname).replace(".", "").toLowerCase();
        return ext || "mp3";
    } catch {
        return "mp3";
    }
}

function getCoverExtension(sourceUrl: string): string {
    try {
        const pathname = new URL(sourceUrl).pathname;
        const ext = path.extname(pathname).replace(".", "").toLowerCase();
        return ext || "jpg";
    } catch {
        return "jpg";
    }
}

function getAudioFilePath(songmid: string, sourceUrl: string): string {
    return path.join(AUDIO_DIR, `${sanitizeFileSegment(songmid)}.${getAudioExtension(sourceUrl)}`);
}

function getCoverFilePath(songmid: string, sourceUrl: string): string {
    return path.join(COVER_DIR, `${sanitizeFileSegment(songmid)}.${getCoverExtension(sourceUrl)}`);
}

function getAlbumCoverFilePath(albummid: string): string {
    return path.join(COVER_DIR, `album_${sanitizeFileSegment(albummid)}.jpg`);
}

function getLyricFilePath(songmid: string): string {
    return path.join(LYRIC_DIR, `${sanitizeFileSegment(songmid)}.json`);
}

function getPodcastAudioFilePath(songmid: string): string {
    return path.join(PODCAST_AUDIO_DIR, `${sanitizeFileSegment(songmid)}.mp3`);
}

async function safeUnlink(filePath: string): Promise<void> {
    if (!fileExists(filePath)) {
        return;
    }

    try {
        await fs.promises.unlink(filePath);
    } catch (error) {
        logWarn(TAG, "Failed to remove cached file", {
            filePath,
            message: (error as Error)?.message,
        });
    }
}

function stripLyricText(raw: string): string {
    return raw
        .split(/\r?\n/)
        .map((line) => line.replace(/\[[^\]]+\]/g, "").trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(" ");
}

function formatSongIntro(song: Song, lyricSnippet = ""): string {
    const base = [song.songname, song.singer, song.albumname].filter(Boolean).join(" / ");
    return lyricSnippet ? `${base} | ${lyricSnippet}` : base;
}

function formatTextField(value: unknown, fallback: string): string {
    if (typeof value === "string") {
        return value.trim() || fallback;
    }
    if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
        return String(value);
    }
    if (Array.isArray(value)) {
        const text = value
            .map((item) => {
                if (typeof item === "string") return item;
                if (typeof item === "number" || typeof item === "bigint" || typeof item === "boolean") return String(item);
                if (item && typeof item === "object") {
                    const objectItem = item as Record<string, unknown>;
                    return objectItem.name || objectItem.title || objectItem.mid || objectItem.id || "";
                }
                return "";
            })
            .filter(Boolean)
            .join(" / ");
        return text || fallback;
    }
    if (value && typeof value === "object") {
        const objectValue = value as Record<string, unknown>;
        return formatTextField(objectValue.name || objectValue.title || objectValue.mid || objectValue.id, fallback);
    }
    return fallback;
}

function normalizeTrackTextFields(song: Song, existing?: CachedTrackRecord | null) {
    const runtimeSong = song as Song & {
        album?: {
            mid?: string;
            name?: string;
            title?: string;
        };
    };

    const songname = formatTextField(song.songname, existing?.songname || "Unknown Song");
    const singer = formatTextField(song.singer, existing?.singer || "Unknown Artist");
    const albumname = formatTextField(
        song.albumname ||
        runtimeSong.album?.title ||
        runtimeSong.album?.name ||
        existing?.albumname,
        "Unknown Album",
    );
    const requestedBy = formatTextField(song.requestedBy, existing?.requestedBy || "LocalCache");

    return {
        songname,
        singer,
        albumname,
        requestedBy,
    };
}

function pickSongInfoTrack(payload: any): any | null {
    return (
        payload?.data?.songinfo?.data?.track_info ||
        payload?.data?.songinfo?.track_info ||
        payload?.data?.track_info ||
        payload?.songinfo?.data?.track_info ||
        payload?.songinfo?.track_info ||
        payload?.track_info ||
        payload?.response?.songinfo?.data?.track_info ||
        payload?.data?.response?.songinfo?.data?.track_info ||
        payload?.response?.data?.songinfo?.data?.track_info ||
        null
    );
}

function songFromTrackInfo(trackInfo: any, fallback: CachedTrackRecord): Song {
    const album = trackInfo?.album || {};
    const albumMid = formatTextField(
        album.mid || album.pmid || trackInfo?.albummid || fallback.albummid,
        fallback.albummid || "",
    );
    const albumName = formatTextField(
        album.name || album.title || trackInfo?.albumname || fallback.albumname,
        fallback.albumname || "Unknown Album",
    );

    return {
        id: formatTextField(trackInfo?.id || trackInfo?.mid || fallback.songmid, fallback.songmid),
        songmid: formatTextField(trackInfo?.mid || trackInfo?.songmid || fallback.songmid, fallback.songmid),
        songname: formatTextField(trackInfo?.name || trackInfo?.title || fallback.songname, fallback.songname || "Unknown Song"),
        singer: formatTextField(trackInfo?.singer || fallback.singer, fallback.singer || "Unknown Artist"),
        albumname: albumName,
        albummid: albumMid,
        album: {
            mid: albumMid,
            pmid: formatTextField(album.pmid || albumMid, albumMid),
            id: Number(album.id || 0) || undefined,
        },
        requestedBy: fallback.requestedBy || "LocalCache",
        interval: Number(trackInfo?.interval || fallback.duration || 0) || undefined,
    };
}

function fallbackSongFromRecord(record: CachedTrackRecord): Song {
    return {
        id: record.songmid,
        songmid: record.songmid,
        songname: record.songname || "Unknown Song",
        singer: record.singer || "Unknown Artist",
        albumname: record.albumname || "Unknown Album",
        albummid: record.albummid || "",
        album: { mid: record.albummid || "" },
        requestedBy: record.requestedBy || "LocalCache",
        interval: Number(record.duration || 0) || undefined,
    };
}

async function resolveFreshSongMetadata(record: CachedTrackRecord): Promise<Song> {
    try {
        const payload = await qqMusicService.getSongInfo(record.songmid);
        const trackInfo = pickSongInfoTrack(payload);
        if (trackInfo) {
            return songFromTrackInfo(trackInfo, record);
        }
        logWarn(TAG, "Song info payload did not contain track_info", { songmid: record.songmid });
    } catch (error) {
        logWarn(TAG, "Failed to resolve fresh song metadata", {
            songmid: record.songmid,
            message: (error as Error)?.message,
        });
    }
    return fallbackSongFromRecord(record);
}

function getCoverSourceUrl(song: Pick<Song, "albummid" | "album">): string {
    return getCoverSourceUrlByAlbumMid(song.albummid || song.album?.mid || "");
}

function getCoverSourceUrlByAlbumMid(albumMid: string): string {
    return albumMid
        ? `https://y.qq.com/music/photo_new/T002R300x300M000${albumMid}.jpg`
        : "";
}

function getFileVersion(filePath: string): string {
    if (!fileExists(filePath)) return "";
    try {
        return String(Math.floor(fs.statSync(filePath).mtimeMs));
    } catch {
        return "";
    }
}

function inferAudioQuality(record: CachedTrackRecord): string {
    const ext = path.extname(record.audioLocalPath || record.audioSourceUrl || "").toLowerCase();
    const source = record.audioSourceUrl || "";

    if (ext === ".flac" || source.includes("/F000") || source.includes("F000")) return "FLAC 无损";
    if (ext === ".ape" || source.includes("/A000") || source.includes("A000")) return "APE 无损";
    if (source.includes("/M800") || source.includes("M800")) return "MP3 320k";
    if (source.includes("/M500") || source.includes("M500")) return "MP3 128k";
    if (ext === ".mp3") return "MP3";
    if (ext === ".m4a" || ext === ".aac") return "AAC";
    if (ext === ".wav") return "WAV";
    if (ext === ".ogg") return "OGG";
    return "未知音质";
}

function toPublicRecord(record: CachedTrackRecord) {
    const coverVersion = getFileVersion(record.coverLocalPath);
    return {
        ...record,
        audioUrl: `/api/offline-library/audio/${encodeURIComponent(record.songmid)}`,
        audioQuality: inferAudioQuality(record),
        coverUrl: record.coverLocalPath
            ? `/api/offline-library/cover/${encodeURIComponent(record.songmid)}${coverVersion ? `?v=${coverVersion}` : ""}`
            : record.coverSourceUrl,
    };
}

function nowIso(): string {
    return new Date().toISOString();
}

function isNoSpaceError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOSPC";
}

function pauseCacheWrites(error: unknown): void {
    const message = (error as Error)?.message || "No space left on device";
    cacheWriteState = {
        writesPaused: true,
        error: message,
        updatedAt: nowIso(),
    };
    logError(TAG, "Paused cache writes because storage is full", error, { dbFile: DB_FILE });
}

function resumeCacheWrites(reason: string): void {
    if (!cacheWriteState.writesPaused) {
        return;
    }

    cacheWriteState = {
        writesPaused: false,
        error: "",
        updatedAt: nowIso(),
    };
    logInfo(TAG, "Resumed cache writes", { reason });
}

function updateJob(jobId: string, patch: Partial<CacheJobInfo>): CacheJobInfo | null {
    const current = cacheJobs.get(jobId);
    if (!current) return null;
    const next = {
        ...current,
        ...patch,
        updatedAt: nowIso(),
    };
    cacheJobs.set(jobId, next);
    return next;
}

function rowToRecord(row: any): CachedTrackRecord {
    return {
        songmid: String(row.songmid || ""),
        songname: String(row.songname || ""),
        singer: String(row.singer || ""),
        albumname: String(row.albumname || ""),
        albummid: String(row.albummid || ""),
        intro: String(row.intro || ""),
        audioSourceUrl: String(row.audio_source_url || ""),
        audioLocalPath: String(row.audio_local_path || ""),
        audioSize: Number(row.audio_size || 0),
        duration: Number(row.duration || 0),
        coverSourceUrl: String(row.cover_source_url || ""),
        coverLocalPath: String(row.cover_local_path || ""),
        requestedBy: String(row.requested_by || ""),
        cachedAt: String(row.cached_at || ""),
        lastPlayedAt: String(row.last_played_at || ""),
    };
}

function queryRows(sql: string, params: unknown[] = []): CachedTrackRecord[] {
    try {
        const stmt = db.prepare(sql);
        const result = Array.isArray(params) ? stmt.all(...params) : stmt.all(params);
        return (result as any[]).map(rowToRecord);
    } catch (error) {
        logError(TAG, "Failed to query cached tracks", error, { sql });
        return [];
    }
}

function getOne(sql: string, params: unknown[] = []): CachedTrackRecord | null {
    return queryRows(sql, params)[0] || null;
}

function updateCoverFields(songmid: string, coverSourceUrl: string, coverLocalPath: string): void {
    if (!songmid || !coverLocalPath) return;
    try {
        db.prepare(
            `UPDATE cached_tracks
             SET cover_source_url = ?,
                 cover_local_path = ?
             WHERE songmid = ?`,
        ).run(coverSourceUrl, coverLocalPath, songmid);
    } catch (error) {
        logWarn(TAG, "Failed to update cached cover fields", {
            songmid,
            coverLocalPath,
            message: (error as Error)?.message,
        });
    }
}

async function downloadFile(sourceUrl: string, targetPath: string): Promise<number> {
    const response = await axios.get(sourceUrl, {
        responseType: "stream",
        timeout: 30000,
        maxRedirects: 5,
    });

    const tmpPath = `${targetPath}.tmp`;
    try {
        await streamPipeline(response.data, fs.createWriteStream(tmpPath));
        fs.renameSync(tmpPath, targetPath);
        return fs.statSync(targetPath).size;
    } catch (error) {
        if (fs.existsSync(tmpPath)) {
            fs.unlinkSync(tmpPath);
        }
        throw error;
    }
}

async function runFfmpegTranscode(inputPath: string, outputPath: string): Promise<void> {
    const tmpPath = `${outputPath}.tmp`;
    await safeUnlink(tmpPath);

    await new Promise<void>((resolve, reject) => {
        const ffmpeg = spawn("ffmpeg", [
            "-y",
            "-i", inputPath,
            "-vn",
            "-codec:a", "libmp3lame",
            "-b:a", PODCAST_TRANSCODE_BITRATE,
            "-ar", "44100",
            "-f", "mp3",
            tmpPath,
        ], {
            stdio: ["ignore", "ignore", "pipe"],
        });

        let stderr = "";
        ffmpeg.stderr.on("data", (chunk) => {
            stderr += String(chunk);
            if (stderr.length > 4000) {
                stderr = stderr.slice(-4000);
            }
        });
        ffmpeg.on("error", (error) => {
            reject(error);
        });
        ffmpeg.on("close", (code) => {
            if (code === 0) {
                resolve();
                return;
            }
            reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`));
        });
    });

    fs.renameSync(tmpPath, outputPath);
}

function getPodcastMimeType(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".m4a") return "audio/mp4";
    if (ext === ".aac") return "audio/aac";
    return "audio/mpeg";
}

function canUseAudioDirectlyForPodcast(filePath: string): boolean {
    return PODCAST_DIRECT_AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export async function getOrCreatePodcastAudioFile(songmid: string): Promise<{
    filePath: string;
    size: number;
    mimeType: string;
} | null> {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record || !fileExists(record.audioLocalPath)) {
        return null;
    }

    if (canUseAudioDirectlyForPodcast(record.audioLocalPath)) {
        return {
            filePath: record.audioLocalPath,
            size: fs.statSync(record.audioLocalPath).size,
            mimeType: getPodcastMimeType(record.audioLocalPath),
        };
    }

    ensureCacheDirs();
    const outputPath = getPodcastAudioFilePath(songmid);
    if (fileExists(outputPath)) {
        return {
            filePath: outputPath,
            size: fs.statSync(outputPath).size,
            mimeType: "audio/mpeg",
        };
    }

    const existingJob = podcastTranscodeJobs.get(songmid);
    const transcodeJob = existingJob || (async () => {
        try {
            await runFfmpegTranscode(record.audioLocalPath, outputPath);
            logInfo(TAG, "Created podcast MP3 audio", {
                songmid,
                sourcePath: record.audioLocalPath,
                outputPath,
                bitrate: PODCAST_TRANSCODE_BITRATE,
            });
            return outputPath;
        } catch (error) {
            await safeUnlink(`${outputPath}.tmp`);
            await safeUnlink(outputPath);
            logError(TAG, "Failed to create podcast MP3 audio", error, {
                songmid,
                sourcePath: record.audioLocalPath,
                outputPath,
            });
            throw error;
        }
    })();

    if (!existingJob) {
        podcastTranscodeJobs.set(songmid, transcodeJob);
    }

    try {
        const filePath = await transcodeJob;
        return {
            filePath,
            size: fs.statSync(filePath).size,
            mimeType: "audio/mpeg",
        };
    } finally {
        if (!existingJob) {
            podcastTranscodeJobs.delete(songmid);
        }
    }
}

function getDirectorySize(dir: string): number {
    if (!fs.existsSync(dir)) return 0;
    return fs.readdirSync(dir).reduce((sum, file) => {
        const filePath = path.join(dir, file);
        try {
            const stat = fs.statSync(filePath);
            return sum + (stat.isFile() ? stat.size : 0);
        } catch {
            return sum;
        }
    }, 0);
}

function extractLyricPayload(lyricData: any) {
    return {
        lyric: String(
            lyricData?.lyric ||
            lyricData?.data?.lyric ||
            lyricData?.response?.lyric ||
            "",
        ),
        trans: String(
            lyricData?.trans ||
            lyricData?.data?.trans ||
            lyricData?.response?.trans ||
            "",
        ),
    };
}

export async function getOrCacheLyric(songmid: string): Promise<{ lyric: string; trans: string; cached: boolean }> {
    if (!songmid) return { lyric: "", trans: "", cached: false };
    ensureCacheDirs();
    const lyricPath = getLyricFilePath(songmid);
    if (fileExists(lyricPath)) {
        try {
            const cached = JSON.parse(await fs.promises.readFile(lyricPath, "utf8"));
            return {
                lyric: String(cached.lyric || ""),
                trans: String(cached.trans || ""),
                cached: true,
            };
        } catch (error) {
            logWarn(TAG, "Failed to read cached lyric", { songmid, message: (error as Error)?.message });
        }
    }

    if (isCacheLimitReached()) {
        logWarn(TAG, "Cache limit reached, skipping lyric download", { songmid });
        return { lyric: "", trans: "", cached: false };
    }

    const lyricData = await qqMusicService.getLyric(songmid);
    const payload = extractLyricPayload(lyricData);
    try {
        await fs.promises.writeFile(
            lyricPath,
            JSON.stringify({ ...payload, songmid, cachedAt: nowIso() }),
            "utf8",
        );
        logInfo(TAG, "Cached lyric file", { songmid, lyricPath });
    } catch (error) {
        if (isNoSpaceError(error)) {
            pauseCacheWrites(error);
        }
        logWarn(TAG, "Failed to cache lyric file", { songmid, message: (error as Error)?.message });
    }
    return { ...payload, cached: false };
}

export async function getOrCacheCoverFile(
    songmid: string,
    albummid = "",
    options: { force?: boolean; forceDownload?: boolean } = {},
): Promise<string | null> {
    const record = songmid ? getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]) : null;
    const existing = !options.force && record?.coverLocalPath && fileExists(record.coverLocalPath)
        ? record.coverLocalPath
        : null;
    if (existing) return existing;

    const resolvedAlbumMid = albummid || record?.albummid || "";
    if (!resolvedAlbumMid) return null;

    ensureCacheDirs();
    const coverPath = getAlbumCoverFilePath(resolvedAlbumMid);
    const coverSourceUrl = getCoverSourceUrlByAlbumMid(resolvedAlbumMid);
    if (!coverSourceUrl) return null;

    if (fileExists(coverPath) && !options.forceDownload) {
        if (record && record.coverLocalPath !== coverPath) {
            updateCoverFields(songmid, coverSourceUrl, coverPath);
        }
        return coverPath;
    }

    if (isCacheLimitReached()) {
        logWarn(TAG, "Cache limit reached, skipping album cover download", { songmid, albummid: resolvedAlbumMid });
        return null;
    }

    try {
        await downloadFile(coverSourceUrl, coverPath);
        updateCoverFields(songmid, coverSourceUrl, coverPath);
        logInfo(TAG, "Cached album cover file", { songmid, albummid: resolvedAlbumMid, coverPath });
        return coverPath;
    } catch (error) {
        if (isNoSpaceError(error)) {
            pauseCacheWrites(error);
        }
        logWarn(TAG, "Failed to cache album cover file", {
            songmid,
            albummid: resolvedAlbumMid,
            coverSourceUrl,
            message: (error as Error)?.message,
        });
        return null;
    }
}

async function resolveLyricSnippet(songmid: string): Promise<string> {
    try {
        const lyricData = await getOrCacheLyric(songmid);
        return stripLyricText(lyricData.lyric);
    } catch (error) {
        logWarn(TAG, "Failed to fetch lyric snippet", { songmid, message: (error as Error)?.message });
        return "";
    }
}

async function performCacheSong(song: Song, audioUrl: string): Promise<void> {
    if (!song?.songmid || !audioUrl) {
        return;
    }

    if (cacheWriteState.writesPaused) {
        throw new Error(cacheWriteState.error || "Cache writes are paused because storage is full");
    }

    ensureCacheDirs();
    const existing = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [song.songmid]);
    
    // If it's a completely new track and cache limit is reached, reject immediately
    if (!existing && isCacheLimitReached()) {
        throw new Error("缓存已达到设置的上限，无法写入新歌曲");
    }

    const now = nowIso();
    const normalized = normalizeTrackTextFields(song, existing);
    const audioPath = getAudioFilePath(song.songmid, audioUrl);
    const coverSourceUrl = getCoverSourceUrl(song);
    const coverPath = coverSourceUrl ? getCoverFilePath(song.songmid, coverSourceUrl) : "";
    const lyricSnippet = await resolveLyricSnippet(song.songmid);

    let audioSize = 0;
    if (!fileExists(audioPath)) {
        if (isCacheLimitReached()) {
            throw new Error("缓存已达到设置的上限，无法下载音频");
        }
        try {
            audioSize = await downloadFile(audioUrl, audioPath);
        } catch (error) {
            if (isNoSpaceError(error)) {
                pauseCacheWrites(error);
            }
            throw error;
        }
        logInfo(TAG, "Cached audio file", { songmid: song.songmid, audioPath, audioSize });
    } else {
        audioSize = fs.statSync(audioPath).size;
    }

    if (coverSourceUrl && !fileExists(coverPath)) {
        if (isCacheLimitReached()) {
            logWarn(TAG, "Cache limit reached, skipping cover download", { songmid: song.songmid });
        } else {
            try {
                await downloadFile(coverSourceUrl, coverPath);
                logInfo(TAG, "Cached cover file", { songmid: song.songmid, coverPath });
            } catch (error) {
                if (isNoSpaceError(error)) {
                    pauseCacheWrites(error);
                }
                logWarn(TAG, "Failed to cache cover file", {
                    songmid: song.songmid,
                    coverSourceUrl,
                    message: (error as Error)?.message,
                });
            }
        }
    }

    const recordPayload: CachedTrackRecord = {
        songmid: song.songmid,
        songname: normalized.songname,
        singer: normalized.singer,
        albumname: normalized.albumname,
        albummid: song.albummid || song.album?.mid || "",
        intro: formatSongIntro({
            ...song,
            songname: normalized.songname,
            singer: normalized.singer,
            albumname: normalized.albumname,
        }, lyricSnippet),
        audioSourceUrl: audioUrl,
        audioLocalPath: audioPath,
        audioSize,
        duration: Number((song as any).interval || existing?.duration || 0),
        coverSourceUrl,
        coverLocalPath: fileExists(coverPath) ? coverPath : "",
        requestedBy: normalized.requestedBy,
        cachedAt: existing?.cachedAt || now,
        lastPlayedAt: now,
    };

    const undefinedFields = Object.entries(recordPayload)
        .filter(([, value]) => value === undefined)
        .map(([key]) => key);

    if (undefinedFields.length > 0) {
        logError(TAG, "Cache record contains undefined fields before sqlite upsert", undefined, {
            songmid: song.songmid,
            undefinedFields,
            songSnapshot: {
                id: song.id,
                songmid: song.songmid,
                songname: song.songname,
                singer: song.singer,
                albumname: song.albumname,
                albummid: song.albummid,
                requestedBy: song.requestedBy,
            },
            recordPayload,
        });
    }

    if (
        normalized.songname !== song.songname ||
        normalized.singer !== song.singer ||
        normalized.albumname !== song.albumname ||
        normalized.requestedBy !== song.requestedBy
    ) {
        logWarn(TAG, "Normalized cache track fields before sqlite upsert", {
            songmid: song.songmid,
            original: {
                songname: song.songname,
                singer: song.singer,
                albumname: song.albumname,
                requestedBy: song.requestedBy,
            },
            normalized,
        });
    }

    upsertRecord(recordPayload);
}

function enqueueJob(
    type: CacheJobInfo["type"],
    songmid: string,
    worker: () => Promise<void>,
): CacheJobInfo {
    const dedupeKey = `${type}:${songmid}`;
    const existingJobId = jobKeys.get(dedupeKey);
    if (existingJobId) {
        const existing = cacheJobs.get(existingJobId);
        if (existing && (existing.status === "pending" || existing.status === "running")) {
            return existing;
        }
    }

    const id = `${type}-${songmid}-${Date.now()}`;
    const job: CacheJobInfo = {
        id,
        songmid,
        type,
        status: "pending",
        updatedAt: nowIso(),
    };

    cacheJobs.set(id, job);
    jobKeys.set(dedupeKey, id);
    workerMap.set(id, worker);
    jobQueue.push(id);

    void runNextJob();
    return job;
}

const workerMap = new Map<string, () => Promise<void>>();

async function runNextJob(): Promise<void> {
    if (jobRunning) {
        return;
    }

    const jobId = jobQueue.shift();
    if (!jobId) {
        return;
    }

    const worker = workerMap.get(jobId);
    const job = cacheJobs.get(jobId);
    if (!worker || !job) {
        workerMap.delete(jobId);
        return void runNextJob();
    }

    jobRunning = true;
    updateJob(jobId, { status: "running", error: undefined });

    try {
        if ((job.type === "cache" || job.type === "recache") && cacheWriteState.writesPaused) {
            throw new Error(cacheWriteState.error || "Cache writes are paused because storage is full");
        }
        await worker();
        updateJob(jobId, { status: "succeeded" });
    } catch (error) {
        logError(TAG, "Cache job failed", error, { jobId, songmid: job.songmid, type: job.type });
        updateJob(jobId, {
            status: "failed",
            error: (error as Error)?.message || "Cache job failed",
        });
    } finally {
        jobRunning = false;
        workerMap.delete(jobId);
        void runNextJob();
    }
}

function upsertRecord(record: CachedTrackRecord): void {
    const textValue = (value: unknown, fallback = "") => formatTextField(value, fallback);
    db.prepare(
        `INSERT INTO cached_tracks (
            songmid, songname, singer, albumname, albummid, intro,
            audio_source_url, audio_local_path, audio_size, duration,
            cover_source_url, cover_local_path, requested_by,
            cached_at, last_played_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(songmid) DO UPDATE SET
            songname=excluded.songname,
            singer=excluded.singer,
            albumname=excluded.albumname,
            albummid=excluded.albummid,
            intro=excluded.intro,
            audio_source_url=excluded.audio_source_url,
            audio_local_path=excluded.audio_local_path,
            audio_size=excluded.audio_size,
            duration=excluded.duration,
            cover_source_url=excluded.cover_source_url,
            cover_local_path=excluded.cover_local_path,
            requested_by=excluded.requested_by,
            cached_at=excluded.cached_at,
            last_played_at=excluded.last_played_at`
    ).run(
        textValue(record.songmid),
        textValue(record.songname),
        textValue(record.singer),
        textValue(record.albumname),
        textValue(record.albummid),
        textValue(record.intro),
        textValue(record.audioSourceUrl),
        textValue(record.audioLocalPath),
        record.audioSize ?? 0,
        record.duration ?? 0,
        textValue(record.coverSourceUrl),
        textValue(record.coverLocalPath),
        textValue(record.requestedBy),
        textValue(record.cachedAt),
        textValue(record.lastPlayedAt)
    );
}

function createSchema(): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS cached_tracks (
            songmid TEXT PRIMARY KEY,
            songname TEXT NOT NULL,
            singer TEXT NOT NULL,
            albumname TEXT NOT NULL,
            albummid TEXT NOT NULL,
            intro TEXT NOT NULL,
            audio_source_url TEXT NOT NULL,
            audio_local_path TEXT NOT NULL,
            audio_size INTEGER NOT NULL DEFAULT 0,
            duration INTEGER NOT NULL DEFAULT 0,
            cover_source_url TEXT NOT NULL,
            cover_local_path TEXT NOT NULL,
            requested_by TEXT NOT NULL,
            cached_at TEXT NOT NULL,
            last_played_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_cached_tracks_last_played_at ON cached_tracks(last_played_at DESC);
        CREATE INDEX IF NOT EXISTS idx_cached_tracks_songname ON cached_tracks(songname);
        CREATE INDEX IF NOT EXISTS idx_cached_tracks_singer ON cached_tracks(singer);
        CREATE INDEX IF NOT EXISTS idx_cached_tracks_albumname ON cached_tracks(albumname);

        CREATE TABLE IF NOT EXISTS cache_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    `);
    // Migration: add duration column to existing databases
    try {
        db.exec(`ALTER TABLE cached_tracks ADD COLUMN duration INTEGER NOT NULL DEFAULT 0`);
    } catch {
        // Column already exists – ignore
    }
}

export function getCacheSetting(key: string, defaultValue: string): string {
    try {
        const row = db.prepare("SELECT value FROM cache_settings WHERE key = ?").get(key) as { value: string } | undefined;
        return row ? row.value : defaultValue;
    } catch {
        return defaultValue;
    }
}

export function setCacheSetting(key: string, value: string): void {
    try {
        db.prepare("INSERT INTO cache_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    } catch (error) {
        logError(TAG, "Failed to save cache setting", error, { key, value });
    }
}

export function getCacheLimit(): number {
    return Number(getCacheSetting("max_cache_size", "0")) || 0;
}

export function setCacheLimit(limitBytes: number): void {
    setCacheSetting("max_cache_size", String(limitBytes));
}

export function isCacheLimitReached(): boolean {
    const limit = getCacheLimit();
    if (limit <= 0) return false;

    const stats = getCachedTrackStats();
    return stats.totalSize >= limit;
}

ensureCacheDirs();
// @ts-ignore
db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
createSchema();

export function shutdown(): void {
    try {
        if (db?.open) {
            db.close();
        }
    } catch (error) {
        if (isNoSpaceError(error)) {
            pauseCacheWrites(error);
        } else {
            logError(TAG, "Failed to close sqlite cache", error);
        }
    }
}

process.on("beforeExit", () => {
    shutdown();
});

export async function cachePlayedSong(song: Song, audioUrl: string): Promise<void> {
    if (!song?.songmid || !audioUrl) {
        return;
    }

    enqueueJob("cache", song.songmid, async () => {
        await performCacheSong(song, audioUrl);
    });
}

export function enqueueRecacheTrack(songmid: string): CacheJobInfo | null {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record) {
        return null;
    }

    return enqueueJob("recache", songmid, async () => {
        if (record.audioSourceUrl.startsWith(LOCAL_CACHE_AUDIO_SOURCE_PREFIX)) {
            await safeUnlink(record.coverLocalPath);
            await safeUnlink(getLyricFilePath(songmid));
            await safeUnlink(getPodcastAudioFilePath(songmid));
            await verifyAndRebuildTrackCache(record);
            return;
        }

        await safeUnlink(record.audioLocalPath);
        await safeUnlink(record.coverLocalPath);
        await safeUnlink(getLyricFilePath(songmid));
        await safeUnlink(getPodcastAudioFilePath(songmid));

        const song: Song = {
            id: songmid,
            songmid: record.songmid,
            songname: record.songname,
            singer: record.singer,
            albumname: record.albumname,
            albummid: record.albummid,
            album: { mid: record.albummid },
            requestedBy: record.requestedBy || "LocalCache",
        };

        await performCacheSong(song, record.audioSourceUrl);
    });
}

export function getCacheJob(jobId: string): CacheJobInfo | null {
    return cacheJobs.get(jobId) || null;
}

async function deleteTracks(songmids: string[]): Promise<number> {
    const uniqueSongmids = Array.from(new Set(songmids.filter(Boolean)));
    let removedCount = 0;

    for (const songmid of uniqueSongmids) {
        const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
        if (!record) {
            continue;
        }

        await safeUnlink(record.audioLocalPath);
        await safeUnlink(record.coverLocalPath);
        await safeUnlink(getLyricFilePath(songmid));
        await safeUnlink(getPodcastAudioFilePath(songmid));
        db.prepare("DELETE FROM cached_tracks WHERE songmid = ?").run(songmid);
        removedCount += 1;
    }

    if (removedCount > 0) {
        resumeCacheWrites("cache files deleted");
    }

    return removedCount;
}

export function enqueueDeleteTrack(songmid: string): CacheJobInfo | null {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record) {
        return null;
    }

    return enqueueJob("delete", songmid, async () => {
        await deleteTracks([songmid]);
    });
}

export function enqueueDeleteTracks(songmids: string[]): CacheJobInfo | null {
    const uniqueSongmids = Array.from(new Set(songmids.filter(Boolean)));
    if (uniqueSongmids.length === 0) {
        return null;
    }

    const existingCount = uniqueSongmids
        .map((songmid) => getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]))
        .filter(Boolean)
        .length;

    if (existingCount === 0) {
        return null;
    }

    const syntheticSongmid = uniqueSongmids.join(",");
    return enqueueJob("deleteMany", syntheticSongmid, async () => {
        await deleteTracks(uniqueSongmids);
    });
}

async function verifyAndRebuildTrackCache(record: CachedTrackRecord): Promise<void> {
    let dbUpdated = false;
    const freshSong = await resolveFreshSongMetadata(record);
    const normalized = normalizeTrackTextFields(freshSong, record);
    const freshAlbumMid = freshSong.albummid || freshSong.album?.mid || "";
    let songname = normalized.songname;
    let singer = normalized.singer;
    let albumname = normalized.albumname;
    let albummid = freshAlbumMid;
    let coverLocalPath = record.coverLocalPath;
    let coverSourceUrl = getCoverSourceUrl({
        albummid,
        album: { mid: albummid },
    });
    let intro = record.intro;
    let duration = Number(freshSong.interval || record.duration || 0);

    const metadataChanged =
        songname !== record.songname ||
        singer !== record.singer ||
        albumname !== record.albumname ||
        albummid !== record.albummid ||
        duration !== Number(record.duration || 0);
    if (metadataChanged) {
        dbUpdated = true;
        logInfo(TAG, "Resolved fresh track metadata during library refresh", {
            songmid: record.songmid,
            previousAlbumMid: record.albummid,
            nextAlbumMid: albummid,
        });
    }

    // 1. Check Lyric cache
    const lyricPath = getLyricFilePath(record.songmid);
    if (!fileExists(lyricPath)) {
        logInfo(TAG, "Lyric cache missing, rebuilding...", { songmid: record.songmid });
        try {
            const lyricData = await getOrCacheLyric(record.songmid);
            if (lyricData.lyric) {
                const snippet = stripLyricText(lyricData.lyric);
                const song = {
                    songname,
                    singer,
                    albumname,
                    albummid,
                } as Song;
                intro = formatSongIntro(song, snippet);
                dbUpdated = true;
            }
        } catch (error) {
            logWarn(TAG, "Failed to rebuild lyric cache during library refresh", { songmid: record.songmid, message: (error as Error)?.message });
        }
    }

    if (metadataChanged && intro === record.intro) {
        const lyricSnippet = await resolveLyricSnippet(record.songmid);
        intro = formatSongIntro({
            ...freshSong,
            songname,
            singer,
            albumname,
            albummid,
        }, lyricSnippet);
    }

    // 2. Check Cover cache
    const expectedCoverLocalPath = albummid ? getAlbumCoverFilePath(albummid) : "";
    const coverExists = fileExists(coverLocalPath);
    const coverPathChanged = Boolean(expectedCoverLocalPath && coverLocalPath !== expectedCoverLocalPath);
    const shouldRebuildCover = Boolean(albummid && (!coverExists || coverPathChanged || record.albummid !== albummid));
    if (shouldRebuildCover) {
        logInfo(TAG, "Cover cache stale or missing, rebuilding...", {
            songmid: record.songmid,
            previousAlbumMid: record.albummid,
            nextAlbumMid: albummid,
        });
        try {
            const newCoverPath = await getOrCacheCoverFile(record.songmid, albummid, {
                force: true,
                forceDownload: !fileExists(expectedCoverLocalPath),
            });
            if (newCoverPath && fileExists(newCoverPath)) {
                coverLocalPath = newCoverPath;
                dbUpdated = true;
            }
        } catch (error) {
            logWarn(TAG, "Failed to rebuild cover cache during library refresh", { songmid: record.songmid, message: (error as Error)?.message });
        }
    }

    if (dbUpdated) {
        try {
            db.prepare(
                `UPDATE cached_tracks 
                 SET songname = ?,
                     singer = ?,
                     albumname = ?,
                     albummid = ?,
                     intro = ?,
                     duration = ?,
                     cover_source_url = ?,
                     cover_local_path = ?
                 WHERE songmid = ?`
            ).run(
                songname,
                singer,
                albumname,
                albummid,
                intro || formatSongIntro({
                    ...freshSong,
                    songname,
                    singer,
                    albumname,
                    albummid,
                }),
                duration,
                coverSourceUrl,
                coverLocalPath,
                record.songmid,
            );
            logInfo(TAG, "Updated track cache record in DB", { songmid: record.songmid, coverLocalPath, albummid });
        } catch (error) {
            logError(TAG, "Failed to update track record in DB during library refresh", error, { songmid: record.songmid });
        }
    }
}

function buildFallbackRecordForAudioFile(songmid: string, audioLocalPath: string, audioSize: number): CachedTrackRecord {
    const now = nowIso();
    return {
        songmid,
        songname: songmid,
        singer: "Unknown Artist",
        albumname: "Unknown Album",
        albummid: "",
        intro: songmid,
        audioSourceUrl: `${LOCAL_CACHE_AUDIO_SOURCE_PREFIX}${songmid}`,
        audioLocalPath,
        audioSize,
        duration: 0,
        coverSourceUrl: "",
        coverLocalPath: "",
        requestedBy: "LocalCache",
        cachedAt: now,
        lastPlayedAt: now,
    };
}

async function importMissingAudioFilesIntoIndex(existingSongmids: Set<string>): Promise<number> {
    if (!fs.existsSync(AUDIO_DIR)) return 0;

    let importedCount = 0;
    const files = fs.readdirSync(AUDIO_DIR);
    for (const file of files) {
        const ext = path.extname(file).toLowerCase();
        if (!AUDIO_FILE_EXTENSIONS.has(ext)) {
            continue;
        }

        const songmid = path.basename(file, ext);
        if (!songmid || existingSongmids.has(songmid)) {
            continue;
        }

        const audioLocalPath = path.join(AUDIO_DIR, file);
        let audioSize = 0;
        try {
            const stat = fs.statSync(audioLocalPath);
            if (!stat.isFile()) continue;
            audioSize = stat.size;
        } catch {
            continue;
        }

        const fallback = buildFallbackRecordForAudioFile(songmid, audioLocalPath, audioSize);
        const freshSong = await resolveFreshSongMetadata(fallback);
        const normalized = normalizeTrackTextFields(freshSong, fallback);
        const albummid = freshSong.albummid || freshSong.album?.mid || "";
        const coverSourceUrl = getCoverSourceUrl({ albummid, album: { mid: albummid } });
        const coverLocalPath = albummid
            ? (await getOrCacheCoverFile(songmid, albummid, { force: true })) || ""
            : "";
        const lyricSnippet = await resolveLyricSnippet(songmid);

        upsertRecord({
            ...fallback,
            songname: normalized.songname,
            singer: normalized.singer,
            albumname: normalized.albumname,
            albummid,
            intro: formatSongIntro({
                ...freshSong,
                songname: normalized.songname,
                singer: normalized.singer,
                albumname: normalized.albumname,
                albummid,
            }, lyricSnippet),
            duration: Number(freshSong.interval || 0) || 0,
            coverSourceUrl,
            coverLocalPath,
        });
        existingSongmids.add(songmid);
        importedCount += 1;
        logInfo(TAG, "Imported orphaned local audio file into cache index", { songmid, audioLocalPath });
    }

    return importedCount;
}

export function enqueueRefreshLibrary(): CacheJobInfo {
    return enqueueJob("refreshLibrary", "all", async () => {
        const records = queryRows("SELECT * FROM cached_tracks");
        logInfo(TAG, "Starting library-wide refresh and rebuilding missing cache files...", { totalTracks: records.length });
        
        for (const record of records) {
            await verifyAndRebuildTrackCache(record);
        }

        const importedCount = await importMissingAudioFilesIntoIndex(new Set(records.map((record) => record.songmid)));
        
        logInfo(TAG, "Library refresh completed successfully.", { importedCount });
    });
}

export function getCachedTrackStats(): CachedTrackStats {
    const playableRows = queryRows("SELECT * FROM cached_tracks")
        .filter((record) => fileExists(record.audioLocalPath));
    const totalTracks = playableRows.length;
    const totalAudioSize = playableRows.reduce((sum, record) => sum + Number(record.audioSize || 0), 0);
    const latestCachedAt = playableRows.reduce((latest, record) => (
        record.cachedAt > latest ? record.cachedAt : latest
    ), "");

    const totalCoverSize = playableRows.reduce((sum, record) => {
        if (!fileExists(record.coverLocalPath)) return sum;
        try {
            return sum + fs.statSync(record.coverLocalPath).size;
        } catch {
            return sum;
        }
    }, 0);
    const totalLyricSize = getDirectorySize(LYRIC_DIR);
    const totalPodcastAudioSize = getDirectorySize(PODCAST_AUDIO_DIR);

    return {
        totalTracks,
        totalAudioSize,
        totalCoverSize,
        totalLyricSize,
        totalSize: totalAudioSize + totalCoverSize + totalLyricSize + totalPodcastAudioSize,
        latestCachedAt,
        cacheWritesPaused: cacheWriteState.writesPaused,
        cacheWriteError: cacheWriteState.error,
        cacheWriteUpdatedAt: cacheWriteState.updatedAt,
        cacheLimit: getCacheLimit(),
        totalPodcastAudioSize,
    };
}

export function searchCachedTracks(query = "") {
    return searchCachedTracksPage(query, 1, 100);
}

export async function getPodcastTracks(limit = 10000): Promise<PodcastTrackRecord[]> {
    const result = searchCachedTracksPage("", 1, limit);
    const tracks: PodcastTrackRecord[] = [];

    for (const track of result.list) {
        let podcastAudio: Awaited<ReturnType<typeof getOrCreatePodcastAudioFile>>;
        try {
            podcastAudio = await getOrCreatePodcastAudioFile(track.songmid);
        } catch (error) {
            logWarn(TAG, "Skipping track in podcast feed because podcast audio is unavailable", {
                songmid: track.songmid,
                message: (error as Error)?.message,
            });
            continue;
        }
        if (!podcastAudio) {
            continue;
        }
        tracks.push({
            ...track,
            podcastAudioUrl: `/api/offline-library/podcast-audio/${encodeURIComponent(track.songmid)}`,
            podcastAudioSize: podcastAudio.size,
            podcastAudioMimeType: podcastAudio.mimeType,
        });
    }

    return tracks;
}

export function searchCachedTracksPage(query = "", page = 1, pageSize = 20): CachedTrackQueryResult {
    const q = query.trim().toLowerCase();
    const normalizedPage = Math.max(1, Number(page) || 1);
    const normalizedPageSize = Math.min(10000, Math.max(1, Number(pageSize) || 20));
    const offset = (normalizedPage - 1) * normalizedPageSize;
    const filters = q
        ? [`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`]
        : [];
    const whereClause = q
        ? `WHERE lower(songname) LIKE ?
                OR lower(singer) LIKE ?
                OR lower(albumname) LIKE ?
                OR lower(intro) LIKE ?`
        : "";

    const matchingRecords = queryRows(
        `SELECT * FROM cached_tracks
         ${whereClause}
         ORDER BY last_played_at DESC`,
        filters,
    ).filter((record) => fileExists(record.audioLocalPath));

    const list = matchingRecords
        .slice(offset, offset + normalizedPageSize)
        .map(toPublicRecord);

    return {
        list,
        total: matchingRecords.length,
        page: normalizedPage,
        pageSize: normalizedPageSize,
    };
}

export function getCachedTrack(songmid: string) {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record || !fileExists(record.audioLocalPath)) {
        return null;
    }
    return toPublicRecord(record);
}

export function getRandomCachedTrack() {
    const row = db.prepare(`
        SELECT * FROM cached_tracks
        ORDER BY RANDOM()
        LIMIT 1
    `).get() as any;
    if (!row) {
        return null;
    }

    const record = rowToRecord(row);
    if (!fileExists(record.audioLocalPath)) {
        return null;
    }

    return toPublicRecord(record);
}

export function getCachedAudioFile(songmid: string): string | null {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record || !fileExists(record.audioLocalPath)) {
        return null;
    }
    return record.audioLocalPath;
}

export function getCachedCoverFile(songmid: string): string | null {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record || !record.coverLocalPath || !fileExists(record.coverLocalPath)) {
        return null;
    }
    return record.coverLocalPath;
}
