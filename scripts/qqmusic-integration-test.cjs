const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-music-qq-it-'));
const realisticCookie = [
  'login_type=1',
  'tmeLoginType=2',
  'qqmusic_key=test-key',
  'qm_keyst=test-key',
  'uin=529620852',
].join('; ');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findAvailablePort(startPort = 3200) {
  const initialPort = process.env.PORT ? Number(process.env.PORT) : startPort + Math.floor(Math.random() * 20000);
  for (let port = initialPort; port < initialPort + 200; port += 1) {
    const isFree = await new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => server.close(() => resolve(true)));
      server.listen(port, '127.0.0.1');
    });
    if (isFree) return port;
  }
  throw new Error('Could not find an available port for qqmusic integration tests');
}

async function waitForServer(baseUrl, timeoutMs = 30000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/api/player/status`);
      if (response.ok) return;
    } catch {
    }
    await sleep(500);
  }
  throw new Error(`Server did not start within ${timeoutMs}ms`);
}

async function requestJson(baseUrl, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, options);
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function firstArray(...candidates) {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function pickSongMid(song) {
  return song?.songmid || song?.mid || song?.songInfo?.mid || song?.songInfo?.songMid || song?.song_mid || '';
}

async function stopServer(server) {
  if (server.exitCode !== null || server.signalCode) return;
  server.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise((resolve) => server.once('exit', resolve)),
    sleep(7000).then(() => false),
  ]);
  if (exited === false && server.exitCode === null && !server.signalCode) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(server.pid), '/t', '/f'], { stdio: 'ignore' });
    } else {
      server.kill('SIGKILL');
    }
    await Promise.race([new Promise((resolve) => server.once('exit', resolve)), sleep(2000)]);
  }
}

async function main() {
  const port = process.env.PORT ? Number(process.env.PORT) : await findAvailablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverOut = fs.openSync(path.join(repoRoot, 'qqmusic-integration-test.out.log'), 'w');
  const serverErr = fs.openSync(path.join(repoRoot, 'qqmusic-integration-test.err.log'), 'w');
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const server = spawn(process.execPath, [tsxCli, 'server/index.ts'], {
    cwd: repoRoot,
    stdio: ['ignore', serverOut, serverErr],
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'production',
      ECHO_MUSIC_STORAGE_DIR: storageDir,
      ECHO_MUSIC_STORAGE_DRIVER: 'local',
    },
  });

  try {
    await waitForServer(baseUrl);

    const emptyCookie = await requestJson(baseUrl, '/api/qqmusic/verify-cookie', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert(emptyCookie.status === 200, 'verify-cookie without cookie should return 200');
    assert(emptyCookie.body.success === false, 'verify-cookie without cookie should fail');

    const validCookie = await requestJson(baseUrl, '/api/qqmusic/verify-cookie', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookie: realisticCookie }),
    });
    assert(validCookie.status === 200, 'verify-cookie with auth cookie should return 200');
    assert(validCookie.body.success === true, 'verify-cookie with auth cookie should succeed');

    const missingUinCookie = await requestJson(baseUrl, '/api/qqmusic/verify-cookie', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookie: 'qqmusic_key=test-key; qm_keyst=test-key;' }),
    });
    assert(missingUinCookie.body.message === 'Cookie missing uin', 'missing uin should be reported');

    const missingAuthCookie = await requestJson(baseUrl, '/api/qqmusic/verify-cookie', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookie: 'uin=529620852; ptcz=only-ptcz; RK=only-rk;' }),
    });
    assert(missingAuthCookie.body.message === 'Cookie missing qqmusic_key/qm_keyst', 'missing QQ Music auth key should be reported');

    const qqLoginOnlyCookie = await requestJson(baseUrl, '/api/qqmusic/verify-cookie', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookie: 'uin=529620852; p_skey=qq-login-only; superkey=super-login-only;' }),
    });
    assert(qqLoginOnlyCookie.body.success === false, 'QQ login-only cookie should fail verification');
    assert(qqLoginOnlyCookie.body.message === 'Cookie missing qqmusic_key/qm_keyst', 'QQ login-only cookie should report missing QQ Music auth key');

    const checks = {
      searchMissing: await requestJson(baseUrl, '/api/qqmusic/search'),
      songUrlMissing: await requestJson(baseUrl, '/api/qqmusic/song/url'),
      userSonglistMissing: await requestJson(baseUrl, '/api/qqmusic/user/songlist'),
      lyricMissing: await requestJson(baseUrl, '/api/qqmusic/lyric'),
      songlistMissing: await requestJson(baseUrl, '/api/qqmusic/songlist'),
      radioSongsMissingCookie: await requestJson(baseUrl, '/api/qqmusic/radio/songs'),
      qrStatusMissing: await requestJson(baseUrl, '/api/qqmusic/qrcode/status'),
    };
    assert(checks.searchMissing.status === 400, 'search without key should return 400');
    assert(checks.songUrlMissing.status === 400, 'song/url without id should return 400');
    assert(checks.userSonglistMissing.status === 400, 'user/songlist without id or cookie should return 400');
    assert(checks.lyricMissing.status === 400, 'lyric without songmid should return 400');
    assert(checks.songlistMissing.status === 400, 'songlist without id should return 400');
    assert(checks.radioSongsMissingCookie.status === 400, 'radio/songs without cookie should return 400');
    assert(checks.qrStatusMissing.status === 400, 'qrcode/status without qrsig should return 400');

    const liveResults = { enabled: process.env.QQMUSIC_LIVE === '1', checks: [] };
    if (process.env.QQMUSIC_LIVE === '1') {
      const hot = await requestJson(baseUrl, '/api/qqmusic/hot');
      assert(hot.status === 200, 'hot search should return 200 in live mode');
      liveResults.checks.push({ endpoint: '/api/qqmusic/hot', status: hot.status, hasBody: !!hot.body });

      const search = await requestJson(baseUrl, '/api/qqmusic/search?key=Jay&pageNo=1&pageSize=3');
      assert(search.status === 200, 'search should return 200 in live mode');
      liveResults.checks.push({ endpoint: '/api/qqmusic/search', status: search.status, hasData: !!search.body?.data });
    }

    const realCookie = process.env.QQMUSIC_REAL_COOKIE;
    const realUin = process.env.QQMUSIC_REAL_UIN;
    const smokeResults = { enabled: !!(realCookie && realUin), checks: [] };
    if (realCookie && realUin) {
      const headers = { 'X-QQMusic-Cookie': realCookie };
      const realVerify = await requestJson(baseUrl, '/api/qqmusic/verify-cookie', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cookie: realCookie }),
      });
      assert(realVerify.status === 200 && realVerify.body.success === true, 'real verify-cookie should succeed');

      const smokePlaylists = await requestJson(baseUrl, `/api/qqmusic/user/songlist?id=${encodeURIComponent(realUin)}`, { headers });
      assert(smokePlaylists.status === 200, 'smoke user/songlist should return 200');
      const smokePlaylistList = firstArray(
        smokePlaylists.body?.list,
        smokePlaylists.body?.data?.list,
        smokePlaylists.body?.data?.data?.playlists
      );
      assert(smokePlaylistList.length > 0, 'smoke user/songlist should return at least one playlist');

      const firstPlaylist = smokePlaylistList[0];
      const playlistId = firstPlaylist.dissid || firstPlaylist.id;
      const smokeSonglist = await requestJson(baseUrl, `/api/qqmusic/songlist?id=${encodeURIComponent(playlistId)}`, { headers });
      assert(smokeSonglist.status === 200, 'smoke songlist should return 200');
      const smokeSongs = firstArray(
        smokeSonglist.body?.cdlist?.[0]?.songlist,
        smokeSonglist.body?.data?.cdlist?.[0]?.songlist,
        smokeSonglist.body?.data?.data?.cdlist?.[0]?.songlist,
        smokeSonglist.body?.songlist,
        smokeSonglist.body?.data?.songlist
      );
      assert(smokeSongs.length > 0, 'smoke songlist should return songs');
      const smokeSongMid = pickSongMid(smokeSongs[0]);
      assert(smokeSongMid, 'smoke songlist should provide a songmid');

      const smokeSongUrl = await requestJson(baseUrl, `/api/qqmusic/song/url?id=${encodeURIComponent(smokeSongMid)}`, { headers });
      assert(smokeSongUrl.status === 200, 'smoke song/url should return 200');

      const smokeRadio = await requestJson(baseUrl, '/api/qqmusic/radio/songs?id=99', { headers });
      assert(smokeRadio.status === 200, 'smoke radio/songs should return 200');

      smokeResults.checks.push({ endpoint: '/api/qqmusic/verify-cookie', status: realVerify.status });
      smokeResults.checks.push({ endpoint: '/api/qqmusic/user/songlist', status: smokePlaylists.status, playlists: smokePlaylistList.length });
      smokeResults.checks.push({ endpoint: '/api/qqmusic/songlist', status: smokeSonglist.status, songs: smokeSongs.length });
      smokeResults.checks.push({ endpoint: '/api/qqmusic/song/url', status: smokeSongUrl.status });
      smokeResults.checks.push({ endpoint: '/api/qqmusic/radio/songs?id=99', status: smokeRadio.status });
    }

    console.log(JSON.stringify({
      local: {
        verifyCookieEmpty: emptyCookie.body,
        verifyCookieValid: validCookie.body,
        verifyCookieMissingUin: missingUinCookie.body,
        verifyCookieMissingAuth: missingAuthCookie.body,
        verifyCookieQQLoginOnly: qqLoginOnlyCookie.body,
        missingStatuses: Object.fromEntries(Object.entries(checks).map(([key, value]) => [key, value.status])),
      },
      live: liveResults,
      smoke: smokeResults,
    }, null, 2));
  } finally {
    await stopServer(server);
    try { fs.closeSync(serverOut); } catch {}
    try { fs.closeSync(serverErr); } catch {}
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
