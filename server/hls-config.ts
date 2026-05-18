import os from "os";
import path from "path";

const HLS_OUTPUT_DIR = process.env.HLS_OUTPUT_DIR || path.join(os.tmpdir(), "echo-hls");

export const hlsConfig = {
    /** 全局开关：设为 false 则回退到原生 CDN URL 播放 */
    enabled: process.env.HLS_ENABLED !== "false",

    /** HLS segment 临时输出目录（推荐挂载为 tmpfs） */
    outputDir: HLS_OUTPUT_DIR,

    /** AAC 音频比特率 ("128k" | "192k" | "256k" | "320k") */
    audioBitrate: (process.env.HLS_AUDIO_BITRATE || "256k") as string,

    /** 单个 segment 时长 (秒) */
    segmentDuration: 6,

    /** FFmpeg 可执行文件路径 */
    ffmpegPath: process.env.FFMPEG_PATH || "ffmpeg",

    /** 等待首个 segment 写入的超时 (ms) */
    transcoderStartTimeout: 15000,

    /** 停止后延迟清理目录的时间 (ms) */
    cleanupDelayMs: 5000,

    /** 允许的最大并发转码数 */
    maxConcurrentTranscodes: 10,
} as const;

export type HlsConfig = typeof hlsConfig;
