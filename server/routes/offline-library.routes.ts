import path from "path";
import { Router, RequestHandler, Request, Response, NextFunction } from "express";
import * as musicCacheService from "../services/music-cache.service.js";
import * as objectStorage from "../services/object-storage.service.js";
import { generateFeed } from "../services/podcast-feed.service.js";
import { logError } from "../logger.js";

const TAG = "OfflineLibraryRoutes";

function streamFile(
    res: any,
    filePath: string,
    inline = true,
    cacheControl = "public, max-age=31536000, immutable",
    mimeTypeOverride?: string,
) {
    if (mimeTypeOverride) {
        res.setHeader("Content-Type", mimeTypeOverride);
    }
    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename="${path.basename(filePath)}"`);
    res.sendFile(filePath, (err: any) => {
        if (err && err.code !== "ECONNABORTED" && err.code !== "EPIPE" && !res.headersSent) {
            logError(TAG, "Failed to send file", err, { filePath });
        }
    });
}

async function serveStoredResource(
    req: Request,
    res: Response,
    resource: musicCacheService.StoredResource,
    inline = true,
    cacheControl = "public, max-age=31536000, immutable",
    mimeTypeOverride?: string,
    options: { returnFalseOnMissingS3?: boolean } = {},
): Promise<boolean> {
    if (resource.kind === "local") {
        streamFile(res, resource.filePath, inline, cacheControl, mimeTypeOverride);
        return true;
    }

    const contentType = mimeTypeOverride || resource.mimeType;
    const contentDisposition = `${inline ? "inline" : "attachment"}; filename="${resource.filename}"`;
    const cfg = objectStorage.getObjectStorageConfig();

    if (cfg.serveMode === "redirect") {
        const targetUrl = await objectStorage.getAccessUrl(resource.key, {
            bucket: resource.bucket,
            contentType,
            contentDisposition,
        });
        res.setHeader("Cache-Control", "private, max-age=60");
        res.redirect(302, targetUrl);
        return true;
    }

    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("Content-Disposition", contentDisposition);
    res.setHeader("Accept-Ranges", "bytes");

    if (req.method === "HEAD") {
        const meta = await objectStorage.headObject(resource.key, resource.bucket);
        if (!meta) {
            if (options.returnFalseOnMissingS3) return false;
            res.status(404).end();
            return true;
        }
        res.setHeader("Content-Type", mimeTypeOverride || meta.contentType || contentType);
        res.setHeader("Content-Length", String(meta.contentLength));
        if (meta.etag) res.setHeader("ETag", meta.etag);
        if (meta.lastModified) res.setHeader("Last-Modified", meta.lastModified.toUTCString());
        res.status(200).end();
        return true;
    }

    const range = req.get("range") || undefined;
    let s3Stream: objectStorage.S3ObjectStreamResult | null = null;
    try {
        s3Stream = await objectStorage.getObjectStream(resource.key, range, resource.bucket);
    } catch (error) {
        if (objectStorage.isRangeNotSatisfiableS3Error(error)) {
            res.status(416).end();
            return true;
        }
        throw error;
    }

    if (!s3Stream) {
        if (options.returnFalseOnMissingS3) return false;
        res.status(404).json({ error: "Cached resource not found" });
        return true;
    }

    res.setHeader("Content-Type", mimeTypeOverride || s3Stream.contentType || contentType);
    if (s3Stream.contentLength !== undefined) {
        res.setHeader("Content-Length", String(s3Stream.contentLength));
    }
    if (s3Stream.contentRange) {
        res.setHeader("Content-Range", s3Stream.contentRange);
    }
    if (s3Stream.etag) {
        res.setHeader("ETag", s3Stream.etag);
    }
    if (s3Stream.lastModified) {
        res.setHeader("Last-Modified", s3Stream.lastModified.toUTCString());
    }

    res.status(s3Stream.statusCode);

    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            res.off("close", onClose);
            res.off("finish", onFinish);
            s3Stream!.stream.off("error", onStreamError);
        };
        const onClose = () => {
            s3Stream!.stream.destroy();
            if (!settled) {
                settled = true;
                cleanup();
                resolve();
            }
        };
        const onFinish = () => {
            if (!settled) {
                settled = true;
                cleanup();
                resolve();
            }
        };
        const onStreamError = (err: Error) => {
            if (!settled) {
                settled = true;
                cleanup();
                if (!res.headersSent) {
                    reject(err);
                } else {
                    res.destroy(err);
                    resolve();
                }
            }
        };
        res.on("close", onClose);
        res.on("finish", onFinish);
        s3Stream!.stream.on("error", onStreamError);
        s3Stream!.stream.pipe(res);
    });

    return true;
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
        const resource = musicCacheService.getCachedAudioResource(String(req.params.songmid));
        if (!resource) return res.status(404).json({ error: "Cached audio not found" });
        await serveStoredResource(req, res, resource, true, "public, max-age=31536000, immutable");
    }));

    router.get("/podcast-audio/:songmid", asyncHandler(async (req, res) => {
        const audio = await musicCacheService.getOrCreatePodcastAudioResource(String(req.params.songmid));
        if (!audio) return res.status(404).json({ error: "Podcast audio not found" });
        await serveStoredResource(
            req,
            res,
            audio.resource,
            true,
            "public, max-age=31536000, immutable",
            audio.mimeType,
        );
    }));

    router.get("/cover/:songmid", asyncHandler(async (req, res) => {
        const songmid = String(req.params.songmid);
        const albummid = String(req.query.albummid || "");
        const resource = await musicCacheService.getOrCacheCoverResource(songmid, albummid);
        if (!resource) return sendFallbackCover(res);

        const served = await serveStoredResource(
            req,
            res,
            resource,
            true,
            "public, max-age=300, must-revalidate",
            undefined,
            { returnFalseOnMissingS3: true },
        );
        if (served) return;

        const rebuilt = await musicCacheService.getOrCacheCoverResource(songmid, albummid, {
            force: true,
            forceDownload: true,
        });
        if (!rebuilt) return sendFallbackCover(res);

        const servedRebuilt = await serveStoredResource(
            req,
            res,
            rebuilt,
            true,
            "public, max-age=300, must-revalidate",
            undefined,
            { returnFalseOnMissingS3: true },
        );
        if (!servedRebuilt) return sendFallbackCover(res);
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

    router.post("/refresh", asyncHandler(async (_req, res) => {
        const job = musicCacheService.enqueueRefreshLibrary();
        return res.status(202).json({ success: true, job });
    }));

    router.get("/settings", asyncHandler(async (_req, res) => {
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
