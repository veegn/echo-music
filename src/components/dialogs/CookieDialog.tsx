import React, { useState, useEffect } from 'react';
import { RefreshCw } from 'lucide-react';
import { useStore } from '../../store';
import Modal from './Modal';

export default function CookieDialog({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
    const { setCookie, showToast } = useStore();
    const [tab, setTab] = useState<'qr' | 'manual'>('qr');
    const [input, setInput] = useState('');
    const [saving, setSaving] = useState(false);
    const [qr, setQr] = useState({ image: '', sig: '', msg: '加载中...', status: -1 });

    const fetchQr = async () => {
        setQr({ image: '', sig: '', msg: '加载中...', status: -1 });
        try {
            const res = await fetch('/api/qqmusic/qrcode');
            const data = await res.json();
            if (data.success) {
                setQr({ image: data.image, sig: data.qrsig, msg: '请使用 QQ 扫码授权', status: 66 });
            }
        } catch {
            setQr({ image: '', sig: '', msg: '二维码加载失败', status: -1 });
        }
    };

    useEffect(() => {
        if (isOpen && tab === 'qr') fetchQr();
        else setQr({ image: '', sig: '', msg: '加载中...', status: -1 });
    }, [isOpen, tab]);

    useEffect(() => {
        if (!isOpen || tab !== 'qr' || !qr.sig || qr.status === 0 || qr.status === 65) {
            return;
        }

        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const pollStatus = async () => {
            try {
                const url = new URL('/api/qqmusic/qrcode/status', window.location.origin);
                url.searchParams.set('qrsig', qr.sig);
                const res = await fetch(url.toString());
                const data = await res.json();
                if (cancelled) return;
                if (data.success) {
                    const msg =
                        data.status === 66
                            ? '等待扫描'
                            : data.status === 67
                                ? '已扫码，请在手机上确认登录'
                                : data.message;
                    setQr((p) => (p.sig === qr.sig ? { ...p, msg, status: data.status } : p));
                    if (data.status === 0 && data.cookie) {
                        setCookie(data.cookie);
                        showToast('授权成功', 'success');
                        setTimeout(onClose, 1000);
                        return;
                    }
                    if (data.status === 65) {
                        return;
                    }
                }
            } catch {
                // Keep polling across transient network errors
            }

            if (!cancelled) {
                timer = setTimeout(pollStatus, 2000);
            }
        };

        timer = setTimeout(pollStatus, 2000);
        return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
        };
    }, [isOpen, qr.sig, tab, setCookie, showToast, onClose]);

    const handleManual = async (e: React.FormEvent) => {
        e.preventDefault();
        const trimmed = input.trim();
        if (!trimmed) { showToast('Cookie 不能为空', 'error'); return; }
        setSaving(true);
        try {
            const res = await fetch('/api/qqmusic/verify-cookie', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cookie: trimmed }),
            });
            const data = await res.json();
            if (!data.success) throw new Error(data.message || '校验失败');
            setCookie(trimmed);
            showToast('Cookie 已保存', 'success');
            onClose();
        } catch (err: any) {
            showToast(err?.message || '校验失败', 'error');
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal isOpen={isOpen} onClose={onClose}>
            <div className="flex justify-between items-center mb-4 sm:mb-6">
                <h2 className="text-[19px] sm:text-[22px] font-normal tracking-tight text-md-on-surface">绑定授权账号</h2>
                <button onClick={onClose} className="text-md-on-surface-variant hover:bg-md-on-surface/5 p-2 rounded-full transition-colors">关闭</button>
            </div>
            <div className="flex bg-md-surface p-1 rounded-full border border-md-outline-variant/30 mb-4 sm:mb-6">
                <button onClick={() => setTab('qr')} className={`flex-1 py-2 text-[14px] font-medium rounded-full transition-colors ${tab === 'qr' ? 'bg-md-secondary-container text-md-on-secondary-container' : 'text-md-on-surface-variant'}`}>扫码授权</button>
                <button onClick={() => setTab('manual')} className={`flex-1 py-2 text-[14px] font-medium rounded-full transition-colors ${tab === 'manual' ? 'bg-md-secondary-container text-md-on-secondary-container' : 'text-md-on-surface-variant'}`}>手动填写</button>
            </div>
            {tab === 'manual' ? (
                <form onSubmit={handleManual} className="space-y-4">
                    <textarea value={input} onChange={(e) => setInput(e.target.value)} className="w-full h-32 rounded-[16px] border border-md-outline-variant/30 bg-md-surface-container-highest p-4 text-[13px] text-md-on-surface font-mono outline-none focus:border-md-primary/60 transition-colors" placeholder="粘贴 Cookie 字符串" />
                    <button type="submit" disabled={saving} className="w-full rounded-full bg-md-primary text-md-on-primary py-3 font-medium transition-transform active:scale-[0.98] disabled:opacity-50">{saving ? '校验中...' : '保存'}</button>
                </form>
            ) : (
                <div className="flex flex-col items-center py-2 sm:py-4 text-center">
                    <div className="relative p-2 bg-white rounded-[20px] mb-4 sm:mb-6 shadow-sm border border-md-outline-variant/20">
                        {qr.image ? <img src={qr.image} className="w-40 h-40 sm:w-48 sm:h-48 rounded-[12px]" /> : <div className="w-40 h-40 sm:w-48 sm:h-48 bg-zinc-100 rounded-[12px] flex items-center justify-center text-zinc-500 text-[13px] font-medium">加载中...</div>}
                        {qr.status === 65 && (
                            <div onClick={fetchQr} className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center rounded-[20px] cursor-pointer text-white font-medium">
                                <RefreshCw className="w-8 h-8 mb-3" />刷新二维码
                            </div>
                        )}
                    </div>
                    <p className="font-medium text-[15px] text-md-on-surface mb-2">{qr.msg}</p>
                </div>
            )}
        </Modal>
    );
}
