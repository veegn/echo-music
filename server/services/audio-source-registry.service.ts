import { readAudioSourcesConfig } from "../config.js";
import { logWarn } from "../logger.js";
import {
    AudioSourceProvider,
    AudioSourceResolveContext,
    AudioSourceResolveResult,
} from "./audio-source.shared.js";
import * as musicCacheService from "./music-cache.service.js";
import * as qqMusicService from "./qqmusic.service.js";
import { youtubeAudioSourceProvider } from "./youtube-music.service.js";

const TAG = "AudioSourceRegistry";
const AUDIO_PRIORITY_SETTING_KEY = "audio_source_priority";
const SAFE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface RegisteredAudioSourceInfo {
    id: string;
    label: string;
    enabled: boolean;
    supportsProxyStream: boolean;
}

export interface AudioSourceSettingsState {
    priority: string[];
    defaultPriority: string[];
    isCustom: boolean;
    sources: RegisteredAudioSourceInfo[];
}

export interface PlatformAuthAlert {
    platform: "qqmusic" | "youtube";
    message: string;
}

export type RegistryResolveResult =
    | (Extract<AudioSourceResolveResult, { ok: true }> & {
        providerId: string;
        providerLabel: string;
        authAlerts?: PlatformAuthAlert[];
    })
    | {
        ok: false;
        reason: "superseded" | "failed";
        message: string;
        authAlerts?: PlatformAuthAlert[];
    };

const cacheAudioSourceProvider: AudioSourceProvider = {
    id: "cache",
    label: "离线曲库缓存",
    isEnabled: () => true,
    async resolveAudio(ctx: AudioSourceResolveContext): Promise<AudioSourceResolveResult> {
        const songmid = ctx.song.songmid;
        const available = await musicCacheService.verifyCachedAudioAvailable(songmid);
        if (!available) {
            return { ok: false, skipped: true };
        }
        const url = `/api/offline-library/audio/${songmid}`;
        return {
            ok: true,
            playUrl: url,
            sourceUrl: url,
            playQuality: "local-cache",
        };
    },
};

const qqMusicAudioSourceProvider: AudioSourceProvider = {
    id: "qqmusic",
    label: "QQ 音乐",
    isEnabled: () => true,
    async resolveAudio(ctx: AudioSourceResolveContext): Promise<AudioSourceResolveResult> {
        const songmid = ctx.song.songmid;
        try {
            const { result, playableUrl, quality } = await qqMusicService.resolveSongPlayback(
                songmid,
                ctx.cookie ?? null,
            );
            if (playableUrl) {
                return {
                    ok: true,
                    playUrl: playableUrl,
                    sourceUrl: playableUrl,
                    playQuality: quality ?? undefined,
                };
            }
            logWarn(TAG, "QQ Music did not return a playable URL", {
                songmid,
                quality: quality ?? null,
                resultCode: result?.data?.code ?? result?.code ?? null,
                resultMessage: result?.data?.msg || result?.data?.message || result?.msg || result?.message || null,
            });
            return {
                ok: false,
                message:
                    "QQ Music did not return a playable URL. Try binding a valid QQ Music cookie or choose a cached offline track.",
            };
        } catch (err) {
            logWarn(TAG, "QQ Music provider failed", {
                songmid,
                message: (err as Error)?.message,
            });
            return {
                ok: false,
                message: (err as Error)?.message || "QQ Music resolution failed",
            };
        }
    },
};

const providers = new Map<string, AudioSourceProvider>();

export function registerAudioSourceProvider(provider: AudioSourceProvider): void {
    const id = provider.id.trim().toLowerCase();
    if (!id) {
        throw new Error("Audio source provider id is required");
    }
    providers.set(id, provider);
}

export function unregisterAudioSourceProvider(id: string): boolean {
    return providers.delete(id.trim().toLowerCase());
}

export function getAudioSourceProvider(id: string): AudioSourceProvider | null {
    return providers.get(id.trim().toLowerCase()) ?? null;
}

export function listAudioSourceProviders(): RegisteredAudioSourceInfo[] {
    return Array.from(providers.values()).map((provider) => ({
        id: provider.id,
        label: provider.label,
        enabled: provider.isEnabled(),
        supportsProxyStream: typeof provider.resolveProxyStream === "function",
    }));
}

function appendMissingRegisteredProviders(orderedIds: string[]): string[] {
    const result = [...orderedIds];
    for (const id of providers.keys()) {
        if (!result.includes(id)) {
            result.push(id);
        }
    }
    return result;
}

function normalizePriorityList(raw: unknown, onlyRegistered = false): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
        const id = typeof item === "string" ? item.trim().toLowerCase() : "";
        if (!id || !SAFE_PROVIDER_ID_RE.test(id) || seen.has(id)) continue;
        if (onlyRegistered && !providers.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

export function getDefaultAudioSourcePriority(): string[] {
    return appendMissingRegisteredProviders(readAudioSourcesConfig().priority);
}

function readSavedAudioSourcePriority(): string[] | null {
    const raw = musicCacheService.getCacheSetting(AUDIO_PRIORITY_SETTING_KEY, "").trim();
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        const normalized = normalizePriorityList(parsed, true);
        return normalized.length > 0 ? appendMissingRegisteredProviders(normalized) : null;
    } catch {
        return null;
    }
}

export function getEffectiveAudioSourcePriority(): string[] {
    return readSavedAudioSourcePriority() ?? getDefaultAudioSourcePriority();
}

export function getAudioSourceSettingsState(): AudioSourceSettingsState {
    const saved = readSavedAudioSourcePriority();
    const defaultPriority = getDefaultAudioSourcePriority();
    return {
        priority: saved ?? defaultPriority,
        defaultPriority,
        isCustom: saved !== null,
        sources: listAudioSourceProviders(),
    };
}

export function setConfiguredAudioSourcePriority(priority: string[]): AudioSourceSettingsState {
    const normalized = normalizePriorityList(priority, true);
    if (normalized.length === 0) {
        throw new Error("至少需要保留一个有效的已注册音源");
    }
    const full = appendMissingRegisteredProviders(normalized);
    musicCacheService.setCacheSetting(AUDIO_PRIORITY_SETTING_KEY, JSON.stringify(full));
    return getAudioSourceSettingsState();
}

export function resetConfiguredAudioSourcePriority(): AudioSourceSettingsState {
    musicCacheService.setCacheSetting(AUDIO_PRIORITY_SETTING_KEY, "");
    return getAudioSourceSettingsState();
}

export async function resolveAudioWithFallback(
    ctx: AudioSourceResolveContext,
    isSuperseded: () => boolean,
): Promise<RegistryResolveResult> {
    const priority = getEffectiveAudioSourcePriority();
    const failures: Array<{ providerId: string; providerLabel: string; reason?: string; message: string }> = [];
    const authAlerts: PlatformAuthAlert[] = [];

    for (const sourceId of priority) {
        if (isSuperseded()) {
            return { ok: false, reason: "superseded", message: "Playback request superseded" };
        }

        const provider = getAudioSourceProvider(sourceId);
        if (!provider || !provider.isEnabled()) {
            continue;
        }

        const result = await provider.resolveAudio(ctx);
        if (isSuperseded()) {
            return { ok: false, reason: "superseded", message: "Playback request superseded" };
        }

        if (result.ok === true) {
            return {
                ...result,
                providerId: provider.id,
                providerLabel: provider.label,
                ...(authAlerts.length > 0 ? { authAlerts } : {}),
            };
        } else if (!result.skipped && result.message) {
            failures.push({
                providerId: provider.id,
                providerLabel: provider.label,
                reason: result.reason,
                message: result.message,
            });
            if (provider.id === "youtube" && result.reason === "bot_check") {
                authAlerts.push({ platform: "youtube", message: result.message });
            } else if (provider.id === "qqmusic" && result.reason === "auth_expired") {
                authAlerts.push({ platform: "qqmusic", message: result.message });
            }
        }
    }

    const prioritizedFailure =
        failures.find((f) => f.reason === "bot_check") ||
        failures.find((f) => f.reason === "unavailable");

    if (prioritizedFailure) {
        const otherLabels = failures
            .filter((f) => f !== prioritizedFailure)
            .map((f) => f.providerLabel);
        const suffix = otherLabels.length > 0 ? `（备用源 ${otherLabels.join(" / ")} 亦无可用播放链接）` : "";
        return {
            ok: false,
            reason: "failed",
            message: `${prioritizedFailure.message}${suffix}`,
            ...(authAlerts.length > 0 ? { authAlerts } : {}),
        };
    }

    const lastFailureMessage =
        failures.length > 1
            ? `${failures[0].providerLabel}: ${failures[0].message.trim()}（备用源 ${failures.slice(1).map((f) => f.providerLabel).join(" / ")} 亦无可用播放链接）`
            : failures.length === 1
                ? failures[0].message
                : "";

    return {
        ok: false,
        reason: "failed",
        message:
            lastFailureMessage ||
            "No configured audio source returned a playable URL. Try binding a valid cookie or enabling another public music source.",
        ...(authAlerts.length > 0 ? { authAlerts } : {}),
    };
}

registerAudioSourceProvider(cacheAudioSourceProvider);
registerAudioSourceProvider(qqMusicAudioSourceProvider);
registerAudioSourceProvider(youtubeAudioSourceProvider);
