import { ChildProcess, spawn } from "child_process";
import fs from "fs";
import path from "path";
import axios from "axios";
import { logError, logInfo, logWarn } from "../logger.js";
import { hlsConfig } from "../hls-config.js";

const TAG = "HlsTranscoder";

export interface ActiveTranscoder {
    roomId: string;
    songmid: string;
    sourceUrl: string;
    process: ChildProcess | null;
    outputDir: string;
    startedAt: number;
    segmentsProduced: number;
    isActive: boolean;
    error: string | null;
}

/** roomId:songmid → ActiveTranscoder */
const transcoders = new Map<string, ActiveTranscoder>();

/** 等待首个 segment 写出的超时 timer（songmid → timer） */
const startTimers = new Map<string, ReturnType<typeof setTimeout>>();

function makeKey(roomId: string, songmid: string): string {
    return `${roomId}:${songmid}`;
}

function ensureOutputDir(outputDir: string): void {
    if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
    }
}

function buildFfmpegFileArgs(filePath: string, outputDir: string): string[] {
    const playlistPath = path.join(outputDir, "index.m3u8");
    const segmentPattern = path.join(outputDir, "stream_%03d.ts");

    return [
        "-i", filePath,
        "-y",
        "-vn",
        "-c:a", "aac",
        "-b:a", hlsConfig.audioBitrate,
        "-f", "hls",
        "-hls_time", String(hlsConfig.segmentDuration),
        "-hls_list_size", "0",
        "-hls_flags", "temp_file",
        "-hls_segment_filename", segmentPattern,
        playlistPath,
    ];
}

/**
 * Poll for a file to appear on disk.
 * Resolves `true` when found, `false` on timeout.
 */
function waitForFile(filePath: string, timeoutMs: number, intervalMs = 300): Promise<boolean> {
    return new Promise((resolve) => {
        if (fs.existsSync(filePath)) {
            resolve(true);
            return;
        }
        const start = Date.now();
        const timer = setInterval(() => {
            if (fs.existsSync(filePath)) {
                clearInterval(timer);
                resolve(true);
            } else if (Date.now() - start > timeoutMs) {
                clearInterval(timer);
                resolve(false);
            }
        }, intervalMs);
    });
}

/** Count .ts segment files in the output directory. */
function countSegments(outputDir: string): number {
    try {
        return fs.readdirSync(outputDir).filter((f) => f.endsWith(".ts")).length;
    } catch {
        return 0;
    }
}

/**
 * 核心：从本地文件启动 FFmpeg HLS 转码。
 * 在线和离线播放共用此入口。
 */
function spawnTranscoder(
    roomId: string,
    songmid: string,
    sourceUrl: string,
    filePath: string,
    onReady?: () => void,
): ActiveTranscoder {
    const key = makeKey(roomId, songmid);

    const existing = transcoders.get(key);
    if (existing && existing.isActive) {
        logWarn(TAG, "Stopping existing transcoder before restart", { roomId, songmid });
        stop(roomId, songmid);
    }

    const outputDir = path.join(hlsConfig.outputDir, roomId, songmid);
    ensureOutputDir(outputDir);

    const outputFile = path.join(outputDir, "index.m3u8");
    const args = buildFfmpegFileArgs(filePath, outputDir);

    logInfo(TAG, "Starting FFmpeg transcoder (local file)", {
        roomId,
        songmid,
        outputDir,
    });

    const ffmpegProcess = spawn(hlsConfig.ffmpegPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
    });

    const transcoder: ActiveTranscoder = {
        roomId,
        songmid,
        sourceUrl,
        process: ffmpegProcess,
        outputDir,
        startedAt: Date.now(),
        segmentsProduced: 0,
        isActive: true,
        error: null,
    };

    let stderrBuf = "";
    ffmpegProcess.stderr?.on("data", (chunk: Buffer) => { stderrBuf += chunk.toString(); });
    ffmpegProcess.stdout?.on("data", () => {});

    ffmpegProcess.on("exit", (code, signal) => {
        transcoder.isActive = false;
        transcoder.segmentsProduced = countSegments(outputDir);
        if (code !== 0 && signal !== "SIGTERM" && signal !== "SIGKILL") {
            const tail = stderrBuf.slice(-500);
            transcoder.error = `FFmpeg exited with code ${code}${signal ? ` signal ${signal}` : ""}: ${tail}`;
            logError(TAG, "FFmpeg process crashed", new Error(transcoder.error), {
                roomId, songmid, exitCode: code, signal,
            });
        } else {
            logInfo(TAG, "FFmpeg process exited", {
                roomId, songmid, exitCode: code, signal,
                segmentsProduced: transcoder.segmentsProduced,
                duration: Date.now() - transcoder.startedAt,
            });
        }
        if (startTimers.has(key)) {
            clearTimeout(startTimers.get(key));
            startTimers.delete(key);
        }
    });

    ffmpegProcess.on("error", (err) => {
        transcoder.isActive = false;
        transcoder.error = `Failed to spawn FFmpeg: ${err.message}`;
        logError(TAG, "FFmpeg spawn error", err, { roomId, songmid });
    });

    transcoders.set(key, transcoder);

    const timer = setTimeout(() => {
        if (transcoder.isActive && !fs.existsSync(outputFile)) {
            logWarn(TAG, "Transcoder timed out", { roomId, songmid });
            transcoder.error = `Timed out with no segments`;
            stop(roomId, songmid);
        }
    }, hlsConfig.transcoderStartTimeout);
    startTimers.set(key, timer);

    if (onReady) {
        waitForFile(outputFile, hlsConfig.transcoderStartTimeout).then((found) => {
            const t = transcoders.get(key);
            if (found && t?.isActive) {
                logInfo(TAG, "HLS playlist ready on disk", { roomId, songmid });
                onReady();
            }
        });
    }

    return transcoder;
}

/**
 * 在线播放：从 CDN URL 下载音频到本地临时文件，再启动 HLS 转码。
 * 下载完成后清理临时源文件（由 FFmpeg exit 事件处理）。
 *
 * @param onReady 当 m3u8 首次写入磁盘后调用，用于广播 HLS URL 给客户端。
 */
export function transcode(
    roomId: string,
    songmid: string,
    sourceUrl: string,
    onReady?: () => void,
): ActiveTranscoder {
    const key = makeKey(roomId, songmid);

    // 并发限制（下载开始前检查）
    if (transcoders.size >= hlsConfig.maxConcurrentTranscodes) {
        logWarn(TAG, "Max concurrent transcodes reached, evicting oldest");
        const oldest = [...transcoders.entries()]
            .sort(([, a], [, b]) => a.startedAt - b.startedAt)[0];
        if (oldest) stopByKey(oldest[0]);
    }

    const outputDir = path.join(hlsConfig.outputDir, roomId, songmid);
    ensureOutputDir(outputDir);

    const tmpFile = path.join(outputDir, "_source.tmp");

    logInfo(TAG, "Downloading source for HLS transcoding", {
        roomId, songmid,
        sourceUrl: sourceUrl.slice(0, 80) + "...",
        tmpFile,
    });

    // 用 axios 下载源文件到本地
    axios.get(sourceUrl, {
        responseType: "stream",
        timeout: 60000,
        maxRedirects: 5,
    }).then((response) => {
        const writeStream = fs.createWriteStream(tmpFile);
        response.data.pipe(writeStream);

        writeStream.on("finish", () => {
            // Guard: 如果下载期间 transcode 被 stop，不要启动 FFmpeg
            if (!transcoders.has(key) || !transcoders.get(key)?.isActive) {
                try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
                return;
            }
            // Remove placeholder before spawning real transcoder
            transcoders.delete(key);

            let size = 0;
            try { size = fs.statSync(tmpFile).size; } catch {}

            logInfo(TAG, "Source download complete, starting HLS transcode", {
                roomId, songmid, size,
            });

            const t = spawnTranscoder(roomId, songmid, sourceUrl, tmpFile, onReady);

            // 转码结束后清理临时源文件
            t.process?.on("exit", () => {
                try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
            });
        });

        writeStream.on("error", (err: Error) => {
            logError(TAG, "Failed to write source temp file", err, { roomId, songmid });
            try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
            markTranscoderError(roomId, songmid, `Write error: ${err.message}`);
        });
    }).catch((err) => {
        logError(TAG, "Failed to download source for HLS", err, {
            roomId, songmid,
            message: err instanceof Error ? err.message : String(err),
        });
        try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
        markTranscoderError(roomId, songmid, `Download error: ${err instanceof Error ? err.message : String(err)}`);
    });

    // 占位 transcoder（下载期间标记为活跃）
    const placeholder: ActiveTranscoder = {
        roomId, songmid, sourceUrl,
        process: null,
        outputDir,
        startedAt: Date.now(),
        segmentsProduced: 0,
        isActive: true,
        error: null,
    };
    transcoders.set(key, placeholder);

    // 下载超时
    const timer = setTimeout(() => {
        const t = transcoders.get(key);
        if (t && t.isActive && !t.process?.pid) {
            logWarn(TAG, "Source download timed out", { roomId, songmid });
            stop(roomId, songmid);
        }
    }, hlsConfig.transcoderStartTimeout);
    startTimers.set(key, timer);

    return placeholder;
}

function markTranscoderError(roomId: string, songmid: string, error: string): void {
    const key = makeKey(roomId, songmid);
    const t = transcoders.get(key);
    if (t) {
        t.isActive = false;
        t.error = error;
    }
    if (startTimers.has(key)) {
        clearTimeout(startTimers.get(key));
        startTimers.delete(key);
    }
}

/**
 * 离线播放：直接从本地文件启动 HLS 转码。
 * 在线和离线共用同一个 spawnTranscoder 核心。
 */
export function transcodeFromFile(
    roomId: string,
    songmid: string,
    filePath: string,
    onReady?: () => void,
): ActiveTranscoder {
    return spawnTranscoder(roomId, songmid, filePath, filePath, onReady);
}

function stopByKey(key: string): void {
    const transcoder = transcoders.get(key);
    if (!transcoder) return;

    const timer = startTimers.get(key);
    if (timer) {
        clearTimeout(timer);
        startTimers.delete(key);
    }

    if (transcoder.process && !transcoder.process.killed && transcoder.process.pid) {
        transcoder.process.kill("SIGTERM");
        const proc = transcoder.process;
        setTimeout(() => {
            if (proc && !proc.killed) {
                try {
                    proc.kill("SIGKILL");
                } catch {
                    // already dead
                }
            }
        }, 5000);
    }

    transcoder.isActive = false;
    transcoders.delete(key);

    // 延迟清理输出目录
    const outputDir = transcoder.outputDir;
    setTimeout(() => {
        try {
            if (fs.existsSync(outputDir)) {
                fs.rmSync(outputDir, { recursive: true, force: true });
                logInfo(TAG, "Cleaned up HLS output directory", { outputDir });
            }
        } catch (err) {
            logError(TAG, "Failed to clean HLS output directory", err, { outputDir });
        }
    }, hlsConfig.cleanupDelayMs);

    logInfo(TAG, "Stopped transcoder", {
        roomId: transcoder.roomId,
        songmid: transcoder.songmid,
        segmentsProduced: transcoder.segmentsProduced,
    });
}

export function stop(roomId: string, songmid: string): void {
    stopByKey(makeKey(roomId, songmid));
}

export function cleanupRoom(roomId: string): void {
    const toStop: string[] = [];
    for (const [key, t] of transcoders) {
        if (t.roomId === roomId) {
            toStop.push(key);
        }
    }
    for (const key of toStop) {
        stopByKey(key);
    }
    logInfo(TAG, "Cleaned up all transcoders for room", { roomId, stopped: toStop.length });
}

export function getPlaylistPath(roomId: string, songmid: string): string {
    return path.join(hlsConfig.outputDir, roomId, songmid, "index.m3u8");
}

export function getSegmentPath(
    roomId: string,
    songmid: string,
    filename: string,
): string {
    return path.join(hlsConfig.outputDir, roomId, songmid, filename);
}

export function isTranscoding(roomId: string, songmid: string): boolean {
    const t = transcoders.get(makeKey(roomId, songmid));
    return !!t && t.isActive;
}

export function getTranscoderState(
    roomId: string,
    songmid: string,
): { active: boolean; segmentsProduced: number; error: string | null; startedAt: number } | null {
    const t = transcoders.get(makeKey(roomId, songmid));
    if (!t) return null;
    return {
        active: t.isActive,
        segmentsProduced: t.segmentsProduced,
        error: t.error,
        startedAt: t.startedAt,
    };
}

export function getActiveCount(): number {
    let count = 0;
    for (const t of transcoders.values()) {
        if (t.isActive) count++;
    }
    return count;
}

export function shutdown(): void {
    for (const key of [...transcoders.keys()]) {
        stopByKey(key);
    }
    logInfo(TAG, "All transcoders shut down", { total: transcoders.size });
}
