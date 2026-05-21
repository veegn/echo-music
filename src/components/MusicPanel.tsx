import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, ListMusic, Loader2, Radio } from 'lucide-react';
import { useStore } from '../store';
import type { Track, PlaylistEntry, RadioStation } from '../types';
import { extractPlaylistEntries, normalizePlaylistEntry, extractRadioStations, extractRadioTracks, extractPlaylistSongs, normalizeTrack } from '../utils/music';
import SearchBar from './music/SearchBar';
import TrackList from './music/TrackList';

type TabType = 'discovery' | 'radio';

export default function MusicPanel({ isHost }: { isHost: boolean }) {
  const { cookie, showToast, requestPlay } = useStore();
  const fetchHostPlaylistsInFlight = useRef(false);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [activeTab, setActiveTab] = useState<TabType>('discovery');

  const [searchLoading, setSearchLoading] = useState(false);
  const [discoveryLoading, setDiscoveryLoading] = useState(false);
  const [radioLoading, setRadioLoading] = useState(false);

  const [playlists, setPlaylists] = useState<PlaylistEntry[]>([]);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [playlistSongs, setPlaylistSongs] = useState<Track[]>([]);
  const [localTracks, setLocalTracks] = useState<Track[]>([]);

  const [radioSongs, setRadioSongs] = useState<Track[]>([]);
  const [radioStations, setRadioStations] = useState<RadioStation[]>([]);
  const [selectedRadioId, setSelectedRadioId] = useState<string>('99');

  useEffect(() => {
    setPlaylists([]);
    setPlaylistSongs([]);
    setLocalTracks([]);
    setRadioSongs([]);
    setRadioStations([]);
    setSelectedRadioId('99');
  }, [cookie]);

  useEffect(() => {
    if (activeTab !== 'discovery') return;
    void fetchHostPlaylists();
  }, [activeTab, cookie]);

  useEffect(() => {
    if (activeTab !== 'radio') return;
    void loadRadioSongs();
  }, [activeTab, cookie]);

  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!query.trim()) return;
    setSearchLoading(true);
    try {
      const res = await fetch(`/api/qqmusic/search?key=${encodeURIComponent(query)}&pageNo=1&pageSize=30`);
      const data = await res.json();
      const list: Record<string, unknown>[] = data.list || data.data?.list || [];
      setSearchResults(list.map(normalizeTrack));
    } catch {
      showToast('搜索失败', 'error');
    } finally {
      setSearchLoading(false);
    }
  };

  const fetchHostPlaylists = async () => {
    if (fetchHostPlaylistsInFlight.current) return;
    fetchHostPlaylistsInFlight.current = true;
    setDiscoveryLoading(true);
    try {
      if (cookie) {
        const res = await fetch('/api/qqmusic/user/songlist', {
          headers: { 'X-QQMusic-Cookie': cookie },
        });
        const data = await res.json();
        const entries = extractPlaylistEntries(data).map(normalizePlaylistEntry);
        setPlaylists(entries);
      }
      await loadLocalTracks();
    } catch { /* silent */ }
    fetchHostPlaylistsInFlight.current = false;
    setDiscoveryLoading(false);
  };

  const loadLocalTracks = async () => {
    try {
      const res = await fetch('/api/offline-library/tracks?page=1&pageSize=50');
      const data = await res.json();
      const tracks: Track[] = (data.list || []).map((track: Record<string, unknown>) => ({
        ...normalizeTrack(track),
        playUrl: track.audioUrl as string,
        playQuality: 'local-cache',
      }));
      setLocalTracks(tracks);
    } catch { /* silent */ }
  };

  const fetchPlaylistSongs = async (playlistId: string) => {
    setDiscoveryLoading(true);
    setSelectedPlaylistId(playlistId);
    try {
      const res = await fetch(`/api/qqmusic/songlist?id=${playlistId}`, {
        headers: cookie ? { 'X-QQMusic-Cookie': cookie } : {},
      });
      const data = await res.json();
      setPlaylistSongs(extractPlaylistSongs(data).map(normalizeTrack));
    } catch {
      showToast('加载歌单失败', 'error');
    } finally {
      setDiscoveryLoading(false);
    }
  };

  const loadRadioSongs = async (radioId = selectedRadioId) => {
    if (!cookie) { showToast('请先绑定 Cookie', 'info'); return; }
    setRadioLoading(true);
    try {
      const res = await fetch(`/api/qqmusic/radio/songs?id=${radioId}`, {
        headers: cookie ? { 'X-QQMusic-Cookie': cookie } : {},
      });
      const data = await res.json();
      const raw = data.data || data;
      setRadioSongs(extractRadioTracks(raw).map(normalizeTrack));
      setRadioStations(
        extractRadioStations(raw)
          .filter((s) => s.id)
          .map((s) => ({ ...s, id: String(s.id), title: String(s.title || '') }) as RadioStation)
      );
    } catch {
      showToast('加载电台失败', 'error');
    } finally {
      setRadioLoading(false);
    }
  };

  return (
    <div className="h-full flex flex-col overflow-hidden bg-md-surface text-md-on-surface">
      {/* MD3 Tabs */}
      <div className="flex bg-md-surface-container-high p-1 m-4 rounded-[20px] shadow-sm">
        <button onClick={() => setActiveTab('discovery')} className={`flex-1 py-2 text-[13px] font-medium rounded-[16px] transition-colors ${activeTab === 'discovery' ? 'bg-md-primary-container text-md-on-primary-container' : 'text-md-on-surface-variant hover:bg-md-on-surface/5'}`}>发现</button>
        <button onClick={() => setActiveTab('radio')} className={`flex-1 py-2 text-[13px] font-medium rounded-[16px] transition-colors ${activeTab === 'radio' ? 'bg-md-primary-container text-md-on-primary-container' : 'text-md-on-surface-variant hover:bg-md-on-surface/5'}`}>电台</button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 pb-6 space-y-6">
        {/* Search */}
        <SearchBar query={query} onQueryChange={setQuery} onSearch={handleSearch} onClear={() => { setQuery(''); setSearchResults([]); }} />

        {/* Search Results */}
        {searchResults.length > 0 && (
          <div className="bg-md-surface-container-low p-4 rounded-[24px]">
            <div className="text-[11px] font-bold text-md-primary uppercase tracking-widest mb-3 ml-2">搜索结果</div>
            <TrackList tracks={searchResults} onAddSong={requestPlay} />
          </div>
        )}

        {/* Discovery Tab */}
        {activeTab === 'discovery' && (
          <>
            {/* Local tracks */}
            {localTracks.length > 0 && (
              <div className="bg-md-surface-container-low p-4 rounded-[24px]">
                <div className="text-[11px] font-bold text-md-primary uppercase tracking-widest mb-3 ml-2">离线曲库</div>
                <TrackList tracks={localTracks} onAddSong={requestPlay} />
              </div>
            )}

            {/* Playlists */}
            {selectedPlaylistId && playlistSongs.length > 0 ? (
              <div className="bg-md-surface-container-low p-4 rounded-[24px]">
                <button onClick={() => setSelectedPlaylistId(null)} className="flex items-center gap-1.5 text-sm font-medium text-md-primary mb-4 ml-1 hover:bg-md-primary/10 px-3 py-1.5 rounded-full transition-colors w-fit">
                  <ChevronRight className="w-4 h-4 rotate-180" /> 返回歌单
                </button>
                <TrackList tracks={playlistSongs} onAddSong={requestPlay} />
              </div>
            ) : (
              <div className="bg-md-surface-container-low p-4 rounded-[24px] space-y-1">
                <div className="text-[11px] font-bold text-md-primary uppercase tracking-widest mb-3 ml-2 flex items-center">
                  <ListMusic className="w-3.5 h-3.5 mr-1.5" />歌单
                </div>
                {discoveryLoading ? (
                  <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin text-md-primary" /></div>
                ) : (
                  playlists.map((pl) => (
                    <button key={pl.id} onClick={() => fetchPlaylistSongs(pl.id)} className="w-full flex items-center gap-4 p-3 rounded-[16px] hover:bg-md-surface-container-highest text-left transition-colors group">
                      <img src={pl.coverUrl || pl.playlistCover} className="w-12 h-12 rounded-[12px] object-cover shadow-sm" alt="" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                      <div className="flex-1 min-w-0">
                        <div className="text-[15px] font-medium text-md-on-surface truncate">{pl.name || pl.playlistName}</div>
                        <div className="text-[13px] text-md-on-surface-variant mt-0.5">{pl.trackCount || pl.playlistSongCount || ''}</div>
                      </div>
                      <ChevronRight className="w-5 h-5 text-md-on-surface-variant opacity-50 group-hover:opacity-100 transition-opacity" />
                    </button>
                  ))
                )}
                {!discoveryLoading && playlists.length === 0 && (
                  <p className="text-[13px] text-md-on-surface-variant text-center py-6">{cookie ? '加载中...' : '绑定 Cookie 后显示歌单'}</p>
                )}
              </div>
            )}
          </>
        )}

        {/* Radio Tab */}
        {activeTab === 'radio' && (
          <div className="space-y-4">
            {radioStations.length > 0 && (
              <div className="flex gap-2 overflow-x-auto pb-2 px-1 -mx-1">
                {radioStations.map((s) => (
                  <button key={s.id} onClick={() => { const id = String(s.id); setSelectedRadioId(id); loadRadioSongs(id); }} className={`shrink-0 px-4 py-2 rounded-full text-[13px] font-medium transition-colors border ${String(s.id) === selectedRadioId ? 'bg-md-primary-container text-md-on-primary-container border-transparent shadow-sm' : 'bg-md-surface-container hover:bg-md-surface-container-highest text-md-on-surface border-md-outline-variant/30'}`}>
                    <Radio className="w-3.5 h-3.5 inline mr-1.5" />{s.title}
                  </button>
                ))}
              </div>
            )}
            
            <div className="bg-md-surface-container-low p-4 rounded-[24px]">
              {radioLoading ? (
                <div className="flex justify-center py-8"><Loader2 className="w-6 h-6 animate-spin text-md-primary" /></div>
              ) : (
                <TrackList tracks={radioSongs} onAddSong={requestPlay} />
              )}
              {!radioLoading && !cookie && (
                <p className="text-[13px] text-md-on-surface-variant text-center py-6">绑定 VIP Cookie 后使用电台</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
