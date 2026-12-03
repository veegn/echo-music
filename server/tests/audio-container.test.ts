import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "stream";
import {
    createDashMp4HeaderPatchTransform,
    isDashFragmentedMp4,
    patchDashMp4HeaderInPlace,
} from "../services/audio-container.js";

function makeBox(type: string, payload: Buffer): Buffer {
    const out = Buffer.alloc(8 + payload.length);
    out.writeUInt32BE(out.length, 0);
    out.write(type, 4, 4, "ascii");
    payload.copy(out, 8);
    return out;
}

function makeMvhdV0(timescale: number, duration: number): Buffer {
    const body = Buffer.alloc(100);
    body[0] = 0; // version 0
    body.writeUInt32BE(timescale, 12);
    body.writeUInt32BE(duration, 16);
    return makeBox("mvhd", body);
}

function makeMdhdV0(timescale: number, duration: number): Buffer {
    const body = Buffer.alloc(24);
    body[0] = 0; // version 0
    body.writeUInt32BE(timescale, 12);
    body.writeUInt32BE(duration, 16);
    return makeBox("mdhd", body);
}

function makeTkhdV0(duration: number): Buffer {
    const body = Buffer.alloc(84);
    body[0] = 0; // version 0
    body.writeUInt32BE(duration, 20);
    return makeBox("tkhd", body);
}

function makeElstV0(segmentDuration: number): Buffer {
    const body = Buffer.alloc(20);
    body[0] = 0; // version 0
    body.writeUInt32BE(1, 4); // entry_count = 1
    body.writeUInt32BE(segmentDuration, 8);
    return makeBox("elst", body);
}

function buildSyntheticMp4({ fragmented, duration }: { fragmented: boolean; duration: number }): Buffer {
    const ftyp = makeBox("ftyp", Buffer.from("dash\x00\x00\x00\x00iso6mp41", "latin1"));
    const mvhd = makeMvhdV0(44100, duration);
    const tkhd = makeTkhdV0(duration);
    const edts = makeBox("edts", makeElstV0(duration));
    const mdia = makeBox("mdia", makeMdhdV0(44100, duration));
    const trak = makeBox("trak", Buffer.concat([tkhd, edts, mdia]));
    const mvex = makeBox("mvex", makeBox("trex", Buffer.alloc(24)));
    const moovChildren = fragmented ? [mvhd, mvex, trak] : [mvhd, trak];
    const moov = makeBox("moov", Buffer.concat(moovChildren));
    const trailing = fragmented
        ? Buffer.concat([makeBox("moof", Buffer.alloc(32)), makeBox("mdat", Buffer.from("audio-bytes"))])
        : makeBox("mdat", Buffer.from("audio-bytes"));
    return Buffer.concat([ftyp, moov, trailing]);
}

function readDurationFields(buf: Buffer): { mvhd: number; tkhd: number; elst: number; mdhd: number } {
    const result = { mvhd: -1, tkhd: -1, elst: -1, mdhd: -1 };
    const walk = (start: number, end: number) => {
        let off = start;
        while (off + 8 <= end) {
            const sz = buf.readUInt32BE(off);
            const t = buf.subarray(off + 4, off + 8).toString("ascii");
            if (sz < 8 || off + sz > end) break;
            if (["moov", "trak", "mdia", "edts"].includes(t)) walk(off + 8, off + sz);
            else if (t === "mvhd") result.mvhd = buf.readUInt32BE(off + 24);
            else if (t === "mdhd") result.mdhd = buf.readUInt32BE(off + 24);
            else if (t === "tkhd") result.tkhd = buf.readUInt32BE(off + 28);
            else if (t === "elst") result.elst = buf.readUInt32BE(off + 16);
            off += sz;
        }
    };
    walk(0, buf.length);
    return result;
}

describe("audio-container DASH MP4 Safari duration fix", () => {
    it("detects fragmented DASH MP4 and ignores progressive MP4 and MP3", () => {
        const dash = buildSyntheticMp4({ fragmented: true, duration: 9122400 });
        const progressive = buildSyntheticMp4({ fragmented: false, duration: 9122400 });
        const mp3 = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00hello-mp3-data");

        assert.equal(isDashFragmentedMp4(dash), true);
        assert.equal(isDashFragmentedMp4(progressive), false);
        assert.equal(isDashFragmentedMp4(mp3), false);
    });

    it("zeroes moov duration fields in-place for DASH MP4 without changing buffer length", () => {
        const dash = buildSyntheticMp4({ fragmented: true, duration: 9122400 });
        const originalLength = dash.length;

        const patched = patchDashMp4HeaderInPlace(dash);
        assert.equal(patched, true);
        assert.equal(dash.length, originalLength);
        assert.deepEqual(readDurationFields(dash), { mvhd: 0, tkhd: 0, elst: 0, mdhd: 0 });
        assert.equal(patchDashMp4HeaderInPlace(dash), false);

        const progressive = buildSyntheticMp4({ fragmented: false, duration: 9122400 });
        assert.equal(patchDashMp4HeaderInPlace(progressive), false);
        assert.deepEqual(readDurationFields(progressive), {
            mvhd: 9122400,
            tkhd: 9122400,
            elst: 9122400,
            mdhd: 9122400,
        });
    });

    it("patches chunked live streams without altering length and handles 2-byte Range probes", async () => {
        const dash = buildSyntheticMp4({ fragmented: true, duration: 9122400 });
        const chunks: Buffer[] = [];
        for (let i = 0; i < dash.length; i += 17) {
            chunks.push(dash.subarray(i, i + 17));
        }

        const outChunks: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
            Readable.from(chunks)
                .pipe(createDashMp4HeaderPatchTransform())
                .on("data", (c: Buffer) => outChunks.push(c))
                .on("end", resolve)
                .on("error", reject);
        });

        const output = Buffer.concat(outChunks);
        assert.equal(output.length, dash.length);
        assert.deepEqual(readDurationFields(output), { mvhd: 0, tkhd: 0, elst: 0, mdhd: 0 });

        // Simulate Safari initial Range: bytes=0-1 probe
        const probeChunks: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
            Readable.from([dash.subarray(0, 2)])
                .pipe(createDashMp4HeaderPatchTransform())
                .on("data", (c: Buffer) => probeChunks.push(c))
                .on("end", resolve)
                .on("error", reject);
        });
        assert.deepEqual(Buffer.concat(probeChunks), dash.subarray(0, 2));
    });
});
