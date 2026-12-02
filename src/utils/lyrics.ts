import type { LyricLine } from '../types';

const TIME_TAG_GLOBAL_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const META_TAG_LINE_RE = /^\[(ti|ar|al|by|offset|kana|language|qq|total|sign):.*\]$/i;
const IGNORED_TRANS_RE = /^(\/\/|腾讯享有本翻译作品的著作权.*)$/;

export function parseLyrics(lrc: string, options: { isTranslation?: boolean } = {}): LyricLine[] {
  if (!lrc) return [];
  const lines = lrc.split(/\r?\n/);
  const result: LyricLine[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || META_TAG_LINE_RE.test(trimmed)) continue;

    TIME_TAG_GLOBAL_RE.lastIndex = 0;
    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    while ((match = TIME_TAG_GLOBAL_RE.exec(trimmed)) !== null) {
      const minutes = parseInt(match[1], 10);
      const seconds = parseInt(match[2], 10);
      const msRaw = match[3] ? match[3].padEnd(3, '0').slice(0, 3) : '000';
      const milliseconds = parseInt(msRaw, 10);
      timestamps.push(minutes * 60 + seconds + milliseconds / 1000);
    }

    if (timestamps.length === 0) continue;

    const text = trimmed.replace(TIME_TAG_GLOBAL_RE, '').trim();
    if (!text) continue;
    if (options.isTranslation && IGNORED_TRANS_RE.test(text)) continue;

    for (const time of timestamps) {
      result.push({ time, text });
    }
  }

  result.sort((a, b) => a.time - b.time);
  return result;
}

export function mergeBilingualLyrics(rawLyric: string, rawTrans?: string): LyricLine[] {
  const primary = parseLyrics(rawLyric);
  if (primary.length === 0 || !rawTrans) return primary;

  const translations = parseLyrics(rawTrans, { isTranslation: true });
  if (translations.length === 0) return primary;

  let tCursor = 0;
  return primary.map((line) => {
    while (tCursor + 1 < translations.length && translations[tCursor + 1].time <= line.time) {
      tCursor += 1;
    }

    let best: LyricLine | null = null;
    let bestDiff = 0.65;
    for (let idx = Math.max(0, tCursor - 1); idx <= Math.min(translations.length - 1, tCursor + 2); idx += 1) {
      const candidate = translations[idx];
      const diff = Math.abs(candidate.time - line.time);
      if (diff <= bestDiff) {
        bestDiff = diff;
        best = candidate;
      }
    }

    if (best && best.text && best.text !== line.text) {
      return { ...line, trans: best.text };
    }
    return line;
  });
}

export function findActiveLyricIndex(lyrics: LyricLine[], time: number): number {
  if (lyrics.length === 0 || time < lyrics[0].time) return -1;
  let low = 0;
  let high = lyrics.length - 1;
  let ans = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lyrics[mid].time <= time) {
      ans = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return ans;
}
