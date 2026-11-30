const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const repoRoot = path.resolve(__dirname, '..');
const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-music-it-'));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findAvailablePort(startPort = 3100) {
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
  throw new Error('Could not find an available port for integration tests');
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
  return { status: response.status, body, headers: response.headers };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function writeTinyWav(filePath) {
  const sampleRate = 8000;
  const seconds = 1;
  const samples = sampleRate * seconds;
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((i / sampleRate) * Math.PI * 2 * 440) * 12000);
    buffer.writeInt16LE(value, 44 + i * 2);
  }
  fs.writeFileSync(filePath, buffer);
}

function seedCachedTrack(songmid = 'cached-integration-song') {
  const cacheRoot = path.join(storageDir, 'music-cache');
  const audioDir = path.join(cacheRoot, 'audio');
  const coverDir = path.join(cacheRoot, 'cover');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(coverDir, { recursive: true });
  const audioPath = path.join(audioDir, `${songmid}.wav`);
  writeTinyWav(audioPath);

  const db = new Database(path.join(cacheRoot, 'index.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS cached_tracks (
      songmid TEXT PRIMARY KEY,
      songname TEXT NOT NULL,
      singer TEXT NOT NULL,
      albumname TEXT NOT NULL,
      albummid TEXT NOT NULL,
      intro TEXT NOT NULL,
      audio_source_url TEXT NOT NULL,
      audio_local_path TEXT NOT NULL,
      audio_size INTEGER NOT NULL DEFAULT 0,
      duration INTEGER NOT NULL DEFAULT 0,
      cover_source_url TEXT NOT NULL,
      cover_local_path TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      cached_at TEXT NOT NULL,
      last_played_at TEXT NOT NULL
    );
  `);
  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR REPLACE INTO cached_tracks (
      songmid, songname, singer, albumname, albummid, intro,
      audio_source_url, audio_local_path, audio_size, duration,
      cover_source_url, cover_local_path, requested_by, cached_at, last_played_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    songmid,
    'Cached Integration Song',
    'Integration Tester',
    'Integration Album',
    'integration-album',
    '',
    'fixture://cached-integration-song.wav',
    audioPath,
    fs.statSync(audioPath).size,
    1,
    '',
    '',
    'Integration',
    now,
    now
  );
  db.close();
  return songmid;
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
  const songmid = seedCachedTrack();
  const port = process.env.PORT ? Number(process.env.PORT) : await findAvailablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverOut = fs.openSync(path.join(repoRoot, 'integration-test.out.log'), 'a');
  const serverErr = fs.openSync(path.join(repoRoot, 'integration-test.err.log'), 'a');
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
    const clientAHeaders = { 'X-Echo-Client-Id': 'integration-client-a' };
    const clientBHeaders = { 'X-Echo-Client-Id': 'integration-client-b' };
    const roomHeaders = { 'X-Echo-Room-Id': 'integration-room-1' };
    const otherRoomHeaders = { 'X-Echo-Room-Id': 'integration-room-2' };

    const initialStatus = await requestJson(baseUrl, '/api/player/status', { headers: clientAHeaders });
    assert(initialStatus.status === 200, 'player status should return 200');
    assert(initialStatus.body.currentSong === null, 'initial player status should have no current song');

    const badPlay = await requestJson(baseUrl, '/api/player/play', {
      method: 'POST',
      headers: { ...clientAHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ songname: 'Missing songmid' }),
    });
    assert(badPlay.status === 400, 'play without songmid should return 400');

    // Standalone playback without roomId must remain isolated per clientId
    const standalonePlay = await requestJson(baseUrl, '/api/player/play', {
      method: 'POST',
      headers: { ...clientAHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        songmid,
        songname: 'Cached Integration Song',
        singer: 'Integration Tester',
        albumname: 'Integration Album',
        albummid: 'integration-album',
      }),
    });
    assert(standalonePlay.status === 200, `standalone cached play should return 200, got ${standalonePlay.status}`);
    assert(standalonePlay.body.playUrl === `/api/offline-library/audio/${songmid}`, 'cached play should use direct cached audio URL');

    const standaloneClientBStatus = await requestJson(baseUrl, '/api/player/status', { headers: clientBHeaders });
    assert(standaloneClientBStatus.body.currentSong === null, 'standalone play should not leak to other clients without roomId');

    // Explicit Listen-Together room playback
    const play = await requestJson(baseUrl, '/api/player/play', {
      method: 'POST',
      headers: { ...clientAHeaders, ...roomHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        songmid,
        songname: 'Cached Integration Song',
        singer: 'Integration Tester',
        albumname: 'Integration Album',
        albummid: 'integration-album',
      }),
    });
    assert(play.status === 200, `cached room play should return 200, got ${play.status}`);
    assert(play.body.playUrl === `/api/offline-library/audio/${songmid}`, 'cached play should use direct cached audio URL');
    assert(play.body.song?.playQuality === 'local-cache', 'cached play should mark local-cache quality');

    const audio = await fetch(`${baseUrl}${play.body.playUrl}`);
    assert(audio.status === 200, 'direct cached audio should be streamable');

    const playingStatus = await requestJson(baseUrl, '/api/player/status', { headers: { ...clientAHeaders, ...roomHeaders } });
    assert(playingStatus.body.currentSong?.songmid === songmid, 'room status should expose current song after play');

    const otherClientStatus = await requestJson(baseUrl, '/api/player/status', { headers: { ...clientBHeaders, ...roomHeaders } });
    assert(otherClientStatus.body.currentSong?.songmid === songmid, 'other client in same room should preview room current song');
    assert(otherClientStatus.body.previewOnly === true, 'other client in room should only preview before local play');
    assert(otherClientStatus.body.playing === false, 'other client in room should not auto-play room current song');

    const otherRoomStatus = await requestJson(baseUrl, '/api/player/status', { headers: { ...clientBHeaders, ...otherRoomHeaders } });
    assert(otherRoomStatus.body.currentSong === null, 'different room should remain isolated');

    const heartbeatA = await requestJson(baseUrl, '/api/player/heartbeat', {
      method: 'POST',
      headers: { ...clientAHeaders, ...roomHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ listening: true, previewOnly: false }),
    });
    assert(heartbeatA.status === 200, 'heartbeat should return 200');

    const heartbeatB = await requestJson(baseUrl, '/api/player/heartbeat', {
      method: 'POST',
      headers: { ...clientBHeaders, ...roomHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ listening: false, previewOnly: true }),
    });
    assert(heartbeatB.body.presence?.online === 2, 'presence should count both clients online in room');
    assert(heartbeatB.body.presence?.listening === 1, 'presence should count one listening client in room');
    assert(heartbeatB.body.presence?.previewing === 1, 'presence should count one previewing client in room');

    const skip = await requestJson(baseUrl, '/api/player/skip', {
      method: 'POST',
      headers: { ...clientBHeaders, ...roomHeaders },
    });
    assert(skip.status === 200 && skip.body.success === true, 'skip should succeed');

    const afterOtherClientSkip = await requestJson(baseUrl, '/api/player/status', { headers: { ...clientAHeaders, ...roomHeaders } });
    assert(afterOtherClientSkip.body.currentSong?.songmid === songmid, 'other client skip should not clear room host song');

    const ownSkip = await requestJson(baseUrl, '/api/player/skip', {
      method: 'POST',
      headers: { ...clientAHeaders, ...roomHeaders },
    });
    assert(ownSkip.status === 200 && ownSkip.body.success === true, 'own client skip should succeed');

    const skippedStatus = await requestJson(baseUrl, '/api/player/status', { headers: { ...clientAHeaders, ...roomHeaders } });
    assert(skippedStatus.body.currentSong === null, 'room status should clear current song after host skip');

    const missingAudio = await requestJson(baseUrl, '/api/offline-library/audio/missing-song');
    assert(missingAudio.status === 404, 'missing cached audio should return 404');

    console.log(JSON.stringify({
      player: {
        initialStatus: initialStatus.status,
        badPlayStatus: badPlay.status,
        standaloneIsolated: standaloneClientBStatus.body.currentSong === null,
        playUrl: play.body.playUrl,
        otherClientPreviewOnly: otherClientStatus.body.previewOnly === true,
        otherRoomIsolated: otherRoomStatus.body.currentSong === null,
        presence: heartbeatB.body.presence,
        ownSkipStatus: ownSkip.status,
      },
      offlineLibrary: {
        missingAudioStatus: missingAudio.status,
      },
    }, null, 2));
  } finally {
    await stopServer(server);
    try { fs.closeSync(serverOut); } catch {}
    try { fs.closeSync(serverErr); } catch {}
    try { fs.rmSync(storageDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
