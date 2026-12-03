import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "path";

process.env.ECHO_MUSIC_STORAGE_DIR = path.join(process.cwd(), "server", "test-storage");

import {
    buildPlayUrlMap,
    createMusicuPayload,
    extractPlaylistsFromProfilePayload,
    extractRadioStationsFromPayload,
    withNetworkRetry,
} from "../services/qqmusic-upstream.js";
import {
    extractPlayableUrl,
    isQQMusicAuthErrorCode,
    QQMusicApiError,
} from "../services/qqmusic-api-client.js";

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

    it("retries transient ECONNRESET errors and surfaces non-retryable errors immediately", async () => {
        let attempts = 0;
        const value = await withNetworkRetry(async () => {
            attempts += 1;
            if (attempts < 2) {
                const err: any = new Error("read ECONNRESET");
                err.code = "ECONNRESET";
                throw err;
            }
            return "recovered";
        }, 2, 10);
        assert.equal(value, "recovered");
        assert.equal(attempts, 2);

        let nonRetryAttempts = 0;
        await assert.rejects(
            () =>
                withNetworkRetry(async () => {
                    nonRetryAttempts += 1;
                    throw new Error("Invalid parameter");
                }, 2, 10),
            /Invalid parameter/,
        );
        assert.equal(nonRetryAttempts, 1);
    });

    it("flattens and deduplicates grouped QQ Music radiolist payloads", () => {
        const stations = extractRadioStationsFromPayload({
            radiolist: {
                code: 0,
                data: {
                    radio_list: [
                        {
                            id: 48,
                            title: "热门",
                            list: [
                                { id: 99, title: "猜你喜欢", pic_url: "https://example.com/99.png" },
                                { id: 101, title: "随心听" },
                            ],
                        },
                        {
                            id: 44,
                            title: "最近",
                            list: [],
                        },
                        {
                            id: 47,
                            title: "心情",
                            list: [
                                { id: 101, title: "随心听" },
                                { id: 199, title: "轻松" },
                            ],
                        },
                    ],
                },
            },
        });

        assert.deepEqual(stations, [
            { id: "99", title: "猜你喜欢", groupTitle: "热门", picUrl: "https://example.com/99.png" },
            { id: "101", title: "随心听", groupTitle: "热门" },
            { id: "199", title: "轻松", groupTitle: "心情" },
        ]);
    });

    it("recognizes QQ Music auth error codes and preserves radio stations on QQMusicApiError", () => {
        assert.equal(isQQMusicAuthErrorCode(1000), true);
        assert.equal(isQQMusicAuthErrorCode("2000"), true);
        assert.equal(isQQMusicAuthErrorCode(0), false);
        assert.equal(isQQMusicAuthErrorCode(undefined), false);

        const err = new QQMusicApiError("QQ 音乐登录已过期", 401, "QQMUSIC_COOKIE_EXPIRED", {
            authExpired: true,
            upstreamCode: 1000,
            stations: [{ id: "101", title: "随心听" }],
        });
        assert.equal(err.statusCode, 401);
        assert.equal(err.authExpired, true);
        assert.equal(err.upstreamCode, 1000);
        assert.equal(err.stations?.length, 1);
    });
});
