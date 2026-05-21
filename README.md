# Echo Music

Echo Music is a personal music player built with React 19, Vite, Express 5, QQ Music API integration, direct audio playback, local offline caching, and an Apple Podcasts RSS feed for cached tracks.

## Features

- Online search, playlist, radio, lyric, and playback URL resolution through QQ Music.
- Single-player `/api/player` playback state with direct local-cache or QQ Music URL playback.
- Offline library backed by local audio files and a SQLite index.
- Podcast RSS feed at `/api/offline-library/podcast.xml`.
- Optional QQ Music Cookie binding for authenticated or higher-quality sources.

## Project Structure

```text
echo-music/
├─ server/
│  ├─ routes/               # HTTP routes: player, qqmusic, offline-library
│  ├─ services/             # playback, music-cache, podcast-feed
│  ├─ tests/                # server unit tests
├─ packages/
│  └─ qq-music-api/         # QQ Music API workspace package
├─ src/
│  ├─ hooks/                # React playback, polling, media-session hooks
│  ├─ components/           # Player, MusicPanel, OfflineLibrary
│  └─ store.ts              # Zustand app store
├─ scripts/                 # integration test scripts
├─ Dockerfile
└─ package.json
```

## Playback And Sharing

The main player uses direct audio URLs. Cached tracks play from `/api/offline-library/audio/:songmid`; online tracks use the resolved QQ Music playback URL. Each browser keeps an independent playback session through a local client id sent as `X-Echo-Client-Id`, so multiple visitors can use the player at the same time without overwriting each other's current song. Public sharing is supported for cached tracks through `/offline-library/:songmid`, with SEO metadata and the same direct cached audio endpoint. Online-only QQ Music URLs are not treated as stable public share links because they can be time-limited or cookie-dependent.

## Requirements

- Node.js 22+
- npm 10+

## Local Development

```bash
npm install
npm run dev
```

The development server listens on `http://localhost:3000` by default.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Server port |
| `NODE_ENV` | `development` | Runtime mode |
| `ECHO_MUSIC_STORAGE_DIR` | `server/storage` | Local cache and SQLite storage directory |
| `VITE_ALLOWED_HOSTS` | unset | Optional comma-separated host allowlist for the Vite dev server |

QQ Music cookies must be sent through the `X-QQMusic-Cookie` header or the `/api/qqmusic/verify-cookie` request body. Query-string cookies are ignored to avoid leaking credentials through URLs and logs.

## Commands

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

## Tests

| Layer | Command | Coverage |
| --- | --- | --- |
| Server unit tests | `npm run test:server` | Server service behavior |
| Player integration | `npm run test:integration` | `/api/player`, local cache playback, skip, route validation |
| QQ Music integration | `npm run test:integration:qqmusic` | QQ Music route validation and optional live smoke checks |

Live QQ Music checks are opt-in:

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

Persistent data:

- Audio cache: `/app/server/storage/music-cache/audio/`
- Cover cache: `/app/server/storage/music-cache/cover/`
- SQLite index: `/app/server/storage/music-cache/index.sqlite`

## Apple Podcasts

After songs are cached in the offline library, subscribe from iOS Podcasts using:

```text
http://{host}/api/offline-library/podcast.xml
```
