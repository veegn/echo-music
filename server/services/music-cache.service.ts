import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { pipeline } from "stream";
import { promisify } from "util";
import axios from "axios";
import Database, { Database as DBType } from "better-sqlite3";
import { config, resolveStoragePaths } from "../config.js";
import { Song } from "../types.js";
import { logError, logInfo, logWarn } from "../logger.js";
import * as qqMusicService from "./qqmusic.service.js";
import * as objectStorage from "./object-storage.service.js";

const TAG = "MusicCacheService";
const storagePaths = resolveStoragePaths();
const CACHE_ROOT = storagePaths.cacheRootDir;
const AUDIO_DIR = storagePaths.cacheAudioDir;
const COVER_DIR = storagePaths.cacheCoverDir;
const LYRIC_DIR = storagePaths.cacheLyricDir;
const PODCAST_AUDIO_DIR = storagePaths.cachePodcastAudioDir;
const DB_FILE = storagePaths.cacheDbFile;
const LOCAL_CACHE_AUDIO_SOURCE_PREFIX = "local-cache://";
const S3_CACHE_AUDIO_SOURCE_PREFIX = "s3-cache://";
const AUDIO_FILE_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".flac", ".ape", ".wav", ".ogg"]);
const PODCAST_DIRECT_AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac"]);
const PODCAST_TRANSCODE_BITRATE = process.env.ECHO_MUSIC_PODCAST_MP3_BITRATE || "192k";

export type StoredResource =
    | { kind: "local"; filePath: string; mimeType: string; size?: number; filename: string }
    | { kind: "s3"; bucket: string; key: string; uri: string; mimeType: string; size?: number; filename: string };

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
    storageBackend: "s3" | "local";
    storageBucket?: string;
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

type StorageObjectCategory = "audio" | "cover" | "lyric" | "podcast-audio" | "meta";

type TrackMetaSidecar = {
    songmid: string;
    songname: string;
    singer: string;
    albumname: string;
    albummid: string;
    intro: string;
    audioSourceUrl: string;
    audioKey: string;
    audioSize: number;
    duration: number;
    coverSourceUrl: string;
    coverKey: string;
    requestedBy: string;
    cachedAt: string;
    lastPlayedAt: string;
};

const streamPipeline = promisify(pipeline);

let db: DBType;
const cacheJobs = new Map<string, CacheJobInfo>();
const jobKeys = new Map<string, string>();
const jobQueue: string[] = [];
const podcastTranscodeJobs = new Map<string, Promise<StoredResource>>();
const workerMap = new Map<string, () => Promise<void>>();
let jobRunning = false;
let startupHydratePromise: Promise<void> | null = null;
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
    return !!filePath && !objectStorage.isS3Uri(filePath) && fs.existsSync(filePath);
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
        const ext = path.extname(sourceUrl).replace(".", "").toLowerCase();
        return ext || "mp3";
    }
}

function getCoverExtension(sourceUrl: string): string {
    try {
        const pathname = new URL(sourceUrl).pathname;
        const ext = path.extname(pathname).replace(".", "").toLowerCase();
        return ext || "jpg";
    } catch {
        const ext = path.extname(sourceUrl).replace(".", "").toLowerCase();
        return ext || "jpg";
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

function getS3AudioKey(songmid: string, sourceUrlOrExt: string): string {
    const ext = sourceUrlOrExt.startsWith(".")
        ? sourceUrlOrExt.slice(1).toLowerCase()
        : getAudioExtension(sourceUrlOrExt);
    return objectStorage.buildStorageKey("audio", `${sanitizeFileSegment(songmid)}.${ext || "mp3"}`);
}

function getS3CoverKey(songmid: string, sourceUrl: string): string {
    return objectStorage.buildStorageKey("cover", `${sanitizeFileSegment(songmid)}.${getCoverExtension(sourceUrl)}`);
}

function getS3AlbumCoverKey(albummid: string): string {
    return objectStorage.buildStorageKey("cover", `album_${sanitizeFileSegment(albummid)}.jpg`);
}

function getS3LyricKey(songmid: string): string {
    return objectStorage.buildStorageKey("lyric", `${sanitizeFileSegment(songmid)}.json`);
}

function getS3PodcastAudioKey(songmid: string): string {
    return objectStorage.buildStorageKey("podcast-audio", `${sanitizeFileSegment(songmid)}.mp3`);
}

function getS3MetaKey(songmid: string): string {
    return objectStorage.buildStorageKey("meta", `${sanitizeFileSegment(songmid)}.json`);
}

function createTempFilePath(label: string, ext: string): string {
    const safeExt = ext.startsWith(".") ? ext : `.${ext || "tmp"}`;
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return path.join(os.tmpdir(), `echo-music-${sanitizeFileSegment(label)}-${unique}${safeExt}`);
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

function getCoverVersion(record: CachedTrackRecord): string {
    if (objectStorage.isS3Uri(record.coverLocalPath)) {
        const ts = Date.parse(record.lastPlayedAt || record.cachedAt || "");
        return Number.isFinite(ts) && ts > 0 ? String(ts) : "";
    }
    return getFileVersion(record.coverLocalPath);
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

function isTrackAudioAvailable(record: CachedTrackRecord): boolean {
    if (objectStorage.isS3Uri(record.audioLocalPath)) {
        return objectStorage.isObjectStorageEnabled() && Boolean(objectStorage.parseS3Uri(record.audioLocalPath));
    }
    return fileExists(record.audioLocalPath);
}

function toPublicRecord(record: CachedTrackRecord) {
    const coverVersion = getCoverVersion(record);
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

function recordStorageObject(objectKey: string, category: StorageObjectCategory, size: number): void {
    if (!objectKey) return;
    try {
        db.prepare(
            `INSERT INTO storage_objects (object_key, category, size, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(object_key) DO UPDATE SET
                 category = excluded.category,
                 size = excluded.size,
                 updated_at = excluded.updated_at`,
        ).run(objectKey, category, Math.max(0, Number(size) || 0), nowIso());
    } catch (error) {
        logWarn(TAG, "Failed to record storage object size", {
            objectKey,
            category,
            message: (error as Error)?.message,
        });
    }
}

function removeStorageObject(objectKey: string): void {
    if (!objectKey) return;
    try {
        db.prepare("DELETE FROM storage_objects WHERE object_key = ?").run(objectKey);
    } catch (error) {
        logWarn(TAG, "Failed to remove storage object size record", {
            objectKey,
            message: (error as Error)?.message,
        });
    }
}

function getStorageCategorySize(category: StorageObjectCategory): number {
    try {
        const row = db.prepare(
            "SELECT COALESCE(SUM(size), 0) AS total FROM storage_objects WHERE category = ?",
        ).get(category) as { total: number } | undefined;
        return Number(row?.total || 0);
    } catch {
        return 0;
    }
}

function classifyStorageKey(objectKey: string): StorageObjectCategory | null {
    const prefix = objectStorage.getObjectStorageConfig().prefix;
    const relative = prefix && objectKey.startsWith(`${prefix}/`)
        ? objectKey.slice(prefix.length + 1)
        : objectKey;

    if (relative.startsWith("audio/")) return "audio";
    if (relative.startsWith("cover/")) return "cover";
    if (relative.startsWith("lyric/")) return "lyric";
    if (relative.startsWith("podcast-audio/")) return "podcast-audio";
    if (relative.startsWith("meta/")) return "meta";
    return null;
}

function reconcileStorageObjectsFromS3List(objects: objectStorage.S3ListedObject[]): void {
    try {
        const tx = db.transaction((items: objectStorage.S3ListedObject[]) => {
            db.prepare("DELETE FROM storage_objects").run();
            const insert = db.prepare(
                `INSERT INTO storage_objects (object_key, category, size, updated_at)
                 VALUES (?, ?, ?, ?)`,
            );
            const now = nowIso();
            for (const item of items) {
                const category = classifyStorageKey(item.key);
                if (!category) continue;
                insert.run(item.key, category, Math.max(0, Number(item.size) || 0), now);
            }
        });
        tx(objects);
    } catch (error) {
        logWarn(TAG, "Failed to reconcile storage_objects from S3 listing", {
            message: (error as Error)?.message,
        });
    }
}

async function writeTrackMetaSidecar(record: CachedTrackRecord): Promise<void> {
    if (!objectStorage.isObjectStorageEnabled()) return;
    const parsedAudio = objectStorage.parseS3Uri(record.audioLocalPath);
    const parsedCover = objectStorage.parseS3Uri(record.coverLocalPath);
    const sidecar: TrackMetaSidecar = {
        songmid: record.songmid,
        songname: record.songname,
        singer: record.singer,
        albumname: record.albumname,
        albummid: record.albummid,
        intro: record.intro,
        audioSourceUrl: record.audioSourceUrl,
        audioKey: parsedAudio?.key || "",
        audioSize: record.audioSize,
        duration: record.duration,
        coverSourceUrl: record.coverSourceUrl,
        coverKey: parsedCover?.key || "",
        requestedBy: record.requestedBy,
        cachedAt: record.cachedAt,
        lastPlayedAt: record.lastPlayedAt,
    };

    const metaKey = getS3MetaKey(record.songmid);
    const payload = Buffer.from(JSON.stringify(sidecar), "utf8");
    try {
        const size = await objectStorage.putBuffer(metaKey, payload, "application/json; charset=utf-8");
        recordStorageObject(metaKey, "meta", size);
    } catch (error) {
        logWarn(TAG, "Failed to write track metadata sidecar to S3", {
            songmid: record.songmid,
            metaKey,
            message: (error as Error)?.message,
        });
    }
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
        const updated = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
        if (updated && objectStorage.isS3Uri(coverLocalPath)) {
            void writeTrackMetaSidecar(updated);
        }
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
        timeout: config.api.qqMusicTimeoutMs,
        maxRedirects: config.api.maxRedirects,
    });

    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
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

async function downloadBuffer(sourceUrl: string): Promise<Buffer> {
    const response = await axios.get<ArrayBuffer>(sourceUrl, {
        responseType: "arraybuffer",
        timeout: config.api.qqMusicTimeoutMs,
        maxRedirects: config.api.maxRedirects,
    });
    return Buffer.from(response.data);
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

export async function getOrCreatePodcastAudioResource(
    songmid: string,
    knownPodcastObjects?: Map<string, number>,
): Promise<{
    resource: StoredResource;
    size: number;
    mimeType: string;
} | null> {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    const audioResource = getCachedAudioResource(songmid);
    if (!record || !audioResource) {
        return null;
    }

    if (canUseAudioDirectlyForPodcast(audioResource.filename)) {
        const size = audioResource.kind === "local"
            ? fs.statSync(audioResource.filePath).size
            : (audioResource.size || record.audioSize);
        return {
            resource: audioResource,
            size,
            mimeType: getPodcastMimeType(audioResource.filename),
        };
    }

    if (objectStorage.isObjectStorageEnabled()) {
        const cfg = objectStorage.getObjectStorageConfig();
        const podcastKey = getS3PodcastAudioKey(songmid);
        const podcastUri = objectStorage.toS3Uri(cfg.bucket, podcastKey);
        const knownSize = knownPodcastObjects?.get(podcastKey);
        if (knownSize !== undefined) {
            return {
                resource: {
                    kind: "s3",
                    bucket: cfg.bucket,
                    key: podcastKey,
                    uri: podcastUri,
                    mimeType: "audio/mpeg",
                    size: knownSize,
                    filename: path.basename(podcastKey),
                },
                size: knownSize,
                mimeType: "audio/mpeg",
            };
        }

        const existingHead = await objectStorage.headObject(podcastKey);
        if (existingHead) {
            recordStorageObject(podcastKey, "podcast-audio", existingHead.contentLength);
            return {
                resource: {
                    kind: "s3",
                    bucket: cfg.bucket,
                    key: podcastKey,
                    uri: podcastUri,
                    mimeType: "audio/mpeg",
                    size: existingHead.contentLength,
                    filename: path.basename(podcastKey),
                },
                size: existingHead.contentLength,
                mimeType: "audio/mpeg",
            };
        }

        const existingJob = podcastTranscodeJobs.get(songmid);
        const transcodeJob = existingJob || (async (): Promise<StoredResource> => {
            const tempInput = audioResource.kind === "s3"
                ? createTempFilePath(`podcast-in-${songmid}`, path.extname(audioResource.filename) || ".audio")
                : "";
            const tempOutput = createTempFilePath(`podcast-out-${songmid}`, ".mp3");

            try {
                const inputPath = audioResource.kind === "s3"
                    ? (await objectStorage.downloadObjectToFile(audioResource.key, tempInput, audioResource.bucket), tempInput)
                    : audioResource.filePath;

                await runFfmpegTranscode(inputPath, tempOutput);
                const uploadedSize = await objectStorage.putFile(podcastKey, tempOutput, "audio/mpeg");
                recordStorageObject(podcastKey, "podcast-audio", uploadedSize);
                logInfo(TAG, "Uploaded podcast MP3 audio to S3", {
                    songmid,
                    podcastKey,
                    uploadedSize,
                    bitrate: PODCAST_TRANSCODE_BITRATE,
                });
                return {
                    kind: "s3",
                    bucket: cfg.bucket,
                    key: podcastKey,
                    uri: podcastUri,
                    mimeType: "audio/mpeg",
                    size: uploadedSize,
                    filename: path.basename(podcastKey),
                };
            } catch (error) {
                logError(TAG, "Failed to create podcast MP3 audio for S3", error, {
                    songmid,
                    podcastKey,
                });
                throw error;
            } finally {
                if (tempInput) await safeUnlink(tempInput);
                await safeUnlink(`${tempOutput}.tmp`);
                await safeUnlink(tempOutput);
            }
        })();

        if (!existingJob) {
            podcastTranscodeJobs.set(songmid, transcodeJob);
        }

        try {
            const resource = await transcodeJob;
            return {
                resource,
                size: Number(resource.size || 0),
                mimeType: "audio/mpeg",
            };
        } finally {
            if (!existingJob) {
                podcastTranscodeJobs.delete(songmid);
            }
        }
    }

    ensureCacheDirs();
    const outputPath = getPodcastAudioFilePath(songmid);
    if (fileExists(outputPath)) {
        const size = fs.statSync(outputPath).size;
        return {
            resource: {
                kind: "local",
                filePath: outputPath,
                mimeType: "audio/mpeg",
                size,
                filename: path.basename(outputPath),
            },
            size,
            mimeType: "audio/mpeg",
        };
    }

    const existingJob = podcastTranscodeJobs.get(songmid);
    const transcodeJob = existingJob || (async (): Promise<StoredResource> => {
        try {
            const inputPath = audioResource.kind === "local" ? audioResource.filePath : "";
            await runFfmpegTranscode(inputPath, outputPath);
            const size = fs.statSync(outputPath).size;
            logInfo(TAG, "Created podcast MP3 audio", {
                songmid,
                sourcePath: inputPath,
                outputPath,
                bitrate: PODCAST_TRANSCODE_BITRATE,
            });
            return {
                kind: "local",
                filePath: outputPath,
                mimeType: "audio/mpeg",
                size,
                filename: path.basename(outputPath),
            };
        } catch (error) {
            await safeUnlink(`${outputPath}.tmp`);
            await safeUnlink(outputPath);
            logError(TAG, "Failed to create podcast MP3 audio", error, {
                songmid,
                outputPath,
            });
            throw error;
        }
    })();

    if (!existingJob) {
        podcastTranscodeJobs.set(songmid, transcodeJob);
    }

    try {
        const resource = await transcodeJob;
        const size = resource.kind === "local" ? fs.statSync(resource.filePath).size : Number(resource.size || 0);
        return {
            resource,
            size,
            mimeType: "audio/mpeg",
        };
    } finally {
        if (!existingJob) {
            podcastTranscodeJobs.delete(songmid);
        }
    }
}

export async function getOrCreatePodcastAudioFile(songmid: string): Promise<{
    filePath: string;
    size: number;
    mimeType: string;
} | null> {
    const result = await getOrCreatePodcastAudioResource(songmid);
    if (!result) return null;
    return {
        filePath: result.resource.kind === "local" ? result.resource.filePath : result.resource.uri,
        size: result.size,
        mimeType: result.mimeType,
    };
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

    const s3Enabled = objectStorage.isObjectStorageEnabled();
    const s3LyricKey = s3Enabled ? getS3LyricKey(songmid) : "";
    const lyricPath = getLyricFilePath(songmid);

    if (s3Enabled) {
        try {
            const buffer = await objectStorage.getObjectBuffer(s3LyricKey);
            if (buffer) {
                const cached = JSON.parse(buffer.toString("utf8"));
                recordStorageObject(s3LyricKey, "lyric", buffer.length);
                return {
                    lyric: String(cached.lyric || ""),
                    trans: String(cached.trans || ""),
                    cached: true,
                };
            }
        } catch (error) {
            logWarn(TAG, "Failed to read cached lyric from S3", {
                songmid,
                s3LyricKey,
                message: (error as Error)?.message,
            });
        }
    }

    if (fileExists(lyricPath)) {
        try {
            const raw = await fs.promises.readFile(lyricPath, "utf8");
            const cached = JSON.parse(raw);
            if (s3Enabled) {
                const buf = Buffer.from(raw, "utf8");
                await objectStorage.putBuffer(s3LyricKey, buf, "application/json; charset=utf-8").catch(() => 0);
                recordStorageObject(s3LyricKey, "lyric", buf.length);
            }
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
    const serialized = JSON.stringify({ ...payload, songmid, cachedAt: nowIso() });

    if (s3Enabled) {
        try {
            const buf = Buffer.from(serialized, "utf8");
            const size = await objectStorage.putBuffer(s3LyricKey, buf, "application/json; charset=utf-8");
            recordStorageObject(s3LyricKey, "lyric", size);
            logInfo(TAG, "Cached lyric file to S3", { songmid, s3LyricKey, size });
        } catch (error) {
            logWarn(TAG, "Failed to cache lyric file to S3", { songmid, s3LyricKey, message: (error as Error)?.message });
        }
        return { ...payload, cached: false };
    }

    ensureCacheDirs();
    try {
        await fs.promises.writeFile(lyricPath, serialized, "utf8");
        logInfo(TAG, "Cached lyric file", { songmid, lyricPath });
    } catch (error) {
        if (isNoSpaceError(error)) {
            pauseCacheWrites(error);
        }
        logWarn(TAG, "Failed to cache lyric file", { songmid, message: (error as Error)?.message });
    }
    return { ...payload, cached: false };
}

export async function getOrCacheCoverResource(
    songmid: string,
    albummid = "",
    options: { force?: boolean; forceDownload?: boolean } = {},
): Promise<StoredResource | null> {
    const record = songmid ? getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]) : null;
    const s3Enabled = objectStorage.isObjectStorageEnabled();

    if (!options.force && record?.coverLocalPath) {
        if (objectStorage.isS3Uri(record.coverLocalPath)) {
            const parsed = objectStorage.parseS3Uri(record.coverLocalPath);
            if (parsed && s3Enabled) {
                return {
                    kind: "s3",
                    bucket: parsed.bucket,
                    key: parsed.key,
                    uri: record.coverLocalPath,
                    mimeType: objectStorage.getMimeType(parsed.key),
                    filename: path.basename(parsed.key),
                };
            }
        } else if (fileExists(record.coverLocalPath)) {
            return {
                kind: "local",
                filePath: record.coverLocalPath,
                mimeType: objectStorage.getMimeType(record.coverLocalPath),
                filename: path.basename(record.coverLocalPath),
            };
        }
    }

    const resolvedAlbumMid = albummid || record?.albummid || "";
    if (!resolvedAlbumMid) return null;

    const coverSourceUrl = getCoverSourceUrlByAlbumMid(resolvedAlbumMid);
    if (!coverSourceUrl) return null;

    if (s3Enabled) {
        const cfg = objectStorage.getObjectStorageConfig();
        const coverKey = getS3AlbumCoverKey(resolvedAlbumMid);
        const coverUri = objectStorage.toS3Uri(cfg.bucket, coverKey);

        if (!options.forceDownload) {
            const meta = await objectStorage.headObject(coverKey);
            if (meta) {
                recordStorageObject(coverKey, "cover", meta.contentLength);
                if (record && record.coverLocalPath !== coverUri) {
                    updateCoverFields(songmid, coverSourceUrl, coverUri);
                }
                return {
                    kind: "s3",
                    bucket: cfg.bucket,
                    key: coverKey,
                    uri: coverUri,
                    mimeType: meta.contentType || "image/jpeg",
                    size: meta.contentLength,
                    filename: path.basename(coverKey),
                };
            }
        }

        if (isCacheLimitReached()) {
            logWarn(TAG, "Cache limit reached, skipping album cover download", { songmid, albummid: resolvedAlbumMid });
            return null;
        }

        try {
            const buffer = await downloadBuffer(coverSourceUrl);
            const size = await objectStorage.putBuffer(coverKey, buffer, "image/jpeg");
            recordStorageObject(coverKey, "cover", size);
            updateCoverFields(songmid, coverSourceUrl, coverUri);
            logInfo(TAG, "Cached album cover file to S3", { songmid, albummid: resolvedAlbumMid, coverKey, size });
            return {
                kind: "s3",
                bucket: cfg.bucket,
                key: coverKey,
                uri: coverUri,
                mimeType: "image/jpeg",
                size,
                filename: path.basename(coverKey),
            };
        } catch (error) {
            logWarn(TAG, "Failed to cache album cover file to S3", {
                songmid,
                albummid: resolvedAlbumMid,
                coverSourceUrl,
                message: (error as Error)?.message,
            });
            return null;
        }
    }

    ensureCacheDirs();
    const coverPath = getAlbumCoverFilePath(resolvedAlbumMid);

    if (fileExists(coverPath) && !options.forceDownload) {
        if (record && record.coverLocalPath !== coverPath) {
            updateCoverFields(songmid, coverSourceUrl, coverPath);
        }
        return {
            kind: "local",
            filePath: coverPath,
            mimeType: objectStorage.getMimeType(coverPath),
            filename: path.basename(coverPath),
        };
    }

    if (isCacheLimitReached()) {
        logWarn(TAG, "Cache limit reached, skipping album cover download", { songmid, albummid: resolvedAlbumMid });
        return null;
    }

    try {
        await downloadFile(coverSourceUrl, coverPath);
        updateCoverFields(songmid, coverSourceUrl, coverPath);
        logInfo(TAG, "Cached album cover file", { songmid, albummid: resolvedAlbumMid, coverPath });
        return {
            kind: "local",
            filePath: coverPath,
            mimeType: objectStorage.getMimeType(coverPath),
            filename: path.basename(coverPath),
        };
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

export async function getOrCacheCoverFile(
    songmid: string,
    albummid = "",
    options: { force?: boolean; forceDownload?: boolean } = {},
): Promise<string | null> {
    const resource = await getOrCacheCoverResource(songmid, albummid, options);
    if (!resource) return null;
    return resource.kind === "local" ? resource.filePath : resource.uri;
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

    const existing = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [song.songmid]);

    // If it's a completely new track and cache limit is reached, reject immediately
    if (!existing && isCacheLimitReached()) {
        throw new Error("缓存已达到设置的上限，无法写入新歌曲");
    }

    const now = nowIso();
    const normalized = normalizeTrackTextFields(song, existing);
    const coverSourceUrl = getCoverSourceUrl(song);
    const lyricSnippet = await resolveLyricSnippet(song.songmid);

    let audioLocalPath = "";
    let audioSize = 0;
    let coverLocalPath = "";

    if (objectStorage.isObjectStorageEnabled()) {
        const cfg = objectStorage.getObjectStorageConfig();
        const audioExt = getAudioExtension(audioUrl);
        const audioKey = getS3AudioKey(song.songmid, audioUrl);
        audioLocalPath = objectStorage.toS3Uri(cfg.bucket, audioKey);

        const existingAudio = await objectStorage.headObject(audioKey);
        if (!existingAudio) {
            if (isCacheLimitReached()) {
                throw new Error("缓存已达到设置的上限，无法下载音频");
            }
            const tmpAudio = createTempFilePath(`audio-${song.songmid}`, `.${audioExt}`);
            try {
                await downloadFile(audioUrl, tmpAudio);
                audioSize = await objectStorage.putFile(audioKey, tmpAudio, objectStorage.getMimeType(`.${audioExt}`));
                recordStorageObject(audioKey, "audio", audioSize);
                logInfo(TAG, "Cached audio file to S3", { songmid: song.songmid, audioKey, audioSize });
            } catch (error) {
                if (isNoSpaceError(error)) {
                    pauseCacheWrites(error);
                }
                throw error;
            } finally {
                await safeUnlink(`${tmpAudio}.tmp`);
                await safeUnlink(tmpAudio);
            }
        } else {
            audioSize = existingAudio.contentLength;
            recordStorageObject(audioKey, "audio", audioSize);
        }

        if (coverSourceUrl) {
            const coverKey = getS3CoverKey(song.songmid, coverSourceUrl);
            const coverUri = objectStorage.toS3Uri(cfg.bucket, coverKey);
            const existingCover = await objectStorage.headObject(coverKey);
            if (existingCover) {
                recordStorageObject(coverKey, "cover", existingCover.contentLength);
                coverLocalPath = coverUri;
            } else if (isCacheLimitReached()) {
                logWarn(TAG, "Cache limit reached, skipping cover download", { songmid: song.songmid });
            } else {
                try {
                    const coverBuf = await downloadBuffer(coverSourceUrl);
                    const coverSize = await objectStorage.putBuffer(
                        coverKey,
                        coverBuf,
                        objectStorage.getMimeType(coverKey),
                    );
                    recordStorageObject(coverKey, "cover", coverSize);
                    coverLocalPath = coverUri;
                    logInfo(TAG, "Cached cover file to S3", { songmid: song.songmid, coverKey, coverSize });
                } catch (error) {
                    logWarn(TAG, "Failed to cache cover file to S3", {
                        songmid: song.songmid,
                        coverSourceUrl,
                        message: (error as Error)?.message,
                    });
                }
            }
        }
    } else {
        ensureCacheDirs();
        const audioPath = getAudioFilePath(song.songmid, audioUrl);
        const coverPath = coverSourceUrl ? getCoverFilePath(song.songmid, coverSourceUrl) : "";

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
        audioLocalPath = audioPath;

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
        coverLocalPath = fileExists(coverPath) ? coverPath : "";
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
        audioLocalPath,
        audioSize,
        duration: Number((song as any).interval || existing?.duration || 0),
        coverSourceUrl,
        coverLocalPath,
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
    if (objectStorage.isObjectStorageEnabled()) {
        await writeTrackMetaSidecar(recordPayload);
    }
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

        CREATE TABLE IF NOT EXISTS storage_objects (
            object_key TEXT PRIMARY KEY,
            category TEXT NOT NULL,
            size INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_storage_objects_category ON storage_objects(category);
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
db.pragma("journal_mode = WAL");
createSchema();

if (objectStorage.isObjectStorageEnabled()) {
    const objCfg = objectStorage.getObjectStorageConfig();
    logInfo(TAG, "Object storage backend enabled", {
        endpoint: objCfg.endpoint,
        region: objCfg.region,
        bucket: objCfg.bucket,
        prefix: objCfg.prefix,
        serveMode: objCfg.serveMode,
    });
} else if (objectStorage.getObjectStorageConfig().driver === "s3") {
    logWarn(TAG, "Storage driver set to s3, but endpoint/bucket/credentials are incomplete; falling back to local disk");
}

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

async function deleteResourceReference(location: string): Promise<void> {
    if (!location) return;
    if (objectStorage.isS3Uri(location)) {
        const parsed = objectStorage.parseS3Uri(location);
        if (parsed && objectStorage.isObjectStorageEnabled()) {
            await objectStorage.deleteObject(parsed.key, parsed.bucket);
            removeStorageObject(parsed.key);
        }
        return;
    }
    await safeUnlink(location);
}

function isCoverReferencedByOtherTracks(coverLocation: string, excludedSongmids: Set<string>): boolean {
    if (!coverLocation) return false;
    const rows = queryRows("SELECT * FROM cached_tracks WHERE cover_local_path = ?", [coverLocation]);
    return rows.some((row) => !excludedSongmids.has(row.songmid));
}

export function enqueueRecacheTrack(songmid: string): CacheJobInfo | null {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record) {
        return null;
    }

    return enqueueJob("recache", songmid, async () => {
        const isSelfCachedSource =
            record.audioSourceUrl.startsWith(LOCAL_CACHE_AUDIO_SOURCE_PREFIX) ||
            record.audioSourceUrl.startsWith(S3_CACHE_AUDIO_SOURCE_PREFIX);

        if (!isCoverReferencedByOtherTracks(record.coverLocalPath, new Set([songmid]))) {
            await deleteResourceReference(record.coverLocalPath);
        }
        await safeUnlink(getLyricFilePath(songmid));
        await safeUnlink(getPodcastAudioFilePath(songmid));

        if (objectStorage.isObjectStorageEnabled()) {
            const lyricKey = getS3LyricKey(songmid);
            const podcastKey = getS3PodcastAudioKey(songmid);
            await objectStorage.deleteObject(lyricKey);
            await objectStorage.deleteObject(podcastKey);
            removeStorageObject(lyricKey);
            removeStorageObject(podcastKey);
        }

        if (isSelfCachedSource) {
            await verifyAndRebuildTrackCache(record);
            return;
        }

        await deleteResourceReference(record.audioLocalPath);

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
    const excludedSet = new Set(uniqueSongmids);
    let removedCount = 0;

    for (const songmid of uniqueSongmids) {
        const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
        if (!record) {
            continue;
        }

        await deleteResourceReference(record.audioLocalPath);
        if (!isCoverReferencedByOtherTracks(record.coverLocalPath, excludedSet)) {
            await deleteResourceReference(record.coverLocalPath);
        }
        await safeUnlink(getLyricFilePath(songmid));
        await safeUnlink(getPodcastAudioFilePath(songmid));

        if (objectStorage.isObjectStorageEnabled()) {
            const lyricKey = getS3LyricKey(songmid);
            const podcastKey = getS3PodcastAudioKey(songmid);
            const metaKey = getS3MetaKey(songmid);
            await objectStorage.deleteObject(lyricKey);
            await objectStorage.deleteObject(podcastKey);
            await objectStorage.deleteObject(metaKey);
            removeStorageObject(lyricKey);
            removeStorageObject(podcastKey);
            removeStorageObject(metaKey);
        }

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

async function migrateLocalTrackToS3IfNeeded(record: CachedTrackRecord): Promise<CachedTrackRecord> {
    if (!objectStorage.isObjectStorageEnabled()) {
        return record;
    }
    if (objectStorage.isS3Uri(record.audioLocalPath) || !fileExists(record.audioLocalPath)) {
        return record;
    }

    const cfg = objectStorage.getObjectStorageConfig();
    const ext = path.extname(record.audioLocalPath) || `.${getAudioExtension(record.audioSourceUrl)}`;
    const audioKey = getS3AudioKey(record.songmid, ext);
    const audioUri = objectStorage.toS3Uri(cfg.bucket, audioKey);

    let audioSize = record.audioSize;
    const existingAudio = await objectStorage.headObject(audioKey);
    if (!existingAudio) {
        audioSize = await objectStorage.putFile(audioKey, record.audioLocalPath, objectStorage.getMimeType(ext));
    } else {
        audioSize = existingAudio.contentLength;
    }
    recordStorageObject(audioKey, "audio", audioSize);

    let coverLocalPath = record.coverLocalPath;
    if (coverLocalPath && !objectStorage.isS3Uri(coverLocalPath) && fileExists(coverLocalPath)) {
        const coverExt = path.extname(coverLocalPath) || ".jpg";
        const coverKey = path.basename(coverLocalPath).startsWith("album_") && record.albummid
            ? getS3AlbumCoverKey(record.albummid)
            : getS3CoverKey(record.songmid, coverExt);
        const coverUri = objectStorage.toS3Uri(cfg.bucket, coverKey);
        const existingCover = await objectStorage.headObject(coverKey);
        const coverSize = existingCover
            ? existingCover.contentLength
            : await objectStorage.putFile(coverKey, coverLocalPath, objectStorage.getMimeType(coverExt));
        recordStorageObject(coverKey, "cover", coverSize);
        coverLocalPath = coverUri;
    }

    const lyricPath = getLyricFilePath(record.songmid);
    if (fileExists(lyricPath)) {
        const lyricKey = getS3LyricKey(record.songmid);
        if (!(await objectStorage.objectExists(lyricKey))) {
            const lyricSize = await objectStorage.putFile(lyricKey, lyricPath, "application/json; charset=utf-8");
            recordStorageObject(lyricKey, "lyric", lyricSize);
        }
    }

    const updated: CachedTrackRecord = {
        ...record,
        audioLocalPath: audioUri,
        audioSize,
        coverLocalPath,
    };
    upsertRecord(updated);
    await writeTrackMetaSidecar(updated);
    logInfo(TAG, "Migrated local cached track to S3", { songmid: record.songmid, audioKey });
    return updated;
}

async function verifyAndRebuildTrackCache(initialRecord: CachedTrackRecord): Promise<void> {
    const record = await migrateLocalTrackToS3IfNeeded(initialRecord);
    const s3Enabled = objectStorage.isObjectStorageEnabled();

    let dbUpdated = false;
    const freshSong = await resolveFreshSongMetadata(record);
    const normalized = normalizeTrackTextFields(freshSong, record);
    const freshAlbumMid = freshSong.albummid || freshSong.album?.mid || "";
    const songname = normalized.songname;
    const singer = normalized.singer;
    const albumname = normalized.albumname;
    const albummid = freshAlbumMid;
    let coverLocalPath = record.coverLocalPath;
    const coverSourceUrl = getCoverSourceUrl({
        albummid,
        album: { mid: albummid },
    });
    let intro = record.intro;
    const duration = Number(freshSong.interval || record.duration || 0);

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
    let lyricMissing = false;
    if (s3Enabled) {
        lyricMissing = !(await objectStorage.objectExists(getS3LyricKey(record.songmid)));
    } else {
        lyricMissing = !fileExists(getLyricFilePath(record.songmid));
    }

    if (lyricMissing) {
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
    if (s3Enabled) {
        const cfg = objectStorage.getObjectStorageConfig();
        const expectedCoverKey = albummid ? getS3AlbumCoverKey(albummid) : "";
        const expectedCoverUri = expectedCoverKey ? objectStorage.toS3Uri(cfg.bucket, expectedCoverKey) : "";
        const parsedCurrentCover = objectStorage.parseS3Uri(coverLocalPath);
        const coverExistsInS3 = parsedCurrentCover
            ? await objectStorage.objectExists(parsedCurrentCover.key, parsedCurrentCover.bucket)
            : false;
        const coverPathChanged = Boolean(expectedCoverUri && coverLocalPath !== expectedCoverUri);
        const shouldRebuildCover = Boolean(albummid && (!coverExistsInS3 || coverPathChanged || record.albummid !== albummid));

        if (shouldRebuildCover) {
            try {
                const newCover = await getOrCacheCoverFile(record.songmid, albummid, {
                    force: true,
                    forceDownload: !(await objectStorage.objectExists(expectedCoverKey)),
                });
                if (newCover) {
                    coverLocalPath = newCover;
                    dbUpdated = true;
                }
            } catch (error) {
                logWarn(TAG, "Failed to rebuild S3 cover cache during library refresh", { songmid: record.songmid, message: (error as Error)?.message });
            }
        }
    } else {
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
    }

    if (dbUpdated) {
        try {
            const finalIntro = intro || formatSongIntro({
                ...freshSong,
                songname,
                singer,
                albumname,
                albummid,
            });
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
                finalIntro,
                duration,
                coverSourceUrl,
                coverLocalPath,
                record.songmid,
            );
            logInfo(TAG, "Updated track cache record in DB", { songmid: record.songmid, coverLocalPath, albummid });
            if (s3Enabled) {
                const refreshed = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [record.songmid]);
                if (refreshed) {
                    await writeTrackMetaSidecar(refreshed);
                }
            }
        } catch (error) {
            logError(TAG, "Failed to update track record in DB during library refresh", error, { songmid: record.songmid });
        }
    } else if (s3Enabled) {
        const metaExists = await objectStorage.objectExists(getS3MetaKey(record.songmid));
        if (!metaExists) {
            await writeTrackMetaSidecar(record);
        }
    }
}

function buildFallbackRecordForAudioFile(songmid: string, audioLocalPath: string, audioSize: number): CachedTrackRecord {
    const now = nowIso();
    const isS3 = objectStorage.isS3Uri(audioLocalPath);
    return {
        songmid,
        songname: songmid,
        singer: "Unknown Artist",
        albumname: "Unknown Album",
        albummid: "",
        intro: songmid,
        audioSourceUrl: `${isS3 ? S3_CACHE_AUDIO_SOURCE_PREFIX : LOCAL_CACHE_AUDIO_SOURCE_PREFIX}${songmid}`,
        audioLocalPath,
        audioSize,
        duration: 0,
        coverSourceUrl: "",
        coverLocalPath: "",
        requestedBy: isS3 ? "ObjectStorage" : "LocalCache",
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

        const localPath = path.join(AUDIO_DIR, file);
        let audioSize = 0;
        try {
            const stat = fs.statSync(localPath);
            if (!stat.isFile()) continue;
            audioSize = stat.size;
        } catch {
            continue;
        }

        let audioLocalPath = localPath;
        if (objectStorage.isObjectStorageEnabled()) {
            const cfg = objectStorage.getObjectStorageConfig();
            const audioKey = getS3AudioKey(songmid, ext);
            audioSize = await objectStorage.putFile(audioKey, localPath, objectStorage.getMimeType(ext));
            recordStorageObject(audioKey, "audio", audioSize);
            audioLocalPath = objectStorage.toS3Uri(cfg.bucket, audioKey);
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

        const record: CachedTrackRecord = {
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
        };
        upsertRecord(record);
        if (objectStorage.isObjectStorageEnabled()) {
            await writeTrackMetaSidecar(record);
        }
        existingSongmids.add(songmid);
        importedCount += 1;
        logInfo(TAG, "Imported orphaned audio file into cache index", { songmid, audioLocalPath });
    }

    return importedCount;
}

async function importMissingS3ObjectsIntoIndex(
    existingSongmids: Set<string>,
    s3Objects?: objectStorage.S3ListedObject[],
): Promise<number> {
    if (!objectStorage.isObjectStorageEnabled()) return 0;
    const cfg = objectStorage.getObjectStorageConfig();
    const allObjects = s3Objects ?? await objectStorage.listObjects(objectStorage.buildStorageKey());
    reconcileStorageObjectsFromS3List(allObjects);

    const objectKeySet = new Set(allObjects.map((item) => item.key));
    let importedCount = 0;

    for (const item of allObjects) {
        if (classifyStorageKey(item.key) !== "audio") continue;
        const filename = path.basename(item.key);
        const ext = path.extname(filename).toLowerCase();
        if (!AUDIO_FILE_EXTENSIONS.has(ext)) continue;

        const songmid = path.basename(filename, ext);
        if (!songmid || existingSongmids.has(songmid)) continue;

        const audioUri = objectStorage.toS3Uri(cfg.bucket, item.key);
        const metaKey = getS3MetaKey(songmid);
        let restoredFromSidecar = false;

        if (objectKeySet.has(metaKey)) {
            try {
                const buf = await objectStorage.getObjectBuffer(metaKey);
                if (buf) {
                    const meta = JSON.parse(buf.toString("utf8")) as Partial<TrackMetaSidecar>;
                    const coverKey = meta.coverKey && objectKeySet.has(meta.coverKey) ? meta.coverKey : "";
                    const restored: CachedTrackRecord = {
                        songmid,
                        songname: formatTextField(meta.songname, songmid),
                        singer: formatTextField(meta.singer, "Unknown Artist"),
                        albumname: formatTextField(meta.albumname, "Unknown Album"),
                        albummid: String(meta.albummid || ""),
                        intro: String(meta.intro || ""),
                        audioSourceUrl: String(meta.audioSourceUrl || `${S3_CACHE_AUDIO_SOURCE_PREFIX}${songmid}`),
                        audioLocalPath: audioUri,
                        audioSize: Number(meta.audioSize || item.size || 0),
                        duration: Number(meta.duration || 0),
                        coverSourceUrl: String(meta.coverSourceUrl || ""),
                        coverLocalPath: coverKey ? objectStorage.toS3Uri(cfg.bucket, coverKey) : "",
                        requestedBy: formatTextField(meta.requestedBy, "ObjectStorage"),
                        cachedAt: String(meta.cachedAt || item.lastModified?.toISOString() || nowIso()),
                        lastPlayedAt: String(meta.lastPlayedAt || item.lastModified?.toISOString() || nowIso()),
                    };
                    upsertRecord(restored);
                    existingSongmids.add(songmid);
                    importedCount += 1;
                    restoredFromSidecar = true;
                    logInfo(TAG, "Restored cached track from S3 metadata sidecar", { songmid, audioKey: item.key });
                }
            } catch (error) {
                logWarn(TAG, "Failed to parse S3 track metadata sidecar", {
                    songmid,
                    metaKey,
                    message: (error as Error)?.message,
                });
            }
        }

        if (restoredFromSidecar) continue;

        const fallback = buildFallbackRecordForAudioFile(songmid, audioUri, item.size);
        const freshSong = await resolveFreshSongMetadata(fallback);
        const normalized = normalizeTrackTextFields(freshSong, fallback);
        const albummid = freshSong.albummid || freshSong.album?.mid || "";
        const coverSourceUrl = getCoverSourceUrl({ albummid, album: { mid: albummid } });
        const coverLocalPath = albummid
            ? (await getOrCacheCoverFile(songmid, albummid, { force: true })) || ""
            : "";
        const lyricSnippet = await resolveLyricSnippet(songmid);

        const record: CachedTrackRecord = {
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
        };
        upsertRecord(record);
        await writeTrackMetaSidecar(record);
        existingSongmids.add(songmid);
        importedCount += 1;
        logInfo(TAG, "Imported orphaned S3 audio object into cache index", { songmid, audioKey: item.key });
    }

    return importedCount;
}

export async function hydrateIndexFromS3IfEmpty(): Promise<number> {
    if (!objectStorage.isObjectStorageEnabled()) return 0;
    const countRow = db.prepare("SELECT COUNT(*) AS count FROM cached_tracks").get() as { count: number } | undefined;
    if ((countRow?.count || 0) > 0) return 0;

    if (!startupHydratePromise) {
        startupHydratePromise = (async () => {
            try {
                const imported = await importMissingS3ObjectsIntoIndex(new Set());
                if (imported > 0) {
                    logInfo(TAG, "Hydrated empty index from S3 object storage", { imported });
                }
            } catch (error) {
                logWarn(TAG, "Failed to hydrate index from S3 on startup", {
                    message: (error as Error)?.message,
                });
            }
        })();
    }

    await startupHydratePromise;
    const afterRow = db.prepare("SELECT COUNT(*) AS count FROM cached_tracks").get() as { count: number } | undefined;
    return Number(afterRow?.count || 0);
}

export function enqueueRefreshLibrary(): CacheJobInfo {
    return enqueueJob("refreshLibrary", "all", async () => {
        const records = queryRows("SELECT * FROM cached_tracks");
        logInfo(TAG, "Starting library-wide refresh and rebuilding missing cache files...", { totalTracks: records.length });

        const s3Objects = objectStorage.isObjectStorageEnabled()
            ? await objectStorage.listObjects(objectStorage.buildStorageKey())
            : undefined;
        if (s3Objects) {
            reconcileStorageObjectsFromS3List(s3Objects);
        }

        for (const record of records) {
            await verifyAndRebuildTrackCache(record);
        }

        const existingSongmids = new Set(records.map((record) => record.songmid));
        let importedCount = 0;
        if (objectStorage.isObjectStorageEnabled()) {
            importedCount += await importMissingS3ObjectsIntoIndex(existingSongmids, s3Objects);
        }
        importedCount += await importMissingAudioFilesIntoIndex(existingSongmids);

        logInfo(TAG, "Library refresh completed successfully.", { importedCount });
    });
}

export function getCachedTrackStats(): CachedTrackStats {
    const playableRows = queryRows("SELECT * FROM cached_tracks").filter(isTrackAudioAvailable);
    const totalTracks = playableRows.length;
    const totalAudioSize = playableRows.reduce((sum, record) => sum + Number(record.audioSize || 0), 0);
    const latestCachedAt = playableRows.reduce((latest, record) => (
        record.cachedAt > latest ? record.cachedAt : latest
    ), "");

    const seenLocalCovers = new Set<string>();
    const localCoverSize = playableRows.reduce((sum, record) => {
        if (!fileExists(record.coverLocalPath) || seenLocalCovers.has(record.coverLocalPath)) return sum;
        seenLocalCovers.add(record.coverLocalPath);
        try {
            return sum + fs.statSync(record.coverLocalPath).size;
        } catch {
            return sum;
        }
    }, 0);

    const objCfg = objectStorage.getObjectStorageConfig();
    const s3CoverSize = objCfg.enabled ? getStorageCategorySize("cover") : 0;
    const s3LyricSize = objCfg.enabled ? getStorageCategorySize("lyric") : 0;
    const s3PodcastSize = objCfg.enabled ? getStorageCategorySize("podcast-audio") : 0;

    const totalCoverSize = localCoverSize + s3CoverSize;
    const totalLyricSize = getDirectorySize(LYRIC_DIR) + s3LyricSize;
    const totalPodcastAudioSize = getDirectorySize(PODCAST_AUDIO_DIR) + s3PodcastSize;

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
        storageBackend: objCfg.enabled ? "s3" : "local",
        ...(objCfg.enabled ? { storageBucket: objCfg.bucket } : {}),
    };
}

export function searchCachedTracks(query = "") {
    return searchCachedTracksPage(query, 1, 100);
}

export async function getPodcastTracks(limit = 10000): Promise<PodcastTrackRecord[]> {
    const result = searchCachedTracksPage("", 1, limit);
    const tracks: PodcastTrackRecord[] = [];

    let knownPodcastObjects: Map<string, number> | undefined;
    if (objectStorage.isObjectStorageEnabled()) {
        try {
            const listed = await objectStorage.listObjects(objectStorage.buildStorageKey("podcast-audio"));
            knownPodcastObjects = new Map(listed.map((item) => [item.key, item.size]));
        } catch (error) {
            logWarn(TAG, "Failed to pre-list podcast audio objects from S3", {
                message: (error as Error)?.message,
            });
        }
    }

    for (const track of result.list) {
        let podcastAudio: Awaited<ReturnType<typeof getOrCreatePodcastAudioResource>>;
        try {
            podcastAudio = await getOrCreatePodcastAudioResource(track.songmid, knownPodcastObjects);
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
    ).filter(isTrackAudioAvailable);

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
    if (!record || !isTrackAudioAvailable(record)) {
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
    if (!isTrackAudioAvailable(record)) {
        return null;
    }

    return toPublicRecord(record);
}

export function getCachedAudioResource(songmid: string): StoredResource | null {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record) return null;

    if (objectStorage.isS3Uri(record.audioLocalPath)) {
        if (!objectStorage.isObjectStorageEnabled()) return null;
        const parsed = objectStorage.parseS3Uri(record.audioLocalPath);
        if (!parsed) return null;
        return {
            kind: "s3",
            bucket: parsed.bucket,
            key: parsed.key,
            uri: record.audioLocalPath,
            mimeType: objectStorage.getMimeType(parsed.key),
            size: record.audioSize,
            filename: path.basename(parsed.key),
        };
    }

    if (!fileExists(record.audioLocalPath)) {
        return null;
    }

    return {
        kind: "local",
        filePath: record.audioLocalPath,
        mimeType: objectStorage.getMimeType(record.audioLocalPath),
        size: record.audioSize,
        filename: path.basename(record.audioLocalPath),
    };
}

export async function verifyCachedAudioAvailable(songmid: string): Promise<boolean> {
    const resource = getCachedAudioResource(songmid);
    if (!resource) return false;
    if (resource.kind === "local") return fileExists(resource.filePath);

    try {
        const meta = await objectStorage.headObject(resource.key, resource.bucket);
        if (meta) return true;
        logWarn(TAG, "Cached audio record exists in SQLite but object is missing in S3", {
            songmid,
            key: resource.key,
            bucket: resource.bucket,
        });
        return false;
    } catch (error) {
        logWarn(TAG, "Failed to verify S3 cached audio availability; proceeding with cached reference", {
            songmid,
            key: resource.key,
            message: (error as Error)?.message,
        });
        return true;
    }
}

export function getCachedAudioFile(songmid: string): string | null {
    const resource = getCachedAudioResource(songmid);
    if (!resource) return null;
    return resource.kind === "local" ? resource.filePath : resource.uri;
}

export function getCachedCoverFile(songmid: string): string | null {
    const record = getOne("SELECT * FROM cached_tracks WHERE songmid = ?", [songmid]);
    if (!record || !record.coverLocalPath) return null;

    if (objectStorage.isS3Uri(record.coverLocalPath)) {
        return objectStorage.isObjectStorageEnabled() ? record.coverLocalPath : null;
    }

    return fileExists(record.coverLocalPath) ? record.coverLocalPath : null;
}

export function clearInMemoryJobsForTest(): void {
    cacheJobs.clear();
    jobKeys.clear();
    jobQueue.length = 0;
    workerMap.clear();
    podcastTranscodeJobs.clear();
    startupHydratePromise = null;
}
