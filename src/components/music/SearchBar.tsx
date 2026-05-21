import React from 'react';
import { Search, X } from 'lucide-react';

interface SearchBarProps {
  query: string;
  onQueryChange: (query: string) => void;
  onSearch: (e?: React.FormEvent) => void;
  onClear: () => void;
}

export default function SearchBar({ query, onQueryChange, onSearch, onClear }: SearchBarProps) {
  return (
    <div className="shrink-0 p-4 border-b border-md-surface-container bg-md-surface/50">
      <form onSubmit={onSearch} className="relative">
        <Search className="w-[18px] h-[18px] absolute left-4 top-1/2 -translate-y-1/2 text-md-on-surface-variant" />
        <input
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="搜索歌曲或专辑..."
          className="w-full bg-md-surface-container-highest border border-md-outline-variant/30 rounded-full py-3.5 pl-[44px] pr-[44px] text-[15px] text-md-on-surface outline-none focus:border-md-primary/60 transition-colors shadow-sm"
        />
        {query.trim() && (
          <button
            type="button"
            onClick={onClear}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-md-on-surface-variant hover:text-md-on-surface p-1.5 rounded-full hover:bg-md-on-surface/5 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </form>
    </div>
  );
}
