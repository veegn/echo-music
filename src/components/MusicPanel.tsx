import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, Cloud, HardDrive, ListMusic, Loader2, Radio, RefreshCw, Shuffle } from 'lucide-react';
import { useStore } from '../store';
import type { Track, PlaylistEntry } from '../types';
import { extractPlaylistEntries, normalizePlaylistEntry, extractRadioTracks, extractPlaylistSongs, normalizeTrack, formatSinger } from '../utils/music';
import SearchBar from './music/SearchBar';
import TrackList from './music/TrackList';

type PanelMode = 'offline-radio' | 'online-radio' | 'online-playlists';

const panelModes = [
  {
    id: 'offline-radio' as PanelMode,
    icon: HardDrive,
    label: '离线电台',
    description: '本地离线曲库随机播放',
  },
  {
    id: 'online-radio' as PanelMode,
    icon: Radio,
    label: '在线电台',
    description: 'QQ 音乐电台歌曲',
  },
  {
    id: 'online-playlists' as PanelMode,
    icon: ListMusic,
    label: '在线歌单',
    description: 'QQ 音乐账号歌单',
  },
];

export default function MusicPanel({ isHost }: { isHost: boolean }) {
  const { cookie, showToast, requestPlay, reportAuthExpired, clearAuthExpired } = useStore();
  const fetchHostPlaylistsInFlight = useRef(false);
  const radioRequestSeqRef = useRef(0);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [activeMode, setActiveMode] = useState<PanelMode>('offline-radio');

  const [searchLoading, setSearchLoading] = useState(false);
  const [playlistsLoading, setPlaylistsLoading] = useState(false);
  const [localLoading, setLocalLoading] = useState(false);
  const [radioLoading, setRadioLoading] = useState(false);

  const [playlists, setPlaylists] = useState<PlaylistEntry[]>([]);
  const [playlistsError, setPlaylistsError] = useState<string | null>(null);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [selectedPlaylistName, setSelectedPlaylistName] = useState<string>('');
  const [playlistSongs, setPlaylistSongs] = useState<Track[]>([]);
  const [localTracks, setLocalTracks] = useState<Track[]>([]);

  const [radioSongs, setRadioSongs] = useState<Track[]>([]);
  const [radioError, setRadioError] = useState<string | null>(null);
  const [radioAuthExpired, setRadioAuthExpired] = useState(false);

  useEffect(() => {
    setPlaylists([]);
    setPlaylistsError(null);
    setPlaylistSongs([]);
    setSelectedPlaylistId(null);
    setSelectedPlaylistName('');
    setRadioSongs([]);
    setRadioError(null);
    setRadioAuthExpired(false);
  }, [cookie]);

  useEffect(() => {
    if (activeMode !== 'offline-radio') return;
    void loadLocalTracks();
  }, [activeMode]);

  useEffect(() => {
    if (activeMode !== 'online-radio') return;
    void loadRadioSongs();
  }, [activeMode, cookie]);

  useEffect(() => {
    if (activeMode !== 'online-playlists') return;
    void fetchHostPlaylists();
  }, [activeMode, cookie]);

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
    if (!cookie || fetchHostPlaylistsInFlight.current) return;
    fetchHostPlaylistsInFlight.current = true;
    setPlaylistsLoading(true);
    setPlaylistsError(null);
    try {
      const res = await fetch('/api/qqmusic/user/songlist', {
        headers: { 'X-QQMusic-Cookie': cookie },
      });
      const data = await res.json();
      if (!res.ok || data?.error) {
        const msg = data?.error || '加载歌单失败';
        setPlaylists([]);
        setPlaylistsError(msg);
        if (data?.authExpired || res.status === 401) {
          reportAuthExpired('qqmusic', msg);
        }
        showToast(msg, 'error');
        return;
      }
      clearAuthExpired('qqmusic');
      const entries = extractPlaylistEntries(data).map(normalizePlaylistEntry);
      setPlaylists(entries);
    } catch {
      setPlaylistsError('加载歌单失败，请稍后重试');
      showToast('加载歌单失败', 'error');
    } finally {
      fetchHostPlaylistsInFlight.current = false;
      setPlaylistsLoading(false);
    }
  };

  const loadLocalTracks = async () => {
    setLocalLoading(true);
    try {
      const res = await fetch('/api/offline-library/tracks?page=1&pageSize=50');
      const data = await res.json();
      const tracks: Track[] = (data.list || []).map((track: Record<string, unknown>) => ({
        ...normalizeTrack(track),
        playUrl: track.audioUrl as string,
        playQuality: 'local-cache',
      }));
      setLocalTracks(tracks);
    } catch {
      showToast('加载离线曲库失败', 'error');
    } finally {
      setLocalLoading(false);
    }
  };

  const fetchPlaylistSongs = async (playlist: PlaylistEntry) => {
    const playlistId = playlist.id;
    setPlaylistsLoading(true);
    setSelectedPlaylistId(playlistId);
    setSelectedPlaylistName(playlist.name || playlist.playlistName || '在线歌单');
    try {
      const res = await fetch(`/api/qqmusic/songlist?id=${playlistId}`, {
        headers: cookie ? { 'X-QQMusic-Cookie': cookie } : {},
      });
      const data = await res.json();
      if (!res.ok || data?.error) {
        setPlaylistSongs([]);
        showToast(data?.error || '加载歌单失败', 'error');
        return;
      }
      setPlaylistSongs(extractPlaylistSongs(data).map(normalizeTrack));
    } catch {
      showToast('加载歌单失败', 'error');
    } finally {
      setPlaylistsLoading(false);
    }
  };

  const loadRadioSongs = async () => {
    if (!cookie) return;
    const reqSeq = ++radioRequestSeqRef.current;
    setRadioLoading(true);
    setRadioError(null);
    setRadioAuthExpired(false);
    try {
      const res = await fetch('/api/qqmusic/radio/songs?id=99', {
        headers: { 'X-QQMusic-Cookie': cookie },
      });
      const data = await res.json();
      if (reqSeq !== radioRequestSeqRef.current) return;

      if (!res.ok) {
        const errMessage = typeof data?.error === 'string' && data.error.trim()
          ? data.error
          : '加载电台失败';
        const isExpired = Boolean(data?.authExpired || res.status === 401);
        setRadioSongs([]);
        setRadioError(errMessage);
        setRadioAuthExpired(isExpired);
        if (isExpired) {
          reportAuthExpired('qqmusic', errMessage);
        }
        showToast(errMessage, 'error');
        return;
      }

      clearAuthExpired('qqmusic');
      const raw = data?.data || data;
      setRadioSongs(extractRadioTracks(raw).map(normalizeTrack));
    } catch {
      if (reqSeq !== radioRequestSeqRef.current) return;
      setRadioSongs([]);
      setRadioError('加载电台失败，请检查网络连接');
      showToast('加载电台失败', 'error');
    } finally {
      if (reqSeq === radioRequestSeqRef.current) {
        setRadioLoading(false);
      }
    }
  };

  const playRandomTrack = (tracks: Track[]) => {
    if (tracks.length === 0) return;
    const song = tracks[Math.floor(Math.random() * tracks.length)];
    requestPlay({ ...song, singer: formatSinger(song.singer) });
  };

  const renderModeNav = (compact = false) => (
    <div className={compact ? 'grid grid-cols-3 gap-1.5 sm:gap-2' : 'space-y-2'}>
      {panelModes.map(({ id, icon: Icon, label, description }) => {
        const isActive = activeMode === id;
        return (
          <button
            key={id}
            onClick={() => setActiveMode(id)}
            className={`w-full flex items-center rounded-xl border text-left transition-colors cursor-pointer ${
              compact
                ? `justify-center gap-1.5 px-2 sm:px-3 py-2 text-xs sm:text-[13px] font-medium whitespace-nowrap ${isActive ? 'bg-white/[0.09] text-md-on-surface border-white/[0.14]' : 'bg-white/[0.02] text-md-on-surface-variant border-white/[0.06]'}`
                : `gap-3 px-3.5 py-2.5 ${isActive ? 'bg-white/[0.08] text-md-on-surface border-white/[0.12]' : 'bg-transparent text-md-on-surface-variant hover:text-md-on-surface hover:bg-white/[0.04] border-transparent'}`
            }`}
          >
            <Icon className="w-4 h-4 shrink-0" />
            <span className="min-w-0">
              <span className="block truncate">{label}</span>
              {!compact && <span className="mt-0.5 block truncate text-[12px] opacity-70">{description}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );

  const AuthRequired = ({ title }: { title: string }) => (
    <div className="h-full min-h-[280px] flex items-center justify-center rounded-2xl border border-dashed border-white/[0.08] bg-white/[0.015] px-6 text-center">
      <div className="max-w-sm">
        <Cloud className="w-9 h-9 mx-auto mb-3.5 text-md-on-surface-variant/70" strokeWidth={1.5} />
        <h3 className="text-base font-medium tracking-tight text-md-on-surface">{title}</h3>
        <p className="mt-1.5 text-xs leading-relaxed text-md-on-surface-variant">
          绑定 QQ 音乐 Cookie 后可加载在线电台和账号歌单。
        </p>
      </div>
    </div>
  );

  const renderTrackPanel = ({
    title,
    subtitle,
    tracks,
    loading,
    errorMessage,
    emptyAction,
    onRefresh,
    onBack,
  }: {
    title: string;
    subtitle: string;
    tracks: Track[];
    loading: boolean;
    errorMessage?: string | null;
    emptyAction?: React.ReactNode;
    onRefresh?: () => void;
    onBack?: () => void;
  }) => (
    <section className="h-full min-h-0 flex flex-col rounded-2xl bg-white/[0.02] border border-white/[0.06] overflow-hidden">
      <div className="shrink-0 flex items-center justify-between gap-2.5 sm:gap-4 px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-white/[0.06]">
        <div className="min-w-0">
          {onBack && (
            <button
              onClick={onBack}
              className="mb-1.5 flex items-center gap-1 text-xs font-medium text-md-on-surface-variant hover:text-md-on-surface px-2 py-1 rounded-full hover:bg-white/[0.06] transition-colors w-fit cursor-pointer"
            >
              <ChevronRight className="w-3.5 h-3.5 rotate-180" />
              返回歌单
            </button>
          )}
          <h3 className="text-base font-medium tracking-tight truncate">{title}</h3>
          <p className="text-xs text-md-on-surface-variant mt-0.5 truncate">{subtitle}</p>
        </div>
        <div className="shrink-0 flex items-center gap-2">
          <button
            onClick={() => playRandomTrack(tracks)}
            disabled={tracks.length === 0}
            className="h-8 sm:h-9 px-3 sm:px-3.5 rounded-full bg-md-primary text-md-on-primary disabled:opacity-35 disabled:pointer-events-none text-xs font-medium flex items-center gap-1.5 hover:bg-white transition-colors cursor-pointer whitespace-nowrap"
          >
            <Shuffle className="w-3.5 h-3.5" />
            随机播放
          </button>
          {onRefresh && (
            <button
              onClick={onRefresh}
              disabled={loading}
              className="w-9 h-9 rounded-full border border-white/[0.08] bg-white/[0.03] text-md-on-surface-variant hover:text-md-on-surface hover:bg-white/[0.08] disabled:opacity-50 transition-colors flex items-center justify-center cursor-pointer"
              title="刷新"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-2.5 sm:p-4 pb-24 sm:pb-24">
        {loading ? (
          <div className="flex justify-center py-12"><Loader2 className="w-5 h-5 animate-spin text-md-on-surface-variant" /></div>
        ) : tracks.length > 0 ? (
          <TrackList tracks={tracks} onAddSong={requestPlay} />
        ) : (
          <div className="flex flex-col items-center justify-center gap-3 py-12 text-center px-4">
            <p className={`text-[13px] ${errorMessage ? 'text-md-error' : 'text-md-on-surface-variant'}`}>
              {errorMessage || '暂无可播放歌曲'}
            </p>
            {emptyAction}
          </div>
        )}
      </div>
    </section>
  );

  const renderOfflineRadio = () => renderTrackPanel({
    title: '离线电台',
    subtitle: localTracks.length > 0 ? `本地曲库 ${localTracks.length} 首可播放歌曲` : '从本地离线曲库生成',
    tracks: localTracks,
    loading: localLoading,
    onRefresh: loadLocalTracks,
  });

  const renderOnlineRadio = () => {
    if (!isHost) return <AuthRequired title="在线电台需要授权" />;
    return renderTrackPanel({
      title: '在线电台',
      subtitle: radioSongs.length > 0
        ? `${radioSongs.length} 首私人电台歌曲`
        : radioError
          ? (radioAuthExpired ? '请在设置中重新扫码授权 QQ 音乐' : '电台加载异常')
          : 'QQ 音乐私人电台歌曲',
      tracks: radioSongs,
      loading: radioLoading,
      errorMessage: radioError,
      onRefresh: loadRadioSongs,
    });
  };

  const renderOnlinePlaylists = () => {
    if (!isHost) return <AuthRequired title="在线歌单需要授权" />;

    if (selectedPlaylistId) {
      return renderTrackPanel({
        title: selectedPlaylistName || '在线歌单',
        subtitle: playlistSongs.length > 0 ? `${playlistSongs.length} 首歌曲` : '歌单详情',
        tracks: playlistSongs,
        loading: playlistsLoading,
        onRefresh: () => {
          const playlist = playlists.find((item) => item.id === selectedPlaylistId);
          if (playlist) void fetchPlaylistSongs(playlist);
        },
        onBack: () => {
          setSelectedPlaylistId(null);
          setSelectedPlaylistName('');
          setPlaylistSongs([]);
        },
      });
    }

    return (
      <section className="h-full min-h-0 flex flex-col rounded-2xl bg-white/[0.02] border border-white/[0.06] overflow-hidden">
        <div className="shrink-0 flex items-center justify-between gap-2.5 sm:gap-4 px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-white/[0.06]">
          <div>
            <h3 className="text-base font-medium tracking-tight">在线歌单</h3>
            <p className="text-xs text-md-on-surface-variant mt-0.5">{playlists.length > 0 ? `${playlists.length} 个账号歌单` : 'QQ 音乐账号歌单'}</p>
          </div>
          <button
            onClick={fetchHostPlaylists}
            disabled={playlistsLoading}
            className="w-9 h-9 rounded-full border border-white/[0.08] bg-white/[0.03] text-md-on-surface-variant hover:text-md-on-surface hover:bg-white/[0.08] disabled:opacity-50 transition-colors flex items-center justify-center cursor-pointer"
            title="刷新"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${playlistsLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-2.5 sm:p-4 pb-24 sm:pb-24">
          {playlistsLoading ? (
            <div className="flex justify-center py-12"><Loader2 className="w-5 h-5 animate-spin text-md-on-surface-variant" /></div>
          ) : playlists.length > 0 ? (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
              {playlists.map((pl) => (
                <button
                  key={pl.id}
                  onClick={() => fetchPlaylistSongs(pl)}
                  className="w-full flex items-center gap-4 p-3 rounded-[16px] hover:bg-md-surface-container-highest text-left transition-colors group"
                >
                  <img
                    src={pl.coverUrl || pl.playlistCover}
                    className="w-12 h-12 rounded-[12px] object-cover shadow-sm bg-md-surface-container"
                    alt=""
                    onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="text-[15px] font-medium text-md-on-surface truncate">{pl.name || pl.playlistName}</div>
                    <div className="text-[13px] text-md-on-surface-variant mt-0.5">{pl.trackCount || pl.playlistSongCount || ''}</div>
                  </div>
                  <ChevronRight className="w-5 h-5 text-md-on-surface-variant opacity-50 group-hover:opacity-100 transition-opacity" />
                </button>
              ))}
            </div>
          ) : (
            <p className={`text-[13px] text-center py-12 ${playlistsError ? 'text-md-error' : 'text-md-on-surface-variant'}`}>
              {playlistsError || '暂无歌单'}
            </p>
          )}
        </div>
      </section>
    );
  };

  const renderActiveContent = () => {
    if (activeMode === 'offline-radio') return renderOfflineRadio();
    if (activeMode === 'online-radio') return renderOnlineRadio();
    return renderOnlinePlaylists();
  };

  return (
    <div className="h-full flex flex-col overflow-hidden bg-md-surface text-md-on-surface">
      <div className="shrink-0 px-3.5 pt-3.5 sm:px-4 sm:pt-4 md:px-6 md:pt-5 space-y-3 sm:space-y-4">
        <SearchBar query={query} onQueryChange={setQuery} onSearch={handleSearch} onClear={() => { setQuery(''); setSearchResults([]); }} />

        <div className="md:hidden">
          {renderModeNav(true)}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-hidden px-3.5 py-3 sm:px-4 sm:py-4 md:px-6 md:py-5">
        <div className="h-full min-h-0 md:grid md:grid-cols-[200px_minmax(0,1fr)] lg:grid-cols-[240px_minmax(0,1fr)] md:gap-5">
          <aside className="hidden md:flex min-h-0 flex-col rounded-2xl bg-white/[0.02] border border-white/[0.06] p-2.5">
            <div className="px-3 py-2.5">
              <div className="text-xs font-medium text-md-on-surface-variant">电台分类</div>
            </div>
            {renderModeNav(false)}
          </aside>

          <div className="h-full min-h-0 flex flex-col gap-3 sm:gap-4">
            {searchResults.length > 0 && (
              <section className="shrink-0 max-h-[38%] overflow-y-auto bg-white/[0.02] p-3 sm:p-4 rounded-2xl border border-white/[0.06]">
                <div className="text-xs font-medium text-md-on-surface-variant mb-2.5 ml-2 flex items-center gap-2">
                  {searchLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  搜索结果
                </div>
                <TrackList tracks={searchResults} onAddSong={requestPlay} />
              </section>
            )}

            <div className="flex-1 min-h-0">
              {renderActiveContent()}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
