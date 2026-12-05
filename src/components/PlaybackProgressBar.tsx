import React, { memo, useEffect, useRef, useState } from 'react';

interface PlaybackProgressBarProps {
  duration: number;
  disabled: boolean;
  active: boolean;
  subscribeTime: (listener: (time: number) => void) => () => void;
  onSeekDrag: (time: number) => void;
  onSeekCommit: (time: number) => void;
}

function formatProgressTime(time: number): string {
  if (isNaN(time) || !isFinite(time)) return '0:00';
  const mins = Math.floor(time / 60);
  const secs = Math.floor(time % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

const PlaybackProgressBar = memo(function PlaybackProgressBar({
  duration,
  disabled,
  active,
  subscribeTime,
  onSeekDrag,
  onSeekCommit,
}: PlaybackProgressBarProps) {
  const [displayTime, setDisplayTime] = useState(0);
  const draggingRef = useRef(false);
  const dragTimeRef = useRef(0);
  const lastRenderedRef = useRef(-1);

  useEffect(() => {
    if (!active) return;
    return subscribeTime((time) => {
      if (draggingRef.current) return;
      const last = lastRenderedRef.current;
      if (Math.floor(time) !== Math.floor(last) || Math.abs(time - last) >= 0.25 || time === 0) {
        lastRenderedRef.current = time;
        setDisplayTime(time);
      }
    });
  }, [active, subscribeTime]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (disabled) return;
    const time = parseFloat(e.target.value);
    draggingRef.current = true;
    dragTimeRef.current = time;
    lastRenderedRef.current = time;
    setDisplayTime(time);
    onSeekDrag(time);
  };

  const handleCommit = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    onSeekCommit(dragTimeRef.current);
  };

  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (displayTime / duration) * 100)) : 0;

  return (
    <div className="w-full mt-3 lg:mt-4 space-y-1.5">
      <div className="relative group/slider w-full flex items-center">
        <input
          type="range"
          min={0}
          max={duration || 100}
          value={displayTime}
          onChange={handleChange}
          onPointerUp={handleCommit}
          onMouseUp={handleCommit}
          onTouchEnd={handleCommit}
          onKeyUp={handleCommit}
          disabled={disabled}
          className="w-full h-[3px] bg-white/10 rounded-full appearance-none cursor-pointer accent-md-primary focus:outline-none transition-all group-hover/slider:h-1 disabled:cursor-wait disabled:opacity-60"
          style={{
            background: `linear-gradient(to right, var(--color-md-primary) 0%, var(--color-md-primary) ${progressPct}%, rgba(255,255,255,0.1) ${progressPct}%, rgba(255,255,255,0.1) 100%)`,
          }}
        />
      </div>
      <div className="flex justify-between text-[11px] text-md-on-surface-variant font-mono tracking-wide">
        <span>{formatProgressTime(displayTime)}</span>
        <span>{formatProgressTime(duration)}</span>
      </div>
    </div>
  );
});

export default PlaybackProgressBar;
