# FastCDN — Lampa plugin

Standalone online-source plugin for [Lampa](https://github.com/yumata/lampa-source).
Resolves streams directly from fast public CDNs (no proxy).

## Install
Lampa → Settings → Extensions → Add plugin by URL:

```
https://cdn.jsdelivr.net/gh/tolipoff-git/lampa-fastcdn@latest/fastcdn.js
```

Install once — this URL is stable and always serves the latest release.

## Updates
The plugin updates itself: Lampa re-fetches every plugin on each app start, and
the plugin also checks `@latest` while running and reloads when a newer version is
live (never during playback). `@latest` resolves to the newest release tag, so a
fresh push (with a bumped `VERSION` and matching tag) is visible immediately — no
need to change the URL or reinstall.

To publish a release (repo owner):

```
./release.sh "fix: ..."   # commit + push + tag from VERSION + purge jsDelivr
```

## Source lookup cache
Successful source listings are cached for 45 seconds (up to 12 entries). Stream
URLs are still resolved when played. To disable or tune the cache:

```js
Lampa.Storage.set('fastcdn_cache_seconds', 0); // disabled; default 45, max 120
```

## Sources
- CDNVideoHub (VK CDN backend) — resolves HLS/MP4 streams directly from the CDN.
- Filmix (PRO+ supported) — matches search results by both localized title and
  `original_title` (falling back to searching by `original_title` when needed) to
  disambiguate homonyms; if CDNVideoHub is empty and all Filmix links are
  rightsholder-blocked (`abuse_`), displays an explicit diagnostic message
  noting whether PRO+ is active or missing/expired.

Sources that return no video are hidden; the CDN picker lists only sources that
actually have streams, ranked by response speed (fastest first).

## Track menu
Pressing a track opens a menu:
- **Смотреть в браузере** — play directly in Lampa's player.
- **Открыть в MPV (bridge)** — hand the stream to the desktop MPV bridge.

## MPV bridge
"Открыть в MPV" hands the direct stream URL to the desktop bridge
(`~/.local/bin/mpv-bridge`). The plugin calls the bridge's local endpoint
`http://127.0.0.1:12777/play` first — Chromium refuses to launch the `mpv://`
scheme without user activation (and rewrites it into `http://mpv//…`) — and
falls back to the `mpv://` scheme only on network errors (non-HTTP).

Direct MPV handoffs record Lampa watch history via the `fastcdn:mpv` event.

Settings:
- `fastcdn_mpv = false` — hide the MPV option (browser only).

```
Lampa.Storage.set('fastcdn_mpv', false);
```

Filmix links carry a quality template (`.../1080p_[,,1080,720,480,].mp4`);
the plugin expands it to a concrete quality for playback.

## Security boundary

This repository contains only the Lampa client plugin; there is no server-side
stream proxy. The local MPV bridge is a separate service and must validate its
own callers. `127.0.0.1:12777/play` is invoked via GET and receives an arbitrary
stream URL: bind only to loopback, reject untrusted browser origins, and require
explicit authorization or a short-lived nonce to prevent local cross-origin
invocation.
