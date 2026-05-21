import { useEffect } from 'react';
import type { SongInfo } from '../store';

/**
 * Registers Media Session API metadata and action handlers
 * so the OS media overlay shows song info and skip/play/pause buttons.
 */
export function useMediaSession(
  currentSong: SongInfo | null,
  togglePlay: () => void,
  skipSong: () => void,
) {
  useEffect(() => {
    if ('mediaSession' in navigator && currentSong) {
      const albummid = currentSong.albummid || '';
      const artwork: MediaImage[] = albummid
        ? [{ src: `https://y.qq.com/music/photo_new/T002R300x300M000${albummid}.jpg`, sizes: '300x300', type: 'image/jpeg' }]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentSong.songname,
        artist: currentSong.singer,
        album: currentSong.albumname || 'Echo Music',
        artwork,
      });
      navigator.mediaSession.setActionHandler('play', togglePlay);
      navigator.mediaSession.setActionHandler('pause', togglePlay);
      navigator.mediaSession.setActionHandler('nexttrack', skipSong);
    }
    return () => {
      if ('mediaSession' in navigator) {
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('nexttrack', null);
      }
    };
  }, [currentSong, togglePlay, skipSong]);
}
