import React, { useMemo, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Music, Library, X, Copy, Check, Settings, Radio } from 'lucide-react';
import { useStore } from './store';
import Player from './components/Player';
import MusicPanel from './components/MusicPanel';
import OfflineLibrary from './components/OfflineLibrary';
import CookieDialog from './components/dialogs/CookieDialog';
import { extractQQMusicUin } from './utils/qqMusicCookie';

type Tab = 'player' | 'library' | 'panel';
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export default function App() {
  const { cookie } = useStore();
  const [tab, setTab] = useState<Tab>('player');
  const [showCookie, setShowCookie] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [copied, setCopied] = useState(false);
  const podcastUrl = `${window.location.origin}/api/offline-library/podcast.xml`;
  const authorizedQQ = useMemo(() => extractQQMusicUin(cookie), [cookie]);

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
        <motion.div
          animate={{
            x: [0, 60, -40, 0],
            y: [0, -80, 40, 0],
            scale: [1, 1.1, 0.95, 1],
          }}
          transition={{ duration: 25, repeat: Infinity, ease: 'easeInOut' }}
          className="absolute -top-[20%] -left-[10%] w-[50%] h-[50%] bg-emerald-500/5 rounded-full filter blur-[120px]"
        />
        <motion.div
          animate={{
            x: [0, -80, 60, 0],
            y: [0, 60, -80, 0],
            scale: [1, 0.95, 1.15, 1],
          }}
          transition={{ duration: 30, repeat: Infinity, ease: 'easeInOut' }}
          className="absolute -bottom-[20%] -right-[10%] w-[50%] h-[50%] bg-indigo-500/5 rounded-full filter blur-[120px]"
        />
      </div>

      {/* ============ MD3 DESKTOP NAVIGATION RAIL ============ */}
      <aside className="hidden lg:flex flex-col w-[80px] shrink-0 bg-md-surface-container/30 border-r border-white/5 py-4 items-center gap-2 z-20 backdrop-blur-xl">
        <div className="w-12 h-12 flex items-center justify-center mb-4">
          <div className="w-10 h-10 rounded-xl bg-md-primary flex items-center justify-center text-md-on-primary font-black text-xl tracking-tighter shadow-lg shadow-md-primary/20">
            E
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
        >
          <div className="relative flex items-center justify-center w-14 h-8 rounded-full text-md-on-surface-variant group-hover:text-md-on-surface transition-colors duration-300">
            <Settings className="w-[1.125rem] h-[1.125rem]" strokeWidth={2} />
          </div>
          <span className="text-[11px] mt-1 font-medium tracking-wide text-md-on-surface-variant group-hover:text-md-on-surface">
            设置
          </span>
        </button>
      </aside>

      {/* ============ MAIN CONTENT ============ */}
      <main className="flex-1 flex flex-col min-h-0 relative bg-md-surface-container-lowest/70 lg:rounded-l-[2rem] lg:my-2 lg:mr-2 lg:overflow-hidden lg:border lg:border-white/5 lg:shadow-[0_24px_60px_-15px_rgba(0,0,0,0.8)] z-10 transition-all duration-300 backdrop-blur-3xl">
        <Player activeTab={tab} setActiveTab={setTab} />

        <AnimatePresence mode="wait">
          {tab === 'panel' && (
            <motion.div key="panel" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex-1 flex flex-col min-h-0 bg-transparent">
              <header className="shrink-0 h-16 flex items-center px-6 lg:px-8 border-b border-white/5 bg-white/2">
                <h2 className="text-xl font-medium tracking-tight">在线电台</h2>
              </header>
              <div className="flex-1 overflow-hidden">
                <MusicPanel isHost={!!cookie} />
              </div>
            </motion.div>
          )}

          {tab === 'library' && (
            <motion.div key="library" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex-1 min-h-0 bg-transparent">
              <OfflineLibrary isOpen={true} onClose={() => setTab('player')} />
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
                <Icon className={`w-[1.25rem] h-[1.25rem] z-10 transition-colors ${isActive ? 'text-md-primary' : 'text-md-on-surface-variant'}`} strokeWidth={isActive ? 2.5 : 2} />
              </div>
              <span className={`text-[12px] mt-1 font-medium tracking-wide transition-colors z-10 ${
                isActive ? 'text-md-on-surface' : 'text-md-on-surface-variant'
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
                <div className="rounded-[20px] bg-md-surface border border-md-outline-variant/20 p-5 shadow-sm">
                  <div className="flex items-center justify-between mb-4">
                    <span className="font-medium tracking-tight">QQ 音乐授权</span>
                    <span className={`text-xs px-3 py-1 rounded-full font-medium ${cookie ? 'bg-md-primary-container text-md-on-primary-container' : 'bg-md-surface-container-highest text-md-on-surface-variant'}`}>
                      {cookie ? '已绑定' : '未绑定'}
                    </span>
                  </div>
                  {cookie && (
                    <div className="mb-4 rounded-2xl bg-md-surface-container-lowest border border-md-outline-variant/20 px-4 py-3">
                      <div className="text-[12px] text-md-on-surface-variant mb-1">当前授权 QQ 号</div>
                      <div className="text-[15px] font-medium text-md-on-surface truncate">
                        {authorizedQQ || '未能从 Cookie 中识别'}
                      </div>
                    </div>
                  )}
                  <button onClick={() => { setShowCookie(true); setShowSettings(false); }} className="w-full py-3 rounded-full bg-md-secondary-container hover:bg-md-secondary-container/80 text-md-on-secondary-container font-medium text-sm transition-colors flex items-center justify-center gap-2">
                    {cookie ? '更换 Cookie' : '绑定 QQ 音乐 Cookie'}
                  </button>
                </div>

                {/* Podcast */}
                <div className="rounded-[20px] bg-md-surface border border-md-outline-variant/20 p-5 shadow-sm">
                  <div className="font-medium tracking-tight mb-2">Podcast 订阅</div>
                  <p className="text-[13px] text-md-on-surface-variant leading-relaxed mb-4">
                    {isIOS ? '在 Podcasts App 中订阅离线曲库，实现后台播放和 CarPlay。' : '复制链接到 iOS Podcasts App 即可订阅离线曲库。'}
                  </p>
                  <div className="flex items-center gap-2 bg-md-surface-container-lowest p-2 rounded-2xl border border-md-outline-variant/20">
                    <code className="flex-1 text-[12px] px-2 truncate select-all font-mono text-md-on-surface-variant">
                      {podcastUrl}
                    </code>
                    <button
                      onClick={() => { navigator.clipboard.writeText(podcastUrl); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
                      className="shrink-0 w-10 h-10 flex items-center justify-center rounded-full bg-md-secondary-container text-md-on-secondary-container hover:bg-md-secondary-container/80 transition-colors"
                    >
                      {copied ? <Check className="w-[18px] h-[18px]" /> : <Copy className="w-[18px] h-[18px]" />}
                    </button>
                  </div>
                </div>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      <CookieDialog isOpen={showCookie} onClose={() => setShowCookie(false)} />
    </div>
  );
}
