import { logError, logInfo, logWarn } from "../logger.js";
import {
    PublicQueuedSong,
    RoomMode,
    RoomPlaybackSong,
    RoomPlaybackStatus,
    Song,
} from "../types.js";
import * as audioSourceRegistry from "./audio-source-registry.service.js";
import type { CachePlaybackOptions } from "./audio-source.shared.js";
import * as musicCacheService from "./music-cache.service.js";

const TAG = "PlaybackService";
const SESSION_IDLE_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const PRESENCE_TTL_MS = 30 * 1000;
const SAFE_ROOM_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const MAX_ROOM_QUEUE_SIZE = 100;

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

interface InternalQueuedSong extends PublicQueuedSong {
    cookie?: string | null;
}

interface PlaybackRoom {
    roomId: string;
    creatorClientId: string;
    hostClientId: string;
    mode: RoomMode;
    currentSong: RoomPlaybackSong | null;
    ownerClientId: string;
    status: RoomPlaybackStatus;
    anchorPositionSec: number;
    anchorServerTimeMs: number;
    playbackRate: number;
    trackSeq: number;
    seq: number;
    queue: InternalQueuedSong[];
    listeners: Map<RoomEventListener, string>;
    presence: Map<string, ClientPresence>;
    lastAccessedAt: number;
}

export interface RoomSnapshot {
    roomId: string;
    hostClientId: string;
    isHost: boolean;
    canTakeover: boolean;
    mode: RoomMode;
    status: RoomPlaybackStatus;
    anchorPositionSec: number;
    anchorServerTimeMs: number;
    playbackRate: number;
    seq: number;
    queue: PublicQueuedSong[];
}

const DEFAULT_CLIENT_ID = "default";
const sessions = new Map<string, PlaybackSession>();
const rooms = new Map<string, PlaybackRoom>();
let lastSessionPruneAt = 0;

export type { CachePlaybackOptions };

export type ResolvePlaybackResult =
    | {
        ok: true;
        playUrl: string;
        cacheOptions?: CachePlaybackOptions;
        authAlerts?: audioSourceRegistry.PlatformAuthAlert[];
    }
    | {
        ok: false;
        reason: "superseded" | "failed" | "forbidden";
        message?: string;
        authAlerts?: audioSourceRegistry.PlatformAuthAlert[];
    };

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
            creatorClientId: "",
            hostClientId: "",
            mode: "collaborative",
            currentSong: null,
            ownerClientId: "",
            status: "playing",
            anchorPositionSec: 0,
            anchorServerTimeMs: Date.now(),
            playbackRate: 1,
            trackSeq: 0,
            seq: 0,
            queue: [],
            listeners: new Map(),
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

function ensureRoomHost(room: PlaybackRoom, candidateClientId?: string): boolean {
    const cleanCandidate = candidateClientId || "";
    if (room.hostClientId) {
        const hasHostPresence = room.presence.has(room.hostClientId);
        const hasHostListener = Array.from(room.listeners.values()).includes(room.hostClientId);
        if (hasHostPresence || hasHostListener || room.presence.size === 0) {
            return false;
        }
    }

    const nextFromPresence = Array.from(room.presence.keys()).find(Boolean);
    const nextFromListeners = Array.from(room.listeners.values()).find(Boolean);
    const nextHost = nextFromPresence || nextFromListeners || cleanCandidate;
    if (!nextHost || nextHost === room.hostClientId) {
        return false;
    }
    room.hostClientId = nextHost;
    return true;
}

function toPublicQueue(queue: InternalQueuedSong[]): PublicQueuedSong[] {
    return queue.map(({ cookie: _cookie, ...rest }) => rest);
}

export function toPublicSong(song: RoomPlaybackSong | null | undefined): Omit<RoomPlaybackSong, "sourceUrl"> | null {
    if (!song) return null;
    const { sourceUrl: _sourceUrl, ...publicSong } = song;
    return publicSong;
}

export function findSongMetadataByMid(songmid: string): Pick<Song, "songmid" | "songname" | "singer" | "albumname" | "interval"> | null {
    const cleanMid = String(songmid || "").trim();
    if (!cleanMid) return null;
    for (const room of rooms.values()) {
        if (room.currentSong?.songmid === cleanMid && room.currentSong.songname) {
            return {
                songmid: cleanMid,
                songname: room.currentSong.songname,
                singer: room.currentSong.singer,
                albumname: room.currentSong.albumname,
                interval: room.currentSong.interval,
            };
        }
    }
    for (const session of sessions.values()) {
        if (session.currentSong?.songmid === cleanMid && session.currentSong.songname) {
            return {
                songmid: cleanMid,
                songname: session.currentSong.songname,
                singer: session.currentSong.singer,
                albumname: session.currentSong.albumname,
                interval: session.currentSong.interval,
            };
        }
    }
    const cached = musicCacheService.getCachedTrack(cleanMid);
    if (cached) {
        return {
            songmid: cleanMid,
            songname: cached.songname,
            singer: cached.singer,
            albumname: cached.albumname,
            interval: cached.duration,
        };
    }
    return null;
}

function canClientTakeoverRoom(room: PlaybackRoom, cleanClientId: string): boolean {
    if (room.hostClientId && room.hostClientId === cleanClientId) return false;
    if (room.mode !== "host-only" || !room.hostClientId || room.creatorClientId === cleanClientId) {
        return true;
    }
    const hasHostPresence = room.presence.has(room.hostClientId);
    const hasHostListener = Array.from(room.listeners.values()).includes(room.hostClientId);
    return !(hasHostPresence || hasHostListener);
}

export function getRoomSnapshot(roomId: string, clientId = DEFAULT_CLIENT_ID): RoomSnapshot | null {
    const room = getRoom(roomId);
    if (!room) return null;
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    return {
        roomId: room.roomId,
        hostClientId: room.hostClientId,
        isHost: Boolean(room.hostClientId && room.hostClientId === cleanClientId),
        canTakeover: canClientTakeoverRoom(room, cleanClientId),
        mode: room.mode,
        status: room.status,
        anchorPositionSec: room.anchorPositionSec,
        anchorServerTimeMs: room.anchorServerTimeMs,
        playbackRate: room.playbackRate,
        seq: room.seq,
        queue: toPublicQueue(room.queue),
    };
}

export function getCurrentSong(clientId = DEFAULT_CLIENT_ID): RoomPlaybackSong | null {
    return getSession(clientId).currentSong;
}

function emitRoomEvent(roomId: string): void {
    const room = getRoom(roomId);
    if (!room) return;
    for (const listener of room.listeners.keys()) {
        try {
            listener();
        } catch (error) {
            logWarn(TAG, "Room event listener failed", { roomId, message: (error as Error)?.message });
        }
    }
}

function assignInitialRoomHost(room: PlaybackRoom, clientId: string): void {
    if (!clientId) return;
    if (!room.creatorClientId) {
        room.creatorClientId = clientId;
    }
    if (!room.hostClientId) {
        room.hostClientId = clientId;
    }
}

export function subscribeRoomEvents(
    roomId: string,
    listener: RoomEventListener,
    clientId = DEFAULT_CLIENT_ID,
): () => void {
    const room = getRoom(roomId, true);
    if (!room) {
        return () => {};
    }
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    room.listeners.set(listener, cleanClientId);
    assignInitialRoomHost(room, cleanClientId);
    if (!room.presence.has(cleanClientId)) {
        room.presence.set(cleanClientId, {
            lastSeenAt: Date.now(),
            listening: false,
            previewOnly: Boolean(room.currentSong),
        });
        emitRoomEvent(room.roomId);
    }
    return () => {
        room.listeners.delete(listener);
        room.lastAccessedAt = Date.now();
        const stillListeningOnOtherTab = Array.from(room.listeners.values()).includes(cleanClientId);
        if (!stillListeningOnOtherTab && room.presence.has(cleanClientId)) {
            room.presence.delete(cleanClientId);
            if (room.hostClientId === cleanClientId) {
                room.hostClientId = "";
                ensureRoomHost(room);
            }
            emitRoomEvent(room.roomId);
        }
    };
}

export function touchRoomClientPresence(roomId: string, clientId = DEFAULT_CLIENT_ID): void {
    const room = getRoom(roomId);
    if (!room) return;
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    const existing = room.presence.get(cleanClientId);
    if (existing) {
        existing.lastSeenAt = Date.now();
    }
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
    const activeListenerClients = new Set(room.listeners.values());
    let changed = false;
    for (const [clientId, presence] of room.presence) {
        if (activeListenerClients.has(clientId)) {
            presence.lastSeenAt = now;
            continue;
        }
        if (now - presence.lastSeenAt > PRESENCE_TTL_MS) {
            room.presence.delete(clientId);
            changed = true;
        }
    }
    if (changed && room.hostClientId && !room.presence.has(room.hostClientId)) {
        room.hostClientId = "";
        ensureRoomHost(room);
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
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    const before = computePresenceStats(room);
    const prevHost = room.hostClientId;
    prunePresence(room);
    const isListening = Boolean(state.listening);
    room.presence.set(cleanClientId, {
        lastSeenAt: Date.now(),
        listening: isListening,
        previewOnly: Boolean(state.previewOnly),
    });
    if (isListening && room.currentSong) {
        getSession(cleanClientId).currentSong = { ...room.currentSong };
    }
    assignInitialRoomHost(room, cleanClientId);
    ensureRoomHost(room, cleanClientId);
    const after = computePresenceStats(room);
    if (
        prevHost !== room.hostClientId ||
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

export function leaveRoom(clientId = DEFAULT_CLIENT_ID, roomId = ""): void {
    const room = getRoom(roomId);
    if (!room) return;
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    const hadPresence = room.presence.delete(cleanClientId);
    let hostChanged = false;
    if (room.hostClientId === cleanClientId) {
        room.hostClientId = "";
        ensureRoomHost(room);
        hostChanged = true;
    }
    if (hadPresence || hostChanged) {
        emitRoomEvent(room.roomId);
    }
}

export function getRoomCurrentSong(roomId = ""): RoomPlaybackSong | null {
    return getRoom(roomId)?.currentSong ?? null;
}

function publishRoomCurrentSong(
    roomId: string,
    clientId: string,
    song: RoomPlaybackSong,
    options: { initialPositionSec?: number; status?: RoomPlaybackStatus } = {},
): void {
    const room = getRoom(roomId, true);
    if (!room) return;
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    const position = Math.max(0, Number(options.initialPositionSec) || 0);
    const status: RoomPlaybackStatus = options.status === "paused" ? "paused" : "playing";
    const now = Date.now();

    room.trackSeq += 1;
    room.seq += 1;
    song.roomSeq = room.trackSeq;
    song.roomStartedAt = status === "playing" ? now - Math.round(position * 1000) : now;
    room.currentSong = { ...song };
    room.ownerClientId = cleanClientId;
    assignInitialRoomHost(room, cleanClientId);
    // Keep synced active room listeners aligned on track transitions so previewOnly does not regress to true
    for (const [memberClientId, presence] of room.presence) {
        if (presence.listening && memberClientId !== cleanClientId) {
            getSession(memberClientId).currentSong = { ...room.currentSong };
        }
    }
    room.status = status;
    room.anchorPositionSec = position;
    room.anchorServerTimeMs = now;
    room.playbackRate = 1;
    emitRoomEvent(room.roomId);
}

export function syncRoomPlayback(
    clientId: string,
    roomId: string,
    action: "pause" | "resume" | "seek",
    positionSec = 0,
): { ok: true; room: RoomSnapshot } | { ok: false; status: number; message: string } {
    const room = getRoom(roomId);
    if (!room || !room.currentSong) {
        return { ok: false, status: 404, message: "房间暂无正在播放的歌曲" };
    }
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    if (room.hostClientId && room.hostClientId !== cleanClientId) {
        return { ok: false, status: 403, message: "仅房主可以控制房间播放进度与暂停" };
    }

    const clampedPos = Math.max(0, Number.isFinite(positionSec) ? positionSec : 0);
    const now = Date.now();
    if (action === "pause") {
        room.status = "paused";
    } else if (action === "resume") {
        room.status = "playing";
    }
    room.anchorPositionSec = clampedPos;
    room.anchorServerTimeMs = now;
    room.playbackRate = 1;
    room.seq += 1;
    if (room.currentSong) {
        room.currentSong.roomStartedAt =
            room.status === "playing" ? now - Math.round(clampedPos * 1000) : now;
    }
    emitRoomEvent(room.roomId);
    return { ok: true, room: getRoomSnapshot(room.roomId, cleanClientId)! };
}

export function setRoomMode(
    clientId: string,
    roomId: string,
    mode: RoomMode,
): { ok: true; room: RoomSnapshot } | { ok: false; status: number; message: string } {
    const room = getRoom(roomId, true);
    if (!room) {
        return { ok: false, status: 400, message: "无效的房间号" };
    }
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    assignInitialRoomHost(room, cleanClientId);
    if (room.hostClientId !== cleanClientId) {
        return { ok: false, status: 403, message: "仅房主可以切换房间点歌模式" };
    }
    room.mode = mode === "host-only" ? "host-only" : "collaborative";
    emitRoomEvent(room.roomId);
    return { ok: true, room: getRoomSnapshot(room.roomId, cleanClientId)! };
}

export function takeoverRoomHost(
    clientId: string,
    roomId: string,
): { ok: true; room: RoomSnapshot } | { ok: false; status: number; message: string } {
    const room = getRoom(roomId, true);
    if (!room) {
        return { ok: false, status: 400, message: "无效的房间号" };
    }
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    prunePresence(room);
    if (
        room.mode === "host-only" &&
        room.hostClientId &&
        room.hostClientId !== cleanClientId &&
        room.creatorClientId !== cleanClientId
    ) {
        const hasHostPresence = room.presence.has(room.hostClientId);
        const hasHostListener = Array.from(room.listeners.values()).includes(room.hostClientId);
        if (hasHostPresence || hasHostListener) {
            return { ok: false, status: 403, message: "仅房主控制模式下无法接管在线房主" };
        }
    }
    assignInitialRoomHost(room, cleanClientId);
    room.hostClientId = cleanClientId;
    if (room.currentSong) {
        room.ownerClientId = cleanClientId;
    }
    emitRoomEvent(room.roomId);
    return { ok: true, room: getRoomSnapshot(room.roomId, cleanClientId)! };
}

export function enqueueRoomSong(
    clientId: string,
    roomId: string,
    rawSong: any,
    options: { playNext?: boolean; cookie?: string | null } = {},
):
    | { ok: true; startedImmediately: boolean; positionInQueue: number; room: RoomSnapshot }
    | { ok: false; status: number; message: string } {
    const room = getRoom(roomId, true);
    if (!room) {
        return { ok: false, status: 400, message: "无效的房间号" };
    }
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    assignInitialRoomHost(room, cleanClientId);
    const isHost = room.hostClientId === cleanClientId;
    if (room.mode === "host-only" && !isHost) {
        return { ok: false, status: 403, message: "当前房间为仅房主点歌模式" };
    }
    if (!rawSong?.songmid) {
        return { ok: false, status: 400, message: "songmid is required" };
    }
    if (room.queue.length >= MAX_ROOM_QUEUE_SIZE) {
        return { ok: false, status: 400, message: `房间队列已满（最多 ${MAX_ROOM_QUEUE_SIZE} 首）` };
    }

    const normalized = normalizeIncomingSong(rawSong, isHost ? "房主" : "成员");
    const queued: InternalQueuedSong = {
        ...normalized,
        queueId: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        addedByClientId: cleanClientId,
        addedAt: Date.now(),
        cookie: options.cookie ?? null,
    };

    if (options.playNext && isHost) {
        room.queue.unshift(queued);
    } else {
        room.queue.push(queued);
    }

    const positionInQueue = options.playNext && isHost ? 1 : room.queue.length;
    emitRoomEvent(room.roomId);

    return {
        ok: true,
        startedImmediately: false,
        positionInQueue,
        room: getRoomSnapshot(room.roomId, cleanClientId)!,
    };
}

export function manageRoomQueue(
    clientId: string,
    roomId: string,
    action: "remove" | "promote" | "clear",
    queueId = "",
): { ok: true; room: RoomSnapshot } | { ok: false; status: number; message: string } {
    const room = getRoom(roomId);
    if (!room) {
        return { ok: false, status: 404, message: "房间不存在" };
    }
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    const isHost = room.hostClientId === cleanClientId;

    if (action === "clear") {
        if (!isHost) {
            return { ok: false, status: 403, message: "仅房主可以清空队列" };
        }
        room.queue = [];
        emitRoomEvent(room.roomId);
        return { ok: true, room: getRoomSnapshot(room.roomId, cleanClientId)! };
    }

    const index = room.queue.findIndex((item) => item.queueId === queueId);
    if (index === -1) {
        return { ok: false, status: 404, message: "队列歌曲不存在" };
    }
    const item = room.queue[index];

    if (action === "remove") {
        if (!isHost && item.addedByClientId !== cleanClientId) {
            return { ok: false, status: 403, message: "只能移出自己点的歌曲" };
        }
        room.queue.splice(index, 1);
        emitRoomEvent(room.roomId);
        return { ok: true, room: getRoomSnapshot(room.roomId, cleanClientId)! };
    }

    if (!isHost && room.mode === "host-only") {
        return { ok: false, status: 403, message: "仅房主可以调整队列顺序" };
    }
    room.queue.splice(index, 1);
    room.queue.unshift(item);
    emitRoomEvent(room.roomId);
    return { ok: true, room: getRoomSnapshot(room.roomId, cleanClientId)! };
}

export function shiftNextQueuedSong(
    clientId: string,
    roomId: string,
):
    | { ok: true; track: InternalQueuedSong | null }
    | { ok: false; status: number; message: string } {
    const room = getRoom(roomId);
    if (!room) {
        return { ok: true, track: null };
    }
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    const isHost = !room.hostClientId || room.hostClientId === cleanClientId;
    if (!isHost && room.mode === "host-only") {
        return { ok: false, status: 403, message: "仅房主可以切下一首" };
    }
    const nextTrack = room.queue.shift() ?? null;
    if (nextTrack) {
        emitRoomEvent(room.roomId);
    }
    return { ok: true, track: nextTrack };
}

export function clearCurrentSong(clientId = DEFAULT_CLIENT_ID, roomId = ""): void {
    const session = getSession(clientId);
    session.currentRequestSeq += 1;
    const room = getRoom(roomId);
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    if (
        room &&
        (room.ownerClientId === cleanClientId || room.hostClientId === cleanClientId)
    ) {
        room.currentSong = null;
        room.ownerClientId = "";
        room.status = "paused";
        room.anchorPositionSec = 0;
        room.anchorServerTimeMs = Date.now();
        room.trackSeq += 1;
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
    options: { initialPositionSec?: number; status?: RoomPlaybackStatus } = {},
): Promise<ResolvePlaybackResult> {
    const cleanClientId = clientId || DEFAULT_CLIENT_ID;
    const normalizedRoomId = normalizeRoomId(roomId);
    if (normalizedRoomId) {
        const room = getRoom(normalizedRoomId, true);
        if (room) {
            assignInitialRoomHost(room, cleanClientId);
            if (room.mode === "host-only" && room.hostClientId !== cleanClientId) {
                return {
                    ok: false,
                    reason: "forbidden",
                    message: "当前房间为仅房主点歌模式",
                };
            }
        }
    }

    const session = getSession(cleanClientId);
    const requestSeq = ++session.currentRequestSeq;
    const normalized = normalizeIncomingSong(song);
    session.currentSong = {
        ...normalized,
        playSource: undefined,
        playSourceLabel: undefined,
    };

    const songmid = normalized.songmid;
    if (!songmid) return { ok: false, reason: "failed" };

    try {
        const resolved = await audioSourceRegistry.resolveAudioWithFallback(
            {
                clientId: cleanClientId,
                roomId: normalizedRoomId,
                song: normalized,
                cookie: cookie ?? null,
            },
            () => requestSeq !== session.currentRequestSeq,
        );

        if (resolved.ok === false) {
            if (resolved.reason === "superseded") {
                logInfo(TAG, "Ignoring stale playback resolution", { clientId: cleanClientId, songmid });
                return { ok: false, reason: "superseded" };
            }
            return {
                ok: false,
                reason: "failed",
                message: resolved.message,
                ...(resolved.authAlerts?.length ? { authAlerts: resolved.authAlerts } : {}),
            };
        }

        session.currentSong.sourceUrl = resolved.sourceUrl;
        session.currentSong.playQuality = resolved.playQuality;
        session.currentSong.playSource = resolved.providerId;
        session.currentSong.playSourceLabel = resolved.providerLabel;
        session.currentSong.playUrl = resolved.playUrl;
        if (!Number(session.currentSong.interval || 0) && Number(resolved.durationSec || 0) > 0) {
            session.currentSong.interval = Number(resolved.durationSec);
        }
        if (normalizedRoomId) {
            publishRoomCurrentSong(normalizedRoomId, cleanClientId, session.currentSong, options);
        }

        logInfo(TAG, "Resolved playback URL", {
            provider: resolved.providerId,
            clientId: cleanClientId,
            roomId: normalizedRoomId || undefined,
            songmid,
            quality: session.currentSong.playQuality ?? null,
        });

        return {
            ok: true,
            playUrl: resolved.playUrl,
            cacheOptions: resolved.cacheOptions,
            ...(resolved.authAlerts?.length ? { authAlerts: resolved.authAlerts } : {}),
        };
    } catch (err) {
        logError(TAG, "Failed to resolve playback", err as Error, { clientId: cleanClientId, songmid });
        return requestSeq !== session.currentRequestSeq
            ? { ok: false, reason: "superseded" }
            : { ok: false, reason: "failed", message: (err as Error)?.message || "Failed to resolve playback" };
    }
}

/**
 * 缓存当前播放的歌曲到离线曲库。
 */
export function cacheSong(song: any, sourceUrl: string, options: CachePlaybackOptions = {}): void {
    musicCacheService.cachePlayedSong(song, sourceUrl, options).catch((error) => {
        logError(TAG, "Failed to cache song", error, { songmid: song.songmid });
    });
}
