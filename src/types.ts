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
    interval?: number;
}

export interface RoomPlaybackSong extends SongMeta {
    playUrl?: string;
    playQuality?: string | number;
    sourceUrl?: string;
}

export type Song = SongMeta;

export interface ChatMessage {
    id: number;
    type: 'system' | 'user';
    userName?: string;
    text: string;
}

export interface RoomState {
    id: string;
    name: string;
    hostName: string;
    users: User[];
    queue: RoomPlaybackSong[];
    currentSong: RoomPlaybackSong | null;
    nextSong: RoomPlaybackSong | null;
    isPlaying: boolean;
    currentTime: number;
    syncLeaderId: string;
    syncLeaderName: string;
    syncTerm: number;
    syncVersion: number;
    syncLeaseUntil: number;
    hasCookie: boolean;
    hostQQId: string;
    chat: ChatMessage[];
}

export interface LyricLine {
    time: number;
    text: string;
}
