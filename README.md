# Echo Music

多人实时同步听歌房间应用。**React 19 + Vite 前端**，**Express 5 + Socket.IO 后端**，集成 QQ 音乐 API，支持 **HLS 实时推流**播放和离线曲库。

## 功能概览

- **多人房间** — 创建/加入房间，实时状态同步（播放进度、播放状态）
- **HLS 音频推流** — 服务端 FFmpeg 实时转码为 HLS (AAC 256k)，客户端 hls.js 播放
- **QQ 音乐集成** — 搜索、歌单、电台、歌词解析、播放链接获取
- **离线曲库** — 在线播放自动缓存音轨到本地，支持离线浏览和 HLS 播放
- **Apple Podcasts** — 离线曲库自动生成 Podcast RSS Feed，支持 iOS 后台播放
- **iOS 引导** — iOS 设备首页展示 Podcast 订阅引导
- **房主 Cookie** — 绑定 QQ 音乐 VIP Cookie，解锁高音质音源
- **降级兼容** — `HLS_ENABLED=false` 可回退到原生 `<audio>` 直链播放

## 项目结构

```text
echo-music/
├─ server/
│  ├─ routes/               # HTTP 路由 (room, qqmusic, offline-library, hls)
│  ├─ services/             # 业务服务 (playback, hls-transcoder, music-cache, podcast-feed)
│  ├─ socket/               # Socket.IO 事件处理
│  ├─ tests/                # 服务端单元测试
│  └─ hls-config.ts         # HLS 转码配置
├─ packages/
│  └─ qq-music-api/         # QQ 音乐 API 封装 (独立 workspace)
├─ src/
│  ├─ hooks/                # React Hooks (useRoomPlayerController, useRoomHlsController, useHlsPlayer)
│  ├─ components/           # UI 组件 (Player, MusicPanel, OfflineLibrary, RoomView)
│  └─ store.ts              # Zustand 全局状态
├─ scripts/                 # 集成测试脚本 (integration-test, hls-integration-test)
├─ .github/workflows/       # CI/CD (ci.yml, docker-image.yml)
├─ Dockerfile
└─ package.json
```

## HLS 推流架构

```
QQ Music CDN (FLAC) → axios 下载 → FFmpeg (AAC 256k → HLS segments)
                                                 ↓
客户端 hls.js ← MSE buffer ← index.m3u8 + stream_*.ts ← /api/hls/:roomId/:songmid/
```

关键特性：
- 实时转码，输出到 `os.tmpdir()/echo-hls/`，播放结束后自动清理
- 下载完成才广播 playUrl，避免客户端 404
- seek 时销毁旧 FFmpeg 并用 `-ss` 重启
- 离线曲库同样走 HLS 推流（从本地缓存文件转码）

## 环境要求

- Node.js 22+
- npm 10+
- **FFmpeg**（服务端转码必需）

## 本地开发

```bash
npm install
npm run dev         # http://localhost:3000
```

## 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | 服务端口 |
| `NODE_ENV` | `development` | 运行模式 |
| `HLS_ENABLED` | `true` | 是否启用 HLS 推流 |
| `HLS_AUDIO_BITRATE` | `256k` | AAC 编码比特率 (`128k`/`192k`/`256k`/`320k`) |
| `HLS_OUTPUT_DIR` | `os.tmpdir()/echo-hls` | HLS segment 临时目录 |
| `FFMPEG_PATH` | `ffmpeg` | FFmpeg 可执行文件路径 |
| `ECHO_MUSIC_STORAGE_DIR` | `server/storage` | 房间持久化和缓存存储目录 |

## Docker 部署

```bash
docker pull ghcr.io/veegn/echo-music:latest
docker run -d \
  --name echo-music \
  -p 3000:3000 \
  -v echo-music-data:/app/server/storage \
  ghcr.io/veegn/echo-music:latest
```

### Docker Compose

```yaml
services:
  echo-music:
    image: ghcr.io/veegn/echo-music:latest
    container_name: echo-music
    ports:
      - "3000:3000"
    volumes:
      - echo-music-data:/app/server/storage
    restart: unless-stopped

volumes:
  echo-music-data:
```

### 持久化

- 房间和 Cookie 数据：`/app/server/storage/rooms/`
- 离线曲库音频文件：`/app/server/storage/music-cache/audio/`
- SQLite 索引：`/app/server/storage/music-cache/index.sqlite`

## 常用命令

```bash
npm run dev                          # 开发模式启动
npm run build                        # 构建前端
npm run start                        # 生产模式启动
npm run lint                         # TypeScript 类型检查
npm run test:server                  # 服务端单元测试
npm run test:integration             # 通用集成测试
npm run test:integration:hls         # HLS 推流集成测试
npm run test:integration:qqmusic     # QQ Music API 集成测试
npm run test                          # 全部测试
```

## 测试体系

| 层级 | 命令 | 说明 |
|------|------|------|
| 服务端单元测试 | `test:server` | 播放控制、HLS 转码器、缓存服务 |
| 通用集成测试 | `test:integration` | 房间创建/加入、播放同步、socket 事件 |
| HLS 集成测试 | `test:integration:hls` | 下载→转码→m3u8→TS→skip→清理，使用真实 QQ Music Cookie |
| QQ Music 集成测试 | `test:integration:qqmusic` | API 调用验证、Cookie 持久化 |

## CI / CD

- **CI** (`ci.yml`): `master` / `release` 分支触发，运行类型检查 + 构建
- **Docker Image** (`docker-image.yml`): push 到 `master` / `release` 自动构建镜像并推送到 ghcr.io
  - `master` → tags: `latest`, `{sha}`, `v{version}`, `v{major.minor}`
  - `release` → tags: `{sha}`, `v{release-tag}`, `{release-tag%.*}`, `release`（从 `release/*` git tag 提取版本号）
  - 支持 `workflow_dispatch` 手动触发并指定自定义 tag

## Apple Podcasts 订阅

离线曲库缓存歌曲后，iOS 用户可通过 Podcasts App 订阅实现后台持续播放：

```
http://{host}/api/offline-library/podcast.xml
```

在 Apple Podcasts → 资料库 → 添加节目（通过URL）粘贴即可。
iOS 设备访问首页时会自动显示引导卡片。

## 子项目说明

`packages/qq-music-api` 独立维护 QQ 音乐 API 适配层，包含搜索、歌单、电台、歌词等完整测试和录制回放夹具。主项目通过 workspace 引用，不直接修改其内部逻辑。
