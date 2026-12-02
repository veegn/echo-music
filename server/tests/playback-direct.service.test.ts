import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";

process.env.ECHO_MUSIC_STORAGE_DIR = path.join(process.cwd(), "server", "test-storage");
process.env.ECHO_MUSIC_STORAGE_DRIVER = "local";

const storageDir = process.env.ECHO_MUSIC_STORAGE_DIR;
const cacheRoot = path.join(storageDir, "music-cache");
const audioDir = path.join(cacheRoot, "audio");
const dbFile = path.join(cacheRoot, "index.sqlite");

function writeTinyWav(filePath: string): void {
    const sampleRate = 8000;
    const samples = sampleRate;
    const dataSize = samples * 2;
    const buffer = Buffer.alloc(44 + dataSize);
    buffer.write("RIFF", 0);
    buffer.writeUInt32LE(36 + dataSize, 4);
    buffer.write("WAVE", 8);
    buffer.write("fmt ", 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * 2, 28);
    buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write("data", 36);
    buffer.writeUInt32LE(dataSize, 40);
    fs.writeFileSync(filePath, buffer);
}

function seedCachedTrack(songmid: string): void {
    fs.mkdirSync(audioDir, { recursive: true });
    const audioPath = path.join(audioDir, `${songmid}.wav`);
    writeTinyWav(audioPath);

    const db = new Database(dbFile);
    db.exec(`
        CREATE TABLE IF NOT EXISTS cached_tracks (
            songmid TEXT PRIMARY KEY,
            songname TEXT NOT NULL,
            singer TEXT NOT NULL,
            albumname TEXT NOT NULL,
            albummid TEXT NOT NULL,
            intro TEXT NOT NULL,
            audio_source_url TEXT NOT NULL,
            audio_local_path TEXT NOT NULL,
            audio_size INTEGER NOT NULL DEFAULT 0,
            duration INTEGER NOT NULL DEFAULT 0,
            cover_source_url TEXT NOT NULL,
            cover_local_path TEXT NOT NULL,
            requested_by TEXT NOT NULL,
            cached_at TEXT NOT NULL,
            last_played_at TEXT NOT NULL
        );
    `);
    const now = new Date().toISOString();
    db.prepare(`
        INSERT OR REPLACE INTO cached_tracks (
            songmid, songname, singer, albumname, albummid, intro,
            audio_source_url, audio_local_path, audio_size, duration,
            cover_source_url, cover_local_path, requested_by, cached_at, last_played_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        songmid,
        "Direct Cached Song",
        "Direct Tester",
        "Direct Album",
        "direct-album",
        "",
        "fixture://direct-cached-song.wav",
        audioPath,
        fs.statSync(audioPath).size,
        1,
        "",
        "",
        "Test",
        now,
        now,
    );
    db.close();
}

describe("playback.service direct playback", () => {
    before(() => {
        fs.rmSync(storageDir, { recursive: true, force: true });
        seedCachedTrack("direct-cached-song");
    });

    after(async () => {
        const musicCacheService = await import("../services/music-cache.service.js");
        musicCacheService.shutdown();
        fs.rmSync(storageDir, { recursive: true, force: true });
    });

    it("returns direct cached audio URL for locally cached tracks", async () => {
        const playbackService = await import("../services/playback.service.js");
        const result = await playbackService.resolveDirectPlayback("unit-client-a", {
            songmid: "direct-cached-song",
            songname: "Direct Cached Song",
            singer: "Direct Tester",
            albumname: "Direct Album",
            albummid: "direct-album",
        });

        assert.equal(result.ok, true);
        if (result.ok) {
            assert.equal(result.playUrl, "/api/offline-library/audio/direct-cached-song");
        }
        assert.equal(playbackService.getCurrentSong("unit-client-a")?.playQuality, "local-cache");
    });

    it("keeps playback state isolated by client id", async () => {
        const playbackService = await import("../services/playback.service.js");
        await playbackService.resolveDirectPlayback("unit-client-b", {
            songmid: "direct-cached-song",
            songname: "Direct Cached Song",
            singer: "Direct Tester",
            albumname: "Direct Album",
            albummid: "direct-album",
        });

        assert.equal(playbackService.getCurrentSong("unit-client-b")?.songmid, "direct-cached-song");
        assert.equal(playbackService.getCurrentSong("unit-client-c"), null);

        playbackService.clearCurrentSong("unit-client-c");
        assert.equal(playbackService.getCurrentSong("unit-client-b")?.songmid, "direct-cached-song");

        playbackService.clearCurrentSong("unit-client-b");
        assert.equal(playbackService.getCurrentSong("unit-client-b"), null);
    });

    it("publishes room playback only when roomId is provided and isolates rooms", async () => {
        const playbackService = await import("../services/playback.service.js");
        await playbackService.resolveDirectPlayback("unit-room-host", {
            songmid: "direct-cached-song",
            songname: "Direct Cached Song",
            singer: "Direct Tester",
            albumname: "Direct Album",
            albummid: "direct-album",
        });
        assert.equal(playbackService.getRoomCurrentSong("room-alpha"), null);

        await playbackService.resolveDirectPlayback(
            "unit-room-host",
            {
                songmid: "direct-cached-song",
                songname: "Direct Cached Song",
                singer: "Direct Tester",
                albumname: "Direct Album",
                albummid: "direct-album",
            },
            null,
            "room-alpha",
        );

        assert.equal(playbackService.getRoomCurrentSong("room-alpha")?.songmid, "direct-cached-song");
        assert.equal(playbackService.getRoomCurrentSong("room-beta"), null);

        playbackService.clearCurrentSong("unit-room-host", "room-alpha");
        assert.equal(playbackService.getRoomCurrentSong("room-alpha"), null);
    });

    it("supports host sync controls (pause/resume/seek), room mode permissions, and takeover", async () => {
        const playbackService = await import("../services/playback.service.js");
        const roomId = "room-sync-unit";

        const playRes = await playbackService.resolveDirectPlayback(
            "host-1",
            {
                songmid: "direct-cached-song",
                songname: "Direct Cached Song",
                singer: "Direct Tester",
                albumname: "Direct Album",
                albummid: "direct-album",
            },
            null,
            roomId,
            { initialPositionSec: 42, status: "playing" },
        );
        assert.equal(playRes.ok, true);

        const hostSnap = playbackService.getRoomSnapshot(roomId, "host-1");
        assert.equal(hostSnap?.hostClientId, "host-1");
        assert.equal(hostSnap?.isHost, true);
        assert.equal(hostSnap?.status, "playing");
        assert.equal(hostSnap?.anchorPositionSec, 42);

        // Non-host cannot sync playback
        const forbiddenSync = playbackService.syncRoomPlayback("guest-1", roomId, "pause", 50);
        assert.equal(forbiddenSync.ok, false);
        if (!forbiddenSync.ok) {
            assert.equal(forbiddenSync.status, 403);
        }

        // Host pauses and seeks
        const paused = playbackService.syncRoomPlayback("host-1", roomId, "pause", 65);
        assert.equal(paused.ok, true);
        if (paused.ok) {
            assert.equal(paused.room.status, "paused");
            assert.equal(paused.room.anchorPositionSec, 65);
        }

        const resumed = playbackService.syncRoomPlayback("host-1", roomId, "resume", 65);
        assert.equal(resumed.ok, true);
        if (resumed.ok) {
            assert.equal(resumed.room.status, "playing");
        }

        // Mode switch to host-only blocks non-host direct playback & queue edits
        const guestModeAttempt = playbackService.setRoomMode("guest-1", roomId, "host-only");
        assert.equal(guestModeAttempt.ok, false);

        const hostModeSwitch = playbackService.setRoomMode("host-1", roomId, "host-only");
        assert.equal(hostModeSwitch.ok, true);

        const guestPlayBlocked = await playbackService.resolveDirectPlayback(
            "guest-1",
            { songmid: "direct-cached-song", songname: "Blocked", singer: "Tester" },
            null,
            roomId,
        );
        assert.equal(guestPlayBlocked.ok, false);
        if (!guestPlayBlocked.ok) {
            assert.equal(guestPlayBlocked.reason, "forbidden");
        }

        // Non-creator guest cannot hijack an online host in host-only mode
        playbackService.updateClientPresence("host-1", { listening: true }, roomId);
        const blockedTakeover = playbackService.takeoverRoomHost("guest-2", roomId);
        assert.equal(blockedTakeover.ok, false);
        if (!blockedTakeover.ok) {
            assert.equal(blockedTakeover.status, 403);
        }

        // Host leaves -> handoff to remaining active presence member
        playbackService.updateClientPresence("guest-1", { listening: true }, roomId);
        playbackService.leaveRoom("host-1", roomId);
        const afterLeaveSnap = playbackService.getRoomSnapshot(roomId, "guest-1");
        assert.equal(afterLeaveSnap?.hostClientId, "guest-1");
        assert.equal(afterLeaveSnap?.isHost, true);

        // Original creator can explicitly reclaim host
        const takeover = playbackService.takeoverRoomHost("host-1", roomId);
        assert.equal(takeover.ok, true);
        if (takeover.ok) {
            assert.equal(takeover.room.hostClientId, "host-1");
        }
    });

    it("manages room queue ordering, permissions, and next shifting", async () => {
        const playbackService = await import("../services/playback.service.js");
        const roomId = "room-queue-unit";

        await playbackService.resolveDirectPlayback(
            "queue-host",
            { songmid: "direct-cached-song", songname: "First Playing", singer: "Tester" },
            null,
            roomId,
        );

        const addA = playbackService.enqueueRoomSong("queue-host", roomId, {
            songmid: "direct-cached-song",
            songname: "Queued A",
            singer: "Singer A",
        });
        assert.equal(addA.ok, true);

        const addB = playbackService.enqueueRoomSong("queue-guest", roomId, {
            songmid: "direct-cached-song",
            songname: "Queued B",
            singer: "Singer B",
        });
        assert.equal(addB.ok, true);

        const snapBefore = playbackService.getRoomSnapshot(roomId, "queue-host");
        assert.equal(snapBefore?.queue.length, 2);
        const idB = snapBefore!.queue[1].queueId;
        const idA = snapBefore!.queue[0].queueId;

        // Promote B to front
        const promoted = playbackService.manageRoomQueue("queue-guest", roomId, "promote", idB);
        assert.equal(promoted.ok, true);
        if (promoted.ok) {
            assert.equal(promoted.room.queue[0].queueId, idB);
        }

        // Guest cannot remove host's queued track A
        const guestRemoveA = playbackService.manageRoomQueue("queue-guest", roomId, "remove", idA);
        assert.equal(guestRemoveA.ok, false);

        // Shift next song pops B (does not leak internal cookie on public snapshot)
        const shifted = playbackService.shiftNextQueuedSong("queue-host", roomId);
        assert.equal(shifted.ok, true);
        if (shifted.ok) {
            assert.equal(shifted.track?.queueId, idB);
        }
        assert.equal(playbackService.getRoomSnapshot(roomId, "queue-host")?.queue.length, 1);

        // Host clears queue
        const cleared = playbackService.manageRoomQueue("queue-host", roomId, "clear");
        assert.equal(cleared.ok, true);
        if (cleared.ok) {
            assert.equal(cleared.room.queue.length, 0);
        }
    });

    it("resolves uncached tracks via YouTube Music when configured in audio priority", async () => {
        const playbackService = await import("../services/playback.service.js");
        const youtubeMusicService = await import("../services/youtube-music.service.js");
        const prevPriority = process.env.ECHO_MUSIC_AUDIO_PRIORITY;

        process.env.ECHO_MUSIC_AUDIO_PRIORITY = "cache,youtube,qqmusic";
        youtubeMusicService.setYouTubeMusicTestOverrides({
            config: { enabled: true, preferYtmSearch: true },
            searchInnerTube: async () => [
                {
                    videoId: "yt-direct-99",
                    title: "FM Recommended Track",
                    artists: "FM Singer",
                    durationSec: 215,
                    isYtmSong: true,
                    rankIndex: 0,
                },
            ],
            execYtDlp: async () =>
                JSON.stringify({
                    id: "yt-direct-99",
                    title: "FM Recommended Track",
                    artist: "FM Singer",
                    duration: 215,
                    ext: "m4a",
                    url: "https://example.googlevideo.com/videoplayback?id=fm99",
                    http_headers: { "User-Agent": "EchoTestUA" },
                }),
        });

        try {
            const res = await playbackService.resolveDirectPlayback("yt-client", {
                songmid: "uncached-fm-song-99",
                songname: "FM Recommended Track",
                singer: "FM Singer",
            });
            assert.equal(res.ok, true);
            if (res.ok) {
                assert.equal(res.playUrl, "/api/player/stream/youtube/uncached-fm-song-99");
                assert.equal(res.cacheOptions?.audioExt, "m4a");
            }
            const current = playbackService.getCurrentSong("yt-client");
            assert.equal(current?.playQuality, "ytmusic-m4a");
            assert.equal(current?.playSource, "youtube");
            assert.equal(current?.playSourceLabel, "YouTube Music");
            assert.equal(current?.interval, 215);
            assert.equal(current?.sourceUrl, "https://example.googlevideo.com/videoplayback?id=fm99");

            const sanitized = playbackService.toPublicSong(current);
            assert.equal("sourceUrl" in (sanitized || {}), false);
            assert.equal(sanitized?.playUrl, "/api/player/stream/youtube/uncached-fm-song-99");
        } finally {
            youtubeMusicService.setYouTubeMusicTestOverrides(null);
            if (prevPriority === undefined) {
                delete process.env.ECHO_MUSIC_AUDIO_PRIORITY;
            } else {
                process.env.ECHO_MUSIC_AUDIO_PRIORITY = prevPriority;
            }
        }
    });
});
