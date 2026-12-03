import React, { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Music, Library, X, Settings, Radio, Loader2, ShieldAlert } from 'lucide-react';
import { useStore, type AuthExpiryAlert } from './store';
import Player from './components/Player';
import type { YouTubeAuthStatus } from './components/dialogs/YouTubeAuthDialog';
import { extractQQMusicUin } from './utils/qqMusicCookie';

const MusicPanel = lazy(() => import('./components/MusicPanel'));
const OfflineLibrary = lazy(() => import('./components/OfflineLibrary'));
const CookieDialog = lazy(() => import('./components/dialogs/CookieDialog'));
const YouTubeAuthDialog = lazy(() => import('./components/dialogs/YouTubeAuthDialog'));
const AudioSourceSettings = lazy(() => import('./components/AudioSourceSettings'));

type Tab = 'player' | 'library' | 'panel';

export default function App() {
  const { cookie, authAlerts, reportAuthExpired, clearAuthExpired, dismissAuthAlert } = useStore();
  const [tab, setTab] = useState<Tab>('player');
  const [showCookie, setShowCookie] = useState(false);
  const [showYouTubeAuth, setShowYouTubeAuth] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [ytAuthStatus, setYtAuthStatus] = useState<YouTubeAuthStatus | null>(null);
  const authorizedQQ = useMemo(() => extractQQMusicUin(cookie), [cookie]);

  const activeAlerts = useMemo(
    () => (Object.values(authAlerts).filter(Boolean) as AuthExpiryAlert[]),
    [authAlerts],
  );
  const visibleBannerAlerts = useMemo(
    () => activeAlerts.filter((alert) => !alert.dismissed),
    [activeAlerts],
  );
  const hasAnyAuthExpired = activeAlerts.length > 0;
  const qqExpiredAlert = authAlerts.qqmusic;
  const ytExpiredAlert = authAlerts.youtube;

  useEffect(() => {
    let cancelled = false;
    fetch('/api/player/youtube/auth')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.success) return;
        const nextStatus: YouTubeAuthStatus = {
          configured: Boolean(data.configured),
          source: data.source || 'none',
          cookieCount: Number(data.cookieCount || 0),
          hasSessionCookies: Boolean(data.hasSessionCookies),
          updatedAt: data.updatedAt || null,
          authExpired: Boolean(data.authExpired),
          lastAuthError: data.lastAuthError || null,
          lastAuthErrorAt: data.lastAuthErrorAt || null,
        };
        setYtAuthStatus(nextStatus);
        if (nextStatus.authExpired) {
          reportAuthExpired(
            'youtube',
            nextStatus.lastAuthError || 'YouTube Music Cookie 已失效，请重新导入登录态 Cookie',
          );
        } else {
          clearAuthExpired('youtube');
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showSettings, reportAuthExpired, clearAuthExpired]);

  useEffect(() => {
    if (!cookie) {
      clearAuthExpired('qqmusic');
      return;
    }
    let cancelled = false;
    fetch('/api/qqmusic/auth/status', {
      headers: { 'X-QQMusic-Cookie': cookie },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (data.authExpired) {
          reportAuthExpired('qqmusic', data.message || 'QQ 音乐登录已过期，请重新扫码授权');
        } else if (data.valid) {
          clearAuthExpired('qqmusic');
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [cookie, reportAuthExpired, clearAuthExpired]);

  // MD3 ripple effect helper
  const handleRipple = (e: React.MouseEvent<HTMLButtonElement>) => {
    const button = e.currentTarget;
    const circle = document.createElement('span');
    const diameter = Math.max(button.clientWidth, button.clientHeight);
    const radius = diameter / 2;

    circle.style.width = circle.style.height = `${diameter}px`;
    circle.style.left = `${e.clientX - button.getBoundingClientRect().left - radius}px`;
    circle.style.top = `${e.clientY - button.getBoundingClientRect().top - radius}px`;
    circle.classList.add('md-ripple');

    const existing = button.querySelector('.md-ripple');
    if (existing) existing.remove();
    button.appendChild(circle);
  };

  const navItems = [
    { id: 'player' as Tab, icon: Music, label: '音乐' },
    { id: 'panel' as Tab, icon: Radio, label: '电台' },
    { id: 'library' as Tab, icon: Library, label: '曲库' },
  ];

  return (
    <div className="h-dvh flex flex-col lg:flex-row bg-md-surface text-md-on-surface overflow-hidden font-sans select-none relative">
      {/* ============ BACKGROUND GRADIENT MESH ============ */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none z-0">
        <div
          className="absolute -top-[20%] -left-[10%] w-[55%] h-[55%] rounded-full"
          style={{ background: 'radial-gradient(circle, rgba(16, 185, 129, 0.09) 0%, transparent 70%)' }}
        />
        <div
          className="absolute -bottom-[20%] -right-[10%] w-[55%] h-[55%] rounded-full"
          style={{ background: 'radial-gradient(circle, rgba(99, 102, 241, 0.09) 0%, transparent 70%)' }}
        />
      </div>

      {/* ============ MD3 DESKTOP NAVIGATION RAIL ============ */}
      <aside className="hidden lg:flex flex-col w-[80px] shrink-0 bg-md-surface-container/30 border-r border-white/5 py-4 items-center gap-2 z-20 backdrop-blur-xl">
        <div className="w-12 h-12 flex items-center justify-center mb-4">
          <div
            title="Echo Music"
            className="w-10 h-10 rounded-xl bg-md-primary flex items-center justify-center text-md-on-primary shadow-lg shadow-md-primary/20"
          >
            <Music className="w-5 h-5" strokeWidth={2.4} aria-label="Echo Music" />
          </div>
        </div>

        <nav className="flex-1 flex flex-col items-center gap-3 w-full mt-2">
          {navItems.map(({ id, icon: Icon, label }) => {
            const isActive = tab === id;
            return (
              <button
                key={id}
                onClick={(e) => { setTab(id); handleRipple(e); }}
                className="group flex flex-col items-center w-full relative px-2 py-1"
              >
                <div className="relative flex items-center justify-center w-14 h-8 rounded-full transition-colors duration-300">
                  {isActive && (
                    <motion.div
                      layoutId="activeTabPill"
                      className="absolute inset-0 bg-md-primary/15 rounded-full border border-md-primary/20"
                      transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                    />
                  )}
                  <Icon className={`w-[1.125rem] h-[1.125rem] z-10 transition-colors ${isActive ? 'text-md-primary' : 'text-md-on-surface-variant group-hover:text-md-on-surface'}`} strokeWidth={isActive ? 2.5 : 2} />
                </div>
                <span className={`text-[11px] mt-1 font-medium tracking-wide transition-colors z-10 ${
                  isActive ? 'text-md-on-surface' : 'text-md-on-surface-variant group-hover:text-md-on-surface'
                }`}>
                  {label}
                </span>
              </button>
            );
          })}
        </nav>

        <button
          onClick={(e) => { setShowSettings(true); handleRipple(e); }}
          className="group flex flex-col items-center w-full relative px-2 py-1 mt-auto"
          title={hasAnyAuthExpired ? '有平台 Cookie 已失效，请点击处理' : '设置'}
        >
          <div className="relative flex items-center justify-center w-14 h-8 rounded-full text-md-on-surface-variant group-hover:text-md-on-surface transition-colors duration-300">
            <Settings className={`w-[1.125rem] h-[1.125rem] ${hasAnyAuthExpired ? 'text-amber-300' : ''}`} strokeWidth={2} />
            {hasAnyAuthExpired && (
              <span className="absolute top-0.5 right-3 flex h-2.5 w-2.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-400 ring-2 ring-md-surface" />
              </span>
            )}
          </div>
          <span className={`text-[11px] mt-1 font-medium tracking-wide ${hasAnyAuthExpired ? 'text-amber-300' : 'text-md-on-surface-variant group-hover:text-md-on-surface'}`}>
            设置
          </span>
        </button>
      </aside>

      {/* ============ MAIN CONTENT ============ */}
      <main className="flex-1 flex flex-col min-h-0 relative bg-md-surface-container-lowest/90 lg:rounded-l-[2rem] lg:my-2 lg:mr-2 lg:overflow-hidden lg:border lg:border-white/5 lg:shadow-[0_24px_60px_-15px_rgba(0,0,0,0.8)] z-10 transition-colors duration-300">
        <AnimatePresence>
          {visibleBannerAlerts.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: -12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -12 }}
              className="shrink-0 z-40 border-b border-amber-500/35 bg-amber-500/15 backdrop-blur-md px-4 py-2.5 lg:px-6 space-y-2"
              role="alert"
            >
              {visibleBannerAlerts.map((alert) => {
                const isQQ = alert.platform === 'qqmusic';
                return (
                  <div
                    key={alert.platform}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-[13px] text-amber-100"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <ShieldAlert className="w-4 h-4 shrink-0 text-amber-300" />
                      <span className="shrink-0 rounded-full bg-amber-400/20 border border-amber-400/35 px-2 py-0.5 text-[11px] font-semibold text-amber-200">
                        {isQQ ? 'QQ 音乐' : 'YouTube Music'}
                      </span>
                      <span className="truncate font-medium">{alert.message}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          if (isQQ) setShowCookie(true);
                          else setShowYouTubeAuth(true);
                        }}
                        className="rounded-full bg-amber-400 hover:bg-amber-300 text-zinc-950 font-semibold px-3 py-1 text-xs transition-colors cursor-pointer"
                      >
                        {isQQ ? '重新扫码授权' : '更新 Cookie'}
                      </button>
                      <button
                        type="button"
                        onClick={() => dismissAuthAlert(alert.platform)}
                        className="p-1 rounded-full text-amber-200/80 hover:text-amber-100 hover:bg-amber-400/20 transition-colors cursor-pointer"
                        title="暂时关闭提示"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </motion.div>
          )}
        </AnimatePresence>

        <Player activeTab={tab} setActiveTab={setTab} />

        <AnimatePresence mode="wait">
          {tab === 'panel' && (
            <motion.div key="panel" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex-1 flex flex-col min-h-0 bg-transparent">
              <header className="shrink-0 h-16 flex items-center px-6 lg:px-8 border-b border-white/5 bg-white/2">
                <h2 className="text-xl font-medium tracking-tight">电台</h2>
              </header>
              <div className="flex-1 overflow-hidden">
                <Suspense fallback={<div className="h-full flex items-center justify-center text-md-on-surface-variant"><Loader2 className="w-6 h-6 animate-spin" /></div>}>
                  <MusicPanel isHost={!!cookie} />
                </Suspense>
              </div>
            </motion.div>
          )}

          {tab === 'library' && (
            <motion.div key="library" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex-1 min-h-0 bg-transparent">
              <Suspense fallback={<div className="h-full flex items-center justify-center text-md-on-surface-variant"><Loader2 className="w-6 h-6 animate-spin" /></div>}>
                <OfflineLibrary isOpen={true} onClose={() => setTab('player')} />
              </Suspense>
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* ============ MD3 MOBILE BOTTOM APP BAR ============ */}
      <nav className="lg:hidden shrink-0 h-20 bg-md-surface-container/40 border-t border-white/5 flex items-center justify-around px-2 pb-[env(safe-area-inset-bottom)] z-50 backdrop-blur-xl">
        {[...navItems, { id: 'settings', icon: Settings, label: '设置' }].map(({ id, icon: Icon, label }) => {
          const isSettings = id === 'settings';
          const isActive = tab === id && !isSettings;
          return (
            <button
              key={id}
              onClick={(e) => {
                if (isSettings) setShowSettings(true);
                else setTab(id as Tab);
                handleRipple(e);
              }}
              className="group flex flex-col items-center flex-1 relative py-2"
            >
              <div className="relative flex items-center justify-center w-16 h-8 rounded-full transition-colors duration-300">
                {isActive && (
                  <motion.div
                    layoutId="activeTabPillMobile"
                    className="absolute inset-0 bg-md-primary/15 rounded-full border border-md-primary/20"
                    transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                  />
                )}
                <Icon className={`w-[1.25rem] h-[1.25rem] z-10 transition-colors ${isActive ? 'text-md-primary' : isSettings && hasAnyAuthExpired ? 'text-amber-300' : 'text-md-on-surface-variant'}`} strokeWidth={isActive ? 2.5 : 2} />
                {isSettings && hasAnyAuthExpired && (
                  <span className="absolute top-0.5 right-3.5 z-20 flex h-2.5 w-2.5">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                    <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-400 ring-2 ring-md-surface" />
                  </span>
                )}
              </div>
              <span className={`text-[12px] mt-1 font-medium tracking-wide transition-colors z-10 ${
                isActive ? 'text-md-on-surface' : isSettings && hasAnyAuthExpired ? 'text-amber-300' : 'text-md-on-surface-variant'
              }`}>
                {label}
              </span>
            </button>
          );
        })}
      </nav>

      {/* ============ SETTINGS BOTTOM SHEET ============ */}
      <AnimatePresence>
        {showSettings && (
          <>
            <motion.div
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              onClick={() => setShowSettings(false)}
              className="absolute inset-0 z-[60] bg-black/60 backdrop-blur-sm"
            />
            <motion.div
              initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }}
              transition={{ type: 'spring', damping: 28, stiffness: 300 }}
              className="absolute inset-x-0 bottom-0 z-[70] max-w-md mx-auto lg:max-w-xl lg:bottom-auto lg:top-1/2 lg:-translate-y-1/2 lg:rounded-[28px] bg-md-surface-container-low rounded-t-[28px] overflow-hidden shadow-2xl"
            >
              <div className="shrink-0 flex flex-col items-center pt-4 pb-2 relative">
                <div className="w-10 h-1 bg-md-outline-variant/40 rounded-full mb-4 lg:hidden" />
                <h3 className="text-[22px] font-normal tracking-tight">设置</h3>
                <button 
                  onClick={() => setShowSettings(false)} 
                  className="absolute right-4 top-4 p-2 text-md-on-surface-variant hover:bg-md-on-surface/5 rounded-full transition-colors"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>
              
              <div className="overflow-y-auto p-6 space-y-4 max-h-[70vh]">
                {/* Cookie */}
                <div className={`rounded-[20px] bg-md-surface border p-5 shadow-sm ${qqExpiredAlert ? 'border-amber-500/45' : 'border-md-outline-variant/20'}`}>
                  <div className="flex items-center justify-between mb-4">
                    <span className="font-medium tracking-tight">QQ 音乐授权</span>
                    <span className={`text-xs px-3 py-1 rounded-full font-medium ${
                      qqExpiredAlert
                        ? 'bg-amber-500/20 text-amber-300'
                        : cookie
                          ? 'bg-md-primary-container text-md-on-primary-container'
                          : 'bg-md-surface-container-highest text-md-on-surface-variant'
                    }`}>
                      {qqExpiredAlert ? '登录已失效' : cookie ? '已绑定' : '未绑定'}
                    </span>
                  </div>
                  {qqExpiredAlert && (
                    <div className="mb-4 rounded-2xl border border-amber-500/35 bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2">
                      <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
                      <span>{qqExpiredAlert.message}</span>
                    </div>
                  )}
                  {cookie && (
                    <div className="mb-4 rounded-2xl bg-md-surface-container-lowest border border-md-outline-variant/20 px-4 py-3">
                      <div className="text-[12px] text-md-on-surface-variant mb-1">当前授权 QQ 号</div>
                      <div className="text-[15px] font-medium text-md-on-surface truncate">
                        {authorizedQQ || '未能从 Cookie 中识别'}
                      </div>
                    </div>
                  )}
                  <button
                    onClick={() => { setShowCookie(true); setShowSettings(false); }}
                    className={`w-full py-3 rounded-full font-medium text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer ${
                      qqExpiredAlert
                        ? 'bg-amber-400 hover:bg-amber-300 text-zinc-950'
                        : 'bg-md-secondary-container hover:bg-md-secondary-container/80 text-md-on-secondary-container'
                    }`}
                  >
                    {qqExpiredAlert ? '立即重新扫码授权' : cookie ? '更换 Cookie' : '绑定 QQ 音乐 Cookie'}
                  </button>
                </div>

                {/* YouTube Music Auth */}
                <div className={`rounded-[20px] bg-md-surface border p-5 shadow-sm ${(ytExpiredAlert || ytAuthStatus?.authExpired) ? 'border-amber-500/45' : 'border-md-outline-variant/20'}`}>
                  <div className="flex items-center justify-between mb-3">
                    <span className="font-medium tracking-tight">YouTube Music 授权</span>
                    <span
                      className={`text-xs px-3 py-1 rounded-full font-medium ${
                        (ytExpiredAlert || ytAuthStatus?.authExpired)
                          ? 'bg-amber-500/20 text-amber-300'
                          : ytAuthStatus?.configured
                            ? ytAuthStatus.hasSessionCookies
                              ? 'bg-md-primary-container text-md-on-primary-container'
                              : 'bg-amber-500/20 text-amber-300'
                            : 'bg-md-surface-container-highest text-md-on-surface-variant'
                      }`}
                    >
                      {(ytExpiredAlert || ytAuthStatus?.authExpired)
                        ? '登录已失效'
                        : ytAuthStatus?.configured
                          ? ytAuthStatus.hasSessionCookies
                            ? (ytAuthStatus.source === 'env' ? '环境变量已配置' : '已绑定')
                            : '登录态已失效'
                          : '未绑定 (匿名)'}
                    </span>
                  </div>
                  {(ytExpiredAlert || ytAuthStatus?.authExpired) && (
                    <div className="mb-3 rounded-2xl border border-amber-500/35 bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2">
                      <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
                      <span>{ytExpiredAlert?.message || ytAuthStatus?.lastAuthError || 'YouTube Cookie 已失效，请重新导入登录态 Cookie'}</span>
                    </div>
                  )}
                  <p className="text-xs text-md-on-surface-variant mb-4 leading-relaxed">
                    {ytAuthStatus?.configured
                      ? ytAuthStatus.hasSessionCookies
                        ? `已加载 ${ytAuthStatus.cookieCount} 条 Cookie，用于解除机房 IP 人机验证与风控拦截。`
                        : '当前保存的 Cookie 缺少核心登录态字段，请使用无痕窗口重新登录 YouTube 并粘贴 Cookie。'
                      : '若播放 YouTube 音源时遇到人机验证拦截，可在此粘贴登录态 Cookie 纯文本。'}
                  </p>
                  <button
                    onClick={() => { setShowYouTubeAuth(true); setShowSettings(false); }}
                    className={`w-full py-3 rounded-full font-medium text-sm transition-colors flex items-center justify-center gap-2 cursor-pointer ${
                      (ytExpiredAlert || ytAuthStatus?.authExpired)
                        ? 'bg-amber-400 hover:bg-amber-300 text-zinc-950'
                        : 'bg-md-secondary-container hover:bg-md-secondary-container/80 text-md-on-secondary-container'
                    }`}
                  >
                    {(ytExpiredAlert || ytAuthStatus?.authExpired)
                      ? '立即更新 YouTube Cookie'
                      : ytAuthStatus?.configured
                        ? '管理 / 测试 YouTube 授权'
                        : '绑定 YouTube Cookie'}
                  </button>
                </div>

                {/* Audio Source Priority */}
                <Suspense fallback={null}>
                  <AudioSourceSettings isOpen={showSettings} />
                </Suspense>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {showCookie && (
        <Suspense fallback={null}>
          <CookieDialog isOpen={showCookie} onClose={() => setShowCookie(false)} />
        </Suspense>
      )}
      {showYouTubeAuth && (
        <Suspense fallback={null}>
          <YouTubeAuthDialog
            isOpen={showYouTubeAuth}
            onClose={() => setShowYouTubeAuth(false)}
            authStatus={ytAuthStatus}
            onUpdated={(status) => setYtAuthStatus(status)}
          />
        </Suspense>
      )}
    </div>
  );
}
