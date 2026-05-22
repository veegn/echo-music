import path from "path";
import { Router, RequestHandler, Request, Response, NextFunction } from "express";
import * as musicCacheService from "../services/music-cache.service.js";
import { generateFeed } from "../services/podcast-feed.service.js";
import { logError } from "../logger.js";

const TAG = "OfflineLibraryRoutes";

function streamFile(res: any, filePath: string, inline = true, cacheControl = "public, max-age=31536000, immutable") {
    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${path.basename(filePath)}"`);
    res.sendFile(filePath, (err: any) => {
        if (err && err.code !== "ECONNABORTED" && err.code !== "EPIPE" && !res.headersSent) {
            logError(TAG, "Failed to send file", err, { filePath });
        }
    });
}

function sendFallbackCover(res: Response) {
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300">
<rect width="300" height="300" fill="#1f2937"/>
<circle cx="150" cy="130" r="58" fill="#10b981" opacity=".45"/>
<path d="M114 195c44 26 85 10 102-28" fill="none" stroke="#d1fae5" stroke-width="14" stroke-linecap="round"/>
<circle cx="124" cy="122" r="10" fill="#ecfdf5"/>
<circle cx="176" cy="122" r="10" fill="#ecfdf5"/>
</svg>`);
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

    router.get("/podcast-audio/:songmid", asyncHandler(async (req, res) => {
        const audio = await musicCacheService.getOrCreatePodcastAudioFile(String(req.params.songmid));
        if (!audio) return res.status(404).json({ error: "Podcast audio not found" });
        res.setHeader("Content-Type", audio.mimeType);
        streamFile(res, audio.filePath);
    }));

    router.get("/cover/:songmid", asyncHandler(async (req, res) => {
        const filePath = await musicCacheService.getOrCacheCoverFile(
            String(req.params.songmid),
            String(req.query.albummid || ""),
        );
        if (!filePath) return sendFallbackCover(res);
        streamFile(res, filePath, true, "public, max-age=300, must-revalidate");
    }));

    router.get("/lyrics/:songmid", asyncHandler(async (req, res) => {
        const songmid = String(req.params.songmid || "");
        if (!songmid) return res.status(400).json({ error: "songmid is required" });
        const lyric = await musicCacheService.getOrCacheLyric(songmid);
        res.setHeader("Cache-Control", "public, max-age=86400");
        res.json(lyric);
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

    router.post("/refresh", asyncHandler(async (req, res) => {
        const job = musicCacheService.enqueueRefreshLibrary();
        return res.status(202).json({ success: true, job });
    }));

    router.get("/settings", asyncHandler(async (req, res) => {
        const maxCacheSize = musicCacheService.getCacheLimit();
        return res.json({ maxCacheSize });
    }));

    router.post("/settings", asyncHandler(async (req, res) => {
        const maxCacheSize = Number(req.body?.maxCacheSize ?? 0);
        musicCacheService.setCacheLimit(maxCacheSize);
        return res.json({ success: true, maxCacheSize });
    }));

    // ── Apple Podcasts RSS Feed ──────────────────────────────────────────
    router.get("/podcast.xml", asyncHandler(async (req: Request, res: Response) => {
        const tracks = await musicCacheService.getPodcastTracks(10000);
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
    }));

    return router;
}
