import { logDebug, logError, logInfo, logWarn } from "../logger.js";
import { normalizeCookie, parseCookieMap, summarizeCookie } from "./qqmusic-cookie.js";
import * as qqUpstream from "./qqmusic-upstream.js";

const TAG = "QQMusicApiClient";
const SONG_URL_CACHE_TTL_MS = 5 * 60 * 1000;
const songUrlCache = new Map<string, { expiresAt: number; result: any; playableUrl: string; quality: string | number | null }>();
const songUrlInflight = new Map<string, Promise<any>>();

export class QQMusicApiError extends Error {
    statusCode: number;
    code: string;
    authExpired: boolean;
    upstreamCode?: number;
    stations?: qqUpstream.NormalizedRadioStation[];

    constructor(
        message: string,
        statusCode: number,
        code: string,
        options: {
            authExpired?: boolean;
            upstreamCode?: number;
            stations?: qqUpstream.NormalizedRadioStation[];
        } = {},
    ) {
        super(message);
        this.name = "QQMusicApiError";
        this.statusCode = statusCode;
        this.code = code;
        this.authExpired = Boolean(options.authExpired);
        this.upstreamCode = options.upstreamCode;
        this.stations = options.stations;
    }
}

export function isQQMusicAuthErrorCode(code: unknown): boolean {
    const numeric = Number(code);
    return numeric === 1000 || numeric === 2000;
}

function summarizeQQMusicError(result: any) {
    const error = result?.error ?? result?.data?.error ?? result?.body?.error;
    if (!error) {
        return null;
    }

    if (typeof error === "string") {
        return {
            name: "QQMusicBusinessError",
            message: error,
            code: result?.data?.code ?? result?.code,
            data: error,
        };
    }

    const responseData = error?.response?.data;
    return {
        name: error?.name,
        message: error?.message,
        code: error?.code,
        status: error?.response?.status,
        statusText: error?.response?.statusText,
        url: error?.config?.url,
        method: error?.config?.method,
        params: error?.config?.params,
        data: typeof responseData === "string"
            ? responseData.slice(0, 300)
            : responseData ?? null,
    };
}

function summarizeAuthCookie(cookie: string | undefined): Record<string, unknown> {
    if (!cookie) {
        return { hasCookie: false };
    }

    const cookieMap = parseCookieMap(cookie);
    return {
        hasCookie: true,
        ...summarizeCookie(cookie),
        hasPsk: Boolean(cookieMap.p_skey || cookieMap.skey || cookieMap.p_lskey || cookieMap.lskey),
        hasMusicKey: Boolean(cookieMap.qqmusic_key || cookieMap.qm_keyst),
        hasSuperToken: Boolean(cookieMap.superkey || cookieMap.supertoken || cookieMap.superuin),
        hasQimei: Boolean(cookieMap._qimei_h38),
    };
}

async function runUpstreamCall<T>(
    label: string,
    params: Record<string, unknown> | undefined,
    cookie: string | null,
    fn: (finalCookie: string | undefined) => Promise<T>,
): Promise<T> {
    const finalCookie = cookie ? normalizeCookie(cookie) : undefined;
    const startedAt = Date.now();
    const cookiePreview = finalCookie
        ? `${finalCookie.slice(0, 10)}...${finalCookie.slice(-10)}`
        : "none";

    try {
        if (label === "/user/songlist") {
            const authSummary = summarizeAuthCookie(finalCookie);
            logInfo(TAG, "user/songlist request diagnostics", {
                params,
                cookie: authSummary,
            });
            if (authSummary.hasCookie && !authSummary.hasMusicKey) {
                logWarn(TAG, "user/songlist cookie is missing qqmusic_key/qm_keyst; profile playlist API may reject it", {
                    params,
                    cookie: authSummary,
                });
            }
            if (authSummary.hasCookie && !authSummary.hasPsk) {
                logWarn(TAG, "user/songlist cookie is missing p_skey/skey; profile playlist API may reject it", {
                    params,
                    cookie: authSummary,
                });
            }
        }

        const result = await fn(finalCookie);
        const durationMs = Date.now() - startedAt;
        const resultAny = result as any;
        const code = resultAny?.data?.code ?? resultAny?.code;
        const errorSummary = summarizeQQMusicError(resultAny);

        if (errorSummary) {
            logError(TAG, `[API] ${label} upstream error after ${durationMs}ms`, undefined, {
                params,
                cookie: cookiePreview,
                upstream: errorSummary,
            });
        } else {
            logInfo(TAG, `[API] ${label} | ${durationMs}ms | code=${code}`, {
                params,
                cookie: cookiePreview,
            });
        }
        logDebug(TAG, `QQMusic raw result: ${label}`, { result });
        return result;
    } catch (err: any) {
        const durationMs = Date.now() - startedAt;
        logError(TAG, `[API] ${label} threw after ${durationMs}ms`, err, {
            params,
            cookie: cookiePreview,
            status: err?.response?.status,
            statusText: err?.response?.statusText,
            upstreamData: typeof err?.response?.data === "string"
                ? err.response.data.slice(0, 300)
                : err?.response?.data ?? null,
        });
        throw err;
    }
}

function buildSongUrlCacheKey(songmid: string, cookie: string | null): string {
    const normalizedCookie = cookie ? normalizeCookie(cookie) : "";
    const cookieKey = normalizedCookie ? `${normalizedCookie.slice(0, 16)}:${normalizedCookie.slice(-16)}` : "nocookie";
    return `${songmid}:${cookieKey}`;
}

function findFirstHttpUrl(obj: unknown): string | null {
    if (!obj || typeof obj !== "object") return null;

    for (const value of Object.values(obj as Record<string, unknown>)) {
        if (typeof value === "string" && value.startsWith("http")) {
            return value;
        }
        const nested = findFirstHttpUrl(value);
        if (nested) return nested;
    }

    return null;
}

export function extractPlayableUrl(payload: any, songmid: string): string {
    if (typeof payload === "string" && payload.startsWith("http")) {
        return payload;
    }

    if (payload && typeof payload === "object") {
        if (typeof payload.data === "string" && payload.data.startsWith("http")) {
            return payload.data;
        }
        if (Array.isArray(payload.data) && typeof payload.data[0] === "string") {
            return payload.data[0];
        }
        if (payload.data && typeof payload.data === "object" && typeof payload.data[songmid] === "string") {
            return payload.data[songmid];
        }
        if (typeof payload[songmid] === "string") {
            return payload[songmid];
        }
    }

    return findFirstHttpUrl(payload) || "";
}

export async function resolveSongPlayback(songmid: string, roomCookie: string | null): Promise<{
    result: any;
    playableUrl: string;
    quality: string | number | null;
    cacheHit: boolean;
}> {
    const cacheKey = buildSongUrlCacheKey(songmid, roomCookie);
    const cached = songUrlCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
        return {
            result: cached.result,
            playableUrl: cached.playableUrl,
            quality: cached.quality,
            cacheHit: true,
        };
    }

    const inflight = songUrlInflight.get(cacheKey);
    if (inflight) {
        return inflight;
    }

    const request = (async () => {
        const result = await runUpstreamCall("/song/url", { id: songmid }, roomCookie, (cookie) =>
            qqUpstream.fetchSongUrl(songmid, cookie),
        );
        const playableUrl = extractPlayableUrl(result, songmid);
        const quality =
            result?.data?.quality
            || result?.data?.resolvedQuality
            || (result as any)?.quality
            || (result as any)?.resolvedQuality
            || null;

        songUrlCache.set(cacheKey, {
            expiresAt: Date.now() + SONG_URL_CACHE_TTL_MS,
            result,
            playableUrl,
            quality,
        });

        return {
            result,
            playableUrl,
            quality,
            cacheHit: false,
        };
    })();

    songUrlInflight.set(cacheKey, request);
    try {
        return await request;
    } finally {
        songUrlInflight.delete(cacheKey);
    }
}

export async function searchSongs(key: string, pageNo = 1, pageSize = 20): Promise<any> {
    return runUpstreamCall("/search", { key, pageNo, pageSize }, null, () =>
        qqUpstream.fetchSearchSongs(key, pageNo, pageSize),
    );
}

export async function getSongUrl(songmid: string, roomCookie: string | null): Promise<any> {
    try {
        const { result, quality, cacheHit } = await resolveSongPlayback(songmid, roomCookie);
        logInfo(TAG, "getSongUrl response", {
            hasData: !!result?.data,
            midMatch: !!result?.data?.[songmid],
            resolvedQuality: quality,
            cacheHit,
        });
        return result;
    } catch (err: any) {
        logError(TAG, "getSongUrl failed", err, { songmid });
        throw err;
    }
}

export async function getSongInfo(songmid: string): Promise<any> {
    return runUpstreamCall("/song/info", { songmid }, null, () =>
        qqUpstream.fetchSongInfo(songmid),
    );
}

export async function getUserSonglist(userId: string, roomCookie: string | null = null): Promise<any> {
    return runUpstreamCall("/user/songlist", { id: userId }, roomCookie, (cookie) =>
        qqUpstream.fetchUserSonglist(userId, cookie),
    );
}

export async function getLyric(songmid: string): Promise<any> {
    try {
        return await runUpstreamCall("/lyric", { songmid }, null, () =>
            qqUpstream.fetchLyric(songmid),
        );
    } catch (err: any) {
        logWarn(TAG, "getLyric failed, returning empty", { songmid, message: err.message });
        return { lyric: "", trans: "" };
    }
}

export async function getSonglistDetail(id: string, roomCookie: string | null): Promise<any> {
    return runUpstreamCall("/songlist", { id }, roomCookie, (cookie) =>
        qqUpstream.fetchSonglistDetail(id, cookie),
    );
}

export interface RadioSongsResponse {
    tracks: any[];
    stations: qqUpstream.NormalizedRadioStation[];
    radioId: string;
    songlistCode: number;
}

export async function getRadioSongs(roomCookie: string | null, radioId = "99"): Promise<RadioSongsResponse> {
    const normalizedRadioId = String(radioId || "99").trim() || "99";
    const isPrivateRadio = normalizedRadioId === "99";

    let result = await runUpstreamCall("/radio", { id: normalizedRadioId }, roomCookie, (cookie) =>
        qqUpstream.fetchRadioTracks(normalizedRadioId, cookie),
    );

    let songlistCode = result?.data?.songlist?.code;
    let radiolistCode = result?.data?.radiolist?.code;
    let tracks = result?.data?.songlist?.data?.tracks;
    let stations = qqUpstream.extractRadioStationsFromPayload(result?.data);

    // Public radio stations work anonymously; if a stale/expired cookie caused an auth error, retry anonymously once.
    if (!isPrivateRadio && (!Array.isArray(tracks) || tracks.length === 0) && roomCookie && isQQMusicAuthErrorCode(songlistCode)) {
        logWarn(TAG, "Public radio failed with cookie, retrying anonymously", {
            radioId: normalizedRadioId,
            songlistCode,
        });
        result = await runUpstreamCall("/radio", { id: normalizedRadioId, anonymousRetry: true }, null, () =>
            qqUpstream.fetchRadioTracks(normalizedRadioId, null),
        );
        songlistCode = result?.data?.songlist?.code;
        radiolistCode = result?.data?.radiolist?.code;
        tracks = result?.data?.songlist?.data?.tracks;
        const retryStations = qqUpstream.extractRadioStationsFromPayload(result?.data);
        if (retryStations.length > 0) {
            stations = retryStations;
        }
    }

    logInfo(TAG, "Radio response summary", {
        radioId: normalizedRadioId,
        songlistCode,
        radiolistCode,
        trackCount: Array.isArray(tracks) ? tracks.length : 0,
        stationCount: stations.length,
    });

    if (isQQMusicAuthErrorCode(songlistCode)) {
        const message = roomCookie
            ? "QQ 音乐登录已过期，请重新扫码授权"
            : "私人电台需要绑定 QQ 音乐账号，请先扫码授权";
        logWarn(TAG, "Radio request rejected by QQ Music auth", {
            radioId: normalizedRadioId,
            songlistCode,
            hasCookie: Boolean(roomCookie),
            stationCount: stations.length,
        });
        throw new QQMusicApiError(
            message,
            401,
            roomCookie ? "QQMUSIC_COOKIE_EXPIRED" : "QQMUSIC_COOKIE_REQUIRED",
            {
                authExpired: Boolean(roomCookie),
                upstreamCode: Number(songlistCode),
                stations,
            },
        );
    }

    if (!Array.isArray(tracks) || tracks.length === 0) {
        throw new QQMusicApiError(
            isPrivateRadio ? "私人电台暂时没有返回可播放的曲目" : "该电台暂时没有返回可播放的曲目",
            502,
            "QQMUSIC_RADIO_EMPTY",
            {
                upstreamCode: typeof songlistCode === "number" ? songlistCode : undefined,
                stations,
            },
        );
    }

    return {
        tracks,
        stations,
        radioId: normalizedRadioId,
        songlistCode: typeof songlistCode === "number" ? songlistCode : 0,
    };
}

export async function getHotSearch(): Promise<any> {
    logInfo(TAG, "getHotSearch");
    return runUpstreamCall("/search/hot", undefined, null, () =>
        qqUpstream.fetchHotSearch(),
    );
}
