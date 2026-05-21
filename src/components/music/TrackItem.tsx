import React from 'react';
import { Plus } from 'lucide-react';
import { formatSinger } from '../../utils/music';
import type { Track } from '../../types';
import type { SongInfo } from '../../store';

interface TrackItemProps {
  song: Track;
  onAdd: (song: SongInfo) => void;
}

const TrackItem: React.FC<TrackItemProps> = ({ song, onAdd }) => {
  return (
    <div className="group flex items-center justify-between p-3 sm:p-4 rounded-[16px] hover:bg-md-surface-container-highest transition-colors cursor-pointer border border-transparent hover:border-md-outline-variant/20">
      <div className="flex flex-col min-w-0 flex-1 pr-3">
        <span className="text-[14px] font-medium text-md-on-surface truncate">{song.songname}</span>
        <span className="text-[12px] text-md-on-surface-variant mt-0.5 truncate">{formatSinger(song.singer)}</span>
      </div>
      <button
        onClick={() => onAdd({ ...song, singer: formatSinger(song.singer) })}
        className="w-8 h-8 rounded-full bg-md-surface-container flex items-center justify-center text-md-on-surface-variant hover:text-md-on-primary-container hover:bg-md-primary-container transition-all shrink-0 md:opacity-0 md:group-hover:opacity-100"
        title="点歌"
      >
        <Plus className="w-4 h-4" />
      </button>
    </div>
  );
};

export default TrackItem;
