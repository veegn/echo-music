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
});
