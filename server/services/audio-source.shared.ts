import { Song } from "../types.js";

const DURATION_RE = /^(\d{1,2}:)?\d{1,2}:\d{2}$/;

const UNWANTED_VARIANT_TOKENS = [
    "cover",
    "翻唱",
    "karaoke",
    "卡拉ok",
    "伴奏",
    "instrumental",
    "live",
    "现场",
    "remix",
    "nightcore",
    "slowed",
    "sped up",
    "reaction",
    "1 hour",
    "tutorial",
    "吉他教学",
];

export interface TrackMatchTarget {
    songmid?: string;
    songname: string;
    singer: string;
    albumname?: string;
    interval?: number;
}

export interface TrackMatchCandidate {
    id: string;
    title: string;
    artists: string;
    album?: string;
    channel?: string;
    durationSec: number;
    isOfficialAudio?: boolean;
    rankIndex: number;
}

export interface CachePlaybackOptions {
    audioExt?: string;
    headers?: Record<string, string>;
}

export interface AudioSourceResolveContext {
    clientId: string;
    roomId?: string;
    song: Song;
    cookie?: string | null;
}

export type AudioSourceResolveResult =
    | {
        ok: true;
        playUrl: string;
        sourceUrl: string;
        playQuality?: string | number;
        durationSec?: number;
        cacheOptions?: CachePlaybackOptions;
    }
    | {
        ok: false;
        skipped?: boolean;
        reason?: string;
        message?: string;
    };

export interface AudioSourceStreamResolution {
    url: string;
    mimeType: string;
    httpHeaders?: Record<string, string>;
    title?: string;
    artists?: string;
    durationSec?: number;
}

export type AudioSourceProxyResult =
    | { ok: true; stream: AudioSourceStreamResolution }
    | { ok: false; message: string };

/**
 * 公网音源 / 曲库适配器统一契约。
 * 任何新公网曲库（如 Bilibili、Navidrome、外部 HTTP Resolver 等）只需实现该接口并注册即可接入。
 */
export interface AudioSourceProvider {
    readonly id: string;
    readonly label: string;
    isEnabled(): boolean;
    resolveAudio(ctx: AudioSourceResolveContext): Promise<AudioSourceResolveResult>;
    /** 需走同源后端流代理（支持 Range/206、防盗链头转发）的音源可实现此钩子 */
    resolveProxyStream?(
        song: { songmid: string; songname?: string; singer?: string; albumname?: string; interval?: number },
        options?: { forceRefresh?: boolean },
    ): Promise<AudioSourceProxyResult>;
    invalidateStreamCache?(songmid: string): void;
}

export function parseDurationText(raw: string): number {
    const trimmed = String(raw || "").trim();
    if (!DURATION_RE.test(trimmed)) return 0;
    const parts = trimmed.split(":").map((part) => Number(part));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
    if (parts.length === 2) {
        return parts[0] * 60 + parts[1];
    }
    if (parts.length === 3) {
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return 0;
}

export function normalizeMatchText(value: string): string {
    return String(value || "")
        .toLowerCase()
        .replace(/[\(\)\[\]【】（）「」『』《》〈〉\-—_~·•.,!?'":;/\\|]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

export function tokenizeMatchText(value: string): string[] {
    const norm = normalizeMatchText(value);
    if (!norm) return [];
    return norm.split(" ").filter(Boolean);
}

/**
 * 跨平台候选取曲打分：结合歌名、歌手、官方频道标记、时长接近度，并惩罚非目标翻唱/伴奏/Loop版本。
 */
export function scoreTrackCandidate(
    target: TrackMatchTarget,
    candidate: TrackMatchCandidate,
): number {
    if (!candidate.id || !candidate.title) {
        return -1000;
    }

    const targetInterval = Number(target.interval || 0);
    if (candidate.durationSec > 900 && targetInterval > 0 && targetInterval < 700) {
        return -500;
    }

    let score = 0;
    if (candidate.isOfficialAudio) score += 30;
    if (candidate.channel && candidate.channel.endsWith(" - Topic")) score += 20;
    score += Math.max(0, 10 - candidate.rankIndex * 2);

    const normTargetTitle = normalizeMatchText(target.songname);
    const normCandTitle = normalizeMatchText(candidate.title);
    if (normTargetTitle && normCandTitle) {
        if (normCandTitle === normTargetTitle) {
            score += 35;
        } else if (normCandTitle.includes(normTargetTitle) || normTargetTitle.includes(normCandTitle)) {
            score += 25;
        } else {
            const targetTokens = tokenizeMatchText(target.songname);
            const matched = targetTokens.filter((token) => normCandTitle.includes(token));
            score += matched.length > 0 ? Math.min(20, matched.length * 10) : (candidate.isOfficialAudio ? 0 : -20);
        }
    }

    const singerTokens = tokenizeMatchText(target.singer);
    const candArtistHaystack = normalizeMatchText(`${candidate.artists} ${candidate.channel || ""} ${candidate.title}`);
    if (singerTokens.length > 0 && candArtistHaystack) {
        const artistMatches = singerTokens.filter((token) => candArtistHaystack.includes(token));
        if (artistMatches.length > 0) {
            score += 20;
        } else if (!candidate.isOfficialAudio) {
            score -= 10;
        }
    }

    if (targetInterval > 0 && candidate.durationSec > 0) {
        const diff = Math.abs(candidate.durationSec - targetInterval);
        if (diff <= 3) score += 35;
        else if (diff <= 6) score += 22;
        else if (diff <= 15) score += 8;
        else if (diff > 35) score -= 60;
    }

    const lowerTarget = target.songname.toLowerCase();
    const lowerCand = `${candidate.title} ${candidate.channel || ""}`.toLowerCase();
    let variantPenalty = 0;
    for (const token of UNWANTED_VARIANT_TOKENS) {
        if (!lowerTarget.includes(token) && lowerCand.includes(token)) {
            variantPenalty += 45;
        }
    }
    score -= Math.min(variantPenalty, 90);

    return score;
}

export function pickBestTrackCandidate<T extends TrackMatchCandidate>(
    target: TrackMatchTarget,
    candidates: T[],
    minScore = 15,
): T | null {
    let best: T | null = null;
    let bestScore = minScore - 1;
    for (const candidate of candidates) {
        const score = scoreTrackCandidate(target, candidate);
        if (score > bestScore) {
            bestScore = score;
            best = candidate;
        }
    }
    return best;
}

export function createConcurrencyLimiter(getMaxConcurrent: () => number) {
    let active = 0;
    const queue: Array<() => void> = [];

    return async function runWithLimit<T>(fn: () => Promise<T>): Promise<T> {
        const limit = Math.max(1, getMaxConcurrent());
        if (active >= limit) {
            await new Promise<void>((resolve) => {
                queue.push(resolve);
            });
        }
        active += 1;
        try {
            return await fn();
        } finally {
            active -= 1;
            const next = queue.shift();
            if (next) next();
        }
    };
}

export function createSingleFlightMap<T>() {
    const inflight = new Map<string, Promise<T>>();

    return {
        run(key: string, fn: () => Promise<T>): Promise<T> {
            const existing = inflight.get(key);
            if (existing) return existing;
            const work = fn().finally(() => {
                inflight.delete(key);
            });
            inflight.set(key, work);
            return work;
        },
        clear() {
            inflight.clear();
        },
    };
}

export function createExpiringStreamCache<T extends { expiresAt: number }>(defaultTtlMs: number) {
    const store = new Map<string, T>();

    return {
        get(key: string): T | null {
            if (!key) return null;
            const entry = store.get(key);
            if (!entry) return null;
            if (entry.expiresAt <= Date.now()) {
                store.delete(key);
                return null;
            }
            return entry;
        },
        set(key: string, value: Omit<T, "expiresAt"> & { expiresAt?: number }): T {
            const entry = {
                ...value,
                expiresAt: value.expiresAt ?? Date.now() + defaultTtlMs,
            } as T;
            store.set(key, entry);
            return entry;
        },
        delete(key: string): void {
            if (key) store.delete(key);
        },
        clear(): void {
            store.clear();
        },
    };
}
