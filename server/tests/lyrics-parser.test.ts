import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findActiveLyricIndex, mergeBilingualLyrics, parseLyrics } from "../../src/utils/lyrics.js";

describe("lyrics parser & bilingual merger", () => {
    it("expands multi-timestamp LRC lines and sorts chronologically", () => {
        const raw = [
            "[ti:Demo]",
            "[00:10.00][00:30.50]Repeated chorus",
            "[00:20.25]Verse line",
        ].join("\n");

        const parsed = parseLyrics(raw);
        assert.deepEqual(parsed, [
            { time: 10, text: "Repeated chorus" },
            { time: 20.25, text: "Verse line" },
            { time: 30.5, text: "Repeated chorus" },
        ]);
        assert.equal(findActiveLyricIndex(parsed, 25), 1);
    });

    it("pairs bilingual translations while filtering placeholder // lines", () => {
        const lrc = [
            "[00:05.00]Intro instrumental",
            "[00:12.10]Daydream without sorrow",
            "[00:18.40]At daybreak",
        ].join("\n");
        const trans = [
            "[00:05.00]//",
            "[00:12.20]无忧的白日梦",
            "[00:18.40]在黎明破晓时",
        ].join("\n");

        const merged = mergeBilingualLyrics(lrc, trans);
        assert.equal(merged.length, 3);
        assert.equal(merged[0].trans, undefined);
        assert.equal(merged[1].trans, "无忧的白日梦");
        assert.equal(merged[2].trans, "在黎明破晓时");
    });
});
