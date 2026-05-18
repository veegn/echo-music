import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";

// Must set HLS_ENABLED before importing any server modules
process.env.HLS_ENABLED = "false";
process.env.HLS_OUTPUT_DIR = path.join("/", "tmp", "hls-test");

describe("hls-transcoder.service (path and state functions)", () => {
    const roomId = "testroom";
    const songmid = "001TestSong";
    const testOutputBase = path.join("/", "tmp", "hls-test");

    before(() => {
        const outDir = path.join(testOutputBase, roomId, songmid);
        if (!fs.existsSync(outDir)) {
            fs.mkdirSync(outDir, { recursive: true });
        }
    });

    after(() => {
        try { fs.rmSync(testOutputBase, { recursive: true, force: true }); } catch {}
    });

    it("getPlaylistPath returns correct path", async () => {
        const { getPlaylistPath } = await import("../services/hls-transcoder.service.js");
        const result = getPlaylistPath(roomId, songmid);
        assert.equal(result, path.join(testOutputBase, roomId, songmid, "index.m3u8"));
    });

    it("getSegmentPath returns correct path", async () => {
        const { getSegmentPath } = await import("../services/hls-transcoder.service.js");
        const result = getSegmentPath(roomId, songmid, "stream_005.ts");
        const expected = path.join(testOutputBase, roomId, songmid, "stream_005.ts");
        assert.equal(result, expected);
    });

    it("isTranscoding returns false when no transcoding active", async () => {
        const { isTranscoding } = await import("../services/hls-transcoder.service.js");
        assert.equal(isTranscoding(roomId, songmid), false);
    });

    it("getTranscoderState returns null for unknown transcoder", async () => {
        const { getTranscoderState } = await import("../services/hls-transcoder.service.js");
        assert.equal(getTranscoderState("none", "none"), null);
    });

    it("getActiveCount returns 0 when no transcoders active", async () => {
        const { getActiveCount } = await import("../services/hls-transcoder.service.js");
        assert.equal(getActiveCount(), 0);
    });

    it("stop handles non-existent transcoder gracefully", async () => {
        const { stop } = await import("../services/hls-transcoder.service.js");
        assert.doesNotThrow(() => stop("nonexistent", "nonexistent"));
    });

    it("cleanupRoom handles empty room gracefully", async () => {
        const { cleanupRoom } = await import("../services/hls-transcoder.service.js");
        assert.doesNotThrow(() => cleanupRoom("nonexistent-room"));
    });
});
