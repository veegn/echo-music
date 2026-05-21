import request from '../../../util/request';
import { customResponse, errorResponse } from '../../../util/apiResponse';
import type { ApiResponse } from '../../../types/api';
import { debugLog as logDebug } from '../../../util/debug';

interface UserPlaylistItem {
  [key: string]: unknown;
}

const debugLog = (message: string, payload?: unknown) => {
  logDebug('getUserPlaylists', message, payload ?? '');
};

const parseCookieMap = (cookie: string): Record<string, string> => {
  const map: Record<string, string> = {};
  if (!cookie) return map;

  cookie.split(';').forEach((raw) => {
    const part = raw.trim();
    const index = part.indexOf('=');
    if (index <= 0) return;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key || !value) return;
    map[key] = value;
  });

  return map;
};

const extractUinFromCookie = (cookieMap: Record<string, string>): string => {
  const raw = cookieMap.uin || cookieMap.p_uin || cookieMap.ptui_loginuin || cookieMap.pt2gguin || cookieMap.superuin || '';
  return raw.replace(/^o0*/, '').replace(/"/g, '');
};

const calcGtk = (cookie: string): number => {
  const cookieMap = parseCookieMap(cookie);
  const token = cookieMap.p_skey || cookieMap.skey || cookieMap.p_lskey || cookieMap.lskey || '';
  let hash = 5381;

  for (let i = 0; i < token.length; i += 1) {
    hash += (hash << 5) + token.charCodeAt(i);
  }

  return hash & 0x7fffffff;
};

const summarizeCookie = (cookie: string): Record<string, unknown> => {
  const cookieMap = parseCookieMap(cookie);
  const keys = Object.keys(cookieMap);

  return {
    keyCount: keys.length,
    keys,
    uin: extractUinFromCookie(cookieMap),
    hasPsk: Boolean(cookieMap.p_skey || cookieMap.skey || cookieMap.p_lskey || cookieMap.lskey),
    hasMusicKey: Boolean(cookieMap.qqmusic_key || cookieMap.qm_keyst),
    hasSuperToken: Boolean(cookieMap.superkey || cookieMap.supertoken || cookieMap.superuin),
    hasQimei: Boolean(cookieMap._qimei_h38)
  };
};

const getNamedCandidateEntries = (payload: Record<string, any>) => [
  ['data.mydiss.list', payload?.data?.mydiss?.list],
  ['data.mymusic', payload?.data?.mymusic],
  ['data.createdDissList', payload?.data?.createdDissList],
  ['data.createdList', payload?.data?.createdList],
  ['data.creator', payload?.data?.creator],
  ['data.creator.playlist', payload?.data?.creator?.playlist],
  ['data.creator.playlists', payload?.data?.creator?.playlists],
  ['data.playlist', payload?.data?.playlist],
  ['data.playlists', payload?.data?.playlists],
  ['mydiss.list', payload?.mydiss?.list],
  ['mymusic', payload?.mymusic],
  ['createdDissList', payload?.createdDissList],
  ['createdList', payload?.createdList],
  ['creator', payload?.creator],
  ['creator.playlist', payload?.creator?.playlist],
  ['creator.playlists', payload?.creator?.playlists],
  ['playlist', payload?.playlist],
  ['playlists', payload?.playlists]
] as const;

const extractPlaylists = (payload: Record<string, any>): UserPlaylistItem[] => {
  debugLog('payload top-level keys', Object.keys(payload || {}));
  debugLog('payload.data keys', payload?.data && typeof payload.data === 'object' ? Object.keys(payload.data) : []);

  const matchedEntry = getNamedCandidateEntries(payload).find(([, candidate]) => Array.isArray(candidate));

  if (matchedEntry) {
    const [candidatePath, playlists] = matchedEntry;
    debugLog('matched playlist candidate', {
      candidatePath,
      length: (playlists as unknown[]).length
    });
    return playlists as UserPlaylistItem[];
  }

  debugLog(
    'playlist candidates summary',
    getNamedCandidateEntries(payload).map(([candidatePath, candidate]) => ({
      candidatePath,
      type: Array.isArray(candidate) ? 'array' : typeof candidate,
      keys: candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? Object.keys(candidate) : undefined
    }))
  );

  throw new Error('User playlist payload did not contain a playlist array');
};

const getErrorMessage = (payload: Record<string, any>): string => {
  const candidates = [payload.message, payload.msg, payload.errmsg, payload.error, payload?.data?.error];
  const matched = candidates.find(candidate => typeof candidate === 'string' && candidate.trim() !== '');
  return (matched as string | undefined) || 'Failed to get user playlists';
};

export const getUserPlaylists = async (params: {
  uin: string;
  offset?: number;
  limit?: number;
  cookie?: string;
}): Promise<ApiResponse> => {
  const { uin, offset = 0, limit = 30, cookie = '' } = params;

  const url = 'https://c6.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg';
  const pageOffset = Math.max(0, offset);
  const requestedUin = Number.parseInt(uin, 10);
  const cookieMap = parseCookieMap(cookie);
  const cookieUin = extractUinFromCookie(cookieMap);
  const loginUin = Number.parseInt(cookieUin || uin, 10);
  const gtk = calcGtk(cookie);

  try {
    debugLog('request meta', {
      url,
      uin,
      offset,
      limit,
      pageOffset,
      gtk,
      loginUin,
      cookie: summarizeCookie(cookie)
    });

    const response = await request<Record<string, any>>({
      url,
      method: 'GET',
      isUUrl: 'u',
      options: {
        params: {
          _: Date.now(),
          cv: 4747474,
          ct: 24,
          format: 'json',
          inCharset: 'utf-8',
          outCharset: 'utf-8',
          notice: 0,
          platform: 'yqq.json',
          needNewCode: 0,
          uin: requestedUin,
          g_tk_new_20200303: gtk,
          g_tk: gtk,
          cid: 205360838,
          userid: requestedUin,
          reqfrom: 1,
          reqtype: 0,
          hostUin: requestedUin,
          loginUin
        },
        headers: {
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Origin: 'https://y.qq.com',
          Referer: `https://y.qq.com/n/ryqq/profile/${uin}`,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Cookie: cookie
        }
      }
    });

    const payload = response.data;

    debugLog('upstream payload summary', {
      topLevelKeys: payload && typeof payload === 'object' ? Object.keys(payload) : null,
      code: payload?.code,
      hasData: Boolean(payload?.data),
      dataKeys: payload?.data && typeof payload.data === 'object' ? Object.keys(payload.data) : [],
      error: getErrorMessage(payload || {})
    });

    if (!payload || typeof payload !== 'object') {
      debugLog('invalid payload received', payload);
      return errorResponse('Invalid user playlist response', 502);
    }

    if (typeof payload.code === 'number' && payload.code !== 0) {
      debugLog('upstream business error payload', payload);
      return errorResponse(getErrorMessage(payload), 502);
    }

    if (payload?.data?.error) {
      debugLog('upstream data error payload', payload);
      return errorResponse(getErrorMessage(payload), 502);
    }

    const upstreamPlaylists = extractPlaylists(payload);
    const playlists = pageOffset > 0 ? upstreamPlaylists.slice(pageOffset, pageOffset + limit) : upstreamPlaylists;

    debugLog('final response contract', {
      wrapper: 'customResponse',
      expectedBodyShape: { response: { code: 0, data: { playlists: '...' } } },
      upstreamLength: upstreamPlaylists.length,
      normalizedLength: playlists.length
    });

    return customResponse({ response: { code: 0, data: { playlists } } }, 200);
  } catch (error) {
    const err = error as any;
    debugLog('request failed', {
      message: err?.message,
      status: err?.response?.status,
      statusText: err?.response?.statusText,
      data: err?.response?.data,
      cookie: summarizeCookie(cookie)
    });
    return errorResponse(err?.message || 'Failed to get user playlists', 502);
  }
};
