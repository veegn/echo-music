import { useRef, useState, useCallback, useEffect, type RefObject, type MutableRefObject } from 'react';
import Hls from 'hls.js';

export interface HlsPlayerControls {
  audioRef: RefObject<HTMLAudioElement | null>;
  hlsRef: MutableRefObject<Hls | null>;
  loadSource: (url: string) => void;
  destroy: () => void;
  isSupported: boolean;
  isLoading: boolean;
  error: string | null;
  detach: () => void;
}

/**
 * Manages a single hls.js instance attached to an <audio> element.
 */
export function useHlsPlayer(): HlsPlayerControls {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const [isSupported] = useState(() => Hls.isSupported());
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retryCountRef = useRef(0);
  const maxRetries = 3;

  const destroy = useCallback(() => {
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    setIsLoading(false);
    setError(null);
    retryCountRef.current = 0;
  }, []);

  const detach = useCallback(() => {
    if (hlsRef.current) {
      hlsRef.current.detachMedia();
    }
  }, []);

  const loadSource = useCallback((url: string) => {
    if (!isSupported) {
      setIsLoading(false);
      return;
    }

    // Destroy previous instance
    destroy();

    if (!audioRef.current) {
      setError('Audio element not ready');
      return;
    }

    const hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: 90,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      manifestLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 10000,
          maxLoadTimeMs: 20000,
          timeoutRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 5000 },
          errorRetry: { maxNumRetry: 3, retryDelayMs: 2000, maxRetryDelayMs: 10000 },
        },
      },
    });

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      setIsLoading(false);
      retryCountRef.current = 0;
      if (audioRef.current && audioRef.current.paused) {
        audioRef.current.play().catch(() => {});
      }
    });

    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) {
        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            if (retryCountRef.current < maxRetries) {
              retryCountRef.current++;
              setIsLoading(true);
              setError(`Network error, retrying (${retryCountRef.current}/${maxRetries})...`);
              setTimeout(() => {
                hls.startLoad();
              }, Math.pow(2, retryCountRef.current) * 1000);
            } else {
              setError('Network error, max retries reached');
              hls.destroy();
              hlsRef.current = null;
              setIsLoading(false);
            }
            break;
          case Hls.ErrorTypes.MEDIA_ERROR:
            if (retryCountRef.current < maxRetries) {
              retryCountRef.current++;
              setIsLoading(true);
              hls.recoverMediaError();
            } else {
              setError('Media error, cannot recover');
              hls.destroy();
              hlsRef.current = null;
              setIsLoading(false);
            }
            break;
          default:
            setError('Fatal error');
            hls.destroy();
            hlsRef.current = null;
            setIsLoading(false);
            break;
        }
      }
    });

    hls.attachMedia(audioRef.current);
    hls.loadSource(url);
    hlsRef.current = hls;
    setIsLoading(true);
    setError(null);
  }, [isSupported, destroy]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, []);

  return {
    audioRef,
    hlsRef,
    loadSource,
    destroy,
    isSupported,
    isLoading,
    error,
    detach,
  };
}
