import { create } from 'zustand';

export interface ToastMessage {
  message: string;
  type: 'info' | 'success' | 'error';
  id: number;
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
  roomSeq?: number;
  roomStartedAt?: number;
}

interface PendingPlay {
  song: SongInfo;
  /** Monotonic counter so Player can detect new requests (even for the same song) */
  seq: number;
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

  showToast: (message: string, type?: 'info' | 'success' | 'error') => void;
  clearToast: () => void;
  setCookie: (cookie: string) => void;
  joinRoom: (roomId: string) => boolean;
  leaveRoom: () => void;

  /** Request Player to play a song (called from MusicPanel, OfflineLibrary, etc.) */
  requestPlay: (song: SongInfo) => void;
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
    set({ cookie });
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

  requestPlay: (song) => {
    playSeq += 1;
    set({ pendingPlaySong: { song, seq: playSeq } });
  },

  consumePlayRequest: () => {
    set({ pendingPlaySong: null });
  },

}));
