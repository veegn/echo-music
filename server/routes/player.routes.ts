import { Router, Request, Response } from "express";
import * as playbackService from "../services/playback.service.js";
import { logInfo } from "../logger.js";

const TAG = "PlayerRoutes";
const SAFE_CLIENT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

/**
 * 播放器 API — 按浏览器客户端隔离播放状态。
 * 客户端通过 X-Echo-Client-Id 传入稳定 id，避免多人访问时互相覆盖当前歌曲。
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

function buildStatusPayload(clientId: string) {
    const ownSong = playbackService.getCurrentSong(clientId);
    const publicSong = playbackService.getPublicCurrentSong();
    const song = publicSong || ownSong;
    const isOwnPublicSong = Boolean(
        ownSong?.playUrl &&
        song?.songmid &&
        ownSong.songmid === song.songmid &&
        ownSong.playUrl === song.playUrl,
    );

    return {
        clientId,
        currentSong: song,
        playing: isOwnPublicSong,
        previewOnly: !isOwnPublicSong && !!song,
        roomSeq: song?.roomSeq ?? 0,
        roomStartedAt: song?.roomStartedAt ?? 0,
        serverTime: Date.now(),
        presence: playbackService.getPresenceStats(),
    };
}

export default function createPlayerRouter(): Router {
    const router = Router();

    /**
     * GET /api/player/status
     * 返回当前播放状态
     */
    router.get("/status", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        res.json(buildStatusPayload(clientId));
    });

    router.post("/heartbeat", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        playbackService.updateClientPresence(clientId, {
            listening: Boolean(req.body?.listening),
            previewOnly: Boolean(req.body?.previewOnly),
        });
        res.json({ success: true, presence: playbackService.getPresenceStats() });
    });

    router.get("/events", (req: Request, res: Response) => {
        const clientId = getClientId(req);
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();

        const sendStatus = () => {
            res.write(`event: status\n`);
            res.write(`data: ${JSON.stringify(buildStatusPayload(clientId))}\n\n`);
        };

        sendStatus();
        const unsubscribe = playbackService.subscribeRoomEvents(sendStatus);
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
        const song = req.body;
        const cookie = req.get("x-qqmusic-cookie") || null;
        if (!song?.songmid) {
            res.status(400).json({ error: "songmid is required" });
            return;
        }

        if (playbackService.isCurrentSong(clientId, String(song.songmid))) {
            res.json({
                clientId,
                playUrl: playbackService.getCurrentSong(clientId)?.playUrl,
                song: playbackService.getCurrentSong(clientId),
                reused: true,
            });
            return;
        }

        try {
            const result = await playbackService.resolveDirectPlayback(clientId, song, cookie);

            if (result.ok === false) {
                if (result.reason === "superseded") {
                    res.status(202).json({
                        clientId,
                        pending: true,
                        superseded: true,
                        song: playbackService.getCurrentSong(clientId),
                    });
                    return;
                }
                res.json({
                    clientId,
                    error: result.message || "Failed to resolve playback URL",
                    playable: false,
                    song: playbackService.getCurrentSong(clientId),
                });
                return;
            }

            res.json({
                clientId,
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
        playbackService.clearCurrentSong(clientId);
        res.json({ success: true, clientId });
    });

    return router;
}
