/**
 * HLS 集成测试
 * 覆盖：HLS 转码流程、文件生成、HTTP 路由、seek、skip、清理
 * 使用已保存的 QQ Music cookie 进行真实 API 调用。
 *
 * 用法:
 *   node scripts/hls-integration-test.cjs
 * 环境变量:
 *   PORT              测试服务端口（默认自动分配）
 *   SKIP_REAL_COOKIE  跳过需要真实 cookie 的测试
 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echo-hls-it-'));

// 从已保存的房间数据读取 cookie
let savedCookie = null;
const roomJsonPath = path.join(repoRoot, 'server', 'storage', 'rooms', 'a3cc0c19.json');
try {
    if (fs.existsSync(roomJsonPath)) {
        const roomData = JSON.parse(fs.readFileSync(roomJsonPath, 'utf-8'));
        if (roomData.hostCookie) {
            savedCookie = roomData.hostCookie;
        }
    }
} catch (e) {
    // ignore
}

let passed = 0;
let failed = 0;
const failures = [];

function assert(condition, msg) {
    if (condition) { passed++; return; }
    failed++;
    failures.push(msg);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function findPort(start = 3200) {
    for (let p = start; p < start + 50; p++) {
        const free = await new Promise(resolve => {
            const s = net.createServer();
            s.once('error', () => resolve(false));
            s.once('listening', () => { s.close(() => resolve(true)); });
            s.listen(p, '127.0.0.1');
        });
        if (free) return p;
    }
    throw new Error('No available port');
}

async function waitForServer(baseUrl, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`${baseUrl}/api/rooms`);
            if (res.ok) return;
        } catch {}
        await sleep(500);
    }
    throw new Error('Server did not start');
}

async function postJson(baseUrl, pathname, body) {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
}

async function fetchRaw(baseUrl, pathname) {
    const res = await fetch(`${baseUrl}${pathname}`);
    return { status: res.status, text: await res.text(), headers: res.headers };
}

function waitForSocket(socket, event, predicate = () => true, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            socket.off(event, handler);
            reject(new Error(`Timeout waiting for ${event}`));
        }, timeoutMs);
        const handler = (payload) => {
            try {
                if (!predicate(payload)) return;
                clearTimeout(timer);
                socket.off(event, handler);
                resolve(payload);
            } catch (e) { clearTimeout(timer); socket.off(event, handler); reject(e); }
        };
        socket.on(event, handler);
    });
}

async function ensureConnected(socket) {
    if (socket.connected) return;
    await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
    });
}

// ────────────────────────────────────────────────────────────────────────────
async function main() {
    console.log('=== HLS Integration Test ===\n');

    const port = process.env.PORT ? Number(process.env.PORT) : await findPort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const io = require('socket.io-client');

    // Copy cookie room file to test storage
    const testRoomsDir = path.join(storageDir, 'rooms');
    fs.mkdirSync(testRoomsDir, { recursive: true });
    if (savedCookie && fs.existsSync(roomJsonPath)) {
        const roomData = JSON.parse(fs.readFileSync(roomJsonPath, 'utf-8'));
        // Reset queue and currentSong for clean test
        roomData.queue = [];
        roomData.currentSong = null;
        roomData.users = [];
        roomData.isPlaying = false;
        roomData.currentTime = 0;
        roomData.playbackUpdatedAt = 0;
        roomData.lastSkipTime = undefined;
        fs.writeFileSync(path.join(testRoomsDir, 'a3cc0c19.json'), JSON.stringify(roomData, null, 2));
    }

    const serverOut = fs.openSync(path.join(repoRoot, 'hls-it-out.log'), 'a');
    const serverErr = fs.openSync(path.join(repoRoot, 'hls-it-err.log'), 'a');

    // Start production server
    const tsxBin = process.platform === 'win32'
        ? path.join(repoRoot, 'node_modules', '.bin', 'tsx.cmd')
        : path.join(repoRoot, 'node_modules', '.bin', 'tsx');
    const server = spawn(tsxBin, ['server/index.ts'], {
        cwd: repoRoot,
        shell: true,
        stdio: ['ignore', serverOut, serverErr],
        env: {
            ...process.env,
            PORT: String(port),
            NODE_ENV: 'production',
            ECHO_MUSIC_STORAGE_DIR: storageDir,
        },
    });

    const roomId = 'a3cc0c19';
    const hostName = 'TestHost';

    try {
        await waitForServer(baseUrl);
        console.log(`Server started on ${baseUrl}\n`);

        // ─── 1. Room endpoint accessible ──────────────────────────────────
        console.log('--- 1. Room endpoint accessible ---');
        const rooms = await (await fetch(`${baseUrl}/api/rooms`)).json();
        assert(Array.isArray(rooms.rooms || rooms), 'GET /api/rooms returns array');

        // ─── 2. Connect socket and join room ──────────────────────────────
        console.log('--- 2. Socket join with cookie room ---');
        const client = io(baseUrl, { transports: ['websocket'] });
        await ensureConnected(client);
        assert(client.connected, 'Socket connected');

        const statePromise = waitForSocket(client, 'room_state', s => s.id === roomId);
        client.emit('join_room', { roomId, userName: hostName, password: '' });
        const roomState = await statePromise;

        assert(roomState.id === roomId, `Room ID matches: ${roomState.id}`);
        assert(!!roomState.hasCookie, 'Room has cookie');
        assert(roomState.hostQQId === '529620852', 'QQ ID matches');

        // ─── 3. HLS status endpoint (no active song yet) ──────────────────
        console.log('--- 3. HLS status endpoint ---');
        let statusRes = await fetchRaw(baseUrl, `/api/hls/${roomId}/nonexistent/status`);
        assert(statusRes.status === 404, 'Status returns 404 for unknown songmid');

        // ─── 4. HLS routes security ───────────────────────────────────────
        console.log('--- 4. HLS route security ---');
        let badRoom = await fetchRaw(baseUrl, '/api/hls/nonexistent/001/index.m3u8');
        assert(badRoom.status === 404, 'Returns 404 for nonexistent room');

        let badSeg = await fetchRaw(baseUrl, `/api/hls/${roomId}/badmid/index.m3u8`);
        assert(badSeg.status === 404, 'Returns 404 for wrong songmid');

        let badFile = await fetchRaw(baseUrl, `/api/hls/${roomId}/badmid/etc_passwd`);
        assert(badFile.status >= 400, 'Rejects invalid segment filename');

        // ─── 5. Add song via search and play ──────────────────────────────
        console.log('--- 5. Add song and trigger HLS ---');

        // Search for a test song
        const searchRes = await (await fetch(
            `${baseUrl}/api/qqmusic/search?key=Jay%20Chou`)).json();

        // Search response can be an array or an object with list/data property
        let tracks = [];
        if (Array.isArray(searchRes)) tracks = searchRes;
        else if (Array.isArray(searchRes?.list)) tracks = searchRes.list;
        else if (Array.isArray(searchRes?.data?.list)) tracks = searchRes.data.list;
        else if (Array.isArray(searchRes?.data)) tracks = searchRes.data;

        tracks = tracks.filter(t => t && (t.songmid || t.mid));
        assert(tracks.length > 0, `Search returns tracks (found ${tracks.length})`);

        // Normalize track for add_song
        const testTrack = {
            ...tracks[0],
            songmid: tracks[0].songmid || tracks[0].mid,
            songname: tracks[0].songname || tracks[0].name || tracks[0].title,
        };
        assert(!!testTrack.songmid, `Test track has songmid: ${testTrack.songmid}`);

        // Add to queue - wait for room_state with playUrl (which arrives after URL resolution)
        const addSongStatePromise = waitForSocket(client, 'room_state',
            s => !!s.currentSong && !!s.currentSong.playUrl, 60000);
        client.emit('add_song', testTrack);
        const playState = await addSongStatePromise;

        assert(!!playState.currentSong, 'Current song after add_song');
        assert(!!playState.currentSong.playUrl, 'playUrl is set');
        assert(playState.currentSong.playUrl.startsWith('/api/hls/'),
            `playUrl is HLS URL: ${playState.currentSong.playUrl}`);

        // ─── 7. Wait for HLS transcode and verify files ───────────────────
        console.log('--- 7. Wait for HLS segments ---');
        const songmid = playState.currentSong.songmid;
        const hlsPath = `/api/hls/${roomId}/${songmid}/index.m3u8`;

        // Poll for m3u8 availability
        let m3u8Ready = false;
        for (let i = 0; i < 30; i++) {
            await sleep(1000);
            const m3u8Res = await fetchRaw(baseUrl, hlsPath);
            if (m3u8Res.status === 200) {
                m3u8Ready = true;
                assert(m3u8Res.text.includes('#EXTM3U'), 'm3u8 starts with #EXTM3U');
                assert(m3u8Res.text.includes('.ts'), 'm3u8 references .ts segments');
                assert(m3u8Res.headers.get('content-type')?.includes('mpegurl'),
                    'Content-Type is mpegurl');
                break;
            }
        }
        assert(m3u8Ready, 'HLS playlist becomes available within 30s');

        // ─── 8. Verify TS segments ────────────────────────────────────────
        console.log('--- 8. Verify TS segments ---');
        const m3u8Res = await fetchRaw(baseUrl, hlsPath);
        const segmentUrls = m3u8Res.text.split('\n')
            .filter(line => line.endsWith('.ts'))
            .slice(0, 3);

        assert(segmentUrls.length > 0, `m3u8 has at least one segment (found ${segmentUrls.length})`);

        for (const seg of segmentUrls) {
            const segRes = await fetchRaw(baseUrl, `/api/hls/${roomId}/${songmid}/${seg}`);
            assert(segRes.status === 200, `Segment ${seg} returns 200`);
            assert(segRes.headers.get('content-type')?.includes('MP2T'),
                `Segment ${seg} Content-Type is video/MP2T`);
        }

        // ─── 9. Verify files exist on disk ────────────────────────────────
        console.log('--- 9. Verify files on disk ---');
        // The HLS output dir is under os.tmpdir()/echo-hls/
        const hlsOutputBase = path.join(os.tmpdir(), 'echo-hls');
        const hlsSongDir = path.join(hlsOutputBase, roomId, songmid);
        assert(fs.existsSync(hlsSongDir), `HLS output dir exists: ${hlsSongDir}`);
        assert(fs.existsSync(path.join(hlsSongDir, 'index.m3u8')), 'index.m3u8 exists on disk');

        const tsFiles = fs.readdirSync(hlsSongDir).filter(f => f.endsWith('.ts'));
        assert(tsFiles.length > 0, `TS segment files exist on disk (found ${tsFiles.length})`);

        // ─── 10. HLS transcoder status ────────────────────────────────────
        console.log('--- 10. HLS transcoder status ---');
        // Query status for the CURRENT songmid (which is still playing)
        const statusAfter = await (await fetch(
            `${baseUrl}/api/hls/${roomId}/${playState.currentSong.songmid}/status`)).json();
        assert(statusAfter.hlsEnabled === true, `HLS is enabled (got ${JSON.stringify(statusAfter)})`);
        assert(typeof statusAfter.activeTranscoders === 'number',
            `activeTranscoders is a number (got ${JSON.stringify(statusAfter)})`);

        // ─── 11. Skip song - verify cleanup + new HLS ─────────────────────
        console.log('--- 11. Skip song and verify cleanup ---');
        const oldSongmid = songmid;
        const oldDir = hlsSongDir;

        // Skip - just skip and verify song changes (auto-play fills queue from radio)
        const skipStatePromise = waitForSocket(client, 'room_state',
            s => s.currentSong?.songmid !== oldSongmid && !!s.currentSong?.playUrl,
            60000);
        client.emit('skip_song');
        const skipState = await skipStatePromise;

        const newSongmid = skipState.currentSong.songmid;
        assert(newSongmid !== oldSongmid, `Song changed after skip (${oldSongmid.slice(-8)} → ${newSongmid.slice(-8)})`);
        assert(skipState.currentSong.playUrl.startsWith('/api/hls/'),
            'New song has HLS URL');

        // Wait for cleanup of old files
        for (let i = 0; i < 15; i++) {
            await sleep(1000);
            if (!fs.existsSync(oldDir)) break;
        }
        assert(!fs.existsSync(oldDir), 'Old HLS directory is cleaned up');

        // Wait for new song's HLS segments
        let newHlsReady = false;
        const newHlsPath = `/api/hls/${roomId}/${newSongmid}/index.m3u8`;
        for (let i = 0; i < 30; i++) {
            await sleep(1000);
            const res = await fetchRaw(baseUrl, newHlsPath);
            if (res.status === 200) { newHlsReady = true; break; }
        }
        assert(newHlsReady, 'New song HLS playlist available after skip');

        // ─── 12. Disconnect and verify cleanup ────────────────────────────
        console.log('--- 12. Disconnect cleanup ---');
        const newDir = path.join(hlsOutputBase, roomId, newSongmid);
        assert(fs.existsSync(newDir), 'New song dir exists before disconnect');

        client.disconnect();
        await sleep(3000);

        // After disconnect, room should have 0 users, triggering HLS cleanup
        for (let i = 0; i < 15; i++) {
            await sleep(1000);
            if (!fs.existsSync(newDir)) break;
        }
        assert(!fs.existsSync(newDir), 'HLS dir cleaned after disconnect');

        // ─── 13. Test: invalid segment file is rejected ───────────────────
        console.log('--- 13. Invalid segment file rejected ---');
        // Reconnect briefly
        const client2 = io(baseUrl, { transports: ['websocket'] });
        await ensureConnected(client2);
        const rejoinPromise = waitForSocket(client2, 'room_state', s => s.id === roomId);
        client2.emit('join_room', { roomId, userName: 'TestHost2', password: '' });
        await rejoinPromise;
        await sleep(500);

        let badSeg2 = await fetchRaw(baseUrl, `/api/hls/${roomId}/${newSongmid}/../../../etc_passwd`);
        assert(badSeg2.status >= 400, `Path traversal rejected (status ${badSeg2.status})`);

        let badSeg3 = await fetchRaw(baseUrl, `/api/hls/${roomId}/${newSongmid}/evil.exe`);
        assert(badSeg3.status >= 400, `Non-.ts segment rejected (status ${badSeg3.status})`);

        client2.disconnect();

        // ─── SUMMARY ──────────────────────────────────────────────────────
        console.log('\n========================================');
        console.log(`Total assertions: ${passed} passed, ${failed} failed`);
        if (failures.length > 0) {
            console.log('\nFailures:');
            failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
        }
        console.log('========================================');
        process.exit(failures.length > 0 ? 1 : 0);

    } catch (err) {
        console.error('\nTest error:', err.message);
        console.error(err.stack);
        process.exit(1);
    } finally {
        server.kill();
        try { fs.closeSync(serverOut); } catch {}
        try { fs.closeSync(serverErr); } catch {}
        // Clean up storage
        try { fs.rmSync(storageDir, { recursive: true, force: true }); } catch {}
    }
}

main();
