import { Router, Request, Response } from "express";
import fs from "fs";
import * as hlsTranscoderService from "../services/hls-transcoder.service.js";
import * as roomService from "../services/room.service.js";
import { hlsConfig } from "../hls-config.js";
import { logWarn } from "../logger.js";

const TAG = "HlsRoutes";

export default function createHlsRouter(): Router {
    const router = Router();

    function assertValid(
        roomId: string,
        songmid: string,
        res: Response,
    ): { ok: false } | { ok: true } {
        const room = roomService.getRoom(roomId);
        if (!room) {
            res.status(404).json({ error: "Room not found" });
            return { ok: false };
        }
        if (!room.currentSong || room.currentSong.songmid !== songmid) {
            logWarn(TAG, "HLS request for non-current song", {
                roomId,
                requestedSongmid: songmid,
                currentSongmid: room.currentSong?.songmid,
            });
            res.status(404).json({ error: "Song not currently playing in this room" });
            return { ok: false };
        }
        return { ok: true };
    }

    function sendM3u8(res: Response, filePath: string): void {
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.sendFile(filePath);
    }

    function sendTs(res: Response, filePath: string): void {
        res.setHeader("Content-Type", "video/MP2T");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.sendFile(filePath);
    }

    // ── index.m3u8 (HLS playlist) ───────────────────────────────────────
    router.get("/:roomId/:songmid/index.m3u8", (req: Request, res: Response) => {
        const roomId = req.params.roomId as string;
        const songmid = req.params.songmid as string;
        if (!assertValid(roomId, songmid, res).ok) return;

        const filePath = hlsTranscoderService.getPlaylistPath(roomId, songmid);
        if (!fs.existsSync(filePath)) {
            res.status(404).json({ error: "HLS stream not yet available" });
            return;
        }
        sendM3u8(res, filePath);
    });

    // ── 转码器状态查询 (must come before wildcard segment route) ─────────
    router.get("/:roomId/:songmid/status", (req: Request, res: Response) => {
        const roomId = req.params.roomId as string;
        const songmid = req.params.songmid as string;
        if (!assertValid(roomId, songmid, res).ok) return;

        const state = hlsTranscoderService.getTranscoderState(roomId, songmid);
        res.json({
            ...state,
            hlsEnabled: hlsConfig.enabled,
            activeTranscoders: hlsTranscoderService.getActiveCount(),
        });
    });

    // ── TS segments ──────────────────────────────────────────────────────
    router.get("/:roomId/:songmid/:segment", (req: Request, res: Response) => {
        const roomId = req.params.roomId as string;
        const songmid = req.params.songmid as string;
        const segment = req.params.segment as string;
        if (!assertValid(roomId, songmid, res).ok) return;

        // 安全校验：只允许 stream_NNN.ts 格式
        if (!/^stream_\d+\.ts$/.test(segment)) {
            res.status(400).json({ error: "Invalid segment filename" });
            return;
        }

        const filePath = hlsTranscoderService.getSegmentPath(roomId, songmid, segment);
        if (!fs.existsSync(filePath)) {
            res.status(404).json({ error: "Segment not found" });
            return;
        }
        sendTs(res, filePath);
    });

    return router;
}
