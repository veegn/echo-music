import React, { memo, useEffect, useRef, useState } from 'react';
import { LyricLine } from '../types';
import { findActiveLyricIndex, mergeBilingualLyrics, parseLyrics } from '../utils/lyrics';
import MusicLightParticles from './MusicLightParticles';

export { mergeBilingualLyrics, parseLyrics };

interface LyricsProps {
  songmid: string;
  subscribeTime: (listener: (time: number) => void) => () => void;
  active?: boolean;
  isPlaying?: boolean;
  audioRef?: React.RefObject<HTMLAudioElement | null>;
  audioSrc?: string;
  canSeek?: boolean;
  onSeek?: (time: number) => void;
  onLyricsPresenceChange?: (hasLyrics: boolean) => void;
}

const Lyrics = memo(function Lyrics({
  songmid,
  subscribeTime,
  active = true,
  isPlaying = false,
  audioRef,
  audioSrc,
  canSeek = false,
  onSeek,
  onLyricsPresenceChange,
}: LyricsProps) {
  const [lyrics, setLyrics] = useState<LyricLine[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const lyricsRef = useRef<LyricLine[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const presenceCallbackRef = useRef(onLyricsPresenceChange);
  presenceCallbackRef.current = onLyricsPresenceChange;

  useEffect(() => {
    lyricsRef.current = lyrics;
    setActiveIndex(-1);
    presenceCallbackRef.current?.(!loading && lyrics.length > 0);
  }, [loading, lyrics]);

  useEffect(() => {
    if (!songmid) {
      setLyrics([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetch(`/api/offline-library/lyrics/${encodeURIComponent(songmid)}`)
      .then((res) => {
        if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) {
          return { lyric: '', trans: '' };
        }
        return res.json();
      })
      .then((data) => {
        if (cancelled) return;
        setLyrics(data?.lyric ? mergeBilingualLyrics(String(data.lyric), data?.trans ? String(data.trans) : '') : []);
      })
      .catch((err) => {
        if (!cancelled) console.error('[Lyrics] 歌词加载失败:', err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [songmid]);

  useEffect(() => {
    if (!active) return;
    return subscribeTime((time) => {
      const nextIdx = findActiveLyricIndex(lyricsRef.current, time);
      setActiveIndex((prev) => (prev === nextIdx ? prev : nextIdx));
    });
  }, [active, subscribeTime]);

  useEffect(() => {
    if (active && activeIndex !== -1 && scrollRef.current && containerRef.current) {
      const activeEl = scrollRef.current.children[activeIndex] as HTMLElement;
      if (activeEl) {
        const containerHeight = containerRef.current.clientHeight;
        const activeTop = activeEl.offsetTop;
        const activeHeight = activeEl.clientHeight;
        containerRef.current.scrollTo({
          top: activeTop - containerHeight / 2 + activeHeight / 2,
          behavior: 'smooth',
        });
      }
    }
  }, [active, activeIndex]);

  if (loading) {
    return (
      <div className="relative h-full w-full min-h-[120px] flex items-center justify-center overflow-hidden">
        <MusicLightParticles
          variant="stage"
          active={active}
          isPlaying={isPlaying}
          seedKey={songmid || 'loading'}
          audioRef={audioRef}
          audioSrc={audioSrc}
          subscribeTime={subscribeTime}
          className="absolute inset-0"
        />
        <span className="relative z-10 text-md-on-surface-variant text-[15px] font-medium px-4 py-1.5 rounded-full bg-md-surface/40 border border-white/5 backdrop-blur-sm">
          加载歌词...
        </span>
      </div>
    );
  }
  if (lyrics.length === 0) {
    return (
      <div
        data-testid="lyrics-empty-particles"
        className="relative h-full w-full min-h-[120px] flex flex-col items-center justify-center overflow-hidden"
      >
        <MusicLightParticles
          variant="stage"
          active={active}
          isPlaying={isPlaying}
          seedKey={songmid || 'empty'}
          audioRef={audioRef}
          audioSrc={audioSrc}
          subscribeTime={subscribeTime}
          className="absolute inset-0"
        />
        <div className="relative z-10 flex flex-col items-center gap-1.5 px-5 py-2.5 rounded-full bg-md-surface/35 border border-white/5 backdrop-blur-sm">
          <span className="text-md-on-surface-variant text-[14px] sm:text-[15px] font-medium tracking-wide">
            暂无歌词
          </span>
          {isPlaying && (
            <span className="text-[11px] text-md-primary/80 tracking-wider">
              纯享律动光影
            </span>
          )}
        </div>
      </div>
    );
  }

  const interactiveSeek = Boolean(canSeek && onSeek);

  return (
    <div
      className="h-full w-full px-3 sm:px-6 relative group overflow-hidden"
      style={{
        maskImage: 'linear-gradient(to bottom, transparent, black 14%, black 86%, transparent)',
        WebkitMaskImage: 'linear-gradient(to bottom, transparent, black 14%, black 86%, transparent)',
      }}
    >
      <div
        className="overflow-y-auto h-full scroll-smooth"
        ref={containerRef}
        style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
      >
        <style>{`.lyrics-container::-webkit-scrollbar { display: none; }`}</style>
        <div className="py-24 sm:py-28 lg:py-36 space-y-4 sm:space-y-5 text-center lyrics-container px-2" ref={scrollRef}>
          {lyrics.map((line, i) => {
            const isCurrent = i === activeIndex;
            return (
              <div
                key={`${line.time}-${i}`}
                onClick={interactiveSeek ? () => onSeek?.(line.time) : undefined}
                title={interactiveSeek ? '点击跳转至此句播放' : undefined}
                className={`transition-all duration-300 ease-out select-none leading-relaxed break-words rounded-xl px-2 py-0.5 ${
                  interactiveSeek ? 'cursor-pointer hover:bg-white/[0.03]' : ''
                } ${
                  isCurrent
                    ? 'text-md-primary font-bold text-[19px] sm:text-[22px] lg:text-[24px] scale-[1.04] opacity-100'
                    : 'text-md-on-surface-variant text-[14px] sm:text-[15px] lg:text-[16px] opacity-40 hover:opacity-75'
                }`}
              >
                <div>{line.text}</div>
                {line.trans && (
                  <div
                    className={`mt-1 font-normal leading-snug ${
                      isCurrent
                        ? 'text-[13px] sm:text-[14px] lg:text-[15px] text-md-primary/80'
                        : 'text-[12px] sm:text-[13px] text-md-on-surface-variant/75'
                    }`}
                  >
                    {line.trans}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});

export default Lyrics;
