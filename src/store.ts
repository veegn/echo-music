import { create } from 'zustand';

export interface ToastMessage {
  message: string;
  type: 'info' | 'success' | 'error';
  id: number;
}

export type AuthPlatform = 'qqmusic' | 'youtube';

export interface AuthExpiryAlert {
  platform: AuthPlatform;
  message: string;
  detectedAt: number;
  dismissed?: boolean;
}

/** Minimal song info needed to request playback */
export interface SongInfo {
  songmid: string;
  songname: string;
  singer: string;
  albummid?: string;
  albumname?: string;
  interval?: number;
  playUrl?: string;
  playQuality?: string | number;
  playSource?: string;
  playSourceLabel?: string;
  roomSeq?: number;
  roomStartedAt?: number;
}

export type RoomMode = 'collaborative' | 'host-only';
export type RoomPlaybackStatus = 'playing' | 'paused';

export interface QueuedSongInfo extends SongInfo {
  id?: string;
  queueId: string;
  addedByClientId: string;
  addedAt: number;
}

export interface RoomStateInfo {
  roomId: string;
  hostClientId: string;
  isHost: boolean;
  canTakeover?: boolean;
  mode: RoomMode;
  status: RoomPlaybackStatus;
  anchorPositionSec: number;
  anchorServerTimeMs: number;
  playbackRate: number;
  seq: number;
  queue: QueuedSongInfo[];
}

interface PendingPlay {
  song: SongInfo;
  /** Monotonic counter so Player can detect new requests (even for the same song) */
  seq: number;
  /** True when user clicked from search/playlist/library to add (play or enqueue if in room) */
  preferQueue?: boolean;
}

interface AppState {
  toast: ToastMessage | null;

  /** Stable browser-local playback session id */
  clientId: string;

  /** Optional Listen-Together room id (empty = standalone local playback) */
  roomId: string;

  /** QQ Music VIP Cookie (stored in localStorage) */
  cookie: string;

  /** Song waiting to be picked up by Player */
  pendingPlaySong: PendingPlay | null;

  /** Active cookie expiry / auth alerts per platform */
  authAlerts: Partial<Record<AuthPlatform, AuthExpiryAlert>>;

  showToast: (message: string, type?: 'info' | 'success' | 'error') => void;
  clearToast: () => void;
  setCookie: (cookie: string) => void;
  reportAuthExpired: (platform: AuthPlatform, message: string) => void;
  clearAuthExpired: (platform: AuthPlatform) => void;
  dismissAuthAlert: (platform: AuthPlatform) => void;
  joinRoom: (roomId: string) => boolean;
  leaveRoom: () => void;

  /** Request Player to play or enqueue a song (called from MusicPanel, OfflineLibrary, etc.) */
  requestPlay: (song: SongInfo, options?: { preferQueue?: boolean }) => void;
  /** Player calls this after picking up the pending song */
  consumePlayRequest: () => void;
}

const COOKIE_KEY = 'echo_music_cookie';
const CLIENT_ID_KEY = 'echo_music_client_id';
const SAFE_ROOM_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
let playSeq = 0;

export function normalizeRoomId(raw: string): string {
  const trimmed = raw.trim();
  return SAFE_ROOM_ID_RE.test(trimmed) ? trimmed : '';
}

export function createRandomRoomId(): string {
  return Math.random().toString(36).slice(2, 8);
}

function loadInitialRoomId(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    return normalizeRoomId(params.get('room') || params.get('roomId') || '');
  } catch {
    return '';
  }
}

function syncRoomUrl(roomId: string): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('roomId');
    if (roomId) {
      url.searchParams.set('room', roomId);
    } else {
      url.searchParams.delete('room');
    }
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {}
}

function loadCookie(): string {
  try {
    return localStorage.getItem(COOKIE_KEY) || '';
  } catch {
    return '';
  }
}

function createClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function loadClientId(): string {
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const next = createClientId();
    localStorage.setItem(CLIENT_ID_KEY, next);
    return next;
  } catch {
    return createClientId();
  }
}

export const useStore = create<AppState>((set, get) => ({
  toast: null,
  clientId: loadClientId(),
  roomId: loadInitialRoomId(),
  cookie: loadCookie(),
  pendingPlaySong: null,
  authAlerts: {},

  showToast: (message, type = 'info') => {
    const id = Date.now();
    set({ toast: { message, type, id } });
    setTimeout(() => {
      if (get().toast?.id === id) set({ toast: null });
    }, 3000);
  },

  clearToast: () => set({ toast: null }),

  setCookie: (cookie) => {
    try {
      if (cookie) {
        localStorage.setItem(COOKIE_KEY, cookie);
      } else {
        localStorage.removeItem(COOKIE_KEY);
      }
    } catch {}
    set((state) => {
      const nextAlerts = { ...state.authAlerts };
      delete nextAlerts.qqmusic;
      return { cookie, authAlerts: nextAlerts };
    });
  },

  reportAuthExpired: (platform, message) => {
    const cleanMessage = message.trim() || (platform === 'qqmusic' ? 'QQ 音乐登录已过期，请重新扫码授权' : 'YouTube Music Cookie 已失效，请重新导入');
    set((state) => {
      const prev = state.authAlerts[platform];
      if (prev && !prev.dismissed && prev.message === cleanMessage) {
        return state;
      }
      return {
        authAlerts: {
          ...state.authAlerts,
          [platform]: {
            platform,
            message: cleanMessage,
            detectedAt: Date.now(),
            dismissed: false,
          },
        },
      };
    });
  },

  clearAuthExpired: (platform) => {
    set((state) => {
      if (!state.authAlerts[platform]) return state;
      const nextAlerts = { ...state.authAlerts };
      delete nextAlerts[platform];
      return { authAlerts: nextAlerts };
    });
  },

  dismissAuthAlert: (platform) => {
    set((state) => {
      const prev = state.authAlerts[platform];
      if (!prev || prev.dismissed) return state;
      return {
        authAlerts: {
          ...state.authAlerts,
          [platform]: { ...prev, dismissed: true },
        },
      };
    });
  },

  joinRoom: (rawRoomId) => {
    const next = normalizeRoomId(rawRoomId);
    if (!next) return false;
    syncRoomUrl(next);
    set({ roomId: next });
    return true;
  },

  leaveRoom: () => {
    syncRoomUrl('');
    set({ roomId: '' });
  },

  requestPlay: (song, options) => {
    playSeq += 1;
    set({ pendingPlaySong: { song, seq: playSeq, preferQueue: options?.preferQueue ?? true } });
  },

  consumePlayRequest: () => {
    set({ pendingPlaySong: null });
  },

}));
