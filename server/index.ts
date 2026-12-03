import "./config.js";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { createServer } from "http";
import path from "path";

import { logError, logInfo } from "./logger.js";
import createOfflineLibraryRouter from "./routes/offline-library.routes.js";
import createQQMusicRouter from "./routes/qqmusic.routes.js";
import createPlayerRouter from "./routes/player.routes.js";
import * as musicCacheService from "./services/music-cache.service.js";

const TAG = "Server";

const app = express();
const httpServer = createServer(app);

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
        const distDir = path.join(process.cwd(), "dist");
        app.use(
            "/assets",
            express.static(path.join(distDir, "assets"), {
                maxAge: "365d",
                immutable: true,
                fallthrough: false,
            }),
        );
        app.use(
            express.static(distDir, {
                maxAge: "1h",
                index: false,
            }),
        );
        const indexPath = path.join(distDir, "index.html");
        app.get(/^(?!\/api).*/, (_req, res) => {
            res.setHeader("Cache-Control", "no-cache");
            res.sendFile(indexPath);
        });
        logInfo(TAG, "Serving static files from dist in production mode");
    }

    const port = Number(process.env.PORT) || 3000;
    const host = process.env.HOST?.trim();
    const onListen = () => {
        logInfo(TAG, "Server started", {
            port,
            host: host || "::",
            mode: isProduction ? "production" : "development",
            url: `http://localhost:${port}`,
        });
        void musicCacheService.hydrateIndexFromS3IfEmpty();
        void musicCacheService.repairCachedDashAudioFiles();
    };
    if (host) {
        httpServer.listen(port, host, onListen);
    } else {
        httpServer.listen(port, onListen);
    }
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
