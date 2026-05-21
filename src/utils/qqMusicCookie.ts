const COOKIE_ATTRIBUTE_KEYS = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'samesite',
  'secure',
  'httponly',
  'priority',
  'partitioned',
]);

export function parseQQMusicCookie(cookie: string): Record<string, string> {
  const cookieMap: Record<string, string> = {};
  if (!cookie) return cookieMap;

  const normalized = cookie
    .replace(/\r?\n/g, ';')
    .replace(/[;,]\s*(?=expires=)/gi, '; expires=');

  normalized.split(';').forEach((raw) => {
    const part = raw.trim();
    if (!part || !part.includes('=')) return;

    const eqIdx = part.indexOf('=');
    const key = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();
    if (!key || COOKIE_ATTRIBUTE_KEYS.has(key.toLowerCase())) return;
    if (!value || value === '""' || value === 'deleted' || value === 'null') return;

    cookieMap[key] = value;
  });

  return cookieMap;
}

export function extractQQMusicUin(cookie: string): string {
  const cookieMap = parseQQMusicCookie(cookie);
  const raw =
    cookieMap.uin ||
    cookieMap.ptui_loginuin ||
    cookieMap.pt2gguin ||
    cookieMap.superuin ||
    cookieMap.p_uin ||
    cookieMap.qqmusic_uin ||
    '';

  return raw.replace(/^o0*/, '').replace(/"/g, '');
}
