import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import express from "express";
import { Readable } from "stream";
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
    UploadPartCommand,
} from "@aws-sdk/client-s3";

const testStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), "echo-music-s3-test-"));
process.env.ECHO_MUSIC_STORAGE_DIR = testStorageDir;
process.env.ECHO_MUSIC_STORAGE_DRIVER = "local";

type StoredObj = {
    body: Buffer;
    contentType: string;
    etag: string;
    lastModified: Date;
};

function createInMemoryS3Mock(bucketName: string) {
    const buckets = new Map<string, Map<string, StoredObj>>();
    buckets.set(bucketName, new Map());
    const multiparts = new Map<string, { bucket: string; key: string; contentType: string; parts: Map<number, Buffer> }>();
    let uploadCounter = 0;

    function getBucket(name: string): Map<string, StoredObj> {
        const b = buckets.get(name);
        if (!b) {
            const err: any = new Error("NoSuchBucket");
            err.name = "NoSuchBucket";
            err.$metadata = { httpStatusCode: 404 };
            throw err;
        }
        return b;
    }

    function notFoundError(code = "NoSuchKey") {
        const err: any = new Error(code);
        err.name = code;
        err.Code = code;
        err.$metadata = { httpStatusCode: 404 };
        return err;
    }

    const client = {
        async send(command: any): Promise<any> {
            if (command instanceof HeadBucketCommand) {
                getBucket(command.input.Bucket!);
                return { $metadata: { httpStatusCode: 200 } };
            }
            if (command instanceof CreateBucketCommand) {
                if (!buckets.has(command.input.Bucket!)) {
                    buckets.set(command.input.Bucket!, new Map());
                }
                return { $metadata: { httpStatusCode: 200 } };
            }
            if (command instanceof PutObjectCommand) {
                const b = getBucket(command.input.Bucket!);
                const body = Buffer.isBuffer(command.input.Body)
                    ? command.input.Body
                    : Buffer.from(command.input.Body as any);
                const etag = `"etag-${body.length}-${Date.now()}"`;
                b.set(command.input.Key!, {
                    body: Buffer.from(body),
                    contentType: command.input.ContentType || "application/octet-stream",
                    etag,
                    lastModified: new Date(),
                });
                return { $metadata: { httpStatusCode: 200 }, ETag: etag };
            }
            if (command instanceof HeadObjectCommand) {
                const b = getBucket(command.input.Bucket!);
                const obj = b.get(command.input.Key!);
                if (!obj) throw notFoundError();
                return {
                    $metadata: { httpStatusCode: 200 },
                    ContentLength: obj.body.length,
                    ContentType: obj.contentType,
                    ETag: obj.etag,
                    LastModified: obj.lastModified,
                };
            }
            if (command instanceof GetObjectCommand) {
                const b = getBucket(command.input.Bucket!);
                const obj = b.get(command.input.Key!);
                if (!obj) throw notFoundError();

                const rangeHeader = command.input.Range;
                if (rangeHeader) {
                    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
                    if (!match) {
                        const err: any = new Error("InvalidRange");
                        err.name = "InvalidRange";
                        err.$metadata = { httpStatusCode: 416 };
                        throw err;
                    }
                    const start = Number(match[1]);
                    const end = match[2] ? Math.min(Number(match[2]), obj.body.length - 1) : obj.body.length - 1;
                    if (start >= obj.body.length || end < start) {
                        const err: any = new Error("InvalidRange");
                        err.name = "InvalidRange";
                        err.$metadata = { httpStatusCode: 416 };
                        throw err;
                    }
                    const slice = obj.body.subarray(start, end + 1);
                    return {
                        $metadata: { httpStatusCode: 206 },
                        Body: Readable.from(slice),
                        ContentLength: slice.length,
                        ContentRange: `bytes ${start}-${end}/${obj.body.length}`,
                        ContentType: obj.contentType,
                        ETag: obj.etag,
                        LastModified: obj.lastModified,
                    };
                }

                return {
                    $metadata: { httpStatusCode: 200 },
                    Body: Readable.from(obj.body),
                    ContentLength: obj.body.length,
                    ContentType: obj.contentType,
                    ETag: obj.etag,
                    LastModified: obj.lastModified,
                };
            }
            if (command instanceof DeleteObjectCommand) {
                const b = getBucket(command.input.Bucket!);
                b.delete(command.input.Key!);
                return { $metadata: { httpStatusCode: 204 } };
            }
            if (command instanceof ListObjectsV2Command) {
                const b = getBucket(command.input.Bucket!);
                const prefix = command.input.Prefix || "";
                const matching = [...b.entries()]
                    .filter(([k]) => k.startsWith(prefix))
                    .sort(([a], [bKey]) => a.localeCompare(bKey));
                const maxKeys = command.input.MaxKeys ?? 1000;
                const startIndex = command.input.ContinuationToken ? Number(command.input.ContinuationToken) : 0;
                const page = matching.slice(startIndex, startIndex + maxKeys);
                const nextIndex = startIndex + page.length;
                const isTruncated = nextIndex < matching.length;
                return {
                    $metadata: { httpStatusCode: 200 },
                    Contents: page.map(([Key, obj]) => ({
                        Key,
                        Size: obj.body.length,
                        ETag: obj.etag,
                        LastModified: obj.lastModified,
                    })),
                    IsTruncated: isTruncated,
                    NextContinuationToken: isTruncated ? String(nextIndex) : undefined,
                };
            }
            if (command instanceof CreateMultipartUploadCommand) {
                const uploadId = `up-${++uploadCounter}`;
                multiparts.set(uploadId, {
                    bucket: command.input.Bucket!,
                    key: command.input.Key!,
                    contentType: command.input.ContentType || "application/octet-stream",
                    parts: new Map(),
                });
                return { $metadata: { httpStatusCode: 200 }, UploadId: uploadId };
            }
            if (command instanceof UploadPartCommand) {
                const mp = multiparts.get(command.input.UploadId!);
                if (!mp) throw new Error("NoSuchUpload");
                const partBuf = Buffer.isBuffer(command.input.Body)
                    ? command.input.Body
                    : Buffer.from(command.input.Body as any);
                mp.parts.set(command.input.PartNumber!, Buffer.from(partBuf));
                const etag = `"part-${command.input.PartNumber}"`;
                return { $metadata: { httpStatusCode: 200 }, ETag: etag };
            }
            if (command instanceof CompleteMultipartUploadCommand) {
                const mp = multiparts.get(command.input.UploadId!);
                if (!mp) throw new Error("NoSuchUpload");
                const b = getBucket(mp.bucket);
                const ordered = (command.input.MultipartUpload?.Parts || [])
                    .slice()
                    .sort((a: any, bPart: any) => a.PartNumber - bPart.PartNumber)
                    .map((p: any) => mp.parts.get(p.PartNumber)!);
                const merged = Buffer.concat(ordered);
                const etag = `"mp-${merged.length}"`;
                b.set(mp.key, {
                    body: merged,
                    contentType: mp.contentType,
                    etag,
                    lastModified: new Date(),
                });
                multiparts.delete(command.input.UploadId!);
                return { $metadata: { httpStatusCode: 200 }, ETag: etag };
            }
            if (command instanceof AbortMultipartUploadCommand) {
                multiparts.delete(command.input.UploadId!);
                return { $metadata: { httpStatusCode: 204 } };
            }
            throw new Error(`Unsupported mock S3 command: ${command?.constructor?.name}`);
        },
    };

    return { buckets, multiparts, client };
}

async function waitForJob(musicCacheService: typeof import("../services/music-cache.service.js"), jobId: string) {
    for (let i = 0; i < 100; i += 1) {
        const job = musicCacheService.getCacheJob(jobId);
        if (job && (job.status === "succeeded" || job.status === "failed")) {
            return job;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for job ${jobId}`);
}

describe("S3 object storage integration", () => {
    const bucket = "test-echo-bucket";
    let mockS3: ReturnType<typeof createInMemoryS3Mock>;
    let objectStorage: typeof import("../services/object-storage.service.js");
    let musicCacheService: typeof import("../services/music-cache.service.js");
    let playbackService: typeof import("../services/playback.service.js");
    let mockCdnServer: http.Server;
    let mockCdnUrl = "";
    let appServer: http.Server;
    let appBaseUrl = "";
    let serveMode: "proxy" | "redirect" = "proxy";

    before(async () => {
        objectStorage = await import("../services/object-storage.service.js");
        musicCacheService = await import("../services/music-cache.service.js");
        playbackService = await import("../services/playback.service.js");
        const { default: createOfflineLibraryRouter } = await import("../routes/offline-library.routes.js");

        // Start mock QQ CDN HTTP server for audio downloads
        mockCdnServer = http.createServer((req, res) => {
            if (req.url === "/audio/s3song1.mp3") {
                res.writeHead(200, { "Content-Type": "audio/mpeg" });
                res.end(Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"));
                return;
            }
            if (req.url === "/audio/s3song2.mp3") {
                res.writeHead(200, { "Content-Type": "audio/mpeg" });
                res.end(Buffer.from("SECOND-SONG-AUDIO-BYTES"));
                return;
            }
            res.writeHead(404);
            res.end("not found");
        });
        await new Promise<void>((resolve) => mockCdnServer.listen(0, "127.0.0.1", resolve));
        const cdnAddr = mockCdnServer.address() as any;
        mockCdnUrl = `http://127.0.0.1:${cdnAddr.port}`;

        const app = express();
        app.use(express.json());
        app.use("/api/offline-library", createOfflineLibraryRouter());
        appServer = http.createServer(app);
        await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
        const appAddr = appServer.address() as any;
        appBaseUrl = `http://127.0.0.1:${appAddr.port}`;
    });

    beforeEach(() => {
        serveMode = "proxy";
        mockS3 = createInMemoryS3Mock(bucket);
        objectStorage.setObjectStorageTestOverrides({
            get config() {
                return {
                    driver: "s3" as const,
                    enabled: true,
                    endpoint: "https://u3-asia.altare.global",
                    region: "asia",
                    accessKeyId: "test-key",
                    secretAccessKey: "test-secret",
                    bucket,
                    prefix: "music-cache",
                    forcePathStyle: true,
                    serveMode,
                    presignExpiresSeconds: 600,
                    publicBaseUrl: "",
                };
            },
            client: mockS3.client,
            presignUrl: (b, k) => `https://presigned.example.test/${b}/${k}?sig=ok`,
        });
        musicCacheService.clearInMemoryJobsForTest();
    });

    after(async () => {
        objectStorage.setObjectStorageTestOverrides(null);
        musicCacheService.shutdown();
        await new Promise<void>((resolve) => mockCdnServer.close(() => resolve()));
        await new Promise<void>((resolve) => appServer.close(() => resolve()));
        fs.rmSync(testStorageDir, { recursive: true, force: true });
    });

    it("uploads >5MB files via multipart upload and cleans up temp chunks", async () => {
        const bigFile = path.join(testStorageDir, "big-audio.flac");
        const size = 6 * 1024 * 1024 + 123;
        const payload = Buffer.alloc(size, 0x41);
        payload.write("START", 0);
        payload.write("END!", size - 4);
        fs.writeFileSync(bigFile, payload);

        const key = objectStorage.buildStorageKey("audio", "big-track.flac");
        const uploadedSize = await objectStorage.putFile(key, bigFile, "audio/flac");
        assert.equal(uploadedSize, size);

        const stored = mockS3.buckets.get(bucket)!.get(key);
        assert.ok(stored);
        assert.equal(stored.body.length, size);
        assert.equal(stored.body.subarray(0, 5).toString(), "START");
        assert.equal(stored.body.subarray(size - 4).toString(), "END!");
        assert.equal(mockS3.multiparts.size, 0);
    });

    it("caches audio, lyrics, metadata sidecar to S3 and serves Range/HEAD/redirect", async () => {
        await musicCacheService.cachePlayedSong(
            {
                id: "s3song1",
                songmid: "s3song1",
                songname: "Cloud Song",
                singer: "Altare Artist",
                albumname: "Cloud Album",
                albummid: "",
                requestedBy: "Tester",
                interval: 180,
            },
            `${mockCdnUrl}/audio/s3song1.mp3`,
        );

        // Wait until cache job finishes and track appears
        for (let i = 0; i < 60; i += 1) {
            if (musicCacheService.getCachedTrack("s3song1")) break;
            await new Promise((resolve) => setTimeout(resolve, 25));
        }

        const track = musicCacheService.getCachedTrack("s3song1");
        assert.ok(track);
        assert.equal(track.audioLocalPath, `s3://${bucket}/music-cache/audio/s3song1.mp3`);
        assert.equal(track.audioSize, 36);

        const bucketObjects = mockS3.buckets.get(bucket)!;
        assert.ok(bucketObjects.has("music-cache/audio/s3song1.mp3"));
        assert.ok(bucketObjects.has("music-cache/lyric/s3song1.json"));
        assert.ok(bucketObjects.has("music-cache/meta/s3song1.json"));

        const stats = musicCacheService.getCachedTrackStats();
        assert.equal(stats.storageBackend, "s3");
        assert.equal(stats.storageBucket, bucket);
        assert.equal(stats.totalTracks, 1);
        assert.equal(stats.totalAudioSize, 36);
        assert.ok(stats.totalLyricSize > 0);

        // Playback resolves to offline-library proxy route
        const playResult = await playbackService.resolveDirectPlayback("s3-client-1", {
            songmid: "s3song1",
            songname: "Cloud Song",
            singer: "Altare Artist",
            albumname: "Cloud Album",
            albummid: "",
        });
        assert.equal(playResult.ok, true);
        if (playResult.ok) {
            assert.equal(playResult.playUrl, "/api/offline-library/audio/s3song1");
        }

        // HEAD check
        const headRes = await fetch(`${appBaseUrl}/api/offline-library/audio/s3song1`, { method: "HEAD" });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get("accept-ranges"), "bytes");
        assert.equal(headRes.headers.get("content-length"), "36");

        // Range GET check (206 Partial Content)
        const rangeRes = await fetch(`${appBaseUrl}/api/offline-library/audio/s3song1`, {
            headers: { Range: "bytes=10-15" },
        });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers.get("content-range"), "bytes 10-15/36");
        assert.equal(await rangeRes.text(), "ABCDEF");

        // Redirect mode check
        serveMode = "redirect";
        const redirectRes = await fetch(`${appBaseUrl}/api/offline-library/audio/s3song1`, {
            redirect: "manual",
        });
        assert.equal(redirectRes.status, 302);
        assert.equal(
            redirectRes.headers.get("location"),
            `https://presigned.example.test/${bucket}/music-cache/audio/s3song1.mp3?sig=ok`,
        );

        // Delete track cleans up S3 objects
        const deleteJob = musicCacheService.enqueueDeleteTrack("s3song1");
        assert.ok(deleteJob);
        const completedDelete = await waitForJob(musicCacheService, deleteJob.id);
        assert.equal(completedDelete.status, "succeeded");
        assert.equal(bucketObjects.has("music-cache/audio/s3song1.mp3"), false);
        assert.equal(bucketObjects.has("music-cache/lyric/s3song1.json"), false);
        assert.equal(bucketObjects.has("music-cache/meta/s3song1.json"), false);
        assert.equal(musicCacheService.getCachedTrack("s3song1"), null);
    });

    it("hydrates SQLite index from S3 metadata sidecars and falls back if S3 object is missing", async () => {
        const bucketObjects = mockS3.buckets.get(bucket)!;
        const audioBuf = Buffer.from("HYDRATED-AUDIO-DATA");
        const metaJson = JSON.stringify({
            songmid: "hydrated1",
            songname: "Hydrated Song",
            singer: "Cloud Singer",
            albumname: "Cloud LP",
            albummid: "album99",
            intro: "Hydrated Song / Cloud Singer",
            audioSourceUrl: `${mockCdnUrl}/audio/s3song2.mp3`,
            audioKey: "music-cache/audio/hydrated1.mp3",
            audioSize: audioBuf.length,
            duration: 210,
            coverSourceUrl: "",
            coverKey: "music-cache/cover/hydrated1.jpg",
            requestedBy: "Hydrator",
            cachedAt: "2026-11-26T00:00:00.000Z",
            lastPlayedAt: "2026-11-26T00:00:00.000Z",
        });
        bucketObjects.set("music-cache/audio/hydrated1.mp3", {
            body: audioBuf,
            contentType: "audio/mpeg",
            etag: '"a1"',
            lastModified: new Date(),
        });
        bucketObjects.set("music-cache/cover/hydrated1.jpg", {
            body: Buffer.from("FAKEJPG"),
            contentType: "image/jpeg",
            etag: '"c1"',
            lastModified: new Date(),
        });
        bucketObjects.set("music-cache/meta/hydrated1.json", {
            body: Buffer.from(metaJson, "utf8"),
            contentType: "application/json; charset=utf-8",
            etag: '"m1"',
            lastModified: new Date(),
        });

        const count = await musicCacheService.hydrateIndexFromS3IfEmpty();
        assert.equal(count, 1);

        const restored = musicCacheService.getCachedTrack("hydrated1");
        assert.ok(restored);
        assert.equal(restored.songname, "Hydrated Song");
        assert.equal(restored.audioSize, audioBuf.length);
        assert.equal(restored.coverLocalPath, `s3://${bucket}/music-cache/cover/hydrated1.jpg`);

        // Cover streams from S3
        const coverRes = await fetch(`${appBaseUrl}/api/offline-library/cover/hydrated1`);
        assert.equal(coverRes.status, 200);
        assert.equal(await coverRes.text(), "FAKEJPG");

        // If S3 audio object disappears externally, verifyCachedAudioAvailable returns false
        assert.equal(await musicCacheService.verifyCachedAudioAvailable("hydrated1"), true);
        bucketObjects.delete("music-cache/audio/hydrated1.mp3");
        assert.equal(await musicCacheService.verifyCachedAudioAvailable("hydrated1"), false);

        // Cleanup SQLite row
        const cleanupJob = musicCacheService.enqueueDeleteTrack("hydrated1");
        if (cleanupJob) await waitForJob(musicCacheService, cleanupJob.id);
    });

    it("falls back to ListObjectsV2 when HeadObject returns 403 from a CDN proxy", async () => {
        const origSend = mockS3.client.send.bind(mockS3.client);
        const proxyClient = {
            async send(command: any) {
                if (command instanceof HeadObjectCommand) {
                    const err: any = new Error("Forbidden");
                    err.$metadata = { httpStatusCode: 403 };
                    throw err;
                }
                return origSend(command);
            },
        };
        objectStorage.setObjectStorageTestOverrides({
            config: {
                driver: "s3",
                enabled: true,
                endpoint: "https://u3-asia.altare.global",
                region: "asia",
                accessKeyId: "test-key",
                secretAccessKey: "test-secret",
                bucket,
                prefix: "music-cache",
                forcePathStyle: true,
                serveMode: "proxy",
                presignExpiresSeconds: 600,
                publicBaseUrl: "",
            },
            client: proxyClient,
        });

        const missing = await objectStorage.headObject("music-cache/audio/not-there.mp3");
        assert.equal(missing, null);

        await objectStorage.putBuffer("music-cache/audio/present.mp3", Buffer.from("ABC"), "audio/mpeg");
        const present = await objectStorage.headObject("music-cache/audio/present.mp3");
        assert.ok(present);
        assert.equal(present.contentLength, 3);
        assert.equal(present.contentType, "audio/mpeg");
    });

    it("normalizes non-XML S3 gateway errors (e.g. HTTP 523) into friendly ObjectStorageError", async () => {
        const xmlErrorClient = {
            async send() {
                const err: any = new Error(
                    "@aws-sdk XML parse error: unexpected content.\n  Deserialization error: to see the raw response, inspect the hidden field {error}.$response on this object.",
                );
                err.$response = { statusCode: 523 };
                throw err;
            },
        };
        objectStorage.setObjectStorageTestOverrides({
            config: {
                driver: "s3",
                enabled: true,
                endpoint: "https://u3-asia.altare.global",
                region: "asia",
                accessKeyId: "test-key",
                secretAccessKey: "test-secret",
                bucket,
                prefix: "music-cache",
                forcePathStyle: true,
                serveMode: "proxy",
                presignExpiresSeconds: 600,
                publicBaseUrl: "",
            },
            client: xmlErrorClient,
        });

        await assert.rejects(
            () => objectStorage.listObjects("music-cache"),
            (err: any) => {
                assert.equal(err instanceof objectStorage.ObjectStorageError, true);
                assert.equal(err.statusCode, 523);
                assert.match(err.message, /对象存储服务暂时不可用（HTTP 523）/);
                assert.doesNotMatch(err.message, /@aws-sdk|Deserialization error/);
                return true;
            },
        );
    });
});
