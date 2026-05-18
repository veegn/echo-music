import React from 'react';
import { Users, ListMusic } from 'lucide-react';

interface MobileNavProps {
  activeTab: 'none' | 'users' | 'music';
  onTabChange: (tab: 'none' | 'users' | 'music') => void;
  memberCount: number;
}

export default function MobileNav({ activeTab, onTabChange, memberCount }: MobileNavProps) {
  return (
    <nav className="lg:hidden shrink-0 min-h-[calc(4rem_+_env(safe-area-inset-bottom))] bg-zinc-900/90 backdrop-blur-2xl border-t border-zinc-800 flex items-center justify-around px-4 pt-2 pb-[calc(0.5rem_+_env(safe-area-inset-bottom))] z-50 shadow-[0_-10px_25px_rgba(0,0,0,0.5)]">
      <button
        onClick={() => onTabChange(activeTab === 'users' ? 'none' : 'users')}
        className={`relative flex flex-col items-center gap-1 transition-all ${activeTab === 'users' ? 'text-emerald-400 scale-110' : 'text-zinc-500'}`}
      >
        <Users className={`w-5 h-5 ${activeTab === 'users' ? 'fill-emerald-400/20' : ''}`} />
        <span className="text-[10px] font-bold">听众</span>
        <span className="absolute -top-1 -right-1.5 px-1 min-w-[14px] h-3.5 bg-zinc-800 text-[8px] flex items-center justify-center rounded-full text-zinc-400 font-bold border border-zinc-700">
          {memberCount}
        </span>
      </button>
      <button
        onClick={() => onTabChange(activeTab === 'music' ? 'none' : 'music')}
        className={`relative flex flex-col items-center gap-1 transition-all ${activeTab === 'music' ? 'text-emerald-400 scale-110' : 'text-zinc-500'}`}
      >
        <ListMusic className={`w-5 h-5 ${activeTab === 'music' ? 'fill-emerald-400/20' : ''}`} />
        <span className="text-[10px] font-bold">曲库</span>
      </button>
    </nav>
  );
}
