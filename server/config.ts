import fs from "fs";
import path from "path";

// Load .env without overriding explicitly provided environment variables (e.g. tests or container env).
const envPath = path.join(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
    process.loadEnvFile?.(envPath);
}

export type StorageDriver = "local" | "s3";
export type S3ServeMode = "proxy" | "redirect";

export interface ObjectStorageConfig {
    driver: StorageDriver;
    enabled: boolean;
    endpoint: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    prefix: string;
    forcePathStyle: boolean;
    serveMode: S3ServeMode;
    presignExpiresSeconds: number;
    publicBaseUrl: string;
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
    if (value === undefined || value === "") return defaultValue;
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
    if (normalized === "false" || normalized === "0" || normalized === "no") return false;
    return defaultValue;
}

function normalizePrefix(raw: string | undefined): string {
    return (raw ?? "music-cache").trim().replace(/^\/+|\/+$/g, "");
}

function normalizeEndpoint(raw: string | undefined): string {
    return (raw ?? "").trim().replace(/\/+$/, "");
}

export function resolveStoragePaths(baseDir?: string) {
    const resolvedBase = baseDir
        ? path.resolve(baseDir)
        : process.env.ECHO_MUSIC_STORAGE_DIR
            ? path.resolve(process.env.ECHO_MUSIC_STORAGE_DIR)
            : path.join(process.cwd(), "server", "storage");

    const cacheRootDir = path.join(resolvedBase, "music-cache");
    return {
        baseDir: resolvedBase,
        cacheRootDir,
        cacheAudioDir: path.join(cacheRootDir, "audio"),
        cacheCoverDir: path.join(cacheRootDir, "cover"),
        cacheLyricDir: path.join(cacheRootDir, "lyric"),
        cacheDbFile: path.join(cacheRootDir, "index.sqlite"),
    };
}

export function readObjectStorageConfig(): ObjectStorageConfig {
    const endpoint = normalizeEndpoint(process.env.S3_ENDPOINT || process.env.ECHO_MUSIC_S3_ENDPOINT);
    const region = (process.env.S3_REGION || process.env.ECHO_MUSIC_S3_REGION || process.env.AWS_REGION || "us-east-1").trim();
    const accessKeyId = (process.env.S3_ACCESS_KEY_ID || process.env.ECHO_MUSIC_S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || "").trim();
    const secretAccessKey = (process.env.S3_SECRET_ACCESS_KEY || process.env.ECHO_MUSIC_S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || "").trim();
    const bucket = (process.env.S3_BUCKET || process.env.ECHO_MUSIC_S3_BUCKET || "").trim();
    const prefix = normalizePrefix(process.env.S3_PREFIX ?? process.env.ECHO_MUSIC_S3_PREFIX);
    const forcePathStyle = parseBool(
        process.env.S3_FORCE_PATH_STYLE ?? process.env.ECHO_MUSIC_S3_FORCE_PATH_STYLE,
        Boolean(endpoint),
    );
    const rawServeMode = (process.env.S3_SERVE_MODE || process.env.ECHO_MUSIC_S3_SERVE_MODE || "proxy").trim().toLowerCase();
    const serveMode: S3ServeMode = rawServeMode === "redirect" ? "redirect" : "proxy";
    const presignExpiresSeconds = Math.max(
        60,
        Number(process.env.S3_PRESIGN_EXPIRES_SECONDS || process.env.ECHO_MUSIC_S3_PRESIGN_EXPIRES_SECONDS || 3600) || 3600,
    );
    const publicBaseUrl = normalizeEndpoint(process.env.S3_PUBLIC_BASE_URL || process.env.ECHO_MUSIC_S3_PUBLIC_BASE_URL);

    const hasRequiredCredentials = Boolean(bucket && accessKeyId && secretAccessKey && endpoint);
    const explicitDriver = (process.env.ECHO_MUSIC_STORAGE_DRIVER || "").trim().toLowerCase();
    let driver: StorageDriver;
    if (explicitDriver === "local") {
        driver = "local";
    } else if (explicitDriver === "s3") {
        driver = "s3";
    } else {
        driver = hasRequiredCredentials ? "s3" : "local";
    }

    return {
        driver,
        enabled: driver === "s3" && hasRequiredCredentials,
        endpoint,
        region,
        accessKeyId,
        secretAccessKey,
        bucket,
        prefix,
        forcePathStyle,
        serveMode,
        presignExpiresSeconds,
        publicBaseUrl,
    };
}

const storagePaths = resolveStoragePaths();

export const config = {
    // 存储与缓存基建配置
    storage: {
        ...storagePaths,
        objectStorage: readObjectStorageConfig(),
    },

    // 第三方 API 与服务配置
    api: {
        qqMusicTimeoutMs: 30000,
        maxRedirects: 5,
    },
};
