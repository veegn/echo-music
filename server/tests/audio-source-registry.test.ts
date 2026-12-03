import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

const isolatedStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), "echo-audio-registry-test-"));
process.env.ECHO_MUSIC_STORAGE_DIR = isolatedStorageDir;
process.env.ECHO_MUSIC_STORAGE_DRIVER = "local";

import {
    createConcurrencyLimiter,
    createExpiringStreamCache,
    pickBestTrackCandidate,
} from "../services/audio-source.shared.js";

describe("audio-source-registry & shared primitives", () => {
    const customIds: string[] = [];
    let registry: typeof import("../services/audio-source-registry.service.js");

    before(async () => {
        registry = await import("../services/audio-source-registry.service.js");
    });

    after(async () => {
        const musicCache = await import("../services/music-cache.service.js");
        musicCache.shutdown();
        fs.rmSync(isolatedStorageDir, { recursive: true, force: true });
    });

    afterEach(() => {
        registry?.resetConfiguredAudioSourcePriority();
        for (const id of customIds.splice(0, customIds.length)) {
            registry?.unregisterAudioSourceProvider(id);
        }
    });

    it("registers and resolves custom public music source providers by configured priority", async () => {
        const prevPriority = process.env.ECHO_MUSIC_AUDIO_PRIORITY;
        process.env.ECHO_MUSIC_AUDIO_PRIORITY = "disabled-src,custom-failing,custom-bili,cache";

        customIds.push("disabled-src", "custom-failing", "custom-bili");

        registry.registerAudioSourceProvider({
            id: "disabled-src",
            label: "Disabled Source",
            isEnabled: () => false,
            async resolveAudio() {
                throw new Error("Should not be called when disabled");
            },
        });

        registry.registerAudioSourceProvider({
            id: "custom-failing",
            label: "Failing Public Source",
            isEnabled: () => true,
            async resolveAudio() {
                return { ok: false, message: "upstream unavailable" };
            },
        });

        registry.registerAudioSourceProvider({
            id: "custom-bili",
            label: "Bilibili Audio",
            isEnabled: () => true,
            async resolveAudio(ctx) {
                return {
                    ok: true,
                    playUrl: `/api/player/stream/custom-bili/${ctx.song.songmid}`,
                    sourceUrl: "https://example.invalid/audio.m4a",
                    playQuality: "bili-m4a",
                    durationSec: 210,
                    cacheOptions: { audioExt: "m4a" },
                };
            },
            async resolveProxyStream(song) {
                return {
                    ok: true,
                    stream: {
                        url: `https://example.invalid/${song.songmid}.m4a`,
                        mimeType: "audio/mp4",
                    },
                };
            },
        });

        try {
            const listed = registry.listAudioSourceProviders();
            const biliInfo = listed.find((s) => s.id === "custom-bili");
            assert.ok(biliInfo);
            assert.equal(biliInfo?.supportsProxyStream, true);
            assert.ok(registry.getAudioSourceProvider("custom-bili"));

            const resolved = await registry.resolveAudioWithFallback(
                {
                    clientId: "test-client",
                    song: {
                        id: "1",
                        songmid: "song-bili-1",
                        songname: "Track One",
                        singer: "Artist One",
                        albumname: "Album One",
                        albummid: "alb-1",
                        requestedBy: "Test",
                    },
                },
                () => false,
            );

            assert.equal(resolved.ok, true);
            if (resolved.ok) {
                assert.equal(resolved.providerId, "custom-bili");
                assert.equal(resolved.playUrl, "/api/player/stream/custom-bili/song-bili-1");
                assert.equal(resolved.cacheOptions?.audioExt, "m4a");
            }
        } finally {
            if (prevPriority === undefined) {
                delete process.env.ECHO_MUSIC_AUDIO_PRIORITY;
            } else {
                process.env.ECHO_MUSIC_AUDIO_PRIORITY = prevPriority;
            }
        }
    });

    it("persists and resets custom audio source priority order via settings helpers", () => {
        const initial = registry.getAudioSourceSettingsState();
        assert.equal(initial.isCustom, false);

        const updated = registry.setConfiguredAudioSourcePriority(["youtube", "cache", "qqmusic"]);
        assert.equal(updated.isCustom, true);
        assert.deepEqual(updated.priority.slice(0, 3), ["youtube", "cache", "qqmusic"]);

        const persisted = registry.getAudioSourceSettingsState();
        assert.equal(persisted.isCustom, true);
        assert.deepEqual(persisted.priority.slice(0, 3), ["youtube", "cache", "qqmusic"]);

        const reset = registry.resetConfiguredAudioSourcePriority();
        assert.equal(reset.isCustom, false);
        assert.deepEqual(reset.priority, reset.defaultPriority);
    });

    it("provides shared track matching, expiring stream cache, and concurrency limiting", async () => {
        const picked = pickBestTrackCandidate(
            { songname: "稻香", singer: "周杰伦", interval: 223 },
            [
                {
                    id: "c1",
                    title: "稻香 Cover",
                    artists: "Other",
                    durationSec: 223,
                    isOfficialAudio: false,
                    rankIndex: 0,
                },
                {
                    id: "c2",
                    title: "稻香",
                    artists: "周杰倫",
                    channel: "Jay Chou - Topic",
                    durationSec: 224,
                    isOfficialAudio: true,
                    rankIndex: 1,
                },
            ],
        );
        assert.equal(picked?.id, "c2");

        const cache = createExpiringStreamCache<{ url: string; expiresAt: number }>(1000);
        cache.set("k1", { url: "https://ok", expiresAt: Date.now() + 5000 });
        cache.set("k2", { url: "https://expired", expiresAt: Date.now() - 10 });
        assert.equal(cache.get("k1")?.url, "https://ok");
        assert.equal(cache.get("k2"), null);

        let active = 0;
        let peak = 0;
        const limit = createConcurrencyLimiter(() => 2);
        await Promise.all(
            [1, 2, 3, 4].map(() =>
                limit(async () => {
                    active += 1;
                    peak = Math.max(peak, active);
                    await new Promise((r) => setTimeout(r, 15));
                    active -= 1;
                }),
            ),
        );
        assert.equal(peak, 2);
    });

    it("surfaces bot_check failures from higher-priority sources instead of hiding behind fallback errors", async () => {
        const prevPriority = process.env.ECHO_MUSIC_AUDIO_PRIORITY;
        const origYoutube = registry.getAudioSourceProvider("youtube")!;
        const origQQ = registry.getAudioSourceProvider("qqmusic")!;
        process.env.ECHO_MUSIC_AUDIO_PRIORITY = "cache,youtube,qqmusic";

        registry.registerAudioSourceProvider({
            id: "youtube",
            label: "YouTube Music",
            isEnabled: () => true,
            async resolveAudio() {
                return {
                    ok: false,
                    reason: "bot_check",
                    message: "YouTube 触发了人机验证（当前 Cookie 可能已失效）",
                };
            },
        });

        registry.registerAudioSourceProvider({
            id: "qqmusic",
            label: "QQ 音乐",
            isEnabled: () => true,
            async resolveAudio() {
                return {
                    ok: false,
                    reason: "failed",
                    message: "QQ Music did not return a playable URL.",
                };
            },
        });

        try {
            const res = await registry.resolveAudioWithFallback(
                {
                    clientId: "agg-client",
                    song: {
                        id: "2",
                        songmid: "agg-song",
                        songname: "Blocked Track",
                        singer: "Artist",
                        albumname: "Album",
                        albummid: "",
                        requestedBy: "Test",
                    },
                },
                () => false,
            );
            assert.equal(res.ok, false);
            if (!res.ok) {
                assert.match(res.message || "", /人机验证/);
                assert.match(res.message || "", /QQ 音乐/);
                assert.equal(res.authAlerts?.length, 1);
                assert.equal(res.authAlerts?.[0].platform, "youtube");
            }
        } finally {
            registry.registerAudioSourceProvider(origYoutube);
            registry.registerAudioSourceProvider(origQQ);
            if (prevPriority === undefined) {
                delete process.env.ECHO_MUSIC_AUDIO_PRIORITY;
            } else {
                process.env.ECHO_MUSIC_AUDIO_PRIORITY = prevPriority;
            }
        }
    });
});
