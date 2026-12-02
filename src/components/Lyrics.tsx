import React, { memo, useEffect, useRef, useState } from 'react';
import { LyricLine } from '../types';

function parseLyrics(lrc: string): LyricLine[] {
  if (!lrc) return [];
  const lines = lrc.split('\n');
  const result: LyricLine[] = [];
  const timeReg = /\[(\d{2}):(\d{2})(?:\.(\d{2,3}))?\]/;

  for (const line of lines) {
    const match = timeReg.exec(line);
    if (match) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseInt(match[2], 10);
      const milliseconds = match[3] ? parseInt(match[3].padEnd(3, '0'), 10) : 0;
      const time = minutes * 60 + seconds + milliseconds / 1000;
      const text = line.replace(timeReg, '').trim();
      if (text) {
        result.push({ time, text });
      }
    }
  }
  return result;
}

function findActiveLyricIndex(lyrics: LyricLine[], time: number): number {
  if (lyrics.length === 0 || time < lyrics[0].time) return -1;
  let low = 0;
  let high = lyrics.length - 1;
  let ans = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lyrics[mid].time <= time) {
      ans = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return ans;
}

interface LyricsProps {
  songmid: string;
  subscribeTime: (listener: (time: number) => void) => () => void;
  active?: boolean;
}

const Lyrics = memo(function Lyrics({ songmid, subscribeTime, active = true }: LyricsProps) {
  const [lyrics, setLyrics] = useState<LyricLine[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const lyricsRef = useRef<LyricLine[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    lyricsRef.current = lyrics;
    setActiveIndex(-1);
  }, [lyrics]);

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
          return { lyric: '' };
        }
        return res.json();
      })
      .then((data) => {
        if (cancelled) return;
        setLyrics(data.lyric ? parseLyrics(data.lyric) : []);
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
      <div className="text-md-on-surface-variant text-[15px] h-full min-h-[120px] flex items-center justify-center font-medium">
        加载歌词...
      </div>
    );
  }
  if (lyrics.length === 0) {
    return (
      <div className="text-md-on-surface-variant text-[15px] h-full min-h-[120px] flex items-center justify-center font-medium">
        暂无歌词
      </div>
    );
  }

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
          {lyrics.map((line, i) => (
            <div
              key={i}
              className={`transition-colors transition-transform duration-300 ease-out select-none leading-relaxed break-words ${
                i === activeIndex
                  ? 'text-md-primary font-bold text-[19px] sm:text-[22px] lg:text-[24px] scale-[1.04] opacity-100'
                  : 'text-md-on-surface-variant text-[14px] sm:text-[15px] lg:text-[16px] opacity-40'
              }`}
            >
              {line.text}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});

export default Lyrics;
