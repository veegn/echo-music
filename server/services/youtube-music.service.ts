import axios from "axios";
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import { readAudioSourcesConfig, resolveStoragePaths, YouTubeMusicConfig } from "../config.js";
import { logInfo, logWarn } from "../logger.js";
import {
    AudioSourceProvider,
    AudioSourceProxyResult,
    AudioSourceResolveContext,
    AudioSourceResolveResult,
    createConcurrencyLimiter,
    createExpiringStreamCache,
    createSingleFlightMap,
    parseDurationText,
    pickBestTrackCandidate,
    scoreTrackCandidate,
    TrackMatchCandidate,
    TrackMatchTarget,
} from "./audio-source.shared.js";
import { getMimeType } from "./object-storage.service.js";

const execFileAsync = promisify(execFile);

const TAG = "YouTubeMusicService";
const YTM_SEARCH_URL = "https://music.youtube.com/youtubei/v1/search?prettyPrint=false";
const YTM_SONGS_FILTER_PARAMS = "EgWKAQIIAWoMEAMQBBAJEAoQBRAV";
const RESOLVED_STREAM_TTL_MS = 4 * 60 * 60 * 1000;
const BOT_CHECK_COOLDOWN_MS = 30 * 1000;
// Core YouTube account login cookies required for yt-dlp to treat a session as authenticated.
// Auxiliary cookies like __Secure-3PSID alone are not sufficient when primary session cookies are rotated/cleared.
const YOUTUBE_SESSION_COOKIE_NAMES = new Set([
    "SID",
    "SAPISID",
    "LOGIN_INFO",
    "__Secure-1PSID",
    "__Secure-1PAPISID",
]);

export interface YouTubeAuthStatus {
    configured: boolean;
    source: "env" | "settings" | "none";
    cookieCount: number;
    hasSessionCookies: boolean;
    updatedAt: string | null;
    authExpired: boolean;
    lastAuthError: string | null;
    lastAuthErrorAt: string | null;
}

export { parseDurationText };
export type YouTubeSearchTarget = TrackMatchTarget;

export interface YouTubeCandidate {
    videoId: string;
    title: string;
    artists: string;
    album?: string;
    channel?: string;
    durationSec: number;
    isYtmSong: boolean;
    rankIndex: number;
}

export interface ResolvedYouTubeAudio {
    songmid: string;
    videoId: string;
    title: string;
    artists: string;
    durationSec: number;
    url: string;
    ext: string;
    mimeType: string;
    httpHeaders: Record<string, string>;
    resolvedAt: number;
    expiresAt: number;
}

export type YouTubeMusicResolveResult =
    | { ok: true; audio: ResolvedYouTubeAudio; cached: boolean }
    | {
        ok: false;
        reason: "disabled" | "unavailable" | "bot_check" | "no_match" | "failed";
        message: string;
    };

export interface YouTubeMusicTestOverrides {
    config?: Partial<YouTubeMusicConfig>;
    searchInnerTube?: (target: YouTubeSearchTarget) => Promise<YouTubeCandidate[]>;
    execYtDlp?: (args: string[], cfg: YouTubeMusicConfig) => Promise<string>;
}

const resolvedStreamCache = createExpiringStreamCache<ResolvedYouTubeAudio>(RESOLVED_STREAM_TTL_MS);
const singleFlightResolves = createSingleFlightMap<YouTubeMusicResolveResult>();
const runWithYtDlpLimit = createConcurrencyLimiter(() => getEffectiveConfig().maxConcurrent);
const MAX_KNOWN_TRACK_META = 500;
const knownTrackMetaCache = new Map<string, YouTubeSearchTarget>();
let authTestInflight: Promise<{
    ok: boolean;
    reason?: "disabled" | "unavailable" | "bot_check" | "failed";
    message: string;
    auth: YouTubeAuthStatus;
}> | null = null;
let botCheckCooldownUntil = 0;
let lastYouTubeAuthError: string | null = null;
let lastYouTubeAuthErrorAt: string | null = null;
let ytdlpMissingLogged = false;
let ytdlpSupportsJsRuntimes = true;
let testOverrides: YouTubeMusicTestOverrides | null = null;

function recordYouTubeAuthFailure(message: string): void {
    lastYouTubeAuthError = message;
    lastYouTubeAuthErrorAt = new Date().toISOString();
}

function clearYouTubeAuthFailure(): void {
    lastYouTubeAuthError = null;
    lastYouTubeAuthErrorAt = null;
}

export function setYouTubeMusicTestOverrides(overrides: YouTubeMusicTestOverrides | null): void {
    testOverrides = overrides;
    resolvedStreamCache.clear();
    singleFlightResolves.clear();
    knownTrackMetaCache.clear();
    authTestInflight = null;
    botCheckCooldownUntil = 0;
    clearYouTubeAuthFailure();
    ytdlpMissingLogged = false;
    ytdlpSupportsJsRuntimes = true;
}

function rememberTrackMeta(songmid: string, target: YouTubeSearchTarget): void {
    if (!songmid || !target.songname) return;
    if (knownTrackMetaCache.has(songmid)) {
        knownTrackMetaCache.delete(songmid);
    } else if (knownTrackMetaCache.size >= MAX_KNOWN_TRACK_META) {
        const oldestKey = knownTrackMetaCache.keys().next().value;
        if (oldestKey) knownTrackMetaCache.delete(oldestKey);
    }
    knownTrackMetaCache.set(songmid, {
        songmid,
        songname: target.songname,
        singer: target.singer || "",
        albumname: target.albumname,
        interval: target.interval,
    });
}

function getManagedCookiesFilePath(): string {
    return path.join(resolveStoragePaths().baseDir, "youtube-cookies.txt");
}

function getYtDlpCacheDir(): string {
    return path.join(resolveStoragePaths().baseDir, "yt-dlp-cache");
}

function getEffectiveConfig(): YouTubeMusicConfig {
    const base = readAudioSourcesConfig().youtube;
    let cookiesFile = base.cookiesFile;
    if (!cookiesFile) {
        const managedPath = getManagedCookiesFilePath();
        if (fs.existsSync(managedPath)) {
            cookiesFile = managedPath;
        }
    }
    const resolvedBase = { ...base, cookiesFile };
    if (!testOverrides?.config) return resolvedBase;
    return { ...resolvedBase, ...testOverrides.config };
}

function inspectCookiesContent(rawContent: string): { cookieCount: number; hasSessionCookies: boolean } {
    let cookieCount = 0;
    let hasSessionCookies = false;
    for (const rawLine of rawContent.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const cols = rawLine.split("\t");
        if (cols.length >= 7) {
            cookieCount += 1;
            const name = cols[5]?.trim();
            if (name && YOUTUBE_SESSION_COOKIE_NAMES.has(name)) {
                hasSessionCookies = true;
            }
        }
    }
    return { cookieCount, hasSessionCookies };
}

export function normalizeYouTubeCookiesInput(rawInput: string): {
    ok: true;
    content: string;
    cookieCount: number;
    hasSessionCookies: boolean;
} | {
    ok: false;
    message: string;
} {
    const trimmed = String(rawInput || "").trim();
    if (!trimmed) {
        return { ok: false, message: "Cookie 内容不能为空" };
    }

    const lines = trimmed.split(/\r?\n/);
    const netscapeRows: string[] = [];
    let looksLikeNetscape = false;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith("# Netscape HTTP Cookie File") || line.startsWith("# HTTP Cookie File")) {
            looksLikeNetscape = true;
            continue;
        }
        if (line.startsWith("#HttpOnly_")) {
            const cols = line.split("\t");
            if (cols.length >= 7) {
                looksLikeNetscape = true;
                netscapeRows.push(cols.slice(0, 7).join("\t"));
            }
            continue;
        }
        if (line.startsWith("#")) continue;
        const cols = line.split("\t");
        if (cols.length >= 7) {
            looksLikeNetscape = true;
            netscapeRows.push(cols.slice(0, 7).join("\t"));
        }
    }

    if (!looksLikeNetscape) {
        const cleanedHeader = trimmed.replace(/^cookie\s*:\s*/i, "").replace(/\r?\n/g, "; ");
        const expiry = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
        for (const pair of cleanedHeader.split(";")) {
            const seg = pair.trim();
            if (!seg) continue;
            const eqIdx = seg.indexOf("=");
            if (eqIdx <= 0) continue;
            const name = seg.slice(0, eqIdx).trim();
            const value = seg.slice(eqIdx + 1).trim();
            if (!name || !value) continue;
            netscapeRows.push(`.youtube.com\tTRUE\t/\tTRUE\t${expiry}\t${name}\t${value}`);
        }
    }

    if (netscapeRows.length === 0) {
        return {
            ok: false,
            message: "未识别到有效的 Cookie 条目，请粘贴 Cookie 请求头或 Netscape 格式 cookies.txt 纯文本",
        };
    }

    const content = `# Netscape HTTP Cookie File\n# Managed by Echo Music Settings\n${netscapeRows.join("\n")}\n`;
    const stats = inspectCookiesContent(content);
    if (!stats.hasSessionCookies) {
        return {
            ok: false,
            message: "未检测到 YouTube 登录态字段（如 SID / SAPISID / __Secure-1PSID / LOGIN_INFO），请先登录 YouTube 后再导出 Cookie",
        };
    }

    return {
        ok: true,
        content,
        cookieCount: stats.cookieCount,
        hasSessionCookies: stats.hasSessionCookies,
    };
}

export function getYouTubeAuthStatus(): YouTubeAuthStatus {
    const buildStatus = (
        configured: boolean,
        source: "env" | "settings" | "none",
        cookieCount: number,
        hasSessionCookies: boolean,
        updatedAt: string | null,
    ): YouTubeAuthStatus => {
        const missingSession = configured && !hasSessionCookies;
        const authExpired = missingSession || (configured && Boolean(lastYouTubeAuthError));
        const lastAuthError = missingSession
            ? "当前保存的 YouTube Cookie 缺少核心登录态字段，已失效，请重新导入"
            : configured
                ? lastYouTubeAuthError
                : null;
        return {
            configured,
            source,
            cookieCount,
            hasSessionCookies,
            updatedAt,
            authExpired,
            lastAuthError,
            lastAuthErrorAt: authExpired ? lastYouTubeAuthErrorAt || updatedAt : null,
        };
    };

    const base = readAudioSourcesConfig().youtube;
    if (base.cookiesFile) {
        let stats = { cookieCount: 0, hasSessionCookies: false };
        let updatedAt: string | null = null;
        try {
            if (fs.existsSync(base.cookiesFile)) {
                stats = inspectCookiesContent(fs.readFileSync(base.cookiesFile, "utf8"));
                updatedAt = fs.statSync(base.cookiesFile).mtime.toISOString();
            }
        } catch {
            // ignore stat/read error on env path
        }
        return buildStatus(true, "env", stats.cookieCount, stats.hasSessionCookies, updatedAt);
    }

    const managedPath = getManagedCookiesFilePath();
    if (fs.existsSync(managedPath)) {
        try {
            const raw = fs.readFileSync(managedPath, "utf8");
            const stats = inspectCookiesContent(raw);
            const mtime = fs.statSync(managedPath).mtime.toISOString();
            return buildStatus(stats.cookieCount > 0, "settings", stats.cookieCount, stats.hasSessionCookies, mtime);
        } catch {
            return buildStatus(false, "none", 0, false, null);
        }
    }

    return buildStatus(false, "none", 0, false, null);
}

export function saveYouTubeCookies(rawInput: string):
    | { ok: true; status: YouTubeAuthStatus }
    | { ok: false; message: string } {
    const parsed = normalizeYouTubeCookiesInput(rawInput);
    if (parsed.ok === false) {
        return { ok: false, message: parsed.message };
    }

    const targetPath = getManagedCookiesFilePath();
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, parsed.content, { encoding: "utf8", mode: 0o600 });

    botCheckCooldownUntil = 0;
    clearYouTubeAuthFailure();
    authTestInflight = null;
    resolvedStreamCache.clear();
    logInfo(TAG, "Saved managed YouTube Music cookies", {
        cookieCount: parsed.cookieCount,
        hasSessionCookies: parsed.hasSessionCookies,
    });

    return { ok: true, status: getYouTubeAuthStatus() };
}

export function clearYouTubeCookies(): YouTubeAuthStatus {
    const managedPath = getManagedCookiesFilePath();
    if (fs.existsSync(managedPath)) {
        fs.unlinkSync(managedPath);
    }
    botCheckCooldownUntil = 0;
    clearYouTubeAuthFailure();
    authTestInflight = null;
    resolvedStreamCache.clear();
    logInfo(TAG, "Cleared managed YouTube Music cookies");
    return getYouTubeAuthStatus();
}

export async function testYouTubeAuthConnection(): Promise<{
    ok: boolean;
    reason?: "disabled" | "unavailable" | "bot_check" | "failed";
    message: string;
    auth: YouTubeAuthStatus;
}> {
    if (authTestInflight) {
        return authTestInflight;
    }

    let pending: Promise<{
        ok: boolean;
        reason?: "disabled" | "unavailable" | "bot_check" | "failed";
        message: string;
        auth: YouTubeAuthStatus;
    }> | null = null;
    pending = (async () => {
        try {
            const cfg = getEffectiveConfig();
            const auth = getYouTubeAuthStatus();
            if (!cfg.enabled) {
                return { ok: false, reason: "disabled" as const, message: "YouTube Music 音源未启用", auth };
            }
            if (auth.configured && !auth.hasSessionCookies) {
                return {
                    ok: false,
                    reason: "bot_check" as const,
                    message: "当前保存的 Cookie 缺少核心登录态字段（SID / SAPISID / LOGIN_INFO / __Secure-1PSID），请使用无痕窗口重新登录 YouTube 并粘贴 Cookie",
                    auth,
                };
            }

            const { stderr } = await extractStreamByVideoIdWithMeta(
                "__yt_auth_probe__",
                {
                    videoId: "dQw4w9WgXcQ",
                    title: "Rick Astley - Never Gonna Give You Up",
                    artists: "Rick Astley",
                    durationSec: 213,
                    isYtmSong: true,
                    rankIndex: 0,
                },
                cfg,
                { verbose: true },
            );

            if (auth.configured && /\[debug\]/i.test(stderr) && !/found youtube account cookies/i.test(stderr)) {
                const msg = "YouTube Cookie 已失效或未被识别，请使用无痕窗口重新登录并粘贴 Cookie";
                recordYouTubeAuthFailure(msg);
                return {
                    ok: false,
                    reason: "bot_check" as const,
                    message: msg,
                    auth: getYouTubeAuthStatus(),
                };
            }

            botCheckCooldownUntil = 0;
            clearYouTubeAuthFailure();
            return {
                ok: true,
                message: auth.configured ? "YouTube 授权有效，可正常提取音频流" : "当前网络无需授权即可正常提取音频流",
                auth: getYouTubeAuthStatus(),
            };
        } catch (err: any) {
            const cfg = getEffectiveConfig();
            const auth = getYouTubeAuthStatus();
            const errCode = err?.code;
            const errMessage = String(err?.stderr || err?.message || err || "");
            if (errCode === "ENOENT") {
                return {
                    ok: false,
                    reason: "unavailable" as const,
                    message: `未检测到 ${cfg.ytdlpBin}，请先安装 yt-dlp`,
                    auth,
                };
            }
            if (isBotCheckErrorMessage(errMessage)) {
                const msg = auth.configured
                    ? "YouTube Cookie 已失效并触发人机验证拦截，请使用无痕窗口重新导出最新登录态 Cookie"
                    : "YouTube 触发了人机验证，请粘贴登录后的 Cookie 纯文本再测试";
                if (auth.configured) {
                    recordYouTubeAuthFailure(msg);
                }
                return {
                    ok: false,
                    reason: "bot_check" as const,
                    message: msg,
                    auth: getYouTubeAuthStatus(),
                };
            }
            return {
                ok: false,
                reason: "failed" as const,
                message: errMessage.slice(0, 220) || "YouTube 连通性测试失败",
                auth,
            };
        } finally {
            if (authTestInflight === pending) {
                authTestInflight = null;
            }
        }
    })();

    authTestInflight = pending;
    return pending;
}

export function isYouTubeMusicEnabled(): boolean {
    return getEffectiveConfig().enabled;
}

export function getCachedYouTubeStream(songmid: string): ResolvedYouTubeAudio | null {
    return resolvedStreamCache.get(songmid);
}

export function invalidateCachedYouTubeStream(songmid: string): void {
    resolvedStreamCache.delete(songmid);
}

function toMatchCandidate(candidate: YouTubeCandidate): TrackMatchCandidate & { raw: YouTubeCandidate } {
    return {
        id: candidate.videoId,
        title: candidate.title,
        artists: candidate.artists,
        album: candidate.album,
        channel: candidate.channel,
        durationSec: candidate.durationSec,
        isOfficialAudio: candidate.isYtmSong,
        rankIndex: candidate.rankIndex,
        raw: candidate,
    };
}

export function scoreYouTubeCandidate(
    target: YouTubeSearchTarget,
    candidate: YouTubeCandidate,
): number {
    return scoreTrackCandidate(target, toMatchCandidate(candidate));
}

export function pickBestYouTubeCandidate(
    target: YouTubeSearchTarget,
    candidates: YouTubeCandidate[],
): YouTubeCandidate | null {
    const picked = pickBestTrackCandidate(target, candidates.map(toMatchCandidate));
    return picked ? picked.raw : null;
}

export function parseYtmSearchResponse(data: any): YouTubeCandidate[] {
    const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs;
    if (!Array.isArray(tabs)) return [];

    const results: YouTubeCandidate[] = [];
    for (const tab of tabs) {
        const sections = tab?.tabRenderer?.content?.sectionListRenderer?.contents;
        if (!Array.isArray(sections)) continue;
        for (const section of sections) {
            const items = section?.musicShelfRenderer?.contents;
            if (!Array.isArray(items)) continue;
            for (const wrapper of items) {
                const item = wrapper?.musicResponsiveListItemRenderer;
                if (!item) continue;

                const videoId = String(
                    item?.playlistItemData?.videoId
                    || item?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId
                    || "",
                ).trim();
                if (!videoId) continue;

                const flexCols = Array.isArray(item.flexColumns) ? item.flexColumns : [];
                const titleRuns = flexCols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
                const title = Array.isArray(titleRuns)
                    ? titleRuns.map((r: any) => String(r?.text || "")).join("").trim()
                    : "";
                if (!title) continue;

                const metaRuns = flexCols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
                const segments = Array.isArray(metaRuns)
                    ? metaRuns
                        .map((r: any) => String(r?.text || "").trim())
                        .filter((text: string) => Boolean(text) && text !== "•" && text !== "·")
                    : [];

                let durationSec = 0;
                const nonDurationSegments: string[] = [];
                for (const seg of segments) {
                    const parsed = parseDurationText(seg);
                    if (parsed > 0 && durationSec === 0) {
                        durationSec = parsed;
                    } else {
                        nonDurationSegments.push(seg);
                    }
                }

                const filteredMeta = nonDurationSegments.filter(
                    (seg) => !/^(song|歌曲|video|视频)$/i.test(seg),
                );
                const artists = filteredMeta[0] || "";
                const album = filteredMeta.length > 1 ? filteredMeta[filteredMeta.length - 1] : undefined;

                results.push({
                    videoId,
                    title,
                    artists,
                    album,
                    durationSec,
                    isYtmSong: true,
                    rankIndex: results.length,
                });
                if (results.length >= 10) return results;
            }
        }
    }
    return results;
}

async function searchYouTubeMusicInnerTube(
    target: YouTubeSearchTarget,
    cfg: YouTubeMusicConfig,
): Promise<YouTubeCandidate[]> {
    if (testOverrides?.searchInnerTube) {
        return testOverrides.searchInnerTube(target);
    }

    const query = `${target.songname} ${target.singer}`.trim();
    if (!query) return [];

    const response = await axios.post(
        YTM_SEARCH_URL,
        {
            context: {
                client: {
                    clientName: "WEB_REMIX",
                    clientVersion: "1.20241127.01.00",
                    hl: "zh-CN",
                    gl: "US",
                },
            },
            query,
            params: YTM_SONGS_FILTER_PARAMS,
        },
        {
            headers: {
                "User-Agent":
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                Origin: "https://music.youtube.com",
                Referer: "https://music.youtube.com/",
            },
            timeout: Math.min(cfg.timeoutMs, 10000),
        },
    );

    return parseYtmSearchResponse(response.data);
}

function getYtDlpJsRuntimeArg(): string | null {
    if (!ytdlpSupportsJsRuntimes || !process.execPath) return null;
    const runtime = (process.versions as Record<string, string | undefined>)?.bun ? "bun" : "node";
    return `${runtime}:${process.execPath}`;
}

function buildBaseYtDlpArgs(cfg: YouTubeMusicConfig): string[] {
    const args: string[] = ["--cache-dir", getYtDlpCacheDir()];
    // yt-dlp only enables deno by default; authenticated YouTube clients require an explicit Node runtime for EJS solving.
    const jsRuntime = getYtDlpJsRuntimeArg();
    if (jsRuntime) {
        args.push("--js-runtimes", jsRuntime);
    }
    if (cfg.proxy) {
        args.push("--proxy", cfg.proxy);
    }
    if (cfg.cookiesFile) {
        args.push("--cookies", cfg.cookiesFile);
    }
    return args;
}

function stripJsRuntimesArg(args: string[]): string[] {
    const filtered: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--js-runtimes") {
            i += 1;
            continue;
        }
        filtered.push(args[i]);
    }
    return filtered;
}

export async function withIsolatedCookiesArgs<T>(
    args: string[],
    fn: (effectiveArgs: string[]) => Promise<T>,
): Promise<T> {
    const cookieIdx = args.indexOf("--cookies");
    const sourcePath = cookieIdx >= 0 ? args[cookieIdx + 1] : "";
    if (!sourcePath || !fs.existsSync(sourcePath)) {
        return fn(args);
    }

    const tempPath = path.join(
        os.tmpdir(),
        `echo-yt-cookies-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`,
    );
    await fs.promises.copyFile(sourcePath, tempPath);
    try {
        await fs.promises.chmod(tempPath, 0o600);
    } catch {
        // ignore chmod failures on non-POSIX filesystems
    }

    const effectiveArgs = [...args];
    effectiveArgs[cookieIdx + 1] = tempPath;
    try {
        return await fn(effectiveArgs);
    } finally {
        await fs.promises.unlink(tempPath).catch(() => {});
    }
}

async function execYtDlpCommand(
    args: string[],
    cfg: YouTubeMusicConfig,
): Promise<{ stdout: string; stderr: string }> {
    if (testOverrides?.execYtDlp) {
        const stdout = await testOverrides.execYtDlp(args, cfg);
        return { stdout, stderr: "" };
    }
    return runWithYtDlpLimit(async () =>
        withIsolatedCookiesArgs(args, async (effectiveArgs) => {
            const { stdout, stderr } = await execFileAsync(cfg.ytdlpBin, effectiveArgs, {
                timeout: cfg.timeoutMs,
                maxBuffer: 8 * 1024 * 1024,
                killSignal: "SIGKILL",
            });
            return { stdout: String(stdout || ""), stderr: String(stderr || "") };
        }),
    );
}

async function runYtDlpWithOutput(
    args: string[],
    cfg: YouTubeMusicConfig,
): Promise<{ stdout: string; stderr: string }> {
    try {
        return await execYtDlpCommand(args, cfg);
    } catch (err: any) {
        const errMessage = String(err?.stderr || err?.message || err || "");
        if (args.includes("--js-runtimes") && /no such option:\s*--js-runtimes/i.test(errMessage)) {
            ytdlpSupportsJsRuntimes = false;
            logWarn(TAG, "yt-dlp does not support --js-runtimes; retrying without it", {
                ytdlpBin: cfg.ytdlpBin,
            });
            return execYtDlpCommand(stripJsRuntimesArg(args), cfg);
        }
        throw err;
    }
}

async function runYtDlp(args: string[], cfg: YouTubeMusicConfig): Promise<string> {
    const { stdout } = await runYtDlpWithOutput(args, cfg);
    return stdout;
}

async function searchViaYtDlp(target: YouTubeSearchTarget, cfg: YouTubeMusicConfig): Promise<YouTubeCandidate[]> {
    const query = `${target.songname} ${target.singer} audio`.trim();
    if (!query) return [];

    const args = [
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        ...buildBaseYtDlpArgs(cfg),
        `ytsearch5:${query}`,
    ];
    const stdout = await runYtDlp(args, cfg);
    const parsed = JSON.parse(stdout);
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return entries
        .map((entry: any, index: number): YouTubeCandidate => ({
            videoId: String(entry?.id || "").trim(),
            title: String(entry?.title || "").trim(),
            artists: String(entry?.artist || entry?.uploader || entry?.channel || "").trim(),
            channel: String(entry?.channel || entry?.uploader || "").trim(),
            durationSec: Number(entry?.duration || 0),
            isYtmSong: false,
            rankIndex: index,
        }))
        .filter((c: YouTubeCandidate) => Boolean(c.videoId && c.title));
}

function isBotCheckErrorMessage(message: string): boolean {
    return /sign in to confirm|not a bot|po token|confirm you.?re not a bot|cookies are no longer valid|login required/i.test(message);
}

async function extractStreamByVideoIdWithMeta(
    songmid: string,
    candidate: YouTubeCandidate,
    cfg: YouTubeMusicConfig,
    options: { verbose?: boolean } = {},
): Promise<{ audio: ResolvedYouTubeAudio; stderr: string }> {
    const watchUrl = `https://music.youtube.com/watch?v=${encodeURIComponent(candidate.videoId)}`;
    const args = [
        "-f",
        "bestaudio[ext=m4a]/bestaudio[vcodec=none]/bestaudio",
        "--dump-single-json",
        "--no-playlist",
        options.verbose ? "--verbose" : "--no-warnings",
        ...buildBaseYtDlpArgs(cfg),
        watchUrl,
    ];
    const { stdout, stderr } = await runYtDlpWithOutput(args, cfg);
    const info = JSON.parse(stdout);

    const streamUrl = String(info?.url || "").trim();
    if (!streamUrl) {
        throw new Error("yt-dlp did not return a playable audio stream URL");
    }

    const rawExt = String(info?.ext || "m4a").replace(/^\./, "").toLowerCase() || "m4a";
    const ext = rawExt === "opus" ? "webm" : rawExt;
    const mimeType = getMimeType(`.${ext}`);
    const rawHeaders = info?.http_headers && typeof info.http_headers === "object" ? info.http_headers : {};
    const httpHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
        if (typeof v === "string" && v) {
            httpHeaders[k] = v;
        }
    }

    const now = Date.now();
    return {
        stderr,
        audio: {
            songmid,
            videoId: candidate.videoId,
            title: String(info?.title || candidate.title),
            artists: String(info?.artist || candidate.artists || info?.channel || ""),
            durationSec: Number(info?.duration || candidate.durationSec || 0),
            url: streamUrl,
            ext,
            mimeType,
            httpHeaders,
            resolvedAt: now,
            expiresAt: now + RESOLVED_STREAM_TTL_MS,
        },
    };
}

async function extractStreamByVideoId(
    songmid: string,
    candidate: YouTubeCandidate,
    cfg: YouTubeMusicConfig,
): Promise<ResolvedYouTubeAudio> {
    const { audio } = await extractStreamByVideoIdWithMeta(songmid, candidate, cfg);
    return audio;
}

export async function resolveYouTubeAudio(
    target: YouTubeSearchTarget,
    options: { forceRefresh?: boolean } = {},
): Promise<YouTubeMusicResolveResult> {
    const cfg = getEffectiveConfig();
    if (!cfg.enabled) {
        return { ok: false, reason: "disabled", message: "YouTube Music 音源未启用" };
    }

    const songmid = String(target.songmid || "").trim() || `${target.songname}::${target.singer}`;
    rememberTrackMeta(songmid, target);
    if (!options.forceRefresh) {
        const cached = resolvedStreamCache.get(songmid);
        if (cached) {
            return { ok: true, audio: cached, cached: true };
        }
    } else {
        resolvedStreamCache.delete(songmid);
    }

    if (Date.now() < botCheckCooldownUntil && !cfg.cookiesFile) {
        return {
            ok: false,
            reason: "bot_check",
            message: "YouTube 触发了人机验证，请在「设置 → YouTube Music 授权」绑定 Cookie 后重试",
        };
    }

    return singleFlightResolves.run(songmid, async () => {
        try {
            let candidates: YouTubeCandidate[] = [];
            if (cfg.preferYtmSearch) {
                try {
                    candidates = await searchYouTubeMusicInnerTube(target, cfg);
                } catch (err) {
                    logWarn(TAG, "YouTube Music InnerTube search failed, falling back to yt-dlp search", {
                        songmid,
                        message: (err as Error)?.message,
                    });
                }
            }

            let best = pickBestYouTubeCandidate(target, candidates);
            if (!best) {
                const ytDlpCandidates = await searchViaYtDlp(target, cfg);
                best = pickBestYouTubeCandidate(target, ytDlpCandidates);
            }

            if (!best) {
                return {
                    ok: false,
                    reason: "no_match",
                    message: `YouTube Music 未匹配到合适音轨: ${target.songname}`,
                };
            }

            const audio = await extractStreamByVideoId(songmid, best, cfg);
            clearYouTubeAuthFailure();
            resolvedStreamCache.set(songmid, audio);

            logInfo(TAG, "Resolved YouTube Music audio stream", {
                songmid,
                videoId: audio.videoId,
                title: audio.title,
                ext: audio.ext,
                durationSec: audio.durationSec,
            });

            return { ok: true, audio, cached: false };
        } catch (err: any) {
            const errCode = err?.code;
            const errMessage = String(err?.stderr || err?.message || err || "");

            if (errCode === "ENOENT") {
                if (!ytdlpMissingLogged) {
                    ytdlpMissingLogged = true;
                    logWarn(TAG, "yt-dlp binary not found; YouTube Music audio source unavailable", {
                        ytdlpBin: cfg.ytdlpBin,
                    });
                }
                return {
                    ok: false,
                    reason: "unavailable",
                    message: `未检测到 ${cfg.ytdlpBin}，请先安装 yt-dlp 或检查 ECHO_MUSIC_YTDLP_BIN 配置`,
                };
            }

            if (isBotCheckErrorMessage(errMessage)) {
                botCheckCooldownUntil = Date.now() + BOT_CHECK_COOLDOWN_MS;
                const msg = cfg.cookiesFile
                    ? "YouTube Cookie 已失效或触发人机验证，请在「设置 → YouTube Music 授权」重新粘贴登录态 Cookie"
                    : "YouTube 触发了人机验证，请在「设置 → YouTube Music 授权」绑定 Cookie 后重试";
                if (cfg.cookiesFile) {
                    recordYouTubeAuthFailure(msg);
                }
                logWarn(TAG, "YouTube triggered anti-bot check during audio extraction", {
                    songmid,
                    hasCookiesFile: Boolean(cfg.cookiesFile),
                });
                return {
                    ok: false,
                    reason: "bot_check",
                    message: msg,
                };
            }

            logWarn(TAG, "Failed to resolve YouTube Music audio", {
                songmid,
                message: errMessage.slice(0, 300),
            });
            return {
                ok: false,
                reason: "failed",
                message: errMessage || "YouTube Music 音频解析失败",
            };
        }
    });
}

export const youtubeAudioSourceProvider: AudioSourceProvider = {
    id: "youtube",
    label: "YouTube Music",
    isEnabled: isYouTubeMusicEnabled,
    async resolveAudio(ctx: AudioSourceResolveContext): Promise<AudioSourceResolveResult> {
        const res = await resolveYouTubeAudio({
            songmid: ctx.song.songmid,
            songname: ctx.song.songname,
            singer: ctx.song.singer,
            albumname: ctx.song.albumname,
            interval: Number(ctx.song.interval || 0) || undefined,
        });
        if (res.ok === false) {
            return {
                ok: false,
                skipped: res.reason === "disabled",
                reason: res.reason,
                message: res.message,
            };
        }
        return {
            ok: true,
            playUrl: `/api/player/stream/youtube/${encodeURIComponent(ctx.song.songmid)}`,
            sourceUrl: res.audio.url,
            playQuality: `ytmusic-${res.audio.ext}`,
            durationSec: res.audio.durationSec,
            cacheOptions: {
                audioExt: res.audio.ext,
                headers: res.audio.httpHeaders,
            },
        };
    },
    async resolveProxyStream(song, options): Promise<AudioSourceProxyResult> {
        if (!options?.forceRefresh) {
            const cached = resolvedStreamCache.get(song.songmid);
            if (cached) {
                return {
                    ok: true,
                    stream: {
                        url: cached.url,
                        mimeType: cached.mimeType,
                        httpHeaders: cached.httpHeaders,
                        title: cached.title,
                        artists: cached.artists,
                        durationSec: cached.durationSec,
                    },
                };
            }
        }

        const fallbackMeta = knownTrackMetaCache.get(song.songmid);
        const resolvedSongname = song.songname || fallbackMeta?.songname || "";
        if (!resolvedSongname) {
            return { ok: false, message: "YouTube Music stream not found or expired" };
        }

        const resolved = await resolveYouTubeAudio(
            {
                songmid: song.songmid,
                songname: resolvedSongname,
                singer: song.singer || fallbackMeta?.singer || "",
                albumname: song.albumname || fallbackMeta?.albumname,
                interval: Number(song.interval || fallbackMeta?.interval || 0) || undefined,
            },
            options,
        );
        if (resolved.ok === false) {
            return { ok: false, message: resolved.message };
        }
        return {
            ok: true,
            stream: {
                url: resolved.audio.url,
                mimeType: resolved.audio.mimeType,
                httpHeaders: resolved.audio.httpHeaders,
                title: resolved.audio.title,
                artists: resolved.audio.artists,
                durationSec: resolved.audio.durationSec,
            },
        };
    },
    invalidateStreamCache(songmid: string): void {
        invalidateCachedYouTubeStream(songmid);
    },
};
