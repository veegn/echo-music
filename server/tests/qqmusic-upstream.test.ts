import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "path";

process.env.ECHO_MUSIC_STORAGE_DIR = path.join(process.cwd(), "server", "test-storage");

import {
    buildPlayUrlMap,
    createMusicuPayload,
    extractPlaylistsFromProfilePayload,
} from "../services/qqmusic-upstream.js";
import { extractPlayableUrl } from "../services/qqmusic-api-client.js";

describe("qqmusic-upstream helpers", () => {
    it("creates musicu payload with default comm fields", () => {
        const payload = createMusicuPayload(
            {
                req_0: {
                    module: "vkey.GetVkeyServer",
                    method: "CgiGetVkey",
                    param: { songmid: ["abc"] },
                },
            },
            { uin: "12345" },
        );

        assert.equal(payload.comm.ct, 24);
        assert.equal(payload.comm.uin, "12345");
        assert.equal(payload.req_0.module, "vkey.GetVkeyServer");
    });

    it("builds playUrl map preferring non-ws sip domain", () => {
        const result = buildPlayUrlMap(
            {
                req_0: {
                    data: {
                        sip: ["http://ws.stream.qqmusic.qq.com/", "https://dl.stream.qqmusic.qq.com/"],
                        midurlinfo: [
                            { songmid: "mid-1", purl: "M500mid-1.mp3?vkey=1" },
                            { songmid: "mid-2", purl: "" },
                        ],
                    },
                },
            },
            128,
        );

        assert.equal(result["mid-1"].url, "https://dl.stream.qqmusic.qq.com/M500mid-1.mp3?vkey=1");
        assert.equal(result["mid-1"].quality, 128);
        assert.equal(result["mid-2"].url, "");
        assert.equal(result["mid-2"].error, "暂无播放链接");
    });

    it("extracts playable URL from normalized upstream payloads", () => {
        assert.equal(
            extractPlayableUrl({ data: { "mid-1": "https://cdn.example.com/song.mp3", quality: 320 } }, "mid-1"),
            "https://cdn.example.com/song.mp3",
        );
        assert.equal(extractPlayableUrl({ data: null }, "mid-1"), "");
    });

    it("extracts playlists from profile homepage payloads", () => {
        const list = extractPlaylistsFromProfilePayload({
            data: {
                mydiss: {
                    list: [{ dissid: "101", title: "My Playlist" }],
                },
            },
        });
        assert.equal(list.length, 1);
        assert.equal(list[0].dissid, "101");

        assert.throws(
            () => extractPlaylistsFromProfilePayload({ data: {} }),
            /did not contain a playlist array/,
        );
    });
});
