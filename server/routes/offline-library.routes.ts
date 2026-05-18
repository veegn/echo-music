import fs from "fs";
import path from "path";
import { Router, RequestHandler, Request, Response, NextFunction } from "express";
import * as musicCacheService from "../services/music-cache.service.js";
import * as hlsTranscoderService from "../services/hls-transcoder.service.js";
import { generateFeed } from "../services/podcast-feed.service.js";
import { logError, logInfo } from "../logger.js";

const TAG = "OfflineLibraryRoutes";

function streamFile(res: any, filePath: string, inline = true) {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${path.basename(filePath)}"`);
    res.sendFile(filePath, (err: any) => {
        if (err && err.code !== "ECONNABORTED" && err.code !== "EPIPE" && !res.headersSent) {
            logError(TAG, "Failed to send file", err, { filePath });
        }
    });
}

function asyncHandler(fn: RequestHandler): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
        Promise.resolve(fn(req, res, next)).catch(err => {
            logError(TAG, "API Error", err);
            if (!res.headersSent) {
                res.status(500).json({ error: err.message || "Internal server error" });
            }
        });
    };
}

export default function createOfflineLibraryRouter(): Router {
    const router = Router();

    router.get("/stats", asyncHandler(async (_req, res) => {
        res.json(musicCacheService.getCachedTrackStats());
    }));

    router.get("/tracks", asyncHandler(async (_req, res) => {
        const page = Number(_req.query.page || 1);
        const pageSize = Number(_req.query.pageSize || 20);
        res.json(musicCacheService.searchCachedTracksPage("", page, pageSize));
    }));

    router.get("/search", asyncHandler(async (req, res) => {
        const query = String(req.query.q || "");
        const page = Number(req.query.page || 1);
        const pageSize = Number(req.query.pageSize || 20);
        res.json(musicCacheService.searchCachedTracksPage(query, page, pageSize));
    }));

    router.get("/tracks/:songmid", asyncHandler(async (req, res) => {
        const track = musicCacheService.getCachedTrack(String(req.params.songmid));
        if (!track) return res.status(404).json({ error: "Cached track not found" });
        return res.json(track);
    }));

    router.get("/jobs/:jobId", asyncHandler(async (req, res) => {
        const job = musicCacheService.getCacheJob(String(req.params.jobId));
        if (!job) return res.status(404).json({ error: "Cache job not found" });
        return res.json(job);
    }));

    router.get("/audio/:songmid", asyncHandler(async (req, res) => {
        const filePath = musicCacheService.getCachedAudioFile(String(req.params.songmid));
        if (!filePath) return res.status(404).json({ error: "Cached audio not found" });
        streamFile(res, filePath);
    }));

    router.get("/cover/:songmid", asyncHandler(async (req, res) => {
        const filePath = musicCacheService.getCachedCoverFile(String(req.params.songmid));
        if (!filePath) return res.status(404).json({ error: "Cached cover not found" });
        streamFile(res, filePath);
    }));

    router.post("/tracks/:songmid/recache", asyncHandler(async (req, res) => {
        const job = musicCacheService.enqueueRecacheTrack(String(req.params.songmid));
        if (!job) return res.status(404).json({ error: "Cached track not found" });
        return res.status(202).json({ success: true, job });
    }));

    router.delete("/tracks/:songmid", asyncHandler(async (req, res) => {
        const job = musicCacheService.enqueueDeleteTrack(String(req.params.songmid));
        if (!job) return res.status(404).json({ error: "Cached track not found" });
        return res.status(202).json({ success: true, job });
    }));

    router.post("/tracks/bulk-delete", asyncHandler(async (req, res) => {
        const songmids = Array.isArray(req.body?.songmids) ? req.body.songmids.map(String) : [];
        const job = musicCacheService.enqueueDeleteTracks(songmids);
        if (!job) return res.status(404).json({ error: "Cached tracks not found" });
        return res.status(202).json({ success: true, job });
    }));

    // ── Apple Podcasts RSS Feed ──────────────────────────────────────────
    router.get("/podcast.xml", (req: Request, res: Response) => {
        const result = musicCacheService.searchCachedTracksPage("", 1, 10000);
        const tracks = result.list;

        const baseUrl = `${req.protocol}://${req.get("host")}`;

        const xml = generateFeed(tracks as any, {
            title: "Echo Music Offline Library",
            description: "由 QQ Music 缓存歌曲自动生成的 Podcast 订阅源。",
            author: "Echo Music",
            link: baseUrl,
            language: "zh-cn",
            baseUrl,
        });

        res.setHeader("Content-Type", "application/rss+xml; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=300");
        res.send(xml);
    });

    // ── HLS 离线推流 ─────────────────────────────────────────────────────
    router.get("/hls/:songmid/index.m3u8", (req: Request, res: Response) => {
        const songmid = req.params.songmid as string;
        const filePath = musicCacheService.getCachedAudioFile(songmid);
        if (!filePath) {
            res.status(404).json({ error: "Cached audio not found" });
            return;
        }

        const m3u8Path = hlsTranscoderService.getPlaylistPath("offline", songmid);

        // Start HLS transcoding from local file if not already running
        if (!hlsTranscoderService.isTranscoding("offline", songmid)) {
            logInfo(TAG, "Starting offline HLS transcode", { songmid });
            hlsTranscoderService.transcodeFromFile("offline", songmid, filePath);
        }

        // Wait briefly for the m3u8 to appear, then serve or 404
        const check = () => {
            if (fs.existsSync(m3u8Path)) {
                res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
                res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
                res.setHeader("Access-Control-Allow-Origin", "*");
                res.sendFile(m3u8Path);
            } else {
                // Poll up to 5 seconds
                let attempts = 0;
                const timer = setInterval(() => {
                    attempts++;
                    if (fs.existsSync(m3u8Path)) {
                        clearInterval(timer);
                        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
                        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
                        res.setHeader("Access-Control-Allow-Origin", "*");
                        res.sendFile(m3u8Path);
                    } else if (attempts > 25) {
                        clearInterval(timer);
                        res.status(404).json({ error: "HLS stream not yet available" });
                    }
                }, 200);
            }
        };
        check();
    });

    router.get("/hls/:songmid/:segment", (req: Request, res: Response) => {
        const songmid = req.params.songmid as string;
        const segment = req.params.segment as string;

        if (!/^stream_\d+\.ts$/.test(segment)) {
            res.status(400).json({ error: "Invalid segment filename" });
            return;
        }

        const filePath = hlsTranscoderService.getSegmentPath("offline", songmid, segment);
        if (!fs.existsSync(filePath)) {
            res.status(404).json({ error: "Segment not found" });
            return;
        }
        res.setHeader("Content-Type", "video/MP2T");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.sendFile(filePath);
    });

    return router;
}
