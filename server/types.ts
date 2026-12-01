export interface User {
    id: string;
    name: string;
}

export interface SongMeta {
    id: string;
    songmid: string;
    songname: string;
    singer: string;
    albumname: string;
    albummid: string;
    album?: {
        mid?: string;
        pmid?: string;
        id?: number;
    };
    requestedBy: string;
    /** 歌曲时长 (秒)，来自 QQ Music API 的 interval 字段 */
    interval?: number;
}

export type RoomMode = "collaborative" | "host-only";
export type RoomPlaybackStatus = "playing" | "paused";

export interface PublicQueuedSong extends SongMeta {
    queueId: string;
    addedByClientId: string;
    addedAt: number;
}

export interface RoomPlaybackSong extends SongMeta {
    playUrl?: string;
    playQuality?: string | number;
    /** 实际生效的音源适配器 ID（如 cache / qqmusic / youtube 等） */
    playSource?: string;
    /** 音源展示名称（来自 AudioSourceProvider.label） */
    playSourceLabel?: string;
    /** QQ Music CDN URL 或本地缓存 URL，供缓存和播放状态展示使用 */
    sourceUrl?: string;
    /** Room-wide track sequence used for multi-client synchronization */
    roomSeq?: number;
    /** Server timestamp in ms when the room track started (effective origin for compatibility) */
    roomStartedAt?: number;
}

export type Song = SongMeta;

export interface ChatMessage {
    id: number;
    type: "system" | "user";
    userName?: string;
    text: string;
}
