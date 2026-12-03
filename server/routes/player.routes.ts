import axios from "axios";
import { Router, Request, Response } from "express";
import { Readable } from "stream";
import * as audioSourceRegistry from "../services/audio-source-registry.service.js";
import type { AudioSourceStreamResolution } from "../services/audio-source.shared.js";
import * as playbackService from "../services/playback.service.js";
import * as youtubeMusicService from "../services/youtube-music.service.js";
import { createDashMp4HeaderPatchTransform } from "../services/audio-container.js";
import { logInfo } from "../logger.js";

const TAG = "PlayerRoutes";
const SAFE_CLIENT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

/**
 * 播放器 API — 默认按浏览器客户端隔离播放状态；
 * 仅当显式传入 roomId（X-Echo-Room-Id、query.roomId 或 body.roomId）时，
 * 才加入对应“一起听”房间进行状态同步与共享队列协作。
 */

function asyncHandler(fn: (req: Request, res: Response) => Promise<void>) {
    return (req: Request, res: Response) => {
        fn(req, res).catch((err) => {
            logInfo(TAG, "Unhandled route error", { path: req.path, message: (err as Error)?.message });
            if (!res.headersSent) {
                res.status(500).json({ error: "Internal server error" });
            }
        });
    };
}

function getClientId(req: Request): string {
    const clientId = String(req.get("x-echo-client-id") || req.query.clientId || req.body?.clientId || "default");
    return SAFE_CLIENT_ID_RE.test(clientId) ? clientId : "default";
}

function getRoomId(req: Request): string {
    return playbackService.normalizeRoomId(
        req.get("x-echo-room-id") || req.query.roomId || (req.body && typeof req.body === "object" ? req.body.roomId : ""),
    );
}

function buildStatusPayload(clientId: string, roomId = "") {
    const ownSong = playbackService.getCurrentSong(clientId);
    if (!roomId) {
        return {
            clientId,
            roomId: "",
            currentSong: playbackService.toPublicSong(ownSong),
            playing: Boolean(ownSong?.playUrl),
            previewOnly: false,
            roomSeq: 0,
            roomStartedAt: 0,
            serverTime: Date.now(),
            presence: { online: 0, listening: 0, previewing: 0 },
            room: null,
        };
    }

    const roomSong = playbackService.getRoomCurrentSong(roomId);
    const room = playbackService.getRoomSnapshot(roomId, clientId);
    const isOwnRoomSong = Boolean(
        ownSong?.playUrl &&
        roomSong?.songmid &&
        ownSong.songmid === roomSong.songmid &&
        ownSong.playUrl === roomSong.playUrl,
    );

    return {
        clientId,
        roomId,
        currentSong: playbackService.toPublicSong(roomSong),
        playing: isOwnRoomSong && (room?.status ?? "playing") === "playing",
        previewOnly: !isOwnRoomSong && !!roomSong,
        roomSeq: roomSong?.roomSeq ?? 0,
        roomStartedAt: roomSong?.roomStartedAt ?? 0,
        serverTime: Date.now(),
        presence: playbackService.getPresenceStats(roomId),
        room,
    };
}

function scheduleBackgroundCacheSong(
    clientId: string,
    roomId: string,
    rawSong: any,
    resolvedSong: ReturnType<typeof playbackService.getCurrentSong>,
    cacheOptions?: playbackService.CachePlaybackOptions,
): void {
    const sourceUrl = resolvedSong?.sourceUrl;
    if (!sourceUrl || resolvedSong?.playQuality === "local-cache") {
        return;
    }
    const targetMid = String(resolvedSong?.songmid || rawSong?.songmid || "");
    const isProxyStream = Boolean(resolvedSong?.playUrl?.startsWith("/api/player/stream/"));
    const delayMs = isProxyStream ? 4500 : 1200;

    setTimeout(() => {
        const stillPlayingOnClient = playbackService.getCurrentSong(clientId)?.songmid === targetMid;
        const stillPlayingInRoom = Boolean(roomId && playbackService.getRoomCurrentSong(roomId)?.songmid === targetMid);
        if (!stillPlayingOnClient && !stillPlayingInRoom) {
            return;
        }
        playbackService.cacheSong(rawSong, sourceUrl, cacheOptions);
    }, delayMs).unref();
}

export default function createPlayerRouter(): Router {
    const router = Router();

    router.get("/status", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        res.json(buildStatusPayload(clientId, roomId));
    });

    router.post("/heartbeat", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        const presence = roomId
            ? playbackService.updateClientPresence(
                clientId,
                {
                    listening: Boolean(req.body?.listening),
                    previewOnly: Boolean(req.body?.previewOnly),
                },
                roomId,
            )
            : { online: 0, listening: 0, previewing: 0 };
        res.json({
            success: true,
            roomId,
            presence,
            room: roomId ? playbackService.getRoomSnapshot(roomId, clientId) : null,
        });
    });

    router.post("/leave", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        if (roomId) {
            playbackService.leaveRoom(clientId, roomId);
        }
        res.json({ success: true, clientId, roomId });
    });

    router.get("/events", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();

        const sendStatus = () => {
            res.write(`event: status\n`);
            res.write(`data: ${JSON.stringify(buildStatusPayload(clientId, roomId))}\n\n`);
        };

        sendStatus();
        const unsubscribe = roomId
            ? playbackService.subscribeRoomEvents(roomId, sendStatus, clientId)
            : () => {};
        const keepAlive = setInterval(() => {
            if (roomId) {
                playbackService.touchRoomClientPresence(roomId, clientId);
            }
            res.write(`event: ping\n`);
            res.write(`data: ${JSON.stringify({ serverTime: Date.now() })}\n\n`);
        }, 25000);

        req.on("close", () => {
            unsubscribe();
            clearInterval(keepAlive);
            res.end();
        });
    });

    router.post("/play", asyncHandler(async (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        const body = req.body || {};
        const song = body?.song && typeof body.song === "object" ? body.song : body;
        const cookie = req.get("x-qqmusic-cookie") || null;
        if (!song?.songmid) {
            res.status(400).json({ error: "songmid is required" });
            return;
        }

        const initialPositionSec = Number(body.initialPositionSec ?? song.initialPositionSec ?? 0);
        const initialStatus = body.status === "paused" ? "paused" : "playing";

        if (
            !Number.isFinite(initialPositionSec) || initialPositionSec <= 0
        ) {
            if (playbackService.isCurrentSong(clientId, String(song.songmid), roomId) && !roomId) {
                const current = playbackService.getCurrentSong(clientId);
                res.json({
                    clientId,
                    roomId,
                    playUrl: current?.playUrl,
                    song: playbackService.toPublicSong(current),
                    reused: true,
                    room: null,
                });
                return;
            }
        }

        try {
            const result = await playbackService.resolveDirectPlayback(clientId, song, cookie, roomId, {
                initialPositionSec: Number.isFinite(initialPositionSec) ? initialPositionSec : 0,
                status: initialStatus,
            });

            if (result.ok === false) {
                if (result.reason === "superseded") {
                    res.status(202).json({
                        clientId,
                        roomId,
                        pending: true,
                        superseded: true,
                        song: playbackService.toPublicSong(playbackService.getCurrentSong(clientId)),
                    });
                    return;
                }
                if (result.reason === "forbidden") {
                    res.status(403).json({
                        clientId,
                        roomId,
                        error: result.message || "仅房主可以控制播放",
                    });
                    return;
                }
                res.json({
                    clientId,
                    roomId,
                    error: result.message || "Failed to resolve playback URL",
                    playable: false,
                    song: playbackService.toPublicSong(playbackService.getCurrentSong(clientId)),
                    ...(result.authAlerts?.length ? { authAlerts: result.authAlerts } : {}),
                });
                return;
            }

            const currentResolved = playbackService.getCurrentSong(clientId);
            res.json({
                clientId,
                roomId,
                playUrl: result.playUrl,
                song: playbackService.toPublicSong(currentResolved),
                room: roomId ? playbackService.getRoomSnapshot(roomId, clientId) : null,
                ...(result.authAlerts?.length ? { authAlerts: result.authAlerts } : {}),
            });

            scheduleBackgroundCacheSong(clientId, roomId, song, currentResolved, result.cacheOptions);
        } catch (err) {
            logInfo(TAG, "Failed to play song", {
                songmid: song.songmid,
                message: (err as Error)?.message,
            });
            res.status(500).json({ error: "Failed to start playback" });
        }
    }));

    router.post("/sync", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        if (!roomId) {
            res.status(400).json({ error: "roomId is required" });
            return;
        }
        const action = req.body?.action;
        if (action !== "pause" && action !== "resume" && action !== "seek") {
            res.status(400).json({ error: "Invalid sync action" });
            return;
        }
        const positionSec = Number(req.body?.positionSec ?? 0);
        const result = playbackService.syncRoomPlayback(clientId, roomId, action, positionSec);
        if (result.ok === false) {
            res.status(result.status).json({ error: result.message });
            return;
        }
        res.json({ success: true, roomId, serverTime: Date.now(), room: result.room });
    });

    router.post("/mode", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        if (!roomId) {
            res.status(400).json({ error: "roomId is required" });
            return;
        }
        const mode = req.body?.mode === "host-only" ? "host-only" : "collaborative";
        const result = playbackService.setRoomMode(clientId, roomId, mode);
        if (result.ok === false) {
            res.status(result.status).json({ error: result.message });
            return;
        }
        res.json({ success: true, roomId, room: result.room });
    });

    router.post("/takeover", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        if (!roomId) {
            res.status(400).json({ error: "roomId is required" });
            return;
        }
        const result = playbackService.takeoverRoomHost(clientId, roomId);
        if (result.ok === false) {
            res.status(result.status).json({ error: result.message });
            return;
        }
        res.json({ success: true, roomId, room: result.room });
    });

    router.post("/queue", asyncHandler(async (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        if (!roomId) {
            res.status(400).json({ error: "roomId is required" });
            return;
        }

        const action = req.body?.action || "add";
        const cookie = req.get("x-qqmusic-cookie") || null;

        if (action === "add") {
            const song = req.body?.song;
            if (!song?.songmid) {
                res.status(400).json({ error: "songmid is required" });
                return;
            }
            // If room is idle (no current song), start playing immediately instead of waiting in queue.
            if (!playbackService.getRoomCurrentSong(roomId)) {
                const playResult = await playbackService.resolveDirectPlayback(clientId, song, cookie, roomId);
                if (playResult.ok === false) {
                    const statusCode = playResult.reason === "forbidden" ? 403 : 200;
                    res.status(statusCode).json({
                        error: playResult.message || "播放链接解析失败",
                        playable: false,
                        ...(playResult.authAlerts?.length ? { authAlerts: playResult.authAlerts } : {}),
                    });
                    return;
                }
                const currentResolved = playbackService.getCurrentSong(clientId);
                res.json({
                    success: true,
                    startedImmediately: true,
                    playUrl: playResult.playUrl,
                    song: playbackService.toPublicSong(currentResolved),
                    room: playbackService.getRoomSnapshot(roomId, clientId),
                    ...(playResult.authAlerts?.length ? { authAlerts: playResult.authAlerts } : {}),
                });
                scheduleBackgroundCacheSong(clientId, roomId, song, currentResolved, playResult.cacheOptions);
                return;
            }

            const enqueueResult = playbackService.enqueueRoomSong(clientId, roomId, song, {
                playNext: Boolean(req.body?.playNext),
                cookie,
            });
            if (enqueueResult.ok === false) {
                res.status(enqueueResult.status).json({ error: enqueueResult.message });
                return;
            }
            res.json({
                success: true,
                startedImmediately: false,
                positionInQueue: enqueueResult.positionInQueue,
                room: enqueueResult.room,
            });
            return;
        }

        if (action === "remove" || action === "promote" || action === "clear") {
            const result = playbackService.manageRoomQueue(
                clientId,
                roomId,
                action,
                String(req.body?.queueId || ""),
            );
            if (result.ok === false) {
                res.status(result.status).json({ error: result.message });
                return;
            }
            res.json({ success: true, room: result.room });
            return;
        }

        res.status(400).json({ error: "Invalid queue action" });
    }));

    router.post("/next", asyncHandler(async (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        if (!roomId) {
            res.status(400).json({ error: "roomId is required" });
            return;
        }
        const hostCookie = req.get("x-qqmusic-cookie") || null;
        const shifted = playbackService.shiftNextQueuedSong(clientId, roomId);
        if (shifted.ok === false) {
            res.status(shifted.status).json({ error: shifted.message });
            return;
        }
        if (!shifted.track) {
            res.json({ empty: true, roomId, room: playbackService.getRoomSnapshot(roomId, clientId) });
            return;
        }

        const effectiveCookie = hostCookie || shifted.track.cookie || null;
        const result = await playbackService.resolveDirectPlayback(clientId, shifted.track, effectiveCookie, roomId);
        if (result.ok === false) {
            res.json({
                empty: false,
                error: result.message || "播放链接解析失败",
                playable: false,
                room: playbackService.getRoomSnapshot(roomId, clientId),
                ...(result.authAlerts?.length ? { authAlerts: result.authAlerts } : {}),
            });
            return;
        }

        const currentResolved = playbackService.getCurrentSong(clientId);
        res.json({
            empty: false,
            clientId,
            roomId,
            playUrl: result.playUrl,
            song: playbackService.toPublicSong(currentResolved),
            room: playbackService.getRoomSnapshot(roomId, clientId),
            ...(result.authAlerts?.length ? { authAlerts: result.authAlerts } : {}),
        });

        scheduleBackgroundCacheSong(clientId, roomId, shifted.track, currentResolved, result.cacheOptions);
    }));

    router.get("/sources", (_req: Request, res: Response) => {
        res.json(audioSourceRegistry.getAudioSourceSettingsState());
    });

    router.put("/sources", (req: Request, res: Response) => {
        if (req.body?.reset === true) {
            res.json({
                success: true,
                ...audioSourceRegistry.resetConfiguredAudioSourcePriority(),
            });
            return;
        }
        const priority = req.body?.priority;
        if (!Array.isArray(priority) || priority.length === 0) {
            res.status(400).json({ error: "priority array is required" });
            return;
        }
        try {
            const updated = audioSourceRegistry.setConfiguredAudioSourcePriority(priority);
            res.json({
                success: true,
                ...updated,
            });
        } catch (err) {
            res.status(400).json({ error: (err as Error)?.message || "Invalid audio source priority" });
        }
    });

    router.get("/youtube/auth", (_req: Request, res: Response) => {
        res.json({
            success: true,
            ...youtubeMusicService.getYouTubeAuthStatus(),
        });
    });

    router.post("/youtube/auth", (req: Request, res: Response) => {
        const cookies = typeof req.body?.cookies === "string" ? req.body.cookies : "";
        const saved = youtubeMusicService.saveYouTubeCookies(cookies);
        if (saved.ok === false) {
            res.status(400).json({ success: false, error: saved.message });
            return;
        }
        res.json({
            success: true,
            ...saved.status,
        });
    });

    router.delete("/youtube/auth", (_req: Request, res: Response) => {
        const status = youtubeMusicService.clearYouTubeCookies();
        res.json({
            success: true,
            ...status,
        });
    });

    router.post("/youtube/auth/test", asyncHandler(async (_req: Request, res: Response) => {
        const result = await youtubeMusicService.testYouTubeAuthConnection();
        res.json({
            success: result.ok,
            ...result,
        });
    }));

    router.get("/stream/:provider/:songmid", asyncHandler(async (req: Request, res: Response) => {
        const providerId = String(req.params.provider || "").trim().toLowerCase();
        const songmid = String(req.params.songmid || "").trim();
        if (!providerId || !songmid) {
            res.status(400).json({ error: "provider and songmid are required" });
            return;
        }

        const provider = audioSourceRegistry.getAudioSourceProvider(providerId);
        if (!provider || !provider.isEnabled() || typeof provider.resolveProxyStream !== "function") {
            res.status(404).json({ error: `Audio source stream proxy not available: ${providerId}` });
            return;
        }

        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        const sessionSong = playbackService.getCurrentSong(clientId);
        const roomSong = roomId ? playbackService.getRoomCurrentSong(roomId) : null;
        const matchedMeta = (sessionSong?.songmid === songmid ? sessionSong : null)
            || (roomSong?.songmid === songmid ? roomSong : null)
            || playbackService.findSongMetadataByMid(songmid);

        const songQuery = {
            songmid,
            songname: matchedMeta?.songname,
            singer: matchedMeta?.singer,
            albumname: matchedMeta?.albumname,
            interval: Number(matchedMeta?.interval || 0) || undefined,
        };

        const initial = await provider.resolveProxyStream(songQuery, { forceRefresh: false });
        if (initial.ok === false) {
            res.status(404).json({ error: initial.message });
            return;
        }

        let stream = initial.stream;
        const range = req.get("range") || undefined;
        const abortController = new AbortController();
        res.on("close", () => {
            abortController.abort();
        });

        const requestUpstream = async (targetStream: AudioSourceStreamResolution) => {
            return axios({
                method: req.method === "HEAD" ? "HEAD" : "GET",
                url: targetStream.url,
                responseType: req.method === "HEAD" ? "text" : "stream",
                headers: {
                    ...(targetStream.httpHeaders || {}),
                    ...(range ? { Range: range } : {}),
                },
                timeout: 30000,
                maxRedirects: 5,
                signal: abortController.signal,
                validateStatus: (status) => status >= 200 && status < 400,
            });
        };

        let upstreamRes: any;
        try {
            upstreamRes = await requestUpstream(stream);
        } catch (err: any) {
            if (abortController.signal.aborted) {
                return;
            }
            const status = err?.response?.status;
            if ((status === 403 || status === 410) && (songQuery.songname || stream.title)) {
                provider.invalidateStreamCache?.(songmid);
                const refreshed = await provider.resolveProxyStream(
                    {
                        ...songQuery,
                        songname: songQuery.songname || stream.title,
                        singer: songQuery.singer || stream.artists || "",
                        interval: songQuery.interval || stream.durationSec || undefined,
                    },
                    { forceRefresh: true },
                );
                if (refreshed.ok === true) {
                    stream = refreshed.stream;
                    upstreamRes = await requestUpstream(stream);
                } else {
                    res.status(502).json({ error: refreshed.message });
                    return;
                }
            } else {
                res.status(status === 416 ? 416 : 502).json({ error: `Failed to proxy ${provider.label} stream` });
                return;
            }
        }

        const contentType = upstreamRes.headers?.["content-type"] || stream.mimeType || "audio/mp4";
        const contentLength = upstreamRes.headers?.["content-length"];
        const contentRange = upstreamRes.headers?.["content-range"];

        res.setHeader("Content-Type", contentType);
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Cache-Control", "private, max-age=300");
        if (contentLength) res.setHeader("Content-Length", String(contentLength));
        if (contentRange) res.setHeader("Content-Range", String(contentRange));

        res.status(upstreamRes.status || (range ? 206 : 200));
        if (req.method === "HEAD") {
            res.end();
            return;
        }

        const upstreamStream = upstreamRes.data as Readable;
        const isMp4Audio = /mp4|m4a/i.test(String(contentType || stream.mimeType || ""));
        const startsAtZero = !contentRange || /^bytes\s+0-/i.test(String(contentRange));
        const outputStream: Readable = isMp4Audio && startsAtZero
            ? upstreamStream.pipe(createDashMp4HeaderPatchTransform())
            : upstreamStream;

        const handleStreamError = () => {
            if (!res.headersSent) {
                res.status(502).end();
            } else {
                res.end();
            }
        };
        upstreamStream.on("error", handleStreamError);
        if (outputStream !== upstreamStream) {
            outputStream.on("error", handleStreamError);
        }
        res.on("close", () => {
            if (!upstreamStream.destroyed) {
                upstreamStream.destroy();
            }
            if (outputStream !== upstreamStream && !outputStream.destroyed) {
                outputStream.destroy();
            }
        });
        outputStream.pipe(res);
    }));

    router.post("/skip", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        playbackService.clearCurrentSong(clientId, roomId);
        res.json({ success: true, clientId, roomId });
    });

    return router;
}
