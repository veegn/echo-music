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

  /** QQ Music VIP Cookie (stored in localStorage) */
  cookie: string;

  /** Song waiting to be picked up by Player */
  pendingPlaySong: PendingPlay | null;

  showToast: (message: string, type?: 'info' | 'success' | 'error') => void;
  clearToast: () => void;
  setCookie: (cookie: string) => void;

  /** Request Player to play a song (called from MusicPanel, OfflineLibrary, etc.) */
  requestPlay: (song: SongInfo) => void;
  /** Player calls this after picking up the pending song */
  consumePlayRequest: () => void;
}

const COOKIE_KEY = 'echo_music_cookie';
const CLIENT_ID_KEY = 'echo_music_client_id';
let playSeq = 0;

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

  requestPlay: (song) => {
    playSeq += 1;
    set({ pendingPlaySong: { song, seq: playSeq } });
  },

  consumePlayRequest: () => {
    set({ pendingPlaySong: null });
  },

}));
