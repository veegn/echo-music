import React from "react";

type OfflineTrack = {
  songmid: string;
  songname: string;
  singer: string;
  albumname: string;
  audioSize: number;
  audioQuality: string;
  coverUrl: string;
};

const formatSize = (size: number) => {
  if (!size) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = size;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
};

interface OfflineTrackItemProps {
  track: OfflineTrack;
  isSelected: boolean;
  onToggleSelection: () => void;
  onSelect: () => void;
}

const OfflineTrackItem: React.FC<OfflineTrackItemProps> = ({
  track,
  isSelected,
  onToggleSelection,
  onSelect,
}) => {
  return (
    <div
      className={`flex items-center gap-3 rounded-[20px] px-4 py-3 transition-colors border ${
        isSelected ? 'bg-md-secondary-container/20 border-md-secondary-container/50' : 'bg-md-surface-container border-md-outline-variant/20 hover:bg-md-surface-container-highest'
      }`}
    >
      <label className="flex shrink-0 items-center cursor-pointer">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={onToggleSelection}
          className="h-[18px] w-[18px] rounded-[4px] border-md-outline-variant/50 bg-md-surface-container text-md-primary focus:ring-md-primary/40 focus:ring-offset-0"
        />
      </label>
      <button
        onClick={onSelect}
        className="min-w-0 flex-1 text-left"
      >
        <div className="flex items-center gap-4">
          <img
            src={track.coverUrl}
            alt={track.songname}
            className="h-[56px] w-[56px] rounded-[12px] bg-md-surface-container-highest object-cover shadow-sm"
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-medium tracking-tight text-md-on-surface">{track.songname}</div>
            <div className="mt-0.5 truncate text-[13px] text-md-on-surface-variant">{track.singer}</div>
            <div className="mt-0.5 truncate text-[12px] text-md-on-surface-variant opacity-80">{track.albumname}</div>
          </div>
          <div className="shrink-0 text-right pr-2">
            <div className="mb-1 inline-flex rounded-full bg-md-primary/10 px-2.5 py-1 text-[11px] font-semibold text-md-primary">
              {track.audioQuality || "未知音质"}
            </div>
            <div className="text-[13px] font-medium text-md-on-surface-variant">{formatSize(track.audioSize)}</div>
          </div>
        </div>
      </button>
    </div>
  );
};

export default OfflineTrackItem;
