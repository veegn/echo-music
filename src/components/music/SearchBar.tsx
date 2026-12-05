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
    <div className="shrink-0 pb-2">
      <form onSubmit={onSearch} className="relative">
        <Search className="w-4 h-4 absolute left-4 top-1/2 -translate-y-1/2 text-md-on-surface-variant/70" />
        <input
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="搜索歌曲或专辑..."
          className="w-full bg-white/[0.03] border border-white/[0.08] rounded-xl py-2.5 pl-10 pr-10 text-sm text-md-on-surface outline-none focus:border-white/25 focus:bg-white/[0.05] transition-colors"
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
