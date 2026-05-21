import React from 'react';
import { Radio } from 'lucide-react';
import TrackItem from './TrackItem';
import type { Track } from '../../types';
import type { SongInfo } from '../../store';

interface TrackListProps {
  tracks: Track[];
  showPlayAll?: boolean;
  isHost?: boolean;
  onAddSong: (song: SongInfo) => void;
  onPlayAll?: (songs: Track[]) => void;
}

const TrackList: React.FC<TrackListProps> = ({ 
  tracks, 
  showPlayAll = false, 
  isHost = false, 
  onAddSong, 
  onPlayAll 
}) => {
  return (
    <div className="space-y-1">
      {showPlayAll && tracks.length > 0 && isHost && onPlayAll && (
        <button
          onClick={() => onPlayAll(tracks)}
          className="w-full py-3 mb-2 rounded-[16px] bg-md-primary-container text-md-on-primary-container hover:bg-md-primary-container/80 transition-colors font-medium text-[13px] flex items-center justify-center gap-2"
        >
          <Radio className="w-4 h-4" />
          一键播放全部
        </button>
      )}
      {tracks.map((song, idx) => (
        <TrackItem 
          key={song.songmid || song.id || `track-${idx}`}
          song={song} 
          onAdd={onAddSong} 
        />
      ))}
    </div>
  );
};

export default TrackList;
