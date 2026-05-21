import path from "path";

// 解析基础存储路径
const BASE_STORAGE_DIR = process.env.ECHO_MUSIC_STORAGE_DIR
    ? path.resolve(process.env.ECHO_MUSIC_STORAGE_DIR)
    : path.join(process.cwd(), "server", "storage");

export const config = {
    // 存储与缓存基建配置
    storage: {
        baseDir: BASE_STORAGE_DIR,
        cacheRootDir: path.join(BASE_STORAGE_DIR, "music-cache"),
        cacheAudioDir: path.join(BASE_STORAGE_DIR, "music-cache", "audio"),
        cacheCoverDir: path.join(BASE_STORAGE_DIR, "music-cache", "cover"),
        cacheDbFile: path.join(BASE_STORAGE_DIR, "music-cache", "index.sqlite"),
    },

    // 第三方 API 与服务配置
    api: {
        qqMusicTimeoutMs: 30000,
        maxRedirects: 5,
    }
};
