import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import {
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CreateBucketCommand,
    CreateMultipartUploadCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadBucketCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    S3Client,
    UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ObjectStorageConfig, readObjectStorageConfig } from "../config.js";
import { logInfo, logWarn } from "../logger.js";

const TAG = "ObjectStorageService";
const S3_URI_PREFIX = "s3://";
const MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024;
const MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024;

export interface S3ObjectMeta {
    exists: true;
    contentLength: number;
    contentType: string;
    etag?: string;
    lastModified?: Date;
}

export interface S3ObjectStreamResult {
    stream: Readable;
    statusCode: number;
    contentLength?: number;
    contentRange?: string;
    contentType?: string;
    etag?: string;
    lastModified?: Date;
}

export interface S3ListedObject {
    key: string;
    size: number;
    etag?: string;
    lastModified?: Date;
}

export interface S3ClientLike {
    send(command: any): Promise<any>;
}

type TestOverrides = {
    config?: ObjectStorageConfig;
    client?: S3ClientLike;
    presignUrl?: (bucket: string, key: string, expiresIn: number) => Promise<string> | string;
};

let cachedClientSignature = "";
let cachedClient: S3Client | null = null;
let bucketVerifiedSignature = "";
let testOverrides: TestOverrides | null = null;

export function setObjectStorageTestOverrides(overrides: TestOverrides | null): void {
    testOverrides = overrides;
    bucketVerifiedSignature = "";
}

export function getObjectStorageConfig(): ObjectStorageConfig {
    return testOverrides?.config ?? readObjectStorageConfig();
}

export function isObjectStorageEnabled(): boolean {
    return getObjectStorageConfig().enabled;
}

export function isS3Uri(value: string | null | undefined): boolean {
    return typeof value === "string" && value.startsWith(S3_URI_PREFIX);
}

export function toS3Uri(bucket: string, key: string): string {
    return `${S3_URI_PREFIX}${bucket}/${key.replace(/^\/+/, "")}`;
}

export function parseS3Uri(uri: string): { bucket: string; key: string } | null {
    if (!isS3Uri(uri)) return null;
    const withoutScheme = uri.slice(S3_URI_PREFIX.length);
    const slashIndex = withoutScheme.indexOf("/");
    if (slashIndex <= 0) return null;
    const bucket = withoutScheme.slice(0, slashIndex);
    const key = withoutScheme.slice(slashIndex + 1);
    if (!bucket || !key) return null;
    return { bucket, key };
}

export function buildStorageKey(...segments: string[]): string {
    const cfg = getObjectStorageConfig();
    const cleaned = segments
        .map((segment) => segment.replace(/^\/+|\/+$/g, ""))
        .filter(Boolean);
    if (cfg.prefix) {
        return [cfg.prefix, ...cleaned].join("/");
    }
    return cleaned.join("/");
}

export function getMimeType(filePathOrExt: string): string {
    const ext = filePathOrExt.startsWith(".")
        ? filePathOrExt.toLowerCase()
        : path.extname(filePathOrExt).toLowerCase();

    switch (ext) {
        case ".mp3":
            return "audio/mpeg";
        case ".m4a":
            return "audio/mp4";
        case ".aac":
            return "audio/aac";
        case ".flac":
            return "audio/flac";
        case ".ape":
            return "audio/ape";
        case ".wav":
            return "audio/wav";
        case ".ogg":
        case ".opus":
            return "audio/ogg";
        case ".webm":
            return "audio/webm";
        case ".jpg":
        case ".jpeg":
            return "image/jpeg";
        case ".png":
            return "image/png";
        case ".webp":
            return "image/webp";
        case ".gif":
            return "image/gif";
        case ".svg":
            return "image/svg+xml";
        case ".json":
            return "application/json; charset=utf-8";
        default:
            return "application/octet-stream";
    }
}

export function isNotFoundS3Error(error: unknown): boolean {
    const err = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | undefined;
    return Boolean(
        err?.$metadata?.httpStatusCode === 404 ||
        err?.name === "NoSuchKey" ||
        err?.name === "NotFound" ||
        err?.name === "NoSuchBucket" ||
        err?.Code === "NoSuchKey" ||
        err?.Code === "NotFound" ||
        err?.Code === "NoSuchBucket",
    );
}

export function isRangeNotSatisfiableS3Error(error: unknown): boolean {
    const err = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | undefined;
    return Boolean(
        err?.$metadata?.httpStatusCode === 416 ||
        err?.name === "InvalidRange" ||
        err?.Code === "InvalidRange",
    );
}

export class ObjectStorageError extends Error {
    statusCode?: number;
    code?: string;
    rawMessage: string;

    constructor(
        message: string,
        options: { statusCode?: number; code?: string; rawMessage?: string } = {},
    ) {
        super(message);
        this.name = "ObjectStorageError";
        this.statusCode = options.statusCode;
        this.code = options.code;
        this.rawMessage = options.rawMessage || message;
    }
}

export function normalizeS3Error(error: unknown, operation = "S3 操作"): Error {
    if (error instanceof ObjectStorageError) {
        return error;
    }

    const err = error as {
        name?: string;
        Code?: string;
        code?: string;
        message?: string;
        $metadata?: { httpStatusCode?: number };
        $response?: { statusCode?: number };
    } | undefined;

    const rawMessage = String(err?.message || "");
    const statusCode = err?.$metadata?.httpStatusCode ?? err?.$response?.statusCode;
    const code = String(err?.Code || err?.code || "");
    const lower = rawMessage.toLowerCase();

    const isXmlOrDeserializationError =
        lower.includes("@aws-sdk xml parse error") ||
        lower.includes("deserialization error") ||
        err?.name === "UnknownError" ||
        code === "UnknownError";

    if (isXmlOrDeserializationError || (statusCode !== undefined && statusCode >= 500)) {
        const detail = statusCode ? `HTTP ${statusCode}` : "上游返回非预期响应";
        logWarn(TAG, "Normalized S3 gateway/protocol error", {
            operation,
            statusCode: statusCode ?? null,
            name: err?.name || null,
            rawMessage: rawMessage.slice(0, 200),
        });
        return new ObjectStorageError(`对象存储服务暂时不可用（${detail}）`, {
            statusCode,
            code,
            rawMessage,
        });
    }

    if (["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
        return new ObjectStorageError(`无法连接对象存储服务（${code}），请检查网络或端点配置`, {
            statusCode,
            code,
            rawMessage,
        });
    }

    if (
        statusCode === 401 ||
        statusCode === 403 ||
        ["InvalidAccessKeyId", "SignatureDoesNotMatch", "AccessDenied"].includes(code)
    ) {
        return new ObjectStorageError("对象存储鉴权失败，请检查密钥与存储桶权限", {
            statusCode,
            code,
            rawMessage,
        });
    }

    return new ObjectStorageError(
        statusCode ? `对象存储操作失败（${operation}，HTTP ${statusCode}）` : `对象存储操作失败（${operation}）`,
        { statusCode, code, rawMessage },
    );
}

export function toFriendlyS3ErrorMessage(error: unknown, fallback = "操作失败，请稍后重试"): string {
    if (error instanceof ObjectStorageError) {
        return error.message;
    }
    const raw = String((error as Error)?.message || "");
    const lower = raw.toLowerCase();
    if (
        lower.includes("@aws-sdk") ||
        lower.includes("deserialization error") ||
        lower.includes("unknownerror")
    ) {
        return normalizeS3Error(error).message;
    }
    return raw || fallback;
}

function createConfiguredS3Client(cfg: ObjectStorageConfig): S3Client {
    const client = new S3Client({
        endpoint: cfg.endpoint,
        region: cfg.region,
        forcePathStyle: cfg.forcePathStyle,
        // Disable automatic flexible checksum headers/trailers for S3-compatible gateways (e.g. Garage/Altare U3).
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
        requestHandler: {
            connectionTimeout: 30_000,
            requestTimeout: 300_000,
        },
        credentials: {
            accessKeyId: cfg.accessKeyId,
            secretAccessKey: cfg.secretAccessKey,
        },
    });

    // Proxies such as Cloudflare/Caddy in front of S3 gateways can alter or consume Range before origin verification,
    // causing `signed header range is not present` when `range` is part of SigV4 SignedHeaders.
    client.middlewareStack.addRelativeTo(
        (next: (args: any) => Promise<any>, context: Record<string, unknown>) => async (args: any) => {
            const headers = args.request?.headers;
            const savedRange = headers?.range ?? headers?.Range;
            if (savedRange) {
                context.__echoSavedRange = savedRange;
                delete headers.range;
                delete headers.Range;
            }
            return next(args);
        },
        { relation: "before", toMiddleware: "awsAuthMiddleware", name: "echoStashRangeBeforeSign" },
    );

    client.middlewareStack.addRelativeTo(
        (next: (args: any) => Promise<any>, context: Record<string, unknown>) => async (args: any) => {
            const headers = args.request?.headers;
            const savedRange = context.__echoSavedRange;
            if (typeof savedRange === "string" && headers) {
                headers.range = savedRange;
            }
            return next(args);
        },
        { relation: "after", toMiddleware: "awsAuthMiddleware", name: "echoRestoreRangeAfterSign" },
    );

    return client;
}

function getClientSignature(cfg: ObjectStorageConfig): string {
    return [
        cfg.endpoint,
        cfg.region,
        cfg.accessKeyId,
        cfg.secretAccessKey,
        cfg.bucket,
        String(cfg.forcePathStyle),
    ].join("|");
}

function getS3Client(): { client: S3ClientLike; cfg: ObjectStorageConfig } {
    const cfg = getObjectStorageConfig();
    if (!cfg.enabled) {
        throw new Error("Object storage is not configured or enabled");
    }

    if (testOverrides?.client) {
        return { client: testOverrides.client, cfg };
    }

    const signature = getClientSignature(cfg);
    if (!cachedClient || cachedClientSignature !== signature) {
        cachedClient = createConfiguredS3Client(cfg);
        cachedClientSignature = signature;
        bucketVerifiedSignature = "";
    }
    return { client: cachedClient, cfg };
}

function toNodeReadable(body: unknown): Readable {
    if (body instanceof Readable) {
        return body;
    }
    if (body && typeof (body as { transformToWebStream?: () => unknown }).transformToWebStream === "function") {
        return Readable.fromWeb((body as { transformToWebStream: () => any }).transformToWebStream());
    }
    if (typeof (body as { pipe?: unknown })?.pipe === "function") {
        return body as Readable;
    }
    if (Buffer.isBuffer(body) || typeof body === "string") {
        return Readable.from(body);
    }
    if (body && Symbol.asyncIterator in (body as object)) {
        return Readable.from(body as AsyncIterable<Uint8Array>);
    }
    throw new Error("Unsupported S3 response body stream type");
}

export async function ensureBucketExists(bucketOverride?: string): Promise<void> {
    const { client, cfg } = getS3Client();
    const bucket = bucketOverride || cfg.bucket;
    const signature = `${getClientSignature(cfg)}|${bucket}`;
    if (bucketVerifiedSignature === signature) {
        return;
    }

    try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }));
        bucketVerifiedSignature = signature;
    } catch (error) {
        if (!isNotFoundS3Error(error)) {
            throw normalizeS3Error(error, "检查存储桶");
        }
        try {
            await client.send(new CreateBucketCommand({ Bucket: bucket }));
            bucketVerifiedSignature = signature;
            logInfo(TAG, "Created S3 bucket", { bucket, endpoint: cfg.endpoint });
        } catch (createError) {
            throw normalizeS3Error(createError, "创建存储桶");
        }
    }
}

export async function headObject(key: string, bucketOverride?: string): Promise<S3ObjectMeta | null> {
    const { client, cfg } = getS3Client();
    const bucket = bucketOverride || cfg.bucket;
    try {
        const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return {
            exists: true,
            contentLength: Number(res.ContentLength || 0),
            contentType: String(res.ContentType || getMimeType(key)),
            etag: res.ETag,
            lastModified: res.LastModified,
        };
    } catch (error) {
        if (isNotFoundS3Error(error)) {
            return null;
        }
        // Some CDN/proxy layers (e.g. Cloudflare caching rules on .mp3/.jpg) rewrite missing HEAD requests into 403.
        // Fall back to exact-key lookup via ListObjectsV2 before treating it as missing.
        if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 403) {
            try {
                const listRes = await client.send(
                    new ListObjectsV2Command({
                        Bucket: bucket,
                        Prefix: key,
                        MaxKeys: 10,
                    }),
                );
                const exact = (listRes.Contents || []).find((item: { Key?: string }) => item.Key === key);
                if (!exact) {
                    return null;
                }
                return {
                    exists: true,
                    contentLength: Number(exact.Size || 0),
                    contentType: getMimeType(key),
                    etag: exact.ETag,
                    lastModified: exact.LastModified,
                };
            } catch (listError) {
                throw normalizeS3Error(listError, "查询对象元数据");
            }
        }
        throw normalizeS3Error(error, "查询对象元数据");
    }
}

export async function objectExists(key: string, bucketOverride?: string): Promise<boolean> {
    const meta = await headObject(key, bucketOverride);
    return Boolean(meta?.exists);
}

export async function putBuffer(
    key: string,
    body: Buffer,
    contentType = getMimeType(key),
    bucketOverride?: string,
): Promise<number> {
    const { client, cfg } = getS3Client();
    const bucket = bucketOverride || cfg.bucket;
    await ensureBucketExists(bucket);
    try {
        await client.send(
            new PutObjectCommand({
                Bucket: bucket,
                Key: key,
                Body: body,
                ContentType: contentType,
            }),
        );
    } catch (error) {
        throw normalizeS3Error(error, "上传对象");
    }
    return body.length;
}

export async function putFile(
    key: string,
    filePath: string,
    contentType = getMimeType(key || filePath),
    bucketOverride?: string,
): Promise<number> {
    const stat = await fs.promises.stat(filePath);
    if (stat.size <= MULTIPART_THRESHOLD_BYTES) {
        const buffer = await fs.promises.readFile(filePath);
        return putBuffer(key, buffer, contentType, bucketOverride);
    }

    const { client, cfg } = getS3Client();
    const bucket = bucketOverride || cfg.bucket;
    await ensureBucketExists(bucket);

    const created = await client.send(
        new CreateMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            ContentType: contentType,
        }),
    );
    const uploadId = created.UploadId;
    if (!uploadId) {
        throw new Error(`S3 CreateMultipartUpload did not return UploadId for ${key}`);
    }

    const completedParts: Array<{ ETag: string; PartNumber: number }> = [];
    const fileHandle = await fs.promises.open(filePath, "r");

    try {
        let offset = 0;
        let partNumber = 1;
        while (offset < stat.size) {
            const chunkSize = Math.min(MULTIPART_PART_SIZE_BYTES, stat.size - offset);
            const buffer = Buffer.allocUnsafe(chunkSize);
            let totalRead = 0;
            while (totalRead < chunkSize) {
                const { bytesRead } = await fileHandle.read(
                    buffer,
                    totalRead,
                    chunkSize - totalRead,
                    offset + totalRead,
                );
                if (bytesRead <= 0) break;
                totalRead += bytesRead;
            }
            const partBuffer = totalRead === chunkSize ? buffer : buffer.subarray(0, totalRead);
            const uploaded = await client.send(
                new UploadPartCommand({
                    Bucket: bucket,
                    Key: key,
                    UploadId: uploadId,
                    PartNumber: partNumber,
                    Body: partBuffer,
                }),
            );
            if (!uploaded.ETag) {
                throw new Error(`UploadPart ${partNumber} missing ETag for ${key}`);
            }
            completedParts.push({ ETag: uploaded.ETag, PartNumber: partNumber });
            offset += totalRead;
            partNumber += 1;
        }

        await client.send(
            new CompleteMultipartUploadCommand({
                Bucket: bucket,
                Key: key,
                UploadId: uploadId,
                MultipartUpload: { Parts: completedParts },
            }),
        );

        return stat.size;
    } catch (error) {
        try {
            await client.send(
                new AbortMultipartUploadCommand({
                    Bucket: bucket,
                    Key: key,
                    UploadId: uploadId,
                }),
            );
        } catch (abortError) {
            logWarn(TAG, "Failed to abort multipart upload", {
                key,
                uploadId,
                message: (abortError as Error)?.message,
            });
        }
        throw normalizeS3Error(error, "分片上传对象");
    } finally {
        await fileHandle.close();
    }
}

export async function getObjectBuffer(key: string, bucketOverride?: string): Promise<Buffer | null> {
    const result = await getObjectStream(key, undefined, bucketOverride);
    if (!result) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of result.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

export async function getObjectStream(
    key: string,
    range?: string,
    bucketOverride?: string,
): Promise<S3ObjectStreamResult | null> {
    const { client, cfg } = getS3Client();
    const bucket = bucketOverride || cfg.bucket;
    try {
        const res = await client.send(
            new GetObjectCommand({
                Bucket: bucket,
                Key: key,
                ...(range ? { Range: range } : {}),
            }),
        );
        if (!res.Body) {
            return null;
        }
        return {
            stream: toNodeReadable(res.Body),
            statusCode: res.$metadata?.httpStatusCode || (res.ContentRange ? 206 : 200),
            contentLength: res.ContentLength !== undefined ? Number(res.ContentLength) : undefined,
            contentRange: res.ContentRange,
            contentType: res.ContentType || getMimeType(key),
            etag: res.ETag,
            lastModified: res.LastModified,
        };
    } catch (error) {
        if (isNotFoundS3Error(error)) {
            return null;
        }
        if (isRangeNotSatisfiableS3Error(error)) {
            throw error;
        }
        throw normalizeS3Error(error, "读取对象");
    }
}

export async function downloadObjectToFile(
    key: string,
    targetPath: string,
    bucketOverride?: string,
): Promise<number> {
    const result = await getObjectStream(key, undefined, bucketOverride);
    if (!result) {
        throw new Error(`Object not found in S3: ${key}`);
    }

    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp`;
    try {
        await pipeline(result.stream, fs.createWriteStream(tmpPath));
        await fs.promises.rename(tmpPath, targetPath);
        const stat = await fs.promises.stat(targetPath);
        return stat.size;
    } catch (error) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        throw error;
    }
}

export async function deleteObject(key: string, bucketOverride?: string): Promise<void> {
    const { client, cfg } = getS3Client();
    const bucket = bucketOverride || cfg.bucket;
    try {
        await client.send(
            new DeleteObjectCommand({
                Bucket: bucket,
                Key: key,
            }),
        );
    } catch (error) {
        if (!isNotFoundS3Error(error)) {
            throw normalizeS3Error(error, "删除对象");
        }
    }
}

export async function listObjects(prefix = "", bucketOverride?: string): Promise<S3ListedObject[]> {
    const { client, cfg } = getS3Client();
    const bucket = bucketOverride || cfg.bucket;
    const objects: S3ListedObject[] = [];
    let continuationToken: string | undefined;

    try {
        do {
            const res = await client.send(
                new ListObjectsV2Command({
                    Bucket: bucket,
                    Prefix: prefix || undefined,
                    ContinuationToken: continuationToken,
                }),
            );
            for (const item of res.Contents || []) {
                if (!item.Key) continue;
                objects.push({
                    key: item.Key,
                    size: Number(item.Size || 0),
                    etag: item.ETag,
                    lastModified: item.LastModified,
                });
            }
            continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
        } while (continuationToken);
    } catch (error) {
        throw normalizeS3Error(error, "列举对象");
    }

    return objects;
}

export async function getAccessUrl(
    key: string,
    options: {
        bucket?: string;
        expiresInSeconds?: number;
        contentType?: string;
        contentDisposition?: string;
    } = {},
): Promise<string> {
    const { client, cfg } = getS3Client();
    const bucket = options.bucket || cfg.bucket;

    if (cfg.publicBaseUrl) {
        const encodedKey = key.split("/").map((part) => encodeURIComponent(part)).join("/");
        return `${cfg.publicBaseUrl}/${encodedKey}`;
    }

    const expiresIn = options.expiresInSeconds ?? cfg.presignExpiresSeconds;
    if (testOverrides?.presignUrl) {
        return testOverrides.presignUrl(bucket, key, expiresIn);
    }

    const command = new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(options.contentType ? { ResponseContentType: options.contentType } : {}),
        ...(options.contentDisposition ? { ResponseContentDisposition: options.contentDisposition } : {}),
    });

    return getSignedUrl(client as S3Client, command, { expiresIn });
}
