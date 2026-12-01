import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Disc3, Globe, HardDrive, Loader2, Radio, RotateCcw } from 'lucide-react';
import { useStore } from '../store';

interface RegisteredSource {
  id: string;
  label: string;
  enabled: boolean;
  supportsProxyStream: boolean;
}

interface AudioSourceSettingsPayload {
  priority: string[];
  defaultPriority: string[];
  isCustom: boolean;
  sources: RegisteredSource[];
}

interface AudioSourceSettingsProps {
  isOpen: boolean;
}

function getSourceIcon(id: string) {
  switch (id) {
    case 'cache':
      return HardDrive;
    case 'qqmusic':
      return Disc3;
    case 'youtube':
      return Radio;
    default:
      return Globe;
  }
}

export default function AudioSourceSettings({ isOpen }: AudioSourceSettingsProps) {
  const { showToast } = useStore();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [state, setState] = useState<AudioSourceSettingsPayload | null>(null);

  const loadSources = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/player/sources');
      if (!res.ok) throw new Error('加载音源配置失败');
      const data: AudioSourceSettingsPayload = await res.json();
      setState(data);
    } catch {
      showToast('加载音源顺序失败', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (isOpen) {
      void loadSources();
    }
  }, [isOpen, loadSources]);

  const orderedSources = useMemo(() => {
    if (!state) return [];
    const byId = new Map(state.sources.map((s) => [s.id, s]));
    const rows: RegisteredSource[] = [];
    for (const id of state.priority) {
      const found = byId.get(id);
      if (found) rows.push(found);
    }
    for (const src of state.sources) {
      if (!rows.some((r) => r.id === src.id)) {
        rows.push(src);
      }
    }
    return rows;
  }, [state]);

  const persistPriority = useCallback(async (nextPriority: string[], reset = false) => {
    setSaving(true);
    try {
      const res = await fetch('/api/player/sources', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reset ? { reset: true } : { priority: nextPriority }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || '保存音源顺序失败');
      }
      setState({
        priority: data.priority,
        defaultPriority: data.defaultPriority,
        isCustom: Boolean(data.isCustom),
        sources: data.sources,
      });
      showToast(reset ? '已恢复默认音源顺序' : '已更新音源播放顺序', 'success');
    } catch (err) {
      showToast((err as Error)?.message || '保存音源顺序失败', 'error');
    } finally {
      setSaving(false);
    }
  }, [showToast]);

  const moveItem = (index: number, delta: -1 | 1) => {
    if (saving) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= orderedSources.length) return;
    const nextOrder = orderedSources.map((s) => s.id);
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIndex, 0, moved);
    void persistPriority(nextOrder, false);
  };

  return (
    <div className="rounded-[20px] bg-md-surface border border-md-outline-variant/20 p-5 shadow-sm">
      <div className="flex items-center justify-between gap-3 mb-2">
        <span className="font-medium tracking-tight">音源解析顺序</span>
        <div className="flex items-center gap-2">
          {state?.isCustom && (
            <button
              type="button"
              onClick={() => void persistPriority([], true)}
              disabled={saving || loading}
              className="inline-flex items-center gap-1 rounded-full border border-md-outline-variant/30 px-2.5 py-1 text-[11px] font-medium text-md-on-surface-variant hover:text-md-on-surface hover:bg-md-on-surface/5 disabled:opacity-40 transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              恢复默认
            </button>
          )}
          <span className="text-xs px-2.5 py-0.5 rounded-full font-medium bg-md-surface-container-highest text-md-on-surface-variant">
            {state?.isCustom ? '自定义' : '默认'}
          </span>
        </div>
      </div>

      <p className="text-xs text-md-on-surface-variant mb-3.5 leading-relaxed">
        播放与切歌时将按以下优先级依次尝试解析音源（推荐继续使用 QQ 音乐算法），修改后立即生效。
      </p>

      {loading && !state ? (
        <div className="py-6 flex items-center justify-center text-xs text-md-on-surface-variant gap-2">
          <Loader2 className="w-4 h-4 animate-spin" />
          正在加载音源列表...
        </div>
      ) : (
        <div className="space-y-2">
          {orderedSources.map((source, idx) => {
            const Icon = getSourceIcon(source.id);
            return (
              <div
                key={source.id}
                data-source-row={source.id}
                className="flex items-center justify-between gap-3 rounded-2xl bg-md-surface-container-lowest border border-md-outline-variant/20 px-3.5 py-2.5"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <span className="w-5 h-5 rounded-full bg-md-primary/15 text-md-primary text-[11px] font-semibold flex items-center justify-center shrink-0">
                    {idx + 1}
                  </span>
                  <Icon className="w-4 h-4 text-md-on-surface-variant shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-md-on-surface truncate">{source.label}</span>
                      {!source.enabled && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-md-surface-container-highest text-md-on-surface-variant">
                          未启用
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] font-mono text-md-on-surface-variant/75">{source.id}</span>
                  </div>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => moveItem(idx, -1)}
                    disabled={idx === 0 || saving}
                    aria-label={`上移 ${source.label}`}
                    title="上移优先级"
                    className="p-1.5 rounded-lg text-md-on-surface-variant hover:text-md-primary hover:bg-md-on-surface/5 disabled:opacity-25 disabled:pointer-events-none transition-colors cursor-pointer"
                  >
                    <ArrowUp className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveItem(idx, 1)}
                    disabled={idx === orderedSources.length - 1 || saving}
                    aria-label={`下移 ${source.label}`}
                    title="下移优先级"
                    className="p-1.5 rounded-lg text-md-on-surface-variant hover:text-md-primary hover:bg-md-on-surface/5 disabled:opacity-25 disabled:pointer-events-none transition-colors cursor-pointer"
                  >
                    <ArrowDown className="w-4 h-4" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
