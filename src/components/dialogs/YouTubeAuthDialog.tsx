import React, { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, ShieldAlert, Trash2 } from 'lucide-react';
import { useStore } from '../../store';
import Modal from './Modal';

export interface YouTubeAuthStatus {
  configured: boolean;
  source: 'env' | 'settings' | 'none';
  cookieCount: number;
  hasSessionCookies: boolean;
  updatedAt: string | null;
  authExpired?: boolean;
  lastAuthError?: string | null;
  lastAuthErrorAt?: string | null;
}

interface YouTubeAuthDialogProps {
  isOpen: boolean;
  onClose: () => void;
  authStatus: YouTubeAuthStatus | null;
  onUpdated: (status: YouTubeAuthStatus) => void;
}

export default function YouTubeAuthDialog({
  isOpen,
  onClose,
  authStatus,
  onUpdated,
}: YouTubeAuthDialogProps) {
  const { showToast, reportAuthExpired, clearAuthExpired } = useStore();
  const [input, setInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setTestResult(null);
      setInput('');
    }
  }, [isOpen]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed) {
      showToast('请先粘贴 YouTube Cookie 内容', 'error');
      return;
    }
    setSaving(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/player/youtube/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: trimmed }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data?.error || '保存 YouTube 授权失败');
      }
      onUpdated({
        configured: data.configured,
        source: data.source,
        cookieCount: data.cookieCount,
        hasSessionCookies: data.hasSessionCookies,
        updatedAt: data.updatedAt,
        authExpired: Boolean(data.authExpired),
        lastAuthError: data.lastAuthError || null,
        lastAuthErrorAt: data.lastAuthErrorAt || null,
      });
      clearAuthExpired('youtube');
      setInput('');
      showToast('YouTube Cookie 已保存，建议点击下方测试连通性', 'success');
    } catch (err: any) {
      showToast(err?.message || '保存 YouTube 授权失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/player/youtube/auth/test', { method: 'POST' });
      const data = await res.json();
      if (data.auth) {
        onUpdated(data.auth);
      }
      if (data.ok) {
        clearAuthExpired('youtube');
      } else if (data.reason === 'bot_check' || data.auth?.authExpired) {
        reportAuthExpired('youtube', data.message || 'YouTube Cookie 已失效，请重新导入');
      }
      setTestResult({
        ok: Boolean(data.ok),
        message: data.message || (data.ok ? 'YouTube 授权有效' : '测试失败'),
      });
    } catch {
      setTestResult({ ok: false, message: '请求连通性测试失败' });
    } finally {
      setTesting(false);
    }
  };

  const handleClear = async () => {
    setClearing(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/player/youtube/auth', { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || '清除失败');
      onUpdated({
        configured: data.configured,
        source: data.source,
        cookieCount: data.cookieCount,
        hasSessionCookies: data.hasSessionCookies,
        updatedAt: data.updatedAt,
        authExpired: false,
        lastAuthError: null,
        lastAuthErrorAt: null,
      });
      clearAuthExpired('youtube');
      showToast('已清除 YouTube 授权 Cookie', 'info');
    } catch (err: any) {
      showToast(err?.message || '清除失败', 'error');
    } finally {
      setClearing(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose}>
      <div className="flex justify-between items-center mb-5">
        <h2 className="text-[22px] font-normal tracking-tight text-md-on-surface">YouTube Music 授权</h2>
        <button
          onClick={onClose}
          className="text-md-on-surface-variant hover:bg-md-on-surface/5 px-3 py-1.5 rounded-full transition-colors text-sm cursor-pointer"
        >
          关闭
        </button>
      </div>

      {authStatus?.authExpired && !testResult && (
        <div className="mb-4 rounded-2xl border border-amber-500/40 bg-amber-500/15 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
          <span>{authStatus.lastAuthError || '当前 YouTube Cookie 已失效，请使用无痕窗口重新导出并粘贴。'}</span>
        </div>
      )}

      <div className="rounded-2xl bg-md-surface border border-md-outline-variant/20 p-3.5 mb-5 text-xs text-md-on-surface-variant space-y-1.5 leading-relaxed">
        <p className="font-medium text-md-on-surface">获取步骤（建议使用无痕窗口 + 备用 Google 小号）：</p>
        <p>1. 打开浏览器<span className="font-medium text-md-on-surface">无痕/隐私窗口</span>，登录 YouTube 并访问 <span className="font-mono text-md-on-surface">music.youtube.com</span>。</p>
        <p>2. 从开发者工具请求头复制完整 <span className="font-mono text-md-on-surface">Cookie</span> 字符串（或 Netscape 格式 <span className="font-mono text-md-on-surface">cookies.txt</span> 纯文本），随后<span className="font-medium text-md-on-surface">关闭该无痕窗口</span>避免 YouTube 自动轮换作废 Cookie。</p>
        <p>3. 粘贴保存后点击「测试连通性」，确认登录态有效即可解除机房/风控拦截。</p>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          className="w-full h-36 rounded-[16px] border border-md-outline-variant/30 bg-md-surface-container-highest p-4 text-[13px] text-md-on-surface font-mono outline-none focus:border-md-primary/60 transition-colors"
          placeholder="粘贴浏览器 Cookie 请求头字符串，或 Netscape 格式 cookies.txt 纯文本内容"
        />
        <button
          type="submit"
          disabled={saving}
          className="w-full rounded-full bg-md-primary text-md-on-primary py-3 font-medium transition-transform active:scale-[0.98] disabled:opacity-50 cursor-pointer"
        >
          {saving ? '校验中...' : '保存授权'}
        </button>
      </form>

      {testResult && (
        <div
          className={`mt-4 rounded-2xl border px-3.5 py-2.5 text-xs flex items-start gap-2 ${
            testResult.ok
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
          }`}
        >
          {testResult.ok ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          ) : (
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          )}
          <span>{testResult.message}</span>
        </div>
      )}

      <div className="mt-5 pt-4 border-t border-md-outline-variant/20 flex flex-wrap items-center justify-between gap-2">
        <span className={`text-xs ${authStatus?.configured && (!authStatus.hasSessionCookies || authStatus.authExpired) ? 'text-amber-300 font-medium' : 'text-md-on-surface-variant'}`}>
          {authStatus?.configured
            ? !authStatus.hasSessionCookies
              ? `登录态已失效（缺少核心会话字段，共 ${authStatus.cookieCount} 条）`
              : authStatus.authExpired
                ? `Cookie 已失效或触发风控（共 ${authStatus.cookieCount} 条，请重新导入）`
                : `已授权 · ${authStatus.cookieCount} 条 Cookie${authStatus.source === 'env' ? ' (环境变量)' : ''}`
            : '当前未绑定 Cookie（匿名模式）'}
        </span>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleTest()}
            disabled={testing}
            className="inline-flex items-center gap-1.5 rounded-full border border-md-outline-variant/30 hover:bg-md-on-surface/5 px-3.5 py-1.5 text-xs font-medium text-md-on-surface transition-colors cursor-pointer disabled:opacity-50"
          >
            {testing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            测试连通性
          </button>

          {authStatus?.configured && authStatus.source === 'settings' && (
            <button
              type="button"
              onClick={() => void handleClear()}
              disabled={clearing}
              className="inline-flex items-center gap-1 rounded-full border border-rose-500/30 hover:bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 transition-colors cursor-pointer disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              解绑
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
