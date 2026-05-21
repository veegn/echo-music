import { Router, RequestHandler, Request, Response, NextFunction } from "express";
import * as qqMusicService from "../services/qqmusic.service.js";
import * as musicCacheService from "../services/music-cache.service.js";
import { logWarn } from "../logger.js";

const TAG = "QQMusicRoutes";

function asyncHandler(fn: RequestHandler): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
        Promise.resolve(fn(req, res, next)).catch(next);
    };
}

function badRequest(res: Response, message: string) {
    return res.status(400).json({ error: message });
}

function notFound(res: Response, message: string) {
    return res.status(404).json({ error: message });
}

function extractPlaylistList(payload: any) {
    return payload?.data?.list ?? payload?.data?.data?.list ?? payload?.list ?? payload ?? [];
}

function extractRadioTracks(payload: any) {
    const tracks =
        payload?.data?.songlist?.data?.tracks ??
        payload?.data?.data?.songlist?.tracks ??
        payload?.songlist?.tracks ??
        payload?.tracks ??
        [];
    return tracks;
}

function extractRadioStations(payload: any) {
    return payload?.data?.radiolist?.data?.radio_list ?? payload?.radio_list ?? payload?.stations ?? [];
}

/** Extract QQ Music cookie from X-QQMusic-Cookie header. */
function getCookie(req: Request): string | null {
    if (req.query.cookie) {
        logWarn(TAG, "Ignoring QQ Music cookie passed through query string", { path: req.path });
    }
    return (req.get("x-qqmusic-cookie") as string) || null;
}

export default function createQQMusicRouter(): Router {
    const router = Router();

    router.post("/verify-cookie", asyncHandler(async (req, res) => {
        const { cookie } = req.body;
        if (!cookie) {
            return res.json({ success: false, message: "Cookie is required" });
        }
        res.json(await qqMusicService.verifyCookie(cookie));
    }));

    router.get("/search", asyncHandler(async (req, res) => {
        const { key, pageNo = 1, pageSize = 20 } = req.query;
        if (!key) return badRequest(res, "Search keyword is required");
        res.json(await qqMusicService.searchSongs(key as string, Number(pageNo), Number(pageSize)));
    }));

    router.get("/song/url", asyncHandler(async (req, res) => {
        const { id } = req.query;
        const cookie = getCookie(req);
        if (!id) return badRequest(res, "Song ID is required");
        res.json(await qqMusicService.getSongUrl(id as string, cookie));
    }));

    router.get("/user/songlist", asyncHandler(async (req, res) => {
        let { id } = req.query;
        const cookie = getCookie(req);
        // Extract QQ UIN from cookie if not provided
        if (!id && cookie) {
            const extracted = qqMusicService.extractUin(cookie);
            if (extracted) id = extracted;
        }
        if (!id) return badRequest(res, "User ID or valid cookie is required");
        const result = await qqMusicService.getUserSonglist(id as string, cookie);
        res.json({ ...result, list: extractPlaylistList(result) });
    }));

    router.get("/recommend/playlist/u", asyncHandler(async (req, res) => {
        const cookie = getCookie(req);
        res.json(await qqMusicService.getRecommendPlaylist(cookie));
    }));

    router.get("/lyric", asyncHandler(async (req, res) => {
        const { songmid } = req.query;
        if (!songmid) return badRequest(res, "songmid is required");
        res.json(await musicCacheService.getOrCacheLyric(songmid as string));
    }));

    router.get("/songlist", asyncHandler(async (req, res) => {
        const { id } = req.query;
        const cookie = getCookie(req);
        if (!id) return badRequest(res, "Songlist ID is required");
        res.json(await qqMusicService.getSonglistDetail(id as string, cookie));
    }));

    router.get("/radio/categories", asyncHandler(async (_req, res) => {
        res.json(await qqMusicService.getRadioCategories());
    }));

    router.get("/radio/songs", asyncHandler(async (req, res) => {
        const { id = "99" } = req.query;
        const cookie = getCookie(req);
        if (!cookie) return badRequest(res, "QQMusic cookie is required for radio songs");

        const result = await qqMusicService.getRadioSongs(cookie as string, String(id));
        const tracks = Array.isArray(result) ? result : extractRadioTracks(result);
        const stations = Array.isArray(result?.stations) ? result.stations : extractRadioStations(result);

        res.json({ tracks, stations, data: Array.isArray(result) ? { tracks, stations } : result });
    }));

    router.get("/hot", asyncHandler(async (_req, res) => {
        res.json(await qqMusicService.getHotSearch());
    }));

    router.get("/qrcode", asyncHandler(async (_req, res) => {
        res.json({ success: true, ...await qqMusicService.getLoginQrCode() });
    }));

    router.get("/qrcode/status", asyncHandler(async (req, res) => {
        const { qrsig } = req.query;
        if (!qrsig) return badRequest(res, "qrsig is required");
        const result = await qqMusicService.checkQrStatus(qrsig as string);
        res.json({ success: true, ...result });
    }));

    return router;
}
