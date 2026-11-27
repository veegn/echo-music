import { logError, logInfo, logWarn } from "../logger.js";
import { RoomPlaybackSong, Song } from "../types.js";
import * as musicCacheService from "./music-cache.service.js";
import * as qqMusicService from "./qqmusic.service.js";

const TAG = "PlaybackService";
const SESSION_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const PRESENCE_TTL_MS = 30 * 1000;

interface PlaybackSession {
    currentSong: RoomPlaybackSong | null;
    currentRequestSeq: number;
    lastAccessedAt: number;
}

const DEFAULT_CLIENT_ID = "default";
const sessions = new Map<string, PlaybackSession>();
let lastSessionPruneAt = 0;
let publicCurrentSong: RoomPlaybackSong | null = null;
let publicCurrentOwnerClientId = "";
let publicCurrentSeq = 0;

type RoomEventListener = () => void;
type ClientPresence = {
    lastSeenAt: number;
    listening: boolean;
    previewOnly: boolean;
};

const roomEventListeners = new Set<RoomEventListener>();
const clientPresence = new Map<string, ClientPresence>();

export type ResolvePlaybackResult =
    | { ok: true; playUrl: string }
    | { ok: false; reason: "superseded" | "failed"; message?: string };

function getSession(clientId = DEFAULT_CLIENT_ID): PlaybackSession {
    const key = clientId || DEFAULT_CLIENT_ID;
    pruneExpiredSessions(key);
    let session = sessions.get(key);
    if (!session) {
        session = {
            currentSong: null,
            currentRequestSeq: 0,
            lastAccessedAt: Date.now(),
        };
        sessions.set(key, session);
    }
    session.lastAccessedAt = Date.now();
    return session;
}

function pruneExpiredSessions(activeKey: string): void {
    const now = Date.now();
    if (now - lastSessionPruneAt < SESSION_PRUNE_INTERVAL_MS) return;
    lastSessionPruneAt = now;
    for (const [key, session] of sessions) {
        if (key !== activeKey && now - session.lastAccessedAt > SESSION_IDLE_TTL_MS) {
            sessions.delete(key);
        }
    }
}

export function getCurrentSong(clientId = DEFAULT_CLIENT_ID): RoomPlaybackSong | null {
    return getSession(clientId).currentSong;
}

function emitRoomEvent(): void {
    for (const listener of roomEventListeners) {
        try {
            listener();
        } catch (error) {
            logWarn(TAG, "Room event listener failed", { message: (error as Error)?.message });
        }
    }
}

export function subscribeRoomEvents(listener: RoomEventListener): () => void {
    roomEventListeners.add(listener);
    return () => roomEventListeners.delete(listener);
}

function prunePresence(): void {
    const now = Date.now();
    for (const [clientId, presence] of clientPresence) {
        if (now - presence.lastSeenAt > PRESENCE_TTL_MS) {
            clientPresence.delete(clientId);
        }
    }
}

export function updateClientPresence(
    clientId = DEFAULT_CLIENT_ID,
    state: { listening?: boolean; previewOnly?: boolean } = {},
): void {
    prunePresence();
    clientPresence.set(clientId || DEFAULT_CLIENT_ID, {
        lastSeenAt: Date.now(),
        listening: Boolean(state.listening),
        previewOnly: Boolean(state.previewOnly),
    });
    emitRoomEvent();
}

export function getPresenceStats() {
    prunePresence();
    const values = Array.from(clientPresence.values());
    return {
        online: values.length,
        listening: values.filter((item) => item.listening).length,
        previewing: values.filter((item) => !item.listening && item.previewOnly).length,
    };
}

export function getPublicCurrentSong(): RoomPlaybackSong | null {
    return publicCurrentSong;
}

function publishPublicCurrentSong(clientId: string, song: RoomPlaybackSong): void {
    publicCurrentSeq += 1;
    const now = Date.now();
    song.roomSeq = publicCurrentSeq;
    song.roomStartedAt = now;
    publicCurrentSong = { ...song };
    publicCurrentOwnerClientId = clientId || DEFAULT_CLIENT_ID;
    emitRoomEvent();
}

export function clearCurrentSong(clientId = DEFAULT_CLIENT_ID): void {
    const session = getSession(clientId);
    session.currentRequestSeq += 1;
    if (publicCurrentOwnerClientId === (clientId || DEFAULT_CLIENT_ID)) {
        publicCurrentSong = null;
        publicCurrentOwnerClientId = "";
        publicCurrentSeq += 1;
        emitRoomEvent();
    }
    session.currentSong = null;
}

export function isCurrentSong(clientId: string, songmid: string): boolean {
    const session = getSession(clientId);
    return !!songmid && session.currentSong?.songmid === songmid && !!session.currentSong.playUrl;
}

export function normalizeIncomingSong(song: any, requestedBy = "User"): Song {
    return {
        ...song,
        id: song.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        songmid: song.songmid || song.mid || "",
        songname: song.songname || song.name || song.title || "",
        singer: formatSinger(song.singer || song.singer_name || song.artist_name),
        albumname: song.albumname || song.album?.title || song.album?.name || "Unknown Album",
        albummid: song.albummid || (song.album && song.album.mid) || "",
        requestedBy,
    };
}

function formatSinger(singer: unknown): string {
    if (Array.isArray(singer)) {
        return singer.map((s: any) => formatSinger(s)).filter(Boolean).join(" / ") || "Unknown Artist";
    }
    if (typeof singer === "string") return singer;
    if (singer && typeof singer === "object") {
        const value = singer as Record<string, unknown>;
        const name = value.name || value.title || value.singer_name || value.artist_name || value.mid;
        return typeof name === "string" && name.trim() ? name : "Unknown Artist";
    }
    return "Unknown Artist";
}

/**
 * 解析 QQ Music CDN URL 或本地缓存 URL，并返回浏览器可直接加载的音频地址。
 */
export async function resolveDirectPlayback(
    clientId: string,
    song: any,
    cookie?: string | null,
): Promise<ResolvePlaybackResult> {
    const session = getSession(clientId);
    const requestSeq = ++session.currentRequestSeq;
    const normalized = normalizeIncomingSong(song);
    session.currentSong = { ...normalized };

    const songmid = normalized.songmid;
    if (!songmid) return { ok: false, reason: "failed" };

    try {
        const hasCachedAudio = await musicCacheService.verifyCachedAudioAvailable(songmid);
        if (requestSeq !== session.currentRequestSeq) {
            logInfo(TAG, "Ignoring stale playback resolution", { clientId, songmid });
            return { ok: false, reason: "superseded" };
        }
        if (hasCachedAudio) {
            session.currentSong.sourceUrl = `/api/offline-library/audio/${songmid}`;
            session.currentSong.playQuality = "local-cache";
            session.currentSong.playUrl = session.currentSong.sourceUrl;
            publishPublicCurrentSong(clientId, session.currentSong);

            logInfo(TAG, "Using cached audio for playback", {
                clientId,
                songmid,
                playUrl: session.currentSong.playUrl,
            });

            return { ok: true, playUrl: session.currentSong.playUrl };
        }

        const { result, playableUrl, quality } = await qqMusicService.resolveSongPlayback(songmid, cookie ?? null);
        if (requestSeq !== session.currentRequestSeq) {
            logInfo(TAG, "Ignoring stale playback resolution", { clientId, songmid });
            return { ok: false, reason: "superseded" };
        }
        if (!playableUrl) {
            logWarn(TAG, "Resolved playback did not include a playable URL", {
                songmid,
                quality: quality ?? null,
                resultCode: result?.data?.code ?? result?.code ?? null,
                resultMessage: result?.data?.msg || result?.data?.message || result?.msg || result?.message || null,
            });
            return {
                ok: false,
                reason: "failed",
                message: "QQ Music did not return a playable URL. Try binding a valid QQ Music cookie or choose a cached offline track.",
            };
        }

        session.currentSong.sourceUrl = playableUrl;
        session.currentSong.playQuality = quality ?? undefined;
        session.currentSong.playUrl = playableUrl;
        publishPublicCurrentSong(clientId, session.currentSong);

        logInfo(TAG, "Resolved direct playback URL", {
            clientId,
            songmid,
            quality: quality ?? null,
        });

        return { ok: true, playUrl: session.currentSong.playUrl };
    } catch (err) {
        logError(TAG, "Failed to resolve playback", err as Error, { clientId, songmid });
        return requestSeq !== session.currentRequestSeq
            ? { ok: false, reason: "superseded" }
            : { ok: false, reason: "failed", message: (err as Error)?.message || "Failed to resolve playback" };
    }
}

/**
 * 缓存当前播放的歌曲到离线曲库。
 */
export function cacheSong(song: any, sourceUrl: string): void {
    musicCacheService.cachePlayedSong(song, sourceUrl).catch((error) => {
        logError(TAG, "Failed to cache song", error, { songmid: song.songmid });
    });
}
