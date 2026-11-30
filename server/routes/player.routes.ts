import { Router, Request, Response } from "express";
import * as playbackService from "../services/playback.service.js";
import { logInfo } from "../logger.js";

const TAG = "PlayerRoutes";
const SAFE_CLIENT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

/**
 * 播放器 API — 默认按浏览器客户端隔离播放状态；
 * 仅当显式传入 roomId（X-Echo-Room-Id 或 query.roomId）时，才加入对应“一起听”房间进行状态同步。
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
    const clientId = String(req.get("x-echo-client-id") || req.query.clientId || "default");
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
            currentSong: ownSong,
            playing: Boolean(ownSong?.playUrl),
            previewOnly: false,
            roomSeq: 0,
            roomStartedAt: 0,
            serverTime: Date.now(),
            presence: { online: 0, listening: 0, previewing: 0 },
        };
    }

    const roomSong = playbackService.getRoomCurrentSong(roomId);
    const isOwnRoomSong = Boolean(
        ownSong?.playUrl &&
        roomSong?.songmid &&
        ownSong.songmid === roomSong.songmid &&
        ownSong.playUrl === roomSong.playUrl,
    );

    return {
        clientId,
        roomId,
        currentSong: roomSong,
        playing: isOwnRoomSong,
        previewOnly: !isOwnRoomSong && !!roomSong,
        roomSeq: roomSong?.roomSeq ?? 0,
        roomStartedAt: roomSong?.roomStartedAt ?? 0,
        serverTime: Date.now(),
        presence: playbackService.getPresenceStats(roomId),
    };
}

export default function createPlayerRouter(): Router {
    const router = Router();

    /**
     * GET /api/player/status
     * 返回当前播放状态（未传 roomId 时仅返回当前 clientId 的独立状态）
     */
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
        res.json({ success: true, roomId, presence });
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
            ? playbackService.subscribeRoomEvents(roomId, sendStatus)
            : () => {};
        const keepAlive = setInterval(() => {
            res.write(`event: ping\n`);
            res.write(`data: ${JSON.stringify({ serverTime: Date.now() })}\n\n`);
        }, 25000);

        req.on("close", () => {
            unsubscribe();
            clearInterval(keepAlive);
            res.end();
        });
    });

    /**
     * POST /api/player/play
     * body: { songmid, songname, singer, albumname, albummid, interval, ... }
     * 解析本地缓存 URL 或 QQ Music CDN URL，并返回直连播放地址。
     */
    router.post("/play", asyncHandler(async (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        const song = req.body;
        const cookie = req.get("x-qqmusic-cookie") || null;
        if (!song?.songmid) {
            res.status(400).json({ error: "songmid is required" });
            return;
        }

        if (playbackService.isCurrentSong(clientId, String(song.songmid), roomId)) {
            res.json({
                clientId,
                roomId,
                playUrl: playbackService.getCurrentSong(clientId)?.playUrl,
                song: playbackService.getCurrentSong(clientId),
                reused: true,
            });
            return;
        }

        try {
            const result = await playbackService.resolveDirectPlayback(clientId, song, cookie, roomId);

            if (result.ok === false) {
                if (result.reason === "superseded") {
                    res.status(202).json({
                        clientId,
                        roomId,
                        pending: true,
                        superseded: true,
                        song: playbackService.getCurrentSong(clientId),
                    });
                    return;
                }
                res.json({
                    clientId,
                    roomId,
                    error: result.message || "Failed to resolve playback URL",
                    playable: false,
                    song: playbackService.getCurrentSong(clientId),
                });
                return;
            }

            res.json({
                clientId,
                roomId,
                playUrl: result.playUrl,
                song: playbackService.getCurrentSong(clientId),
            });

            // Also trigger caching in background
            const sourceUrl = playbackService.getCurrentSong(clientId)?.sourceUrl;
            if (sourceUrl && playbackService.getCurrentSong(clientId)?.playQuality !== "local-cache") {
                playbackService.cacheSong(song, sourceUrl);
            }
        } catch (err) {
            logInfo(TAG, "Failed to play song", {
                songmid: song.songmid,
                message: (err as Error)?.message,
            });
            res.status(500).json({ error: "Failed to start playback" });
        }
    }));

    /**
     * POST /api/player/skip
     * 停止当前播放，清除状态
     */
    router.post("/skip", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        const roomId = getRoomId(req);
        playbackService.clearCurrentSong(clientId, roomId);
        res.json({ success: true, clientId, roomId });
    });

    return router;
}
