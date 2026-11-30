import { logError, logInfo, logWarn } from "../logger.js";
import { RoomPlaybackSong, Song } from "../types.js";
import * as musicCacheService from "./music-cache.service.js";
import * as qqMusicService from "./qqmusic.service.js";

const TAG = "PlaybackService";
const SESSION_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const PRESENCE_TTL_MS = 30 * 1000;
const SAFE_ROOM_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

interface PlaybackSession {
    currentSong: RoomPlaybackSong | null;
    currentRequestSeq: number;
    lastAccessedAt: number;
}

type RoomEventListener = () => void;
type ClientPresence = {
    lastSeenAt: number;
    listening: boolean;
    previewOnly: boolean;
};

export interface PresenceStats {
    online: number;
    listening: number;
    previewing: number;
}

interface PlaybackRoom {
    roomId: string;
    currentSong: RoomPlaybackSong | null;
    ownerClientId: string;
    seq: number;
    listeners: Set<RoomEventListener>;
    presence: Map<string, ClientPresence>;
    lastAccessedAt: number;
}

const DEFAULT_CLIENT_ID = "default";
const sessions = new Map<string, PlaybackSession>();
const rooms = new Map<string, PlaybackRoom>();
let lastSessionPruneAt = 0;

export type ResolvePlaybackResult =
    | { ok: true; playUrl: string }
    | { ok: false; reason: "superseded" | "failed"; message?: string };

export function normalizeRoomId(raw?: unknown): string {
    const value = typeof raw === "string" ? raw.trim() : "";
    return SAFE_ROOM_ID_RE.test(value) ? value : "";
}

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
    for (const [roomId, room] of rooms) {
        if (
            room.listeners.size === 0 &&
            room.presence.size === 0 &&
            now - room.lastAccessedAt > SESSION_IDLE_TTL_MS
        ) {
            rooms.delete(roomId);
        }
    }
}

function getRoom(roomId: string, createIfMissing = false): PlaybackRoom | null {
    const normalized = normalizeRoomId(roomId);
    if (!normalized) return null;
    let room = rooms.get(normalized);
    if (!room && createIfMissing) {
        room = {
            roomId: normalized,
            currentSong: null,
            ownerClientId: "",
            seq: 0,
            listeners: new Set(),
            presence: new Map(),
            lastAccessedAt: Date.now(),
        };
        rooms.set(normalized, room);
    }
    if (room) {
        room.lastAccessedAt = Date.now();
    }
    return room ?? null;
}

export function getCurrentSong(clientId = DEFAULT_CLIENT_ID): RoomPlaybackSong | null {
    return getSession(clientId).currentSong;
}

function emitRoomEvent(roomId: string): void {
    const room = getRoom(roomId);
    if (!room) return;
    for (const listener of room.listeners) {
        try {
            listener();
        } catch (error) {
            logWarn(TAG, "Room event listener failed", { roomId, message: (error as Error)?.message });
        }
    }
}

export function subscribeRoomEvents(roomId: string, listener: RoomEventListener): () => void {
    const room = getRoom(roomId, true);
    if (!room) {
        return () => {};
    }
    room.listeners.add(listener);
    return () => {
        room.listeners.delete(listener);
        room.lastAccessedAt = Date.now();
    };
}

function computePresenceStats(room: PlaybackRoom): PresenceStats {
    const values = Array.from(room.presence.values());
    return {
        online: values.length,
        listening: values.filter((item) => item.listening).length,
        previewing: values.filter((item) => !item.listening && item.previewOnly).length,
    };
}

function prunePresence(room: PlaybackRoom): boolean {
    const now = Date.now();
    let changed = false;
    for (const [clientId, presence] of room.presence) {
        if (now - presence.lastSeenAt > PRESENCE_TTL_MS) {
            room.presence.delete(clientId);
            changed = true;
        }
    }
    return changed;
}

export function updateClientPresence(
    clientId = DEFAULT_CLIENT_ID,
    state: { listening?: boolean; previewOnly?: boolean } = {},
    roomId = "",
): PresenceStats {
    const room = getRoom(roomId, true);
    if (!room) {
        return { online: 0, listening: 0, previewing: 0 };
    }
    const before = computePresenceStats(room);
    prunePresence(room);
    room.presence.set(clientId || DEFAULT_CLIENT_ID, {
        lastSeenAt: Date.now(),
        listening: Boolean(state.listening),
        previewOnly: Boolean(state.previewOnly),
    });
    const after = computePresenceStats(room);
    if (
        before.online !== after.online ||
        before.listening !== after.listening ||
        before.previewing !== after.previewing
    ) {
        emitRoomEvent(room.roomId);
    }
    return after;
}

export function getPresenceStats(roomId = ""): PresenceStats {
    const room = getRoom(roomId);
    if (!room) {
        return { online: 0, listening: 0, previewing: 0 };
    }
    const expiredAny = prunePresence(room);
    const stats = computePresenceStats(room);
    if (expiredAny) {
        emitRoomEvent(room.roomId);
    }
    return stats;
}

export function getRoomCurrentSong(roomId = ""): RoomPlaybackSong | null {
    return getRoom(roomId)?.currentSong ?? null;
}

function publishRoomCurrentSong(roomId: string, clientId: string, song: RoomPlaybackSong): void {
    const room = getRoom(roomId, true);
    if (!room) return;
    room.seq += 1;
    const now = Date.now();
    song.roomSeq = room.seq;
    song.roomStartedAt = now;
    room.currentSong = { ...song };
    room.ownerClientId = clientId || DEFAULT_CLIENT_ID;
    emitRoomEvent(room.roomId);
}

export function clearCurrentSong(clientId = DEFAULT_CLIENT_ID, roomId = ""): void {
    const session = getSession(clientId);
    session.currentRequestSeq += 1;
    const room = getRoom(roomId);
    if (room && room.ownerClientId === (clientId || DEFAULT_CLIENT_ID)) {
        room.currentSong = null;
        room.ownerClientId = "";
        room.seq += 1;
        emitRoomEvent(room.roomId);
    }
    session.currentSong = null;
}

export function isCurrentSong(clientId: string, songmid: string, roomId = ""): boolean {
    const session = getSession(clientId);
    if (!songmid || session.currentSong?.songmid !== songmid || !session.currentSong.playUrl) {
        return false;
    }
    const normalizedRoom = normalizeRoomId(roomId);
    if (!normalizedRoom) return true;
    const roomSong = getRoomCurrentSong(normalizedRoom);
    return roomSong?.songmid === songmid && roomSong?.playUrl === session.currentSong.playUrl;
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
 * 若传入 roomId，则同步发布到对应“一起听”房间；未传入时仅更新当前客户端独立会话。
 */
export async function resolveDirectPlayback(
    clientId: string,
    song: any,
    cookie?: string | null,
    roomId = "",
): Promise<ResolvePlaybackResult> {
    const session = getSession(clientId);
    const requestSeq = ++session.currentRequestSeq;
    const normalized = normalizeIncomingSong(song);
    session.currentSong = { ...normalized };
    const normalizedRoomId = normalizeRoomId(roomId);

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
            if (normalizedRoomId) {
                publishRoomCurrentSong(normalizedRoomId, clientId, session.currentSong);
            }

            logInfo(TAG, "Using cached audio for playback", {
                clientId,
                roomId: normalizedRoomId || undefined,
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
        if (normalizedRoomId) {
            publishRoomCurrentSong(normalizedRoomId, clientId, session.currentSong);
        }

        logInfo(TAG, "Resolved direct playback URL", {
            clientId,
            roomId: normalizedRoomId || undefined,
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
