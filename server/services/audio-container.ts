import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { Transform, TransformCallback } from "stream";
import { promisify } from "util";
import { logInfo, logWarn } from "../logger.js";

const TAG = "AudioContainer";
const execFileAsync = promisify(execFile);

const MAX_HEADER_PROBE_BYTES = 64 * 1024;
const CONTAINER_BOX_TYPES = new Set(["moov", "trak", "mdia", "edts"]);

interface Mp4BoxHeader {
    offset: number;
    size: number;
    headerSize: number;
    type: string;
}

function readBoxHeader(buf: Buffer, offset: number, limit: number): Mp4BoxHeader | null {
    if (offset + 8 > limit) return null;
    const rawSize = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    if (rawSize === 1) {
        if (offset + 16 > limit) return null;
        const largeSize = Number(buf.readBigUInt64BE(offset + 8));
        if (!Number.isFinite(largeSize) || largeSize < 16) return null;
        return { offset, size: largeSize, headerSize: 16, type };
    }
    if (rawSize === 0) {
        return { offset, size: limit - offset, headerSize: 8, type };
    }
    if (rawSize < 8) return null;
    return { offset, size: rawSize, headerSize: 8, type };
}

function findTopLevelBox(buf: Buffer, targetType: string): Mp4BoxHeader | null {
    let offset = 0;
    const limit = buf.length;
    while (offset + 8 <= limit) {
        const box = readBoxHeader(buf, offset, limit);
        if (!box) return null;
        if (box.type === targetType) {
            return box;
        }
        if (offset + box.size > limit) return null;
        offset += box.size;
    }
    return null;
}

function moovContainsMvex(buf: Buffer, moov: Mp4BoxHeader): boolean {
    const end = Math.min(buf.length, moov.offset + moov.size);
    let offset = moov.offset + moov.headerSize;
    while (offset + 8 <= end) {
        const child = readBoxHeader(buf, offset, end);
        if (!child) return false;
        if (child.type === "mvex") return true;
        if (offset + child.size > end) return false;
        offset += child.size;
    }
    return false;
}

/**
 * Detect whether a buffer begins with a fragmented ISO BMFF / DASH MP4 container
 * (top-level `ftyp` followed by a `moov` box containing `mvex`).
 */
export function isDashFragmentedMp4(buf: Buffer): boolean {
    if (buf.length < 16) return false;
    const firstBox = readBoxHeader(buf, 0, buf.length);
    if (!firstBox || firstBox.type !== "ftyp") return false;

    const moov = findTopLevelBox(buf, "moov");
    if (!moov || moov.offset + moov.size > buf.length) return false;
    return moovContainsMvex(buf, moov);
}

/**
 * YouTube DASH fMP4 (`itag 140`) writes the full track duration into `moov`
 * (`mvhd`/`tkhd`/`mdhd`/`elst`) in addition to the `moof` fragments (without an `mehd` box).
 * Apple CoreMedia / Safari AVFoundation sums `moov` duration + `moof` fragments,
 * reporting 2x duration with a silent second half.
 *
 * Per ISO/IEC 14496-12 §8.8.1, fragmented MP4 `moov` durations should be 0 when all samples
 * reside in movie fragments. Zeroing those duration fields in-place preserves exact byte offsets
 * and `Content-Length`, fixing Safari playback for both cached files and live byte-range streams.
 */
export function patchDashMp4HeaderInPlace(buf: Buffer): boolean {
    if (!isDashFragmentedMp4(buf)) return false;

    const moov = findTopLevelBox(buf, "moov");
    if (!moov || moov.offset + moov.size > buf.length) return false;

    let patched = false;

    const walk = (start: number, end: number) => {
        let offset = start;
        while (offset + 8 <= end) {
            const box = readBoxHeader(buf, offset, end);
            if (!box || offset + box.size > end) break;
            const bodyStart = offset + box.headerSize;
            const boxEnd = offset + box.size;

            if (CONTAINER_BOX_TYPES.has(box.type)) {
                walk(bodyStart, boxEnd);
            } else if (box.type === "mvhd" || box.type === "mdhd") {
                if (bodyStart + 1 <= boxEnd) {
                    const version = buf[bodyStart];
                    if (version === 0 && bodyStart + 20 <= boxEnd) {
                        if (buf.readUInt32BE(bodyStart + 16) !== 0) {
                            buf.writeUInt32BE(0, bodyStart + 16);
                            patched = true;
                        }
                    } else if (version === 1 && bodyStart + 32 <= boxEnd) {
                        if (buf.readBigUInt64BE(bodyStart + 24) !== 0n) {
                            buf.writeBigUInt64BE(0n, bodyStart + 24);
                            patched = true;
                        }
                    }
                }
            } else if (box.type === "tkhd") {
                if (bodyStart + 1 <= boxEnd) {
                    const version = buf[bodyStart];
                    if (version === 0 && bodyStart + 24 <= boxEnd) {
                        if (buf.readUInt32BE(bodyStart + 20) !== 0) {
                            buf.writeUInt32BE(0, bodyStart + 20);
                            patched = true;
                        }
                    } else if (version === 1 && bodyStart + 36 <= boxEnd) {
                        if (buf.readBigUInt64BE(bodyStart + 28) !== 0n) {
                            buf.writeBigUInt64BE(0n, bodyStart + 28);
                            patched = true;
                        }
                    }
                }
            } else if (box.type === "elst") {
                if (bodyStart + 8 <= boxEnd) {
                    const version = buf[bodyStart];
                    const entryCount = buf.readUInt32BE(bodyStart + 4);
                    let entryOffset = bodyStart + 8;
                    for (let i = 0; i < entryCount; i += 1) {
                        if (version === 0 && entryOffset + 12 <= boxEnd) {
                            if (buf.readUInt32BE(entryOffset) !== 0) {
                                buf.writeUInt32BE(0, entryOffset);
                                patched = true;
                            }
                            entryOffset += 12;
                        } else if (version === 1 && entryOffset + 20 <= boxEnd) {
                            if (buf.readBigUInt64BE(entryOffset) !== 0n) {
                                buf.writeBigUInt64BE(0n, entryOffset);
                                patched = true;
                            }
                            entryOffset += 20;
                        } else {
                            break;
                        }
                    }
                }
            }

            offset = boxEnd;
        }
    };

    walk(moov.offset, moov.offset + moov.size);
    return patched;
}

/**
 * Determine how many leading bytes are needed to hold `ftyp` + `moov`.
 * Returns:
 * - `0` if the stream is definitely not a leading-moov MP4 (pass through immediately)
 * - `-1` if more bytes are needed to determine the boundary
 * - positive byte count once the end offset of `moov` is known
 */
function inspectRequiredHeaderBytes(buf: Buffer): number {
    if (buf.length < 8) return -1;
    const first = readBoxHeader(buf, 0, buf.length);
    if (!first || first.type !== "ftyp") return 0;

    let offset = 0;
    while (offset + 8 <= buf.length) {
        const box = readBoxHeader(buf, offset, buf.length);
        if (!box) return 0;
        const boxEnd = offset + box.size;
        if (box.type === "moov") {
            return boxEnd <= MAX_HEADER_PROBE_BYTES ? boxEnd : 0;
        }
        if (box.type === "mdat" || box.type === "moof") {
            // `moov` is not at the front; do not buffer the media payload.
            return 0;
        }
        if (boxEnd > MAX_HEADER_PROBE_BYTES) return 0;
        if (boxEnd > buf.length) return -1;
        offset = boxEnd;
    }

    return buf.length >= MAX_HEADER_PROBE_BYTES ? 0 : -1;
}

/**
 * Stream transform for live MP4/M4A proxy responses starting at byte 0.
 * Buffers only the small leading `ftyp` + `moov` header (~700 bytes for YouTube DASH),
 * patches fragmented duration fields in-place without changing byte offsets, and passes
 * all remaining bytes straight through.
 */
export function createDashMp4HeaderPatchTransform(): Transform {
    let passthrough = false;
    let buffered: Buffer[] = [];
    let bufferedBytes = 0;

    const flushBuffered = (stream: Transform, patch: boolean) => {
        if (buffered.length === 0) {
            passthrough = true;
            return;
        }
        const combined = buffered.length === 1 ? buffered[0] : Buffer.concat(buffered, bufferedBytes);
        buffered = [];
        bufferedBytes = 0;
        passthrough = true;
        if (patch) {
            patchDashMp4HeaderInPlace(combined);
        }
        stream.push(combined);
    };

    return new Transform({
        transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
            if (passthrough) {
                callback(null, chunk);
                return;
            }

            buffered.push(chunk);
            bufferedBytes += chunk.length;

            const combined = buffered.length === 1 ? buffered[0] : Buffer.concat(buffered, bufferedBytes);
            const needed = inspectRequiredHeaderBytes(combined);

            if (needed === 0) {
                buffered = [combined];
                flushBuffered(this, false);
                callback();
                return;
            }

            if (needed > 0 && combined.length >= needed) {
                patchDashMp4HeaderInPlace(combined);
                buffered = [];
                bufferedBytes = 0;
                passthrough = true;
                callback(null, combined);
                return;
            }

            if (combined.length >= MAX_HEADER_PROBE_BYTES) {
                buffered = [combined];
                flushBuffered(this, false);
                callback();
                return;
            }

            buffered = [combined];
            callback();
        },
        flush(callback: TransformCallback) {
            if (!passthrough && buffered.length > 0) {
                flushBuffered(this, true);
            }
            callback();
        },
    });
}

async function readLeadingBytes(filePath: string, maxBytes: number): Promise<Buffer> {
    const handle = await fs.promises.open(filePath, "r");
    try {
        const stat = await handle.stat();
        const len = Math.min(stat.size, maxBytes);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await handle.read(buf, 0, len, 0);
        return buf.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

/**
 * Convert a cached YouTube DASH-fragmented M4A/MP4 file into a standard progressive
 * faststart M4A via lossless `ffmpeg -c copy -movflags +faststart`. Falls back to
 * in-place ISO BMFF header patching if `ffmpeg` is unavailable.
 */
export async function remuxDashM4aFile(
    filePath: string,
): Promise<{ remuxed: boolean; method: "none" | "ffmpeg" | "header-patch"; size: number }> {
    const stat = await fs.promises.stat(filePath);
    const ext = path.extname(filePath).toLowerCase();
    if (ext !== ".m4a" && ext !== ".mp4") {
        return { remuxed: false, method: "none", size: stat.size };
    }

    const head = await readLeadingBytes(filePath, MAX_HEADER_PROBE_BYTES);
    if (!isDashFragmentedMp4(head)) {
        return { remuxed: false, method: "none", size: stat.size };
    }

    const tmpOut = `${filePath}.remux.${Date.now()}.m4a`;
    try {
        await execFileAsync(
            "ffmpeg",
            ["-y", "-v", "error", "-i", filePath, "-c", "copy", "-movflags", "+faststart", tmpOut],
            { timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
        );
        const newStat = await fs.promises.stat(tmpOut);
        if (newStat.size > 0) {
            await fs.promises.rename(tmpOut, filePath);
            logInfo(TAG, "Remuxed DASH M4A into progressive faststart M4A", {
                filePath,
                oldSize: stat.size,
                newSize: newStat.size,
            });
            return { remuxed: true, method: "ffmpeg", size: newStat.size };
        }
    } catch (err) {
        logWarn(TAG, "ffmpeg remux unavailable or failed, falling back to in-place DASH header patch", {
            filePath,
            message: (err as Error)?.message,
        });
    } finally {
        await fs.promises.unlink(tmpOut).catch(() => {});
    }

    const patchedHead = Buffer.from(head);
    if (patchDashMp4HeaderInPlace(patchedHead)) {
        const handle = await fs.promises.open(filePath, "r+");
        try {
            await handle.write(patchedHead, 0, patchedHead.length, 0);
        } finally {
            await handle.close();
        }
        logInfo(TAG, "Patched DASH M4A header duration fields in-place", { filePath, size: stat.size });
        return { remuxed: true, method: "header-patch", size: stat.size };
    }

    return { remuxed: false, method: "none", size: stat.size };
}

export async function probeAudioDurationSec(filePath: string): Promise<number> {
    try {
        const { stdout } = await execFileAsync(
            "ffprobe",
            ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
            { timeout: 10000, maxBuffer: 256 * 1024 },
        );
        const seconds = Number.parseFloat(String(stdout || "").trim());
        return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
    } catch {
        return 0;
    }
}
