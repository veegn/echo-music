# Echo Music

Echo Music 是一个个人音乐播放器：前端使用 React 19 + Vite，后端使用 Express 5，集成 QQ 音乐搜索、歌单、电台、歌词、播放链接解析，并提供本地离线曲库和 Apple Podcasts RSS 订阅。

## 功能概览

- QQ 音乐搜索、歌单、电台、歌词和播放链接解析。
- 浏览器直连播放：本地缓存歌曲走 `/api/offline-library/audio/:songmid`，在线歌曲走解析后的 QQ 音乐播放 URL。
- 多人同时访问：每个浏览器生成独立 `clientId`，通过 `X-Echo-Client-Id` 隔离 `/api/player` 播放状态，互不覆盖当前歌曲。
- 本地缓存：播放在线歌曲后后台缓存音频、封面、歌词和 SQLite 索引。
- 同源封面与歌词接口：播放器封面走 `/api/offline-library/cover/:songmid`，歌词走 `/api/offline-library/lyrics/:songmid`，减少第三方资源隐私拦截告警。
- 自动续播：歌曲结束或点击下一首时，已绑定 Cookie 则随机播放默认电台歌曲；未绑定 Cookie 则随机播放本地离线曲库。
- 离线曲库分享：已缓存歌曲可通过 `/offline-library/:songmid` 分享，包含 SEO 元信息和本地音频播放。
- Apple Podcasts RSS：离线曲库自动生成 `/api/offline-library/podcast.xml`，可用于 iOS Podcasts 后台播放。
- QQ 音乐 Cookie：支持手动粘贴 Cookie 或扫码登录，解锁需要登录态的歌单、电台和高质量播放源。

## 运行截图

![Echo Music 主播放器界面](docs/images/echo-music-home.png)

## 当前播放架构

```text
浏览器播放器
  ├─ /api/player/play             # 按 clientId 解析并保存当前播放状态
  ├─ /api/player/status           # 当前浏览器自己的播放状态
  ├─ /api/player/skip             # 清理当前浏览器播放状态
  ├─ /api/offline-library/audio   # 本地缓存音频直连
  ├─ /api/offline-library/cover   # 本地封面缓存，未命中则下载 QQ 封面
  └─ /api/offline-library/lyrics  # 本地歌词缓存，未命中则拉取 QQ 歌词
```

项目已移除 HLS/FFmpeg 转码链路，当前实现不依赖 FFmpeg，也不使用 hls.js。

## 项目结构

```text
echo-music/
├─ server/
│  ├─ routes/               # player, qqmusic, offline-library
│  ├─ services/             # playback, music-cache, podcast-feed, qqmusic
│  └─ tests/                # 服务端单元测试
├─ packages/
│  └─ qq-music-api/         # QQ 音乐 API workspace 包
├─ src/
│  ├─ hooks/                # 播放、轮询、Media Session、离线随机播放 hooks
│  ├─ components/           # Player, MusicPanel, OfflineLibrary 等 UI
│  └─ store.ts              # Zustand 全局状态
├─ scripts/                 # 集成测试脚本
├─ Dockerfile
└─ package.json
```

## 本地开发

```bash
npm install
npm run dev
```

默认监听 `http://localhost:3000`。

改动服务端路由或缓存逻辑后，需要重启 `npm run dev`，否则浏览器可能还在访问旧后端进程。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 服务端口 |
| `NODE_ENV` | `development` | 运行模式 |
| `ECHO_MUSIC_STORAGE_DIR` | `server/storage` | 本地缓存和 SQLite 索引目录 |
| `ECHO_MUSIC_STORAGE_DRIVER` | 自动 (`s3`/`local`) | 存储驱动：`s3`（对象存储）或 `local`（本地磁盘） |
| `S3_ENDPOINT` | 未设置 | S3 兼容对象存储端点（如 `https://u3-asia.altare.global`） |
| `S3_REGION` | `us-east-1` | 对象存储区域（如 `asia`） |
| `S3_ACCESS_KEY_ID` | 未设置 | 对象存储 Access Key ID |
| `S3_SECRET_ACCESS_KEY` | 未设置 | 对象存储 Secret Access Key |
| `S3_BUCKET` | 未设置 | 对象存储 Bucket 名称（如 `echo-music-bucket`） |
| `S3_PREFIX` | `music-cache` | 对象存储 Key 前缀 |
| `S3_FORCE_PATH_STYLE` | 设端点时默认 `true` | 是否强制使用 Path-Style 地址 |
| `S3_SERVE_MODE` | `proxy` | `proxy`（同源服务端流式转发，支持 Range）或 `redirect`（302 到预签名 URL） |
| `S3_PRESIGN_EXPIRES_SECONDS` | `3600` | `redirect` 模式下预签名 URL 有效期（秒） |
| `S3_PUBLIC_BASE_URL` | 未设置 | 可选公网 CDN 基础地址 |
| `VITE_ALLOWED_HOSTS` | 未设置 | Vite dev server 允许访问的 host 白名单，逗号分隔 |

可将以上环境变量写入根目录 `.env`（参考 `.env.example`，`.env*` 已被 `.gitignore` 和 `.dockerignore` 忽略）。

QQ 音乐 Cookie 只能通过 `X-QQMusic-Cookie` 请求头或 `/api/qqmusic/verify-cookie` 请求体传递。服务端会忽略 query string 中的 Cookie，避免凭据进入 URL、日志和浏览器历史。

## 音乐资源存储（本地磁盘 / S3 对象存储）

当配置 `S3_ENDPOINT`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY` 与 `S3_BUCKET`（或设置 `ECHO_MUSIC_STORAGE_DRIVER=s3`）时，音频、封面、歌词、Podcast 转码 MP3 以及曲库元数据快照会自动存储到 S3 兼容对象存储：

```text
{S3_BUCKET}/{S3_PREFIX}/
├─ audio/         # 音频文件
├─ cover/         # 封面文件（按 songmid 或 albummid 存储）
├─ lyric/         # 歌词 JSON
├─ podcast-audio/ # Podcast MP3 转码音频
└─ meta/          # 曲目元数据快照 JSON（支持跨实例重建索引）
```

本地仍保留轻量级 `index.sqlite`（位于 `ECHO_MUSIC_STORAGE_DIR/music-cache/index.sqlite`）用于高速分页搜索和统计；若新环境启动时本地索引为空，服务会自动从对象存储中的 `meta/` 与 `audio/` 恢复曲库索引。

未配置对象存储时，默认回退到本地缓存目录：

```text
server/storage/music-cache/
├─ audio/       # 音频文件
├─ cover/       # 封面文件，包括按 songmid 或 album id 缓存的封面
├─ lyric/       # 歌词 JSON
└─ index.sqlite # 离线曲库索引
```

缓存写入策略：

- 在线播放成功后，服务端后台执行缓存任务。
- 如果歌曲已经存在本地音频，播放会优先返回 `/api/offline-library/audio/:songmid`。
- 封面接口优先读本地缓存，未命中且提供 `albummid` 时尝试下载 QQ 音乐封面。
- 歌词接口优先读本地 JSON，未命中时拉取 QQ 音乐歌词并写入本地。
- 删除或重新缓存离线歌曲时，会同步清理对应音频、封面和歌词。

## 分享方案

稳定分享只针对已缓存歌曲：

```text
http://{host}/offline-library/{songmid}
```

该页面使用本地缓存音频和封面，适合公开分享。在线 QQ 音乐播放 URL 可能有时效、登录态或 Cookie 依赖，不作为稳定公开分享链接。

## 自动续播

播放器的 `ended` 事件和“下一首”按钮使用同一套续播逻辑：

- 已绑定 QQ 音乐 Cookie：请求 `/api/qqmusic/radio/songs?id=99`，随机播放一首默认电台歌曲。
- 未绑定 Cookie：从 `/api/offline-library/tracks` 随机选择本地缓存歌曲播放。
- 电台加载失败会停止当前播放并提示错误。
- 本地曲库为空时会提示暂无可播放音乐。

## 常用命令

```bash
npm run dev
npm run build
npm run start
npm run lint
npm run test:server
npm run test:integration
npm run test:integration:qqmusic
npm run test
```

## 测试

| 层级 | 命令 | 覆盖内容 |
| --- | --- | --- |
| 类型检查 | `npm run lint` | TypeScript `--noEmit` |
| 服务端单测 | `npm run test:server` | 播放服务、本地缓存直连、多 client 状态隔离 |
| 通用集成测试 | `npm run test:integration` | `/api/player`、本地缓存播放、跳过、离线音频接口 |
| QQ 音乐集成测试 | `npm run test:integration:qqmusic` | QQ 音乐路由参数校验和可选 live smoke |

真实 QQ 音乐 live 检查默认关闭，可显式开启：

```bash
QQMUSIC_LIVE=1 npm run test:integration:qqmusic
QQMUSIC_REAL_COOKIE="..." QQMUSIC_REAL_UIN="..." npm run test:integration:qqmusic
```

## Docker

```bash
docker pull ghcr.io/veegn/echo-music:latest
docker run -d \
  --name echo-music \
  -p 3000:3000 \
  -v echo-music-data:/app/server/storage \
  ghcr.io/veegn/echo-music:latest
```

容器内持久化目录：

```text
/app/server/storage/music-cache/audio/
/app/server/storage/music-cache/cover/
/app/server/storage/music-cache/lyric/
/app/server/storage/music-cache/index.sqlite
```

## Apple Podcasts

离线曲库已有缓存歌曲后，可以在 iOS Podcasts App 中添加订阅：

```text
http://{host}/api/offline-library/podcast.xml
```

RSS 中的音频和封面均来自本服务端缓存接口。
