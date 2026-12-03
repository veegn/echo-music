import axios, { AxiosRequestConfig, Method } from "axios";
import http from "http";
import https from "https";
import { config } from "../config.js";
import { extractUin, parseCookieMap, summarizeCookie } from "./qqmusic-cookie.js";

const Y_BASE_URL = "https://c.y.qq.com";
const U_MUSICU_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const USER_PROFILE_URL = "https://c6.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg";

const DEFAULT_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const COMMON_PARAMS = {
    g_tk: 1124214810,
    loginUin: "0",
    hostUin: 0,
    inCharset: "utf8",
    outCharset: "utf-8",
    notice: 0,
    platform: "yqq.json",
    needNewCode: 0,
};

const QUALITY_FALLBACK_ORDER: Array<string | number> = ["flac", 320, 128, "m4a"];
const VKEY_GUID = "1429839143";
const VKEY_SIGN = "zzannc1o6o9b4i971602f3554385022046ab796512b7012";
const FILE_TYPE: Record<string, { s: string; e: string }> = {
    m4a: { s: "C400", e: ".m4a" },
    128: { s: "M500", e: ".mp3" },
    320: { s: "M800", e: ".mp3" },
    ape: { s: "A000", e: ".ape" },
    flac: { s: "F000", e: ".flac" },
};

const httpClient = axios.create({
    withCredentials: true,
    timeout: Math.min(config.api.qqMusicTimeoutMs, 15000),
    responseType: "json",
    httpAgent: new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 32, scheduling: "lifo" }),
    httpsAgent: new https.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 32, scheduling: "lifo" }),
});

const RETRYABLE_NET_CODE_RE = /^(ECONNRESET|ETIMEDOUT|ECONNABORTED|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET)$/i;

export function isRetryableNetworkError(err: any): boolean {
    if (!err) return false;
    const code = String(err?.code || err?.cause?.code || "");
    if (RETRYABLE_NET_CODE_RE.test(code)) return true;
    const msg = String(err?.message || err?.cause?.message || "");
    return /ECONNRESET|socket hang up|TLS connection.*closed|Client network socket disconnected/i.test(msg);
}

export async function withNetworkRetry<T>(
    fn: () => Promise<T>,
    maxRetries = 2,
    baseDelayMs = 220,
): Promise<T> {
    let attempt = 0;
    while (true) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= maxRetries || !isRetryableNetworkError(err)) {
                throw err;
            }
            attempt += 1;
            const delay = baseDelayMs * attempt;
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
}

type MusicuModuleRequest = {
    module: string;
    method: string;
    param: Record<string, unknown>;
};

export function createMusicuPayload<T extends Record<string, MusicuModuleRequest>>(
    requests: T,
    comm: Record<string, unknown> = {},
): { comm: Record<string, unknown> } & T {
    return {
        comm: {
            ...COMMON_PARAMS,
            ct: 24,
            cv: 0,
            ...comm,
        },
        ...requests,
    };
}

function sendRequest<T = any>(
    url: string,
    method: Method,
    options: AxiosRequestConfig = {},
) {
    const headers: Record<string, string> = {
        "User-Agent": DEFAULT_UA,
        ...(options.headers as Record<string, string> | undefined),
    };
    return withNetworkRetry(
        () =>
            httpClient.request<T>({
                ...options,
                url,
                method,
                headers,
            }),
        1,
    );
}

function requestC(
    pathname: string,
    params: Record<string, unknown> = {},
    cookie?: string | null,
) {
    const headers: Record<string, string> = {
        referer: "https://c.y.qq.com/",
        host: "c.y.qq.com",
    };
    if (cookie) {
        headers.Cookie = cookie;
    }
    return sendRequest(`${Y_BASE_URL}${pathname}`, "GET", {
        params: { ...COMMON_PARAMS, ...params },
        headers,
    });
}

function getMusicu(params: Record<string, unknown>, cookie?: string | null) {
    const headers: Record<string, string> = {
        referer: "https://y.qq.com/portal/player.html",
        host: "u.y.qq.com",
    };
    if (cookie) {
        headers.Cookie = cookie;
    }
    return sendRequest(U_MUSICU_URL, "GET", {
        params: { ...COMMON_PARAMS, ...params },
        headers,
    });
}

function postMusicu(
    requests: Record<string, MusicuModuleRequest>,
    cookie?: string | null,
    comm: Record<string, unknown> = {},
) {
    const cookieStr = cookie || "";
    const uin = cookieStr ? extractUin(cookieStr) : "";
    const gtk = cookieStr ? calcGtk(cookieStr) : COMMON_PARAMS.g_tk;
    const headers: Record<string, string> = {
        referer: "https://y.qq.com/portal/player.html",
        host: "u.y.qq.com",
        "Content-Type": "application/json",
    };
    if (cookieStr) {
        headers.Cookie = cookieStr;
    }
    return sendRequest(U_MUSICU_URL, "POST", {
        params: {
            ...COMMON_PARAMS,
            g_tk: gtk,
            ...(uin ? { loginUin: uin } : {}),
        },
        data: JSON.stringify(
            createMusicuPayload(requests, {
                g_tk: gtk,
                ...(uin ? { uin, loginUin: uin } : {}),
                ...comm,
            }),
        ),
        headers,
    });
}

function calcGtk(cookie: string): number {
    const cookieMap = parseCookieMap(cookie);
    const token = cookieMap.p_skey || cookieMap.skey || cookieMap.p_lskey || cookieMap.lskey || "";
    let hash = 5381;
    for (let i = 0; i < token.length; i += 1) {
        hash += (hash << 5) + token.charCodeAt(i);
    }
    return hash & 0x7fffffff;
}

export function buildPlayUrlMap(response: any, quality: string | number) {
    const sipList: string[] = Array.isArray(response?.req_0?.data?.sip) ? response.req_0.data.sip : [];
    const domain = sipList.find((item) => typeof item === "string" && !item.startsWith("http://ws")) || sipList[0] || "";

    const playUrl: Record<string, { url: string; error?: string; quality?: string | number }> = {};
    const midUrlInfo = Array.isArray(response?.req_0?.data?.midurlinfo) ? response.req_0.data.midurlinfo : [];
    for (const item of midUrlInfo) {
        if (!item?.songmid) continue;
        playUrl[item.songmid] = {
            url: item.purl ? `${domain}${item.purl}` : "",
            error: !item.purl ? "暂无播放链接" : undefined,
            quality: item.purl ? quality : undefined,
        };
    }
    return playUrl;
}

export async function fetchSongUrl(songmid: string, cookie?: string | null) {
    const songmidList = songmid ? songmid.split(",").filter(Boolean) : [];
    if (songmidList.length === 0) {
        return { data: { message: "no songmid" } };
    }

    const uin = cookie ? extractUin(cookie) || "0" : "0";
    const playUrl: Record<string, { url: string; error?: string; quality?: string | number }> = {};
    let resolvedQuality: string | number = QUALITY_FALLBACK_ORDER[0];
    let pendingSongmids = [...songmidList];

    for (const quality of QUALITY_FALLBACK_ORDER) {
        if (pendingSongmids.length === 0) break;

        const fileInfo = FILE_TYPE[String(quality)];
        const filename = pendingSongmids.map((mid) => `${fileInfo.s}${mid}${mid}${fileInfo.e}`);
        const payload = createMusicuPayload(
            {
                req_0: {
                    module: "vkey.GetVkeyServer",
                    method: "CgiGetVkey",
                    param: {
                        filename,
                        guid: VKEY_GUID,
                        songmid: pendingSongmids,
                        songtype: [0],
                        uin,
                        loginflag: 1,
                        platform: "20",
                    },
                },
            },
            { uin, format: "json", ct: 24, cv: 0, loginUin: uin },
        );

        const res = await getMusicu(
            {
                format: "json",
                sign: VKEY_SIGN,
                data: JSON.stringify(payload),
            },
            cookie,
        );

        const nextPlayUrl = buildPlayUrlMap(res.data, quality);
        resolvedQuality = quality;

        for (const [mid, info] of Object.entries(nextPlayUrl)) {
            if (!playUrl[mid]?.url && info.url) {
                playUrl[mid] = info;
            } else if (!playUrl[mid]) {
                playUrl[mid] = info;
            }
        }

        pendingSongmids = pendingSongmids.filter((mid) => !playUrl[mid]?.url);
    }

    const data: Record<string, string | number> = {};
    let foundUrl = false;
    for (const [mid, info] of Object.entries(playUrl)) {
        if (info.url) {
            data[mid] = info.url;
            foundUrl = true;
        }
    }

    if (!foundUrl) {
        return { data: null };
    }

    data.quality = resolvedQuality;
    return { data };
}

export async function fetchSearchSongs(key: string, pageNo = 1, pageSize = 20) {
    const res = await requestC("/soso/fcgi-bin/search_for_qq_cp", {
        w: key,
        n: Number(pageSize) || 20,
        p: Number(pageNo) || 1,
        catZhida: 1,
        remoteplace: "txt.yqq.song",
        format: "json",
        outCharset: "utf-8",
        ct: 24,
        qqmusic_ver: 1298,
        t: 0,
        aggr: 1,
        cr: 1,
        lossless: 0,
        flag_qc: 0,
        platform: "yqq.json",
    });

    const songData = res.data?.data?.song ?? res.data?.song ?? {};
    return {
        data: {
            list: songData.list || [],
            totalnum: songData.totalnum || 0,
            curnum: songData.curnum || 0,
            curpage: songData.curpage || 1,
        },
    };
}

export async function fetchSongInfo(songmid: string) {
    const params = {
        format: "json",
        data: JSON.stringify(
            createMusicuPayload({
                songinfo: {
                    method: "get_song_detail_yqq",
                    param: {
                        song_type: 0,
                        song_mid: songmid,
                        song_id: "",
                    },
                    module: "music.pf_song_detail_svr",
                },
            }),
        ),
    };
    const res = await getMusicu(params);
    return { data: res.data };
}

export function extractPlaylistsFromProfilePayload(payload: Record<string, any>): Record<string, unknown>[] {
    const candidates = [
        payload?.data?.mydiss?.list,
        payload?.data?.mymusic,
        payload?.data?.createdDissList,
        payload?.data?.createdList,
        payload?.data?.creator,
        payload?.data?.creator?.playlist,
        payload?.data?.creator?.playlists,
        payload?.data?.playlist,
        payload?.data?.playlists,
        payload?.mydiss?.list,
        payload?.mymusic,
        payload?.createdDissList,
        payload?.createdList,
        payload?.creator,
        payload?.creator?.playlist,
        payload?.creator?.playlists,
        payload?.playlist,
        payload?.playlists,
    ];

    const matched = candidates.find((candidate) => Array.isArray(candidate));
    if (!matched) {
        throw new Error("User playlist payload did not contain a playlist array");
    }
    return matched;
}

export async function fetchUserSonglist(userId: string, cookie?: string | null) {
    const cookieStr = cookie || "";
    const requestedUin = Number.parseInt(userId, 10);
    const cookieUin = extractUin(cookieStr);
    const loginUin = Number.parseInt(cookieUin || userId, 10);
    const gtk = calcGtk(cookieStr);

    try {
        const res = await sendRequest<Record<string, any>>(USER_PROFILE_URL, "GET", {
            params: {
                _: Date.now(),
                cv: 4747474,
                ct: 24,
                format: "json",
                inCharset: "utf-8",
                outCharset: "utf-8",
                notice: 0,
                platform: "yqq.json",
                needNewCode: 0,
                uin: requestedUin,
                g_tk_new_20200303: gtk,
                g_tk: gtk,
                cid: 205360838,
                userid: requestedUin,
                reqfrom: 1,
                reqtype: 0,
                hostUin: requestedUin,
                loginUin,
            },
            headers: {
                Accept: "application/json, text/plain, */*",
                "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
                Origin: "https://y.qq.com",
                Referer: `https://y.qq.com/n/ryqq/profile/${userId}`,
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                ...(cookieStr ? { Cookie: cookieStr } : {}),
            },
        });

        const payload = res.data;
        if (!payload || typeof payload !== "object") {
            return { data: undefined, error: "Invalid user playlist response", cookieSummary: summarizeCookie(cookieStr) };
        }
        if ((typeof payload.code === "number" && payload.code !== 0) || payload?.data?.error) {
            const authExpired = payload.code === 1000 || payload.subcode === 1000 || payload.code === 2000;
            const msg = authExpired
                ? "QQ 音乐登录已过期，请重新扫码授权"
                : payload.message || payload.msg || payload.errmsg || payload.error || payload?.data?.error || "Failed to get user playlists";
            return { data: undefined, code: payload.code, authExpired, error: String(msg) };
        }

        const playlists = extractPlaylistsFromProfilePayload(payload);
        return { data: { code: 0, data: { playlists } } };
    } catch (error: any) {
        return { data: undefined, error: error?.message || "Failed to get user playlists" };
    }
}

export async function fetchLyric(songmid: string) {
    const res = await requestC("/lyric/fcgi-bin/fcg_query_lyric_new.fcg", {
        songmid,
        format: "json",
        outCharset: "utf-8",
        pcachetime: Date.now(),
    });
    const resData = res.data || {};
    const lyric = resData?.lyric ? Buffer.from(resData.lyric, "base64").toString() : "";
    return {
        data: {
            ...resData,
            lyric,
        },
    };
}

export async function fetchSonglistDetail(id: string, cookie?: string | null) {
    const res = await requestC(
        "/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg",
        {
            disstid: id,
            format: "json",
            outCharset: "utf-8",
            type: 1,
            json: 1,
            utf8: 1,
            onlysong: 0,
            new_format: 1,
        },
        cookie,
    );
    return { data: res.data };
}

export interface NormalizedRadioStation {
    id: string;
    title: string;
    groupTitle?: string;
    picUrl?: string;
}

export function extractRadioStationsFromPayload(payload: any): NormalizedRadioStation[] {
    const rawList =
        payload?.radiolist?.data?.radio_list ??
        payload?.data?.radiolist?.data?.radio_list ??
        payload?.radio_list ??
        payload?.stations ??
        [];

    if (!Array.isArray(rawList)) {
        return [];
    }

    const seen = new Set<string>();
    const stations: NormalizedRadioStation[] = [];

    const appendStation = (item: any, groupTitle?: string) => {
        if (!item || typeof item !== "object") return;
        const rawId = item.id ?? item.radioId ?? item.radio_id;
        const id = rawId !== undefined && rawId !== null ? String(rawId).trim() : "";
        const title = String(item.title || item.name || item.radioName || "").trim();
        if (!id || !title || seen.has(id)) return;
        seen.add(id);
        stations.push({
            id,
            title,
            ...(groupTitle ? { groupTitle } : {}),
            ...(item.pic_url || item.picUrl ? { picUrl: String(item.pic_url || item.picUrl) } : {}),
        });
    };

    for (const entry of rawList) {
        if (!entry || typeof entry !== "object") continue;
        const nested = Array.isArray(entry.list)
            ? entry.list
            : Array.isArray(entry.radioList)
                ? entry.radioList
                : Array.isArray(entry.radio_list)
                    ? entry.radio_list
                    : null;

        if (nested) {
            const groupTitle = String(entry.title || entry.name || "").trim() || undefined;
            for (const station of nested) {
                appendStation(station, groupTitle);
            }
        } else {
            appendStation(entry);
        }
    }

    return stations;
}

export async function fetchRadioTracks(radioId: string, cookie?: string | null) {
    const numericId = Number(radioId || "99");
    const res = await postMusicu(
        {
            songlist: {
                module: "mb_track_radio_svr",
                method: "get_radio_track",
                param: {
                    id: Number.isFinite(numericId) && numericId > 0 ? numericId : 99,
                    firstplay: 1,
                    num: 15,
                },
            },
            radiolist: {
                module: "pf.radiosvr",
                method: "GetRadiolist",
                param: {
                    ct: "24",
                },
            },
        },
        cookie,
    );
    return { data: res.data };
}

export async function fetchHotSearch() {
    const res = await requestC("/splcloud/fcgi-bin/gethotkey.fcg", {
        format: "json",
        outCharset: "utf-8",
    });
    return { data: res.data };
}
