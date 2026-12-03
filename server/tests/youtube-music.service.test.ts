import { describe, it, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

const isolatedStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), "echo-yt-auth-test-"));
process.env.ECHO_MUSIC_STORAGE_DIR = isolatedStorageDir;

import {
    clearYouTubeCookies,
    getYouTubeAuthStatus,
    invalidateCachedYouTubeStream,
    normalizeYouTubeCookiesInput,
    parseDurationText,
    parseYtmSearchResponse,
    pickBestYouTubeCandidate,
    resolveYouTubeAudio,
    saveYouTubeCookies,
    scoreYouTubeCandidate,
    setYouTubeMusicTestOverrides,
    testYouTubeAuthConnection,
    withIsolatedCookiesArgs,
    youtubeAudioSourceProvider,
} from "../services/youtube-music.service.js";

describe("youtube-music.service", () => {
    after(() => {
        fs.rmSync(isolatedStorageDir, { recursive: true, force: true });
    });

    afterEach(() => {
        setYouTubeMusicTestOverrides(null);
        clearYouTubeCookies();
    });

    it("parses duration strings and YouTube Music InnerTube search payloads", () => {
        assert.equal(parseDurationText("4:30"), 270);
        assert.equal(parseDurationText("1:02:05"), 3725);
        assert.equal(parseDurationText("invalid"), 0);

        const candidates = parseYtmSearchResponse({
            contents: {
                tabbedSearchResultsRenderer: {
                    tabs: [
                        {
                            tabRenderer: {
                                content: {
                                    sectionListRenderer: {
                                        contents: [
                                            {
                                                musicShelfRenderer: {
                                                    contents: [
                                                        {
                                                            musicResponsiveListItemRenderer: {
                                                                playlistItemData: { videoId: "SJKoWAd5ySo" },
                                                                flexColumns: [
                                                                    {
                                                                        musicResponsiveListItemFlexColumnRenderer: {
                                                                            text: { runs: [{ text: "晴天" }] },
                                                                        },
                                                                    },
                                                                    {
                                                                        musicResponsiveListItemFlexColumnRenderer: {
                                                                            text: {
                                                                                runs: [
                                                                                    { text: "周杰倫" },
                                                                                    { text: " • " },
                                                                                    { text: "葉惠美" },
                                                                                    { text: " • " },
                                                                                    { text: "4:30" },
                                                                                ],
                                                                            },
                                                                        },
                                                                    },
                                                                ],
                                                            },
                                                        },
                                                    ],
                                                },
                                            },
                                        ],
                                    },
                                },
                            },
                        },
                    ],
                },
            },
        });

        assert.equal(candidates.length, 1);
        assert.equal(candidates[0].videoId, "SJKoWAd5ySo");
        assert.equal(candidates[0].title, "晴天");
        assert.equal(candidates[0].artists, "周杰倫");
        assert.equal(candidates[0].album, "葉惠美");
        assert.equal(candidates[0].durationSec, 270);
        assert.equal(candidates[0].isYtmSong, true);
    });

    it("scores and picks official audio over covers or mismatched durations", () => {
        const target = {
            songmid: "qq-qingtian",
            songname: "晴天",
            singer: "周杰伦",
            interval: 269,
        };

        const best = pickBestYouTubeCandidate(target, [
            {
                videoId: "bad-cover",
                title: "晴天 Cover 翻唱版",
                artists: "Random Singer",
                durationSec: 270,
                isYtmSong: false,
                rankIndex: 0,
            },
            {
                videoId: "bad-loop",
                title: "晴天 1 hour loop",
                artists: "Loop Channel",
                durationSec: 3600,
                isYtmSong: false,
                rankIndex: 1,
            },
            {
                videoId: "good-topic",
                title: "晴天",
                artists: "周杰倫",
                channel: "Jay Chou - Topic",
                durationSec: 270,
                isYtmSong: true,
                rankIndex: 2,
            },
        ]);

        assert.equal(best?.videoId, "good-topic");
        assert.ok(scoreYouTubeCandidate(target, best!) > 60);
    });

    it("deduplicates concurrent resolutions and caches resolved streams", async () => {
        let extractCalls = 0;
        setYouTubeMusicTestOverrides({
            config: { enabled: true, preferYtmSearch: true },
            searchInnerTube: async () => [
                {
                    videoId: "yt-vid-1",
                    title: "Test Track",
                    artists: "Test Artist",
                    durationSec: 180,
                    isYtmSong: true,
                    rankIndex: 0,
                },
            ],
            execYtDlp: async () => {
                extractCalls += 1;
                await new Promise((r) => setTimeout(r, 20));
                return JSON.stringify({
                    id: "yt-vid-1",
                    title: "Test Track",
                    artist: "Test Artist",
                    duration: 180,
                    ext: "m4a",
                    url: "https://example.googlevideo.com/videoplayback?id=1",
                    http_headers: { "User-Agent": "TestUA" },
                });
            },
        });

        const [first, second] = await Promise.all([
            resolveYouTubeAudio({ songmid: "yt-song-1", songname: "Test Track", singer: "Test Artist", interval: 180 }),
            resolveYouTubeAudio({ songmid: "yt-song-1", songname: "Test Track", singer: "Test Artist", interval: 180 }),
        ]);

        assert.equal(first.ok, true);
        assert.equal(second.ok, true);
        assert.equal(extractCalls, 1);

        const cachedHit = await resolveYouTubeAudio({
            songmid: "yt-song-1",
            songname: "Test Track",
            singer: "Test Artist",
            interval: 180,
        });
        assert.equal(cachedHit.ok, true);
        if (cachedHit.ok) {
            assert.equal(cachedHit.cached, true);
            assert.equal(cachedHit.audio.ext, "m4a");
            assert.equal(cachedHit.audio.mimeType, "audio/mp4");
        }
        assert.equal(extractCalls, 1);
    });

    it("falls back to yt-dlp search when InnerTube fails and classifies anti-bot errors", async () => {
        const seenArgs: string[][] = [];
        setYouTubeMusicTestOverrides({
            config: { enabled: true, preferYtmSearch: true },
            searchInnerTube: async () => {
                throw new Error("InnerTube temporarily unavailable");
            },
            execYtDlp: async (args) => {
                seenArgs.push(args);
                if (args.includes("--flat-playlist")) {
                    return JSON.stringify({
                        entries: [
                            {
                                id: "yt-vid-2",
                                title: "Fallback Song",
                                uploader: "Fallback Artist - Topic",
                                duration: 200,
                            },
                        ],
                    });
                }
                const err: any = new Error("Command failed");
                err.stderr = "ERROR: [youtube] yt-vid-2: Sign in to confirm you're not a bot.";
                throw err;
            },
        });

        const result = await resolveYouTubeAudio({
            songmid: "yt-song-bot",
            songname: "Fallback Song",
            singer: "Fallback Artist",
            interval: 200,
        });

        assert.equal(seenArgs.length, 2);
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.equal(result.reason, "bot_check");
        }
    });

    it("normalizes, saves, tests, and clears YouTube cookies without leaking plaintext", async () => {
        const missingSession = normalizeYouTubeCookiesInput("PREF=tz=Asia.Shanghai");
        assert.equal(missingSession.ok, false);

        const rawHeader = "SID=demo_sid_123; __Secure-1PSID=demo_psid_456; PREF=f4=4000000";
        const saved = saveYouTubeCookies(rawHeader);
        assert.equal(saved.ok, true);
        if (saved.ok) {
            assert.equal(saved.status.configured, true);
            assert.equal(saved.status.source, "settings");
            assert.equal(saved.status.cookieCount, 3);
            assert.equal(saved.status.hasSessionCookies, true);
        }

        let passedCookiesFile = "";
        let passedJsRuntime = "";
        setYouTubeMusicTestOverrides({
            config: { enabled: true },
            execYtDlp: async (args) => {
                const idx = args.indexOf("--cookies");
                passedCookiesFile = idx >= 0 ? args[idx + 1] : "";
                const jsIdx = args.indexOf("--js-runtimes");
                passedJsRuntime = jsIdx >= 0 ? args[jsIdx + 1] : "";
                return JSON.stringify({
                    id: "dQw4w9WgXcQ",
                    title: "Rick Astley",
                    duration: 213,
                    ext: "m4a",
                    url: "https://example.googlevideo.com/probe",
                });
            },
        });

        const testRes = await testYouTubeAuthConnection();
        assert.equal(testRes.ok, true);
        assert.equal(testRes.auth.authExpired, false);
        assert.ok(passedCookiesFile.endsWith("youtube-cookies.txt"));
        assert.match(passedJsRuntime, /^(node|bun):/);

        // Simulate bot_check marking configured cookies as expired
        setYouTubeMusicTestOverrides({
            config: { enabled: true },
            execYtDlp: async () => {
                const err: any = new Error("Command failed");
                err.stderr = "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot.";
                throw err;
            },
        });
        const expiredTest = await testYouTubeAuthConnection();
        assert.equal(expiredTest.ok, false);
        assert.equal(expiredTest.auth.authExpired, true);
        assert.ok(expiredTest.auth.lastAuthError);
        assert.equal(getYouTubeAuthStatus().authExpired, true);

        const cleared = clearYouTubeCookies();
        assert.equal(cleared.configured, false);
        assert.equal(cleared.authExpired, false);
        assert.equal(getYouTubeAuthStatus().configured, false);
    });

    it("retries without --js-runtimes when an older yt-dlp rejects that option", async () => {
        const invocations: string[][] = [];
        setYouTubeMusicTestOverrides({
            config: { enabled: true },
            execYtDlp: async (args) => {
                invocations.push(args);
                if (args.includes("--js-runtimes")) {
                    const err: any = new Error("yt-dlp failed");
                    err.stderr = "Usage: yt-dlp [OPTIONS] URL\n\nyt-dlp: error: no such option: --js-runtimes";
                    throw err;
                }
                return JSON.stringify({
                    id: "dQw4w9WgXcQ",
                    title: "Rick Astley",
                    duration: 213,
                    ext: "m4a",
                    url: "https://example.googlevideo.com/probe",
                });
            },
        });

        const first = await testYouTubeAuthConnection();
        assert.equal(first.ok, true);
        assert.equal(invocations.length, 2);
        assert.equal(invocations[0].includes("--js-runtimes"), true);
        assert.equal(invocations[1].includes("--js-runtimes"), false);

        const second = await testYouTubeAuthConnection();
        assert.equal(second.ok, true);
        assert.equal(invocations.length, 3);
        assert.equal(invocations[2].includes("--js-runtimes"), false);
    });

    it("self-heals expired proxy streams using remembered track metadata without client headers", async () => {
        let resolveCount = 0;
        let seenCacheDir = "";
        setYouTubeMusicTestOverrides({
            config: { enabled: true, preferYtmSearch: true },
            searchInnerTube: async () => [
                {
                    videoId: "yt-heal-1",
                    title: "Self Heal Song",
                    artists: "Heal Artist",
                    durationSec: 195,
                    isYtmSong: true,
                    rankIndex: 0,
                },
            ],
            execYtDlp: async (args) => {
                resolveCount += 1;
                const cacheIdx = args.indexOf("--cache-dir");
                seenCacheDir = cacheIdx >= 0 ? args[cacheIdx + 1] : "";
                return JSON.stringify({
                    id: "yt-heal-1",
                    title: "Self Heal Song",
                    artist: "Heal Artist",
                    duration: 195,
                    ext: "m4a",
                    url: `https://example.googlevideo.com/videoplayback?seq=${resolveCount}`,
                });
            },
        });

        const initial = await resolveYouTubeAudio({
            songmid: "qq-heal-mid",
            songname: "Self Heal Song",
            singer: "Heal Artist",
            interval: 195,
        });
        assert.equal(initial.ok, true);
        assert.ok(seenCacheDir.endsWith("yt-dlp-cache"));

        // Simulate stream cache expiry or 403 invalidation followed by raw <audio> GET with only songmid
        invalidateCachedYouTubeStream("qq-heal-mid");
        const proxyRefreshed = await youtubeAudioSourceProvider.resolveProxyStream!(
            { songmid: "qq-heal-mid" },
            { forceRefresh: true },
        );
        assert.equal(proxyRefreshed.ok, true);
        if (proxyRefreshed.ok) {
            assert.equal(proxyRefreshed.stream.url, "https://example.googlevideo.com/videoplayback?seq=2");
        }
        assert.equal(resolveCount, 2);
    });

    it("isolates --cookies into a temporary file so yt-dlp cannot overwrite saved cookies", async () => {
        const originalPath = path.join(isolatedStorageDir, "immutable-cookies.txt");
        const originalContent = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tkeep_me\n";
        fs.writeFileSync(originalPath, originalContent, "utf8");

        let usedTempPath = "";
        await withIsolatedCookiesArgs(["--dump-single-json", "--cookies", originalPath, "https://music.youtube.com/watch?v=1"], async (effectiveArgs) => {
            const idx = effectiveArgs.indexOf("--cookies");
            usedTempPath = effectiveArgs[idx + 1];
            assert.notEqual(usedTempPath, originalPath);
            assert.equal(fs.readFileSync(usedTempPath, "utf8"), originalContent);
            // Simulate yt-dlp overwriting its cookie jar on exit
            fs.writeFileSync(usedTempPath, "# overwritten by yt-dlp\n", "utf8");
        });

        assert.equal(fs.readFileSync(originalPath, "utf8"), originalContent);
        assert.equal(fs.existsSync(usedTempPath), false);
    });

    it("flags degraded cookies lacking primary login fields as bot_check instead of false-positive ok", async () => {
        const degradedPath = path.join(isolatedStorageDir, "youtube-cookies.txt");
        fs.writeFileSync(
            degradedPath,
            "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\t__Secure-3PSID\tonly_aux\n.youtube.com\tTRUE\t/\tFALSE\t0\tPREF\tf4=4000000\n",
            "utf8",
        );

        const status = getYouTubeAuthStatus();
        assert.equal(status.configured, true);
        assert.equal(status.hasSessionCookies, false);

        const testRes = await testYouTubeAuthConnection();
        assert.equal(testRes.ok, false);
        assert.equal(testRes.reason, "bot_check");
        assert.match(testRes.message, /缺少核心登录态字段/);

        // Saving fresh valid cookies immediately afterwards must NOT return a stale cached authTestInflight result
        const reSaved = saveYouTubeCookies("SID=fresh_sid; SAPISID=fresh_sapisid; PREF=f4=4000000");
        assert.equal(reSaved.ok, true);
        setYouTubeMusicTestOverrides({
            config: { enabled: true },
            execYtDlp: async () =>
                JSON.stringify({
                    id: "dQw4w9WgXcQ",
                    title: "Rick Astley",
                    duration: 213,
                    ext: "m4a",
                    url: "https://example.googlevideo.com/fresh-probe",
                }),
        });
        const reTestRes = await testYouTubeAuthConnection();
        assert.equal(reTestRes.ok, true);
        assert.equal(reTestRes.auth.hasSessionCookies, true);
    });
});
