# TubeGrab v1.2.0 — SiriusXM Support

## What was added

Download audio from SiriusXM on-demand episode pages (e.g.
`https://www.siriusxm.com/player/episode-audio/entity/<uuid>`) as MP3 (or any
of the existing output formats), using your own SiriusXM subscription.

## Why yt-dlp alone could not do this

- yt-dlp has no SiriusXM extractor; the player is a JS SPA behind Akamai bot
  management.
- The audio is served as **AES-128 encrypted HLS**. The decryption key comes
  from an authenticated API endpoint and is wrapped in JSON, so neither the
  manifest nor the key are usable by yt-dlp without help.
- The embedded Electron browser is fingerprinted by Akamai (Bot Manager) and
  gets its dynamic requests silently dropped, regardless of header spoofing.

## How it works (final architecture)

1. **Download starts in your real Edge browser.** TubeGrab spawns Edge with a
   dedicated profile (`%APPDATA%\TubeGrab\sxm-browser-profile`), remote
   debugging enabled, at the episode URL. Your normal Edge profile is not
   touched. Fingerprinting is a non-issue because it is a real browser.
2. **You sign in (once) and press Play.** The session persists in the
   dedicated profile for future downloads. TubeGrab exports the session
   cookies via the debug protocol for yt-dlp.
3. **Passive capture over the debug protocol.** TubeGrab observes Edge's
   network traffic (read-only) to find:
   - the HLS manifest URL (`aod-*.streaming.siriusxm.com/v1/<signed token>`)
   - the variant playlist body (reveals the AES-128 key URI and format)
   - the key request, which carries the player's `Authorization: Bearer`
     header
   - a sample real segment request (its headers are mirrored to yt-dlp)
4. **Edge's player is paused** so yt-dlp is the sole consumer of the playback
   session (SiriusXM enforces single consumption; dual consumption caused
   401s and killed Edge's audio).
5. **Local rewrite layer** (`http://127.0.0.1:<port>`):
   - serves a rewritten variant playlist with fragment URLs absolutized and
     the `#EXT-X-KEY` URI pointed at the local proxy
   - `/key` fetches the real key from `api.edge-gateway.siriusxm.com` using
     the player's captured headers, parses the JSON envelope
     (`{"keyId":...,"key":"<base64>"}`), and returns the raw decoded AES key
     bytes that yt-dlp's HLS downloader expects
6. **yt-dlp** downloads and decrypts the fragments (native HLS), converts to
   MP3 with the user's format/quality settings, embeds metadata, and reports
   progress through the normal app UI. The local server shuts down when the
   job ends.

## Authentication

- Credentials are entered only on the real siriusxm.com sign-in page inside
  the spawned Edge window. TubeGrab never sees the password.
- Session cookies are exported to `%APPDATA%\TubeGrab\siriusxm-cookies.txt`
  and reused automatically on later downloads.
- "SXM log out" clears the cookies, the dedicated profile, and the embedded
  session partition.

## Start position

The player auto-resumes at the last listened position. During the first 30
seconds after the window opens, TubeGrab seeks the player back to 0:00 so the
captured session starts at the beginning. The playlist is `PLAYLIST-TYPE:VOD`
starting at media sequence 0, so the download always covers the full episode.

## Metadata sidecar files

Written next to the output media:

- `<name>.fragments.tsv` — fragment index: sequence, start offset (seconds),
  program date/time, duration, fragment filename.
- `<name>.lookaround.json` — raw SiriusXM channel metadata (lookAround API
  responses) captured during playback. Intended as the data source for
  per-track splitting (song boundaries) in a future revision.

## Files changed

- `main.js` — SiriusXM URL detection, Edge-based capture
  (`captureSiriusViaBrowser`), local key/playlist server, yt-dlp handoff
  (`buildSiriusArgs`, `monitorYtDlpChild` shared with YouTube), login
  fallback window, IPC handlers (`sxm:login-open`, `sxm:auth-get`,
  `sxm:auth-clear`), cancel integration, progress parser fix.
- `preload.js` — SiriusXM APIs and events exposed to the renderer.
- `index.html` — SiriusXM status chip, sign-in/out buttons, login modal,
  updated labels.
- `renderer.js` — chip rendering, modal flow, status handling.
- `sxm-stealth.js` — preload presenting a consistent Chrome identity for the
  embedded fallback windows (not used on the Edge path).
- `package.json` — version 1.2.0, description; Electron upgraded 33 → 43
  (Chromium 130 → 150).

## Usage

1. Paste a `siriusxm.com/player/...` URL and click Download.
2. Edge opens at the episode page. Sign in if asked (persists).
3. Press Play. Within ~2 seconds the handoff fires and the download runs in
   TubeGrab. Edge can be closed once progress is moving.

## Known limitations

- The captured playlist is the `variant_full` stream; its length can exceed
  the 35-minute episode marker shown in the player UI (SiriusXM packages the
  episode inside a longer file). Per-song splitting is planned using the
  captured lookAround metadata.
- If Edge is not installed, the fallback is the embedded-browser flow, which
  SiriusXM's bot management may block.
- Widevine-protected content would not be downloadable (these episodes are
  AES-128 HLS, not Widevine).

## Diagnostics

Everything is logged to `%APPDATA%\TubeGrab\sxm-capture-debug.log`:
spawn commands, attach events, every request, media candidates with full
headers, key/manifest bodies, the complete yt-dlp command line, all yt-dlp
output, and exit codes. Screenshots/page snapshots were used during
development.
