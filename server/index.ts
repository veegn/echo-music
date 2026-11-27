import "./config.js";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { createServer } from "http";
import fs from "fs";
import path from "path";

import { logError, logInfo } from "./logger.js";
import createOfflineLibraryRouter from "./routes/offline-library.routes.js";
import createQQMusicRouter from "./routes/qqmusic.routes.js";
import createPlayerRouter from "./routes/player.routes.js";
import * as musicCacheService from "./services/music-cache.service.js";

const TAG = "Server";

const app = express();
const httpServer = createServer(app);

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function replaceMetaTag(html: string, selector: "name" | "property", key: string, value: string): string {
    const escapedValue = escapeHtml(value);
    const pattern = new RegExp(`(<meta\\s+${selector}="${key}"\\s+content=")([^"]*)(".*?>)`, "i");
    return html.replace(pattern, `$1${escapedValue}$3`);
}

function replaceCanonical(html: string, href: string): string {
    const escapedHref = escapeHtml(href);
    return html.replace(/(<link\s+rel="canonical"\s+href=")([^"]*)(".*?>)/i, `$1${escapedHref}$3`);
}

function replaceTitle(html: string, title: string): string {
    return html.replace(/<title>.*?<\/title>/i, `<title>${escapeHtml(title)}</title>`);
}

function buildAbsoluteUrl(req: express.Request, pathname: string): string {
    const host = req.get("host") || `localhost:${process.env.PORT || 3000}`;
    const protocol = req.protocol || "http";
    return `${protocol}://${host}${pathname}`;
}

function renderSeoHtml(req: express.Request, baseHtml: string): string {
    const pathname = req.path;
    const songmidMatch = pathname.match(/^\/(?:share\/[^/]+\/)?offline-library\/([^/?#]+)/);
    const track = songmidMatch
        ? musicCacheService.getCachedTrack(decodeURIComponent(songmidMatch[1]))
        : null;

    const title = track
        ? `${track.songname} - ${track.singer} | Echo Music`
        : "Echo Music - 个人音乐播放器";

    const description = track
        ? `${track.songname}，歌手 ${track.singer}，专辑 ${track.albumname}。${track.intro || ""}`
        : "Echo Music，QQ 音乐在线播放 + 离线曲库，支持 Podcast 订阅。";

    const canonical = buildAbsoluteUrl(req, pathname);
    const image = track?.coverUrl
        ? buildAbsoluteUrl(req, track.coverUrl)
        : buildAbsoluteUrl(req, "/favicon.ico");

    let html = baseHtml;
    html = replaceTitle(html, title);
    html = replaceMetaTag(html, "name", "description", description);
    html = replaceMetaTag(html, "property", "og:title", title);
    html = replaceMetaTag(html, "property", "og:description", description);
    html = replaceMetaTag(html, "property", "og:url", canonical);
    html = replaceMetaTag(html, "property", "og:image", image);
    html = replaceMetaTag(html, "name", "twitter:title", title);
    html = replaceMetaTag(html, "name", "twitter:description", description);
    html = replaceMetaTag(html, "name", "twitter:image", image);
    html = replaceCanonical(html, canonical);
    return html;
}

app.use(express.json());
app.use("/api/qqmusic", createQQMusicRouter());
app.use("/api/offline-library", createOfflineLibraryRouter());
app.use("/api/player", createPlayerRouter());

app.use("/api", (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    logError(TAG, "Unhandled API error", err, { path: req.path });
    if (res.headersSent) {
        return;
    }
    res.status(500).json({ error: "Internal server error" });
});

async function startServer(): Promise<void> {
    const isProduction = process.env.NODE_ENV === "production";

    if (!isProduction) {
        const { createServer: createViteServer } = await import("vite");
        const vite = await createViteServer({
            server: { middlewareMode: true },
            appType: "spa",
        });
        app.use(vite.middlewares);
        logInfo(TAG, "Mounted Vite middleware for development mode");
    } else {
        app.use(express.static("dist"));
        const indexPath = path.join(process.cwd(), "dist", "index.html");
        const baseHtml = fs.readFileSync(indexPath, "utf-8");
        app.get(/^(?!\/api).*/, (req, res) => {
            res.type("html").send(renderSeoHtml(req, baseHtml));
        });
        logInfo(TAG, "Serving static files from dist in production mode");
    }

    const port = Number(process.env.PORT) || 3000;
    httpServer.listen(port, "0.0.0.0", () => {
        logInfo(TAG, "Server started", {
            port,
            mode: isProduction ? "production" : "development",
            url: `http://localhost:${port}`,
        });
        void musicCacheService.hydrateIndexFromS3IfEmpty();
    });
}

process.on("uncaughtException", (err) => {
    logError(TAG, "Uncaught exception", err);
});

process.on("unhandledRejection", (reason) => {
    logError(TAG, "Unhandled rejection", reason);
});

function shutdown(signal: string): void {
    logInfo(TAG, "Shutting down server", { signal });
    httpServer.close(() => {
        musicCacheService.shutdown();
        process.exit(0);
    });
    setTimeout(() => {
        musicCacheService.shutdown();
        process.exit(0);
    }, 5000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

startServer().catch((err) => {
    logError(TAG, "Failed to start server", err);
    process.exit(1);
});
