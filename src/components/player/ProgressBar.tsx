import React from 'react';
import { motion } from 'framer-motion';

interface ProgressBarProps {
  currentTime: number;
  duration: number;
}

const ProgressBar: React.FC<ProgressBarProps> = ({ currentTime, duration }) => {
  return (
    <div className="flex items-center gap-3 mb-6">
      <span className="text-xs text-zinc-500 font-mono w-10 text-right shrink-0">
        {Math.floor(currentTime / 60)}:{(Math.floor(currentTime) % 60).toString().padStart(2, '0')}
      </span>
      <div
        className="flex-1 h-3 bg-zinc-800 rounded-full overflow-hidden relative my-4"
      >
        <motion.div
          className="absolute top-0 left-0 h-full bg-emerald-500 rounded-full"
          style={{ width: duration ? `${(currentTime / duration) * 100}%` : '0%' }}
          layout
        />
      </div>
      <span className="text-xs text-zinc-500 font-mono w-10 text-left shrink-0">
        {Math.floor(duration / 60)}:{(Math.floor(duration) % 60).toString().padStart(2, '0')}
      </span>
    </div>
  );
};

export default ProgressBar;
