/** Lyric line with timestamp and optional bilingual translation */
export interface LyricLine {
    time: number;
    text: string;
    trans?: string;
}

/** Singer can be a string, an array of { name: string }, or unknown from QQ Music API */
export type SingerField = string | { name: string; id?: number; mid?: string }[];

/** Normalized track data used across the UI */
export interface Track {
    id: string;
    songmid: string;
    songname: string;
    singer: SingerField;
    albummid: string;
    albumname?: string;
    interval?: number;
    playUrl?: string;
    playQuality?: string | number;
    /** Extra fields from API responses are preserved via spread */
    [key: string]: unknown;
}

/** Normalized playlist entry */
export interface PlaylistEntry {
    id: string;
    playlistId: string;
    playlistName: string;
    playlistCover: string;
    playlistSongCount: number;
    /** Mapped for UI convenience */
    name?: string;
    coverUrl?: string;
    trackCount?: number;
    [key: string]: unknown;
}

/** Radio station */
export interface RadioStation {
    id: string | number;
    title: string;
    [key: string]: unknown;
}
