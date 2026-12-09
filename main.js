const { app, BrowserWindow, ipcMain, dialog, session } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const WebSocket = require('ws');
const { checkForUpdate: checkYtDlpRelease, pruneStaleManaged } = require('./ytdlp-updater');

const RESOURCES_BIN = app.isPackaged
  ? path.join(process.resourcesPath, 'bin')
  : path.join(__dirname, 'resources', 'bin');

// Updated yt-dlp builds land here; the bundled copy in RESOURCES_BIN is never
// written to, so a reinstall always restores a known-good baseline.
const MANAGED_BIN = () => path.join(app.getPath('userData'), 'bin');

let mainWindow = null;
let ytdlpPath = null;
let activeJob = null;
let pendingRetryJob = null;
let loginWindow = null;
let sxmLoginWindow = null;
let pendingSxmJob = null;

const LOGIN_PARTITION = 'persist:youtube-login';
const SXM_LOGIN_PARTITION = 'persist:siriusxm-login';
const LOGIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const LOGIN_ACCOUNT_URL =
  'https://accounts.google.com/AccountChooser?service=youtube&continue=https%3A%2F%2Fwww.youtube.com&hl=en';
const ACCOUNT_NAME_EXPR = `
(async () => {
  try {
    const avatar = document.querySelector('ytd-topbar-menu-button-renderer #avatar-btn');
    if (avatar) {
      avatar.click();
      await new Promise((r) => setTimeout(r, 1500));
      const el =
        document.querySelector('ytd-active-account-header-renderer #account-name') ||
        document.querySelector('ytd-account-item-renderer #account-name');
      const name = el ? el.textContent.trim() : null;
      const closeBtn = document.querySelector('ytd-multi-page-menu-renderer tp-yt-paper-icon-button, ytd-popup-container yt-icon-button');
      if (closeBtn) closeBtn.click();
      if (name) return name;
    }
    const yt = window.ytcfg || {};
    const ver = (yt.data_ && yt.data_.INNERTUBE_CLIENT_VERSION) || '2.20240101.00.00';
    const key = yt.data_ && yt.data_.INNERTUBE_API_KEY;
    const res = await fetch('/youtubei/v1/account/accounts_list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion: ver, hl: 'en', gl: 'US' } },
        key: key || undefined
      })
    });
    const j = await res.json();
    const sec = j && j.contents && j.contents[0] && j.contents[0].accountSectionRenderer;
    const items = (sec && sec.contents) || [];
    for (const it of items) {
      const acc = it && it.accountItemRenderer;
      if (acc) {
        const n = (acc.accountName && acc.accountName.simpleText) || (acc.channelName && acc.channelName.simpleText);
        if (n) return n;
      }
    }
    return null;
  } catch (e) {
    return null;
  }
})()
`;

app.commandLine.appendSwitch('user-agent', LOGIN_UA);

const SXM_URL_PATTERN = /^https:\/\/(www\.)?siriusxm\.com\/player\//i;
const SXM_SIGNIN_URL = 'https://www.siriusxm.com/player/login';
const SXM_AUTH_COOKIE_NAMES = ['SXMAUTHNEW', 'SXMAKTOKEN', 'SXMDATA'];
const SXM_MEDIA_PRIORITY = [
  { re: /\.m3u8(?:[?#]|$)/i, kind: 'hls' },
  { re: /\.mpd(?:[?#]|$)/i, kind: 'dash' },
  { re: /\.m4a(?:[?#]|$)/i, kind: 'file' },
  { re: /\.mp3(?:[?#]|$)/i, kind: 'file' },
  { re: /\.mp4(?:[?#]|$)/i, kind: 'file' }
];
const SXM_CAPTURE_TIMEOUT_MS = 90000;

function isSiriusUrl(url) {
  return SXM_URL_PATTERN.test(String(url || '').trim());
}

// Venevision Play (Univtec/Immergo platform). yt-dlp has no extractor, but the
// public API returns plain, DRM-free HLS master URLs for free content. We resolve
// a series or episode into a playlist info JSON of url_transparent entries (so
// yt-dlp's generic HLS extractor runs with our titles) and pass it via
// --load-info-json. --no-clean-info-json is required or yt-dlp strips `entries`.
const VV_URL_PATTERN = /^https?:\/\/(?:www\.)?venevisionplay\.com\/(serie|vod)\/([a-f0-9]{24})(?:[/?#]|$)/i;
const VV_API_BASE = 'https://insight-api-shared.univtec.com/interface/pages/';
const VV_API_HEADERS = {
  platform: 'web',
  'x-device-type': 'web',
  'x-tenant-id': 'venevision',
  'User-Agent': LOGIN_UA
};

function isVenevisionUrl(url) {
  return VV_URL_PATTERN.test(String(url || '').trim());
}

async function vvApi(pathPart) {
  const res = await fetch(VV_API_BASE + pathPart, {
    headers: VV_API_HEADERS,
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error('Venevision Play API returned HTTP ' + res.status + ' for ' + pathPart);
  const data = await res.json();
  return Array.isArray(data) ? data[0] : data;
}

function vvIsPlayable(ep) {
  return !!(ep && ep.videoUrl && ep.authorized !== false);
}

function vvEntry(ep, seriesTitle) {
  const name = String(ep.title || ep.id).trim();
  const title =
    seriesTitle && !name.toLowerCase().startsWith(seriesTitle.toLowerCase()) ? seriesTitle + ' - ' + name : name;
  return {
    _type: 'url_transparent',
    ie_key: 'Generic',
    url: ep.videoUrl,
    id: ep.id,
    title,
    series: seriesTitle || undefined,
    episode: name,
    description: ep.description || undefined,
    thumbnail: ep.image || undefined,
    webpage_url: 'https://www.venevisionplay.com/vod/' + ep.id
  };
}

async function resolveVenevision(url, playlist) {
  const m = String(url || '').trim().match(VV_URL_PATTERN);
  if (!m) throw new Error('Not a Venevision Play URL.');
  const kind = m[1].toLowerCase();
  const id = m[2].toLowerCase();

  if (kind === 'vod') {
    const ep = await vvApi('vod/' + id);
    if (!ep || !ep.id) throw new Error('Venevision Play episode not found.');
    if (!vvIsPlayable(ep)) {
      throw new Error('This Venevision Play episode is not available for free viewing.');
    }
    const entry = vvEntry(ep, ep.mainProgram ? String(ep.mainProgram).trim() : null);
    return { url, kind, id, title: entry.title, skipped: 0, entries: [entry] };
  }

  const serie = await vvApi('series/' + id);
  if (!serie || !serie.id) throw new Error('Venevision Play series not found.');
  const seen = new Set();
  const all = [];
  for (const season of serie.seasons || []) {
    for (const ep of season.episodes || []) {
      if (!ep || !ep.id || seen.has(ep.id)) continue;
      seen.add(ep.id);
      all.push(ep);
    }
  }
  const playable = all.filter(vvIsPlayable);
  if (!playable.length) throw new Error('"' + serie.title + '" has no free episodes to download.');
  if (!playlist) {
    throw new Error(
      '"' + serie.title + '" is a series page with ' + playable.length +
        ' episodes. Tick "Treat URL as playlist" to download all of them, or paste a single episode link (venevisionplay.com/vod/...).'
    );
  }
  return {
    url,
    kind,
    id,
    title: serie.title,
    skipped: all.length - playable.length,
    entries: playable.map((ep) => vvEntry(ep, serie.title))
  };
}

function writeVenevisionInfoJson(resolved) {
  const dir = path.join(app.getPath('userData'), 'venevision');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, resolved.id + '-' + Date.now() + '.info.json');
  const info = {
    _type: 'playlist',
    id: resolved.id,
    title: resolved.title,
    extractor: 'venevisionplay',
    extractor_key: 'VenevisionPlay',
    webpage_url: resolved.url,
    entries: resolved.entries
  };
  fs.writeFileSync(file, JSON.stringify(info), 'utf8');
  return file;
}

const AGE_GATE_PATTERNS = [
  /sign in to confirm your age/i,
  /confirm your age/i,
  /age.?restricted/i,
  /only available to logged.?in users/i,
  /log in to watch/i
];

const configPath = () => path.join(app.getPath('userData'), 'config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return {};
  }
}

function saveConfig(patch) {
  const cfg = { ...loadConfig(), ...patch };
  try {
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
  } catch {}
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 880,
    height: 760,
    minWidth: 680,
    minHeight: 600,
    backgroundColor: '#17171a',
    autoHideMenuBar: true,
    title: 'TubeGrab by suteny0r',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.loadFile('index.html');
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) {
      require('electron').shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function bundledYtDlp() {
  const p = path.join(RESOURCES_BIN, 'yt-dlp.exe');
  return fs.existsSync(p) ? p : null;
}

function managedYtDlp() {
  const p = path.join(MANAGED_BIN(), 'yt-dlp.exe');
  return fs.existsSync(p) ? p : null;
}

function findYtDlpIn(dir, depth) {
  if (!dir || !fs.existsSync(dir)) return null;
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  try {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      let s;
      try {
        s = fs.statSync(full);
      } catch {
        continue;
      }
      if (s.isFile() && entry.toLowerCase() === 'yt-dlp.exe') return full;
    }
    if (depth > 0) {
      for (const entry of fs.readdirSync(dir)) {
        if (entry === 'node_modules') continue;
        const full = path.join(dir, entry);
        let s;
        try {
          s = fs.statSync(full);
        } catch {
          continue;
        }
        if (s.isDirectory()) {
          const found = findYtDlpIn(full, depth - 1);
          if (found) return found;
        }
      }
    }
  } catch {}
  return null;
}

function resolveSystemYtDlp() {
  const dirs = [];
  const pyenvRoot = process.env.PYENV_ROOT || path.join(os.homedir(), '.pyenv', 'pyenv-win');
  const versions = path.join(pyenvRoot, 'versions');
  if (fs.existsSync(versions)) {
    try {
      for (const v of fs.readdirSync(versions)) dirs.push(path.join(versions, v, 'Scripts'));
    } catch {}
  }
  dirs.push(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python'));
  dirs.push(path.join(process.env.APPDATA || '', 'Python'));
  dirs.push(path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WindowsApps'));
  dirs.push('C:\\Python313', 'C:\\Python312', 'C:\\Python311', 'C:\\Python310', 'C:\\Python39');
  for (const d of dirs) {
    const found = findYtDlpIn(d, 2);
    if (found) return found;
  }
  return null;
}

function resolveYtDlp() {
  const cached = loadConfig().ytdlpPath;
  if (cached && fs.existsSync(cached)) return cached;
  const managed = managedYtDlp();
  if (managed) return managed;
  const bundled = bundledYtDlp();
  if (bundled) return bundled;
  const system = resolveSystemYtDlp();
  if (system) return system;
  return null;
}

function bundledFfmpegDir() {
  const p = path.join(RESOURCES_BIN, 'ffmpeg.exe');
  return fs.existsSync(p) ? RESOURCES_BIN : null;
}

function ytdlpEnv() {
  return {
    ...process.env,
    PATH: RESOURCES_BIN + ';' + (process.env.PATH || '')
  };
}

let ytdlpUpdateInFlight = false;

// YouTube rotates its player challenge every few weeks and a stale yt-dlp
// starts returning HTTP 403 on the media fetch, so check for a newer build.
async function runYtDlpUpdateCheck(force) {
  if (ytdlpUpdateInFlight) return { status: 'skipped', reason: 'already running' };
  if (activeJob) return { status: 'skipped', reason: 'download in progress' };

  const cfg = loadConfig();
  if (cfg.ytdlpAutoUpdate === false && !force) {
    return { status: 'skipped', reason: 'auto-update disabled' };
  }
  if (cfg.ytdlpPath && fs.existsSync(cfg.ytdlpPath) && !force) {
    // The user pointed us at their own yt-dlp; leave it under their control.
    return { status: 'skipped', reason: 'using a manually selected yt-dlp' };
  }

  ytdlpUpdateInFlight = true;
  let result;
  try {
    result = await checkYtDlpRelease({
      installDir: MANAGED_BIN(),
      currentPath: ytdlpPath || resolveYtDlp(),
      spawn,
      force,
      lastCheckedAt: cfg.ytdlpCheckedAt,
      log: (m) => sxmDebug('[yt-dlp-update] ' + m)
    });
  } catch (err) {
    result = { status: 'failed', error: err.message };
  } finally {
    ytdlpUpdateInFlight = false;
  }

  sxmDebug('[yt-dlp-update] ' + JSON.stringify(result));

  if (result.status === 'updated') {
    ytdlpPath = result.path;
    saveConfig({
      ytdlpCheckedAt: Date.now(),
      ytdlpManagedVersion: result.version
    });
  } else if (result.status === 'current') {
    saveConfig({ ytdlpCheckedAt: Date.now(), ytdlpManagedVersion: result.version });
  }

  send('ytdlp:update', result);
  return result;
}

const VIDEO_QUALITY_SELECTORS = {
  best: 'bestvideo*+bestaudio/best',
  '2160': 'bestvideo[height<=2160]+bestaudio/best[height<=2160]',
  '1440': 'bestvideo[height<=1440]+bestaudio/best[height<=1440]',
  '1080': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]',
  '720': 'bestvideo[height<=720]+bestaudio/best[height<=720]',
  '480': 'bestvideo[height<=480]+bestaudio/best[height<=480]',
  '360': 'bestvideo[height<=360]+bestaudio/best[height<=360]'
};

const AUDIO_QUALITY_MAP = {
  best: '0',
  '320K': '320K',
  '256K': '256K',
  '192K': '192K',
  '128K': '128K',
  worst: '9'
};

function buildArgs(settings, inputArgs) {
  const args = ['--newline'];
  args.push(settings.playlist || inputArgs ? '--yes-playlist' : '--no-playlist');

  const type = settings.type || 'audio';

  if (type === 'video') {
    if (settings.formatId && settings.formatId !== 'best') {
      args.push('-f', settings.formatId + '+bestaudio/best');
    } else {
      args.push('-f', VIDEO_QUALITY_SELECTORS[settings.videoQuality] || VIDEO_QUALITY_SELECTORS.best);
    }
    args.push('--merge-output-format', 'mp4');
  } else if (type === 'both') {
    if (settings.formatId && settings.formatId !== 'best') {
      args.push('-f', settings.formatId + '+bestaudio/best');
    } else {
      args.push('-f', VIDEO_QUALITY_SELECTORS[settings.videoQuality] || VIDEO_QUALITY_SELECTORS.best);
    }
    args.push('--merge-output-format', 'mp4');
  } else {
    if (settings.formatId) {
      args.push('-f', String(settings.formatId));
    } else {
      args.push('-x');

      switch (settings.format) {
        case 'wav':
          args.push('--audio-format', 'wav');
          break;
        case 'flac':
          args.push('--audio-format', 'flac');
          break;
        case 'aac':
          args.push('--audio-format', 'aac');
          break;
        case 'opus':
          args.push('--audio-format', 'opus');
          break;
        case 'm4a':
          args.push('--audio-format', 'm4a');
          if (settings.quality !== 'best') args.push('--audio-quality', AUDIO_QUALITY_MAP[settings.quality]);
          break;
        case 'mp3':
        default:
          args.push('--audio-format', 'mp3');
          args.push('--audio-quality', AUDIO_QUALITY_MAP[settings.quality] || '0');
          break;
      }
    }
  }

  if (settings.metadata) args.push('--embed-metadata');
  if (settings.thumbnail) args.push('--embed-thumbnail');

  const ffmpegDir = bundledFfmpegDir();
  if (ffmpegDir) args.push('--ffmpeg-location', ffmpegDir);

  args.push('-o', path.join(settings.outDir, '%(title)s.%(ext)s'));
  args.push(...(inputArgs || [settings.url]));
  return args;
}

function killProcessTree(child) {
  return new Promise((resolve) => {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    killer.on('exit', resolve);
    killer.on('error', resolve);
  });
}

function isAgeGate(text) {
  return AGE_GATE_PATTERNS.some((re) => re.test(text));
}

function buildAuthArgs(auth) {
  if (!auth) return [];
  if (auth.type === 'browser' && auth.browser) {
    return ['--cookies-from-browser', auth.browser];
  }
  if (auth.type === 'file' && auth.cookieFile) {
    return ['--cookies', auth.cookieFile];
  }
  return [];
}

function getCookieFilePath() {
  return path.join(app.getPath('userData'), 'youtube-cookies.txt');
}

const FORMAT_ERROR_PATTERN =
  /requested format is not available|only images are available|no such format|is not available for download|format.*not available/i;

function currentAuth() {
  const cfg = loadConfig();
  if (!(cfg.auth && cfg.auth.type === 'file' && cfg.auth.cookieFile && fs.existsSync(cfg.auth.cookieFile))) {
    return null;
  }
  if (!cookiesFileHasYoutubeAuth(cfg.auth.cookieFile)) return null;
  return cfg.auth;
}

function parseFormats(output) {
  const audio = [];
  const video = [];
  const seen = new Set();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    const audioM = line.match(/^(\S+)\s+(\S+)\s+audio\s+only\b/i);
    if (audioM) {
      audio.push({ code: audioM[1], ext: audioM[2], desc: line.replace(/\s+/g, ' ') });
      continue;
    }
    const videoM = line.match(/^(\S+)\s+(\S+)\s+(\d{3,5}x\d{3,5})\s+(\d+)\s/);
    if (videoM) {
      video.push({
        code: videoM[1],
        ext: videoM[2],
        res: videoM[3],
        desc: line.replace(/\s+/g, ' ')
      });
    }
  }
  return { audio, video };
}

function listFormats(url, playlist) {
  const ytdlp = resolveYtDlp();
  if (!ytdlp) return Promise.resolve({ ok: false, error: 'yt-dlp could not be found.' });
  const args = [];
  args.push(playlist ? '--yes-playlist' : '--no-playlist');
  args.push('--list-formats');
  args.push(...buildAuthArgs(currentAuth()));
  args.push(url);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ytdlp, args, { windowsHide: true, env: ytdlpEnv() });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.stderr.on('data', (c) => (err += c.toString('utf8')));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('exit', () => {
      resolve({ ok: true, formats: parseFormats(out), stderr: err });
    });
  });
}

function writeCookiesFile(cookies, filePath) {
  const dest = filePath || getCookieFilePath();
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    const domain = String(c.domain || '');
    if (!domain) continue;
    const isDomainCookie = domain.startsWith('.');
    const httpOnlyPrefix = c.httpOnly ? '#HttpOnly_' : '';
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
    const name = String(c.name || '').replace(/[\t\r\n]/g, '');
    const value = String(c.value || '').replace(/[\t\r\n]/g, '');
    lines.push(
      httpOnlyPrefix +
        domain +
        '\t' +
        (isDomainCookie ? 'TRUE' : 'FALSE') +
        '\t' +
        (c.path || '/') +
        '\t' +
        secure +
        '\t' +
        expiry +
        '\t' +
        name +
        '\t' +
        value
    );
  }
  fs.writeFileSync(dest, lines.join('\n'), 'utf8');
}

const YOUTUBE_AUTH_COOKIES = ['__Secure-1PSID', '__Secure-1PAPISID', 'SID', 'SAPISID', 'LOGIN_INFO'];

function isLoggedIn(cookies) {
  return cookies.some(
    (c) =>
      /youtube\.com$/.test(c.domain || '') && YOUTUBE_AUTH_COOKIES.includes(c.name)
  );
}

function getSxmCookieFilePath() {
  return path.join(app.getPath('userData'), 'siriusxm-cookies.txt');
}

function hasSxmAuthCookies(cookies) {
  return cookies.some(
    (c) =>
      /(^|\.)siriusxm\.com$/i.test(c.domain || '') &&
      SXM_AUTH_COOKIE_NAMES.includes(c.name)
  );
}

function readCookiesFile(file) {
  try {
    const out = [];
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      let domain = parts[0];
      if (domain.startsWith('#HttpOnly_')) domain = domain.slice(10);
      out.push({ domain, name: parts[5] });
    }
    return out;
  } catch {
    return [];
  }
}

function cookiesFileHasYoutubeAuth(file) {
  return isLoggedIn(readCookiesFile(file));
}

function cookiesFileHasSiriusAuth(file) {
  return readCookiesFile(file).some((c) => /(^|\.)siriusxm\.com$/i.test(c.domain || ''));
}

function currentSiriusAuth() {
  const cfg = loadConfig();
  const a = cfg.siriusAuth;
  if (!(a && a.type === 'file' && a.cookieFile && fs.existsSync(a.cookieFile))) return null;
  if (!cookiesFileHasSiriusAuth(a.cookieFile)) return null;
  return a;
}

function retryPendingWithCookies() {
  if (!pendingRetryJob) return;
  const job = pendingRetryJob;
  pendingRetryJob = null;
  const file = getCookieFilePath();
  if (!fs.existsSync(file)) return;
  const res = launchDownload(job.settings, { type: 'file', cookieFile: file });
  if (!res.ok) send('download:error', { id: Date.now(), message: res.error });
}

function applyChromeHeaders(ses) {
  ses.setUserAgent(LOGIN_UA);
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    headers['User-Agent'] = LOGIN_UA;
    headers['Sec-CH-UA'] = '"Not_A Brand";v="8", "Chromium";v="150", "Google Chrome";v="150"';
    headers['Sec-CH-UA-Full-Version-List'] =
      '"Not_A Brand";v="8.0.0.0", "Chromium";v="150.0.7871.224", "Google Chrome";v="150.0.7871.224"';
    headers['Sec-CH-UA-Mobile'] = '?0';
    headers['Sec-CH-UA-Platform'] = '"Windows"';
    headers['Sec-CH-UA-Platform-Version'] = '"15.0.0"';
    headers['Sec-CH-UA-Arch'] = '"x86"';
    headers['Sec-CH-UA-Bitness'] = '"64"';
    headers['Sec-CH-UA-Model'] = '""';
    headers['Sec-CH-UA-Full-Version'] = '"150.0.7871.224"';
    callback({ requestHeaders: headers });
  });
}

function openLoginWindow() {
  if (loginWindow) {
    loginWindow.focus();
    return;
  }
  const ses = session.fromPartition(LOGIN_PARTITION);
  applyChromeHeaders(ses);

  loginWindow = new BrowserWindow({
    width: 520,
    height: 780,
    title: 'Sign in to YouTube',
    autoHideMenuBar: true,
    backgroundColor: '#17171a',
    webPreferences: {
      partition: LOGIN_PARTITION,
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  let success = false;
  const timer = setInterval(async () => {
    if (!loginWindow || success) {
      clearInterval(timer);
      return;
    }
    let cookies = [];
    try {
      cookies = await ses.cookies.get({});
    } catch {}
    if (isLoggedIn(cookies)) {
      success = true;
      clearInterval(timer);
      try {
        writeCookiesFile(cookies);
        saveConfig({ auth: { type: 'file', cookieFile: getCookieFilePath() } });
        send('auth:state', { signedIn: true });
        send('login:success', { cookieFile: getCookieFilePath() });
        loginWindow.close();
        loginWindow = null;
        retryPendingWithCookies();
      } catch (e) {
        send('login:error', { message: e.message });
      }
    }
  }, 2000);

  loginWindow.on('closed', () => {
    clearInterval(timer);
    loginWindow = null;
    if (!success) send('login:closed', {});
  });

  loginWindow.loadURL(LOGIN_ACCOUNT_URL);
}

const SXM_CONTINUE_JS = `
(function () {
  if (window.__tubegrabInjected) return;
  window.__tubegrabInjected = true;
  var b = document.createElement('button');
  b.id = 'tubegrab-continue';
  b.textContent = "\\u2713 Signed in \\u2014 continue";
  b.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;padding:10px 16px;background:#6c5ce7;color:#fff;border:none;border-radius:8px;font:600 13px system-ui,sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.45)';
  b.addEventListener('click', function () { window.__tubegrabDone = true; });
  document.body.appendChild(b);
})();
`;

function attachDevToolsToggle(wc) {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const f12 = input.key === 'F12';
    const ctrlShiftI = input.control && input.shift && (input.key === 'I' || input.key === 'i');
    if (f12 || ctrlShiftI) {
      wc.toggleDevTools();
      event.preventDefault();
    }
  });
}

function retryPendingSxm() {
  if (!pendingSxmJob) return;
  const settings = pendingSxmJob;
  pendingSxmJob = null;
  launchSiriusDownload(settings).then((res) => {
    if (!res.ok) send('download:error', { id: Date.now(), message: res.error });
  });
}

async function finishSxmLogin(ses) {
  try {
    const cookies = await ses.cookies.get({});
    writeCookiesFile(cookies, getSxmCookieFilePath());
    saveConfig({ siriusAuth: { type: 'file', cookieFile: getSxmCookieFilePath() } });
    send('sxm-auth:state', { signedIn: true });
    send('sxm-login:success', { cookieFile: getSxmCookieFilePath() });
    if (pendingSxmJob) {
      retryPendingSxm();
    } else if (sxmLoginWindow && !sxmLoginWindow.isDestroyed()) {
      sxmLoginWindow.close();
    }
  } catch (e) {
    send('sxm-login:error', { message: e.message });
  }
}

function injectSxmButton(wc) {
  wc.executeJavaScript(SXM_CONTINUE_JS, true).catch(() => {});
}

function openSxmLoginWindow() {
  if (sxmLoginWindow) {
    sxmLoginWindow.focus();
    return;
  }
  const ses = session.fromPartition(SXM_LOGIN_PARTITION);
  applyChromeHeaders(ses);
  let success = false;
  sxmLoginWindow = new BrowserWindow({
    width: 520,
    height: 800,
    title: 'Sign in to SiriusXM',
    autoHideMenuBar: true,
    backgroundColor: '#17171a',
    webPreferences: {
      partition: SXM_LOGIN_PARTITION,
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(__dirname, 'sxm-stealth.js')
    }
  });

  const timer = setInterval(async () => {
    if (!sxmLoginWindow || success) {
      clearInterval(timer);
      return;
    }
    let url = '';
    try {
      url = sxmLoginWindow.webContents.getURL();
    } catch {}
    const isLoginPage = /(\.siriusxm\.com\/).*(\/login|\/signin|\/sign-in|\/register|\/forgot)/i.test(url);
    if (/^https:\/\/[^/]*siriusxm\.com\//i.test(url) && !isLoginPage) {
      success = true;
      clearInterval(timer);
      send('download:log', { id: Date.now(), line: '[sxm] login detected via navigation to ' + url.slice(0, 120) });
      await finishSxmLogin(ses);
      return;
    }
    try {
      const done = await sxmLoginWindow.webContents.executeJavaScript('!!window.__tubegrabDone', true);
      if (done) {
        success = true;
        clearInterval(timer);
        await finishSxmLogin(ses);
        return;
      }
    } catch {}
    let cookies = [];
    try {
      cookies = await ses.cookies.get({});
    } catch {}
    if (hasSxmAuthCookies(cookies)) {
      success = true;
      clearInterval(timer);
      await finishSxmLogin(ses);
    }
  }, 2000);

  const wc = sxmLoginWindow.webContents;
  attachDevToolsToggle(wc);
  wc.on('did-finish-load', () => injectSxmButton(wc));
  wc.on('did-navigate-in-page', () => injectSxmButton(wc));

  sxmLoginWindow.on('closed', () => {
    clearInterval(timer);
    sxmLoginWindow = null;
    if (!success) send('sxm-login:closed', {});
  });

  sxmLoginWindow.loadURL(SXM_SIGNIN_URL);
}

function sanitizeFilename(name) {
  let t = String(name || '').replace(/\s*\|\s*SiriusXM\s*$/i, '');
  t = t
    .replace(/\s*[:;]\s*/g, ' - ')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (t.length > 140) t = t.slice(0, 140).trim();
  return t || null;
}

function buildSiriusArgs(settings, cap) {
  const args = ['--newline', '--no-playlist', '-x'];

  switch (settings.format) {
    case 'wav':
      args.push('--audio-format', 'wav');
      break;
    case 'flac':
      args.push('--audio-format', 'flac');
      break;
    case 'aac':
      args.push('--audio-format', 'aac');
      break;
    case 'opus':
      args.push('--audio-format', 'opus');
      break;
    case 'm4a':
      args.push('--audio-format', 'm4a');
      if (settings.quality !== 'best') args.push('--audio-quality', AUDIO_QUALITY_MAP[settings.quality]);
      break;
    case 'mp3':
    default:
      args.push('--audio-format', 'mp3');
      args.push('--audio-quality', AUDIO_QUALITY_MAP[settings.quality] || '0');
      break;
  }

  if (settings.metadata) args.push('--embed-metadata');
  if (settings.thumbnail) args.push('--embed-thumbnail');

  const auth = currentSiriusAuth();
  if (auth) args.push('--cookies', auth.cookieFile);
  args.push('--referer', 'https://www.siriusxm.com/');
  args.push('--user-agent', cap.ua || LOGIN_UA);

  const SKIP_HEADERS = new Set([
    'host',
    'connection',
    'content-length',
    'accept-encoding',
    'cookie',
    'referer',
    'user-agent'
  ]);
  if (cap.headers) {
    for (const [name, value] of Object.entries(cap.headers)) {
      if (!name || SKIP_HEADERS.has(name.toLowerCase())) continue;
      if (name.startsWith(':')) continue;
      args.push('--add-headers', `${name}: ${value}`);
    }
  }
  args.push('--no-part', '--fragment-retries', '10', '--retry-sleep', '3');
  args.push('--verbose');

  const ffmpegDir = bundledFfmpegDir();
  if (ffmpegDir) args.push('--ffmpeg-location', ffmpegDir);

  const base = cap.title ? sanitizeFilename(cap.title) : null;
  args.push('-o', path.join(settings.outDir, (base || '%(title)s') + '.%(ext)s'));
  args.push(cap.mediaUrl);
  return args;
}

const SXM_BAR_JS = `
(function () {
  if (document.getElementById('tubegrab-bar')) return;
  var bar = document.createElement('div');
  bar.id = 'tubegrab-bar';
  bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;display:flex;gap:8px;align-items:center;padding:8px 10px;background:#17171a;border-top:2px solid #6c5ce7;font:13px/1.4 system-ui,sans-serif;color:#eee';
  var label = document.createElement('span');
  label.textContent = 'TubeGrab';
  label.style.cssText = 'font-weight:700;color:#8b7bff;white-space:nowrap';
  var input = document.createElement('input');
  input.id = 'tubegrab-url';
  input.placeholder = 'Paste siriusxm.com/player/... episode URL, click Go, then press Play';
  input.style.cssText = 'flex:1;min-width:0;padding:6px 9px;border-radius:6px;border:1px solid #3a3a40;background:#101013;color:#eee;outline:none';
  var go = document.createElement('button');
  go.textContent = 'Go';
  go.style.cssText = 'padding:6px 16px;border-radius:6px;border:none;background:#6c5ce7;color:#fff;font-weight:700;cursor:pointer;white-space:nowrap';
  var status = document.createElement('span');
  status.style.cssText = 'color:#9a9aa2;white-space:nowrap;max-width:240px;overflow:hidden;text-overflow:ellipsis';
  function routeTo(u) {
    try {
      var t = new URL(u);
      if (!/siriusxm\\.com$/i.test(t.hostname) || t.pathname.indexOf('/player/') !== 0) {
        status.textContent = 'Not a siriusxm player URL';
        return;
      }
      var target = t.pathname + t.search;
      status.textContent = 'Routing...';
      try {
        history.pushState({}, '', target);
        window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      } catch (e) {}
      setTimeout(function () {
        var ok = location.pathname + location.search === target && (document.body.innerText || '').indexOf('Based on your') === -1;
        status.textContent = ok ? 'Routed. Press Play.' : 'Did not render; use Search in the app, then Play';
      }, 1500);
    } catch (e) {
      status.textContent = 'Bad URL';
    }
  }
  go.addEventListener('click', function () {
    var v = input.value.trim();
    if (!v) return;
    if (!/^https?:\\/\\//i.test(v)) v = 'https://' + v;
    routeTo(v);
  });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') go.click();
  });
  bar.appendChild(label);
  bar.appendChild(input);
  bar.appendChild(go);
  bar.appendChild(status);
  document.body.appendChild(bar);
  document.body.style.paddingBottom = '56px';
})();
`;

async function captureSiriusMedia(job) {
  const ses = session.fromPartition(SXM_LOGIN_PARTITION);
  applyChromeHeaders(ses);
  const dbgFile = path.join(app.getPath('userData'), 'sxm-capture-debug.log');
  const dlog = (line) => {
    try {
      fs.appendFileSync(dbgFile, new Date().toISOString() + ' ' + line + '\n');
    } catch {}
  };
  const slog = (line) => {
    dlog(line);
    send('download:log', { id: job.id, line: '[sxm] ' + line });
  };

  dlog('=== capture start ' + job.url + ' ===');
  slog('debug log: ' + dbgFile);
  slog('passive mode: navigate to the episode in this window and press Play; TubeGrab will take over automatically');

  return new Promise((resolve) => {
    let settled = false;
    let manifestHit = null;
    let fileHit = null;
    let fileGraceTimer = null;
    let barTimer = null;
    let barLogged = false;
    let title = null;
    let reqLogCount = 0;
    let consoleLogCount = 0;

    const considerUrl = (raw) => {
      if (settled || !raw || /^data:/i.test(raw)) return;
      for (let i = 0; i < SXM_MEDIA_PRIORITY.length; i++) {
        const p = SXM_MEDIA_PRIORITY[i];
        if (!p.re.test(raw)) continue;
        slog('media candidate (' + p.kind + '): ' + raw.slice(0, 220));
        if (p.kind === 'hls' || p.kind === 'dash') {
          if (!manifestHit) {
            manifestHit = raw;
            finish({
              ok: true,
              mediaUrl: manifestHit,
              referer: job.url,
              title
            });
          }
          return;
        }
        if (!fileHit) {
          fileHit = raw;
          fileGraceTimer = setTimeout(() => {
            if (settled || manifestHit || !fileHit) return;
            finish({
              ok: true,
              mediaUrl: fileHit,
              referer: job.url,
              title
            });
          }, 5000);
        }
        return;
      }
    };

    const wrFilter = { urls: ['*://*/*'] };
    const wrListener = (details) => {
      const u = details && details.url;
      considerUrl(u);
      if (!settled && u) {
        if (/siriusxm|streaming|\.m3u8|\.mpd|\.mp4|\.mp3|\.aac|manifest|hls|playback|episode/i.test(u)) {
          reqLogCount++;
          const line = 'req: ' + (details.method || 'GET') + ' ' + u.slice(0, 250);
          dlog(line);
          if (reqLogCount <= 60) slog('req: ' + (details.method || 'GET') + ' ' + u.slice(0, 200));
        }
      }
      return {};
    };
    try {
      ses.webRequest.onBeforeRequest(wrFilter, wrListener);
      ses.webRequest.onCompleted(wrFilter, (details) => {
        if (settled || !details || !details.url) return;
        if (/siriusxm|streaming|\.m3u8|\.mpd|\.mp4|\.mp3|\.aac|manifest|hls/i.test(details.url)) {
          dlog('status ' + details.statusCode + ' ' + details.url.slice(0, 250));
        }
      });
      ses.webRequest.onErrorOccurred(wrFilter, (details) => {
        if (settled || !details || !details.url) return;
        if (/siriusxm|streaming|\.m3u8|\.mpd|\.mp4|\.mp3|\.aac|manifest|hls/i.test(details.url)) {
          slog('FAILED: ' + details.url.slice(0, 200) + ' :: ' + (details.errorDescription || details.error || 'error'));
        }
      });
    } catch {}

    const reuseExisting = !!(sxmLoginWindow && !sxmLoginWindow.isDestroyed());
    const win = reuseExisting
      ? sxmLoginWindow
      : new BrowserWindow({
          width: 1020,
          height: 720,
          show: false,
          title: 'SiriusXM player: keep this open until the download starts',
          autoHideMenuBar: true,
          backgroundColor: '#17171a',
          webPreferences: {
            partition: SXM_LOGIN_PARTITION,
            contextIsolation: false,
            nodeIntegration: false,
            sandbox: false,
            preload: path.join(__dirname, 'sxm-stealth.js')
          }
        });
    job.sxmWindow = win;

    const wc = win.webContents;

    attachDevToolsToggle(wc);

    const injectBar = () => {
      if (settled) return;
      wc.executeJavaScript(SXM_BAR_JS, true)
        .then(() => {
          if (!barLogged) {
            barLogged = true;
            slog('TubeGrab bar injected');
          }
        })
        .catch(() => {});
    };

    if (reuseExisting) {
      slog('reusing the sign-in window for the episode');
      try {
        win.setBounds({ width: 1020, height: 720 });
        win.center();
        win.setTitle('SiriusXM player: keep this open until the download starts');
        win.webContents
          .executeJavaScript('(function(){var b=document.getElementById("tubegrab-continue");if(b)b.remove();return 0;})()', true)
          .catch(() => {});
      } catch {}
      injectBar();
    }

    const clearTimers = () => {
      if (fileGraceTimer) clearTimeout(fileGraceTimer);
      if (barTimer) clearInterval(barTimer);
    };

    const removeSessionListeners = () => {
      try {
        ses.webRequest.onBeforeRequest(wrFilter, null);
        ses.webRequest.onCompleted(wrFilter, null);
        ses.webRequest.onErrorOccurred(wrFilter, null);
        ses.webRequest.onBeforeSendHeaders(null);
      } catch {}
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      removeSessionListeners();
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {}
      job.sxmWindow = null;
      resolve(result);
    };

    job.captureCancel = () => finish({ ok: false, error: 'canceled' });

    win.on('closed', () => {
      if (!settled) {
        settled = true;
        clearTimers();
        removeSessionListeners();
        job.sxmWindow = null;
        resolve({ ok: false, error: 'The SiriusXM window was closed before the audio stream was detected.' });
      }
    });

    wc.on('console-message', (_e, _level, message) => {
      if (settled || consoleLogCount >= 100) return;
      const m = String(message || '');
      if (!m || /^DevTools/.test(m)) return;
      consoleLogCount++;
      slog('console: ' + m.slice(0, 300));
    });

    wc.on('did-navigate', (_e, url) => {
      if (!settled) slog('navigate: ' + String(url || '').slice(0, 250));
    });

    wc.on('did-fail-load', (_e, code, desc, url) => {
      if (!settled) slog('did-fail-load: ' + code + ' ' + desc + ' ' + String(url || '').slice(0, 200));
    });

    wc.on('render-process-gone', (_e, details) => {
      if (!settled) slog('render-process-gone: ' + JSON.stringify(details));
    });

    wc.on('page-title-updated', (_e, t) => {
      if (!settled && t) {
        title = String(t);
        slog('title: ' + title);
      }
    });

    wc.on('did-finish-load', () => {
      if (settled) return;
      slog('page loaded: ' + String(wc.getURL() || '').slice(0, 250));
      injectBar();
    });

    setTimeout(() => {
      if (settled || manifestHit) return;
      slog(
        'no stream yet after 90s. If this page did not load: close it, click "Sign in to SiriusXM", sign in, then paste the URL and Download again. Otherwise: navigate to the episode (bar Go or app Search) and press Play.'
      );
      send('sxm:status', { stage: 'waiting' });
    }, SXM_CAPTURE_TIMEOUT_MS);

    setTimeout(() => {
      finish({
        ok: false,
        error:
          'Gave up after 10 minutes with no audio stream detected. Full details were saved to ' + dbgFile + ' - share that file if you ask for more help.'
      });
    }, 600000);

    win.show();
    if (!reuseExisting) {
      wc.loadURL(String(job.url));
    }
  });
}

let sxmEdge = { child: null, cdp: null };

function closeSxmEdge() {
  const e = sxmEdge;
  sxmEdge = { child: null, cdp: null };
  if (e.cdp) {
    try {
      e.cdp.close();
    } catch {}
  }
  if (e.child) killProcessTree(e.child);
}

function sxmDebug(line) {
  try {
    fs.appendFileSync(
      path.join(app.getPath('userData'), 'sxm-capture-debug.log'),
      new Date().toISOString() + ' ' + line + '\n'
    );
  } catch {}
}

function headerSummary(hdrs) {
  if (!hdrs) return 'none';
  return Object.entries(hdrs)
    .map(([k, v]) => {
      const s = String(v);
      return k + '=' + (s.length > 40 ? s.slice(0, 40) + '...(' + s.length + 'ch)' : s);
    })
    .join(' | ');
}

async function captureSiriusViaBrowser(job, browser) {
  const dbgFile = path.join(app.getPath('userData'), 'sxm-capture-debug.log');
  const slog = (line) => {
    sxmDebug(line);
    send('download:log', { id: job.id, line: '[sxm] ' + line });
  };

  return new Promise(async (resolve) => {
    let settled = false;
    let manifestHit = null;
    let fileHit = null;
    let fileGraceTimer = null;
    let title = null;
    let ua = null;
    let cookiesSaved = false;
    let poll = null;
    let timeout = null;
    let reqCount = 0;

    sxmDebug('=== browser capture start ' + job.url + ' via ' + browser.name + ' ===');
    slog('opening ' + browser.name + ' (separate profile). Sign in if asked, open the episode, press Play.');

    const port = await getFreePort();
    const profile = path.join(app.getPath('userData'), 'sxm-browser-profile');
    const spawnArgs = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--start-maximized',
      String(job.url)
    ];
    sxmDebug('spawn: ' + browser.exe + ' ' + spawnArgs.join(' '));
    const child = spawn(browser.exe, spawnArgs, { windowsHide: false, stdio: 'ignore' });
    sxmEdge = { child, cdp: null };
    job.sxmEdge = sxmEdge;

    let hitHeaders = null;
    let keyHeaders = null;
    let keyReqId = null;
    let keyResponseBody = null;
    let seekedToZero = false;
    const lookAroundReqIds = [];
    const lookAroundBodies = [];
    const attachTime = Date.now();
    let manifestReqId = null;
    let manifestUrl = null;
    let manifestBody = null;
    let segSamples = [];
    let variantBody = null;
    let handoffStarted = false;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const race = (p, ms) => Promise.race([p, new Promise((r2) => setTimeout(() => r2(null), ms))]);

    function cleanupBrowser() {
      try {
        if (sxmEdge.cdp) sxmEdge.cdp.close();
      } catch {}
      killProcessTree(child);
      sxmEdge = { child: null, cdp: null };
      job.sxmEdge = null;
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (poll) clearInterval(poll);
      if (fileGraceTimer) clearTimeout(fileGraceTimer);
      sxmDebug('capture finish: ok=' + (result && result.ok) + (result && result.error ? ' error=' + result.error : ''));
      if (result && result.ok) {
        try {
          if (sxmEdge.cdp) sxmEdge.cdp.close();
        } catch {}
        sxmEdge = { child: null, cdp: null };
        job.sxmEdge = null;
        resolve(result);
        return;
      }
      cleanupBrowser();
      resolve(result);
    }

    async function saveCookies() {
      try {
        const res = await cdp.send('Network.getAllCookies');
        const all = (res && res.cookies ? res.cookies : []).map(normalizeCdpCookie);
        const sxmCount = all.filter((c) => /(^|\.)siriusxm\.com$/i.test(c.domain || '')).length;
        if (sxmCount > 0) {
          writeCookiesFile(all, getSxmCookieFilePath());
          saveConfig({ siriusAuth: { type: 'file', cookieFile: getSxmCookieFilePath() } });
          send('sxm-auth:state', { signedIn: true });
          if (!cookiesSaved) {
            cookiesSaved = true;
            slog('session cookies saved (' + sxmCount + ' siriusxm cookies)');
          }
          return true;
        }
        slog('no siriusxm cookies present yet');
      } catch (e) {
        slog('cookie fetch failed: ' + e.message);
      }
      return false;
    }

    async function pollOnce() {
      if (settled) return;
      await saveCookies();
      if (!ua) {
        try {
          const r = await cdp.send('Runtime.evaluate', { expression: 'navigator.userAgent', returnByValue: true });
          if (r && r.result && r.result.value) ua = String(r.result.value);
        } catch {}
      }
      if (!title) {
        try {
          const r = await cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
          if (r && r.result && r.result.value) {
            title = String(r.result.value);
            slog('title: ' + title);
          }
        } catch {}
      }
      if (!seekedToZero && Date.now() - attachTime < 30000) {
        try {
          const r = await cdp.send('Runtime.evaluate', {
            expression:
              '(function(){var n=0;document.querySelectorAll("video,audio").forEach(function(m){try{if(m.currentTime>1){m.currentTime=0;n++;}}catch(e){}});return n;})()',
            returnByValue: true
          });
          const n = r && r.result && r.result.value;
          if (n > 0) {
            seekedToZero = true;
            slog('seeked player back to the beginning');
          }
        } catch {}
      }
    }

    async function completeHandoff(reqId) {
      if (handoffStarted || settled) return;
      handoffStarted = true;
      if (reqId && !manifestReqId) manifestReqId = reqId;
      slog('finalizing handoff (hls)...');
      if (hitHeaders && !Object.keys(hitHeaders).some((k) => k.toLowerCase() === 'authorization')) {
        sxmDebug('note: stream request has no Authorization header (signed-URL auth expected)');
      }
      for (let i = 0; i < 12 && manifestBody === null && !settled; i++) await sleep(500);
      for (let i = 0; i < 16 && lookAroundBodies.length === 0 && !settled; i++) await sleep(500);
      if (manifestBody !== null) {
        sxmDebug('manifest head: ' + String(manifestBody).slice(0, 900).replace(/\n/g, ' | '));
      } else {
        sxmDebug('manifest body unavailable');
      }
      for (let i = 0; i < 30 && segSamples.length === 0 && !settled; i++) await sleep(500);
      for (const s of segSamples) {
        sxmDebug('follow-up request: ' + s.url.slice(0, 700) + ' :: ' + headerSummary(s.headers));
      }
      if (segSamples.length === 0) {
        slog('no separate segment request observed; using manifest request headers');
      }
      if (segSamples.length && /\.m3u8/i.test(segSamples[0].url)) {
        for (let i = 0; i < 10 && variantBody === null && !settled; i++) await sleep(500);
        if (variantBody !== null) {
          sxmDebug('variant head: ' + String(variantBody).slice(0, 900).replace(/\n/g, ' | '));
        } else {
          sxmDebug('variant body unavailable');
        }
      }
      try {
        const r = await race(
          cdp.send('Runtime.evaluate', {
            expression:
              '(function(){var n=0;document.querySelectorAll("video,audio").forEach(function(m){if(!m.paused){m.pause();n++;}});return n;})()',
            returnByValue: true
          }),
          2500
        );
        sxmDebug('top-document media elements paused: ' + (r && r.result && r.result.value));
      } catch (e) {
        sxmDebug('pause attempt failed: ' + e.message);
      }
      if (!title) {
        try {
          const r = await race(
            cdp.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }),
            3000
          );
          if (r && r.result && r.result.value) {
            title = String(r.result.value);
            slog('title (late fetch): ' + title);
          }
        } catch {}
      }
      const SKIP_FOR_KEY = new Set([
        'host',
        'connection',
        'content-length',
        'accept-encoding',
        'cookie',
        'referer',
        'user-agent'
      ]);
      const headers = Object.assign(
        {},
        (segSamples.length && segSamples[0].headers) || hitHeaders || {},
        keyHeaders
          ? Object.fromEntries(
              Object.entries(keyHeaders).filter(([k]) => !SKIP_FOR_KEY.has(k.toLowerCase()))
            )
          : {}
      );
      sxmDebug('forwarded headers: ' + headerSummary(headers));
      let keyUrl = null;
      const keyMatch = variantBody !== null ? String(variantBody).match(/#EXT-X-KEY:[^\r\n]*URI="([^"]+)"/) : null;
      if (keyMatch) {
        keyUrl = keyMatch[1];
        sxmDebug('key endpoint: ' + keyUrl);
      }
      slog(
        'handing off to yt-dlp: ua=' +
          (ua || 'TubeGrab default') +
          ' headers=' +
          (segSamples.length ? 'segment' : 'manifest') +
          (keyHeaders ? ' + key request headers' : ' (NO key authorization captured)')
      );
      finish({
        ok: true,
        mediaUrl: manifestUrl,
        referer: job.url,
        title,
        ua: ua || LOGIN_UA,
        headers,
        variantUrl: segSamples.length ? segSamples[0].url : null,
        variantBody: variantBody !== null ? String(variantBody) : null,
        keyUrl,
        keyHeaders: headers,
        lookAroundBodies: lookAroundBodies.slice()
      });
    }

    job.captureCancel = () => finish({ ok: false, error: 'canceled' });

    child.on('error', (err) => {
      finish({ ok: false, error: 'Could not start ' + browser.name + ': ' + err.message });
    });
    child.on('exit', (code) => {
      sxmDebug('browser launcher process exited code=' + code);
      setTimeout(() => {
        if (!settled && !sxmEdge.cdp) {
          finish({
            ok: false,
            error:
              'The ' +
              browser.name +
              ' window was closed before playback started. Sign in, open the episode, press Play, then keep it open until the download begins.'
          });
        }
      }, 3000);
    });

    let page = null;
    for (let i = 0; i < 60 && !settled; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const list = await getJson(`http://127.0.0.1:${port}/json/list`);
      if (list) {
        page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) break;
      }
    }
    if (settled) return;
    if (!page) {
      return finish({ ok: false, error: 'Could not attach to the ' + browser.name + ' window.' });
    }
    sxmDebug('attached to page target: ' + String(page.url || '').slice(0, 120));

    const cdp = new CdpClient();
    sxmEdge.cdp = cdp;
    try {
      await cdp.connect(page.webSocketDebuggerUrl);
      await cdp.send('Network.enable');
    } catch (e) {
      return finish({ ok: false, error: 'Could not attach to the browser: ' + e.message });
    }
    slog('attached to ' + browser.name + ' via debug protocol');

    const considerUrl = (raw, hdrs, reqId) => {
      if (settled || !raw || /^data:/i.test(raw)) return;
      if (reqCount < 400) {
        reqCount++;
        sxmDebug('req: ' + raw.slice(0, 250));
      }
      for (let i = 0; i < SXM_MEDIA_PRIORITY.length; i++) {
        const p = SXM_MEDIA_PRIORITY[i];
        if (!p.re.test(raw)) continue;
        slog('media candidate (' + p.kind + '): ' + raw.slice(0, 220));
        sxmDebug('media headers: ' + headerSummary(hdrs));
        if (p.kind === 'hls' || p.kind === 'dash') {
          if (!manifestHit) {
            manifestHit = raw;
            manifestUrl = raw;
            hitHeaders = hdrs || null;
            completeHandoff(reqId);
          }
          return;
        }
        if (!fileHit) {
          fileHit = raw;
          hitHeaders = hdrs || null;
          fileGraceTimer = setTimeout(() => {
            if (settled || manifestHit || !fileHit) return;
            manifestUrl = fileHit;
            completeHandoff(reqId);
          }, 5000);
        }
        return;
      }
    };

    cdp.onEvent = (method, params) => {
      if (method === 'Network.loadingFinished') {
        const rid = params && params.requestId;
        const decodeBody = (r) => {
          if (!r || typeof r.body !== 'string') return '';
          return r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body;
        };
        if (rid && manifestReqId && rid === manifestReqId && manifestBody === null) {
          cdp
            .send('Network.getResponseBody', { requestId: rid })
            .then((r) => {
              manifestBody = decodeBody(r);
            })
            .catch(() => {
              manifestBody = '';
            });
        }
        if (rid && segSamples.length && rid === segSamples[0].requestId && variantBody === null) {
          cdp
            .send('Network.getResponseBody', { requestId: rid })
            .then((r) => {
              variantBody = decodeBody(r);
            })
            .catch(() => {
              variantBody = '';
            });
        }
        if (rid && keyReqId && rid === keyReqId && keyResponseBody === null) {
          cdp
            .send('Network.getResponseBody', { requestId: rid })
            .then((r) => {
              keyResponseBody = (r && r.body) || '';
              sxmDebug(
                'key response (player copy, b64 head): ' + String(keyResponseBody).slice(0, 60)
              );
            })
            .catch((e) => {
              keyResponseBody = '';
              sxmDebug('key response unavailable: ' + e.message);
            });
        }
        const laEntry = lookAroundReqIds.find((l) => l.id === rid && !l.done);
        if (laEntry) {
          laEntry.done = true;
          cdp
            .send('Network.getResponseBody', { requestId: rid })
            .then((r) => {
              const body = decodeBody(r);
              lookAroundBodies.push({ name: laEntry.name, body });
              sxmDebug(
                'lookAround body captured (' + laEntry.name + ', ' + body.length + ' chars)'
              );
            })
            .catch((e) => {
              sxmDebug('lookAround body fetch failed: ' + e.message);
            });
        }
        return;
      }
      if (method !== 'Network.requestWillBeSent') return;
      const req = params && params.request;
      const url = req && req.url;
      const requestId = params && params.requestId;
      try {
        if (url && /lookAround/i.test(url) && lookAroundReqIds.length < 3) {
          if (!lookAroundReqIds.some((l) => l.id === requestId)) {
            const entry = {
              id: requestId,
              name: /Episodes/i.test(url) ? 'lookAroundEpisodes' : 'lookAround',
              done: false
            };
            lookAroundReqIds.push(entry);
            sxmDebug('lookAround request registered: ' + entry.name);
          }
        }
        if (url && manifestUrl && url === manifestUrl && !manifestReqId) {
          manifestReqId = requestId;
        }
        if (url && /\/playback\/key\//i.test(url) && !keyHeaders) {
          keyHeaders = req.headers;
          keyReqId = requestId;
          const auth = req.headers && (req.headers.Authorization || req.headers.authorization);
          sxmDebug(
            'key request captured; authorization present: ' +
              (auth ? 'yes (' + String(auth).slice(0, 24) + '...)' : 'NO')
          );
          sxmDebug('key request headers: ' + headerSummary(req.headers));
        }
        if (
          url &&
          manifestUrl &&
          url !== manifestUrl &&
          segSamples.length < 3 &&
          /streaming\.siriusxm\.com/i.test(url) &&
          !/lookaround|imgsrv|datadog|evergage|litix|branch|adswizz|cookielaw/i.test(url)
        ) {
          segSamples.push({ url, headers: req.headers, requestId });
          sxmDebug('follow-up request ' + segSamples.length + ': ' + url.slice(0, 700));
        }
      } catch {}
      try {
        considerUrl(url, req && req.headers, requestId);
      } catch (e) {
        slog(
          'considerUrl error: ' +
            (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e))
        );
      }
    };

    poll = setInterval(async () => {
      if (settled) return;
      if (manifestHit) {
        completeHandoff();
        return;
      }
      await pollOnce();
    }, 2000);
    pollOnce();

    timeout = setTimeout(() => {
      finish({
        ok: false,
        error:
          'No audio stream was detected. In the ' +
          browser.name +
          ' window: sign in, open the episode, press Play, and leave it open until the download starts. Details: ' +
          dbgFile
      });
    }, 600000);
  });
}

async function launchSiriusDownload(settings) {
  const url = String(settings.url || '').trim();
  const outDir = String(settings.outDir || '').trim();
  if (!outDir) return { ok: false, error: 'Output folder is not set. Choose a folder first.' };
  if (!ensureDir(outDir)) return { ok: false, error: 'Could not create the output folder: ' + outDir };

  const ytdlp = resolveYtDlp();
  if (!ytdlp) {
    send('ytdlp:missing');
    return { ok: false, error: 'yt-dlp could not be found. Choose its location manually.' };
  }
  if (!fs.existsSync(ytdlp)) return { ok: false, error: 'yt-dlp path no longer exists.' };
  ytdlpPath = ytdlp;

  const job = {
    id: Date.now(),
    child: null,
    url,
    outDir,
    format: settings.format || 'mp3',
    canceled: false,
    lastError: null,
    finalFile: null,
    title: null,
    settings,
    sirius: true,
    usedCookies: true,
    ageGateTriggered: false,
    sxmWindow: null,
    sxmEdge: null,
    captureCancel: null
  };
  activeJob = job;

  send('sxm:status', { stage: 'capturing' });

  let cap;
  const browser = findBrowser();
  if (browser) {
    cap = await captureSiriusViaBrowser(job, browser);
  } else {
    if (!currentSiriusAuth()) {
      if (activeJob === job) activeJob = null;
      pendingSxmJob = settings;
      send('download:sxm-login-required', { url });
      openSxmLoginWindow();
      return { ok: true, pendingLogin: true };
    }
    cap = await captureSiriusMedia(job);
  }

  if (job.canceled) {
    if (activeJob === job) activeJob = null;
    send('download:canceled', { id: job.id });
    return { ok: true };
  }

  if (!cap.ok) {
    if (activeJob === job) activeJob = null;
    send('download:error', { id: job.id, message: cap.error });
    return { ok: true };
  }

  job.title = cap.title || null;

  let mediaUrl = cap.mediaUrl;
  let keyServer = null;
  if (cap.variantBody && cap.keyUrl && cap.variantUrl) {
    const keyPort = await getFreePort();
    const keyEndpoint = `http://127.0.0.1:${keyPort}/key`;
    let variantText = String(cap.variantBody).replace(
      /(#EXT-X-KEY:[^\r\n]*URI=")[^"]*(")/g,
      '$1' + keyEndpoint + '$2'
    );
    variantText = variantText
      .split(/\r?\n/)
      .map((line) => {
        const t = line.trim();
        if (!t || t.startsWith('#')) return line;
        try {
          return new URL(t, cap.variantUrl).href;
        } catch {
          return line;
        }
      })
      .join('\n');
    sxmDebug('rewritten playlist prepared (key proxied through ' + keyEndpoint + ')');
    keyServer = http.createServer((req, res) => {
      const path = (req.url || '').split('?')[0];
      if (path === '/key') {
        const h = {};
        for (const [k, v] of Object.entries(cap.keyHeaders || {})) {
          const lk = k.toLowerCase();
          if (['host', 'connection', 'content-length', 'accept-encoding', 'cookie'].includes(lk)) continue;
          h[k] = v;
        }
        sxmDebug('key proxy: fetching real key');
        const preq = https.get(cap.keyUrl, { headers: h }, (pres) => {
          const chunks = [];
          pres.on('data', (c) => chunks.push(c));
          pres.on('end', () => {
            const buf = Buffer.concat(chunks);
            try {
              const j = JSON.parse(buf.toString('utf8'));
              if (j && j.key) {
                const raw = Buffer.from(j.key, 'base64');
                sxmDebug('key proxy: decoded ' + raw.length + '-byte key, serving raw');
                res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
                return res.end(raw);
              }
            } catch {}
            sxmDebug('key proxy: non-JSON response (' + buf.length + ' bytes), passing through');
            res.writeHead(pres.statusCode || 200, { 'Content-Type': 'application/octet-stream' });
            res.end(buf);
          });
        });
        preq.on('error', (e) => {
          sxmDebug('key proxy fetch error: ' + e.message);
          try {
            res.writeHead(502);
            res.end();
          } catch {}
        });
      } else if (path === '/variant.m3u8') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(variantText);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => keyServer.listen(keyPort, '127.0.0.1', r));
    job.keyServer = keyServer;
    mediaUrl = `http://127.0.0.1:${keyPort}/variant.m3u8`;
    sxmDebug('local playlist server listening on ' + keyPort);
  } else if (cap.variantBody !== null) {
    sxmDebug('variant/key data incomplete; handing the raw manifest to yt-dlp');
  }

  const ytDlpArgs = buildSiriusArgs(settings, cap);
  ytDlpArgs[ytDlpArgs.length - 1] = mediaUrl;
  sxmDebug('yt-dlp command: "' + ytdlp + '" ' + ytDlpArgs.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(' '));

  try {
    const outBase = path.join(
      settings.outDir,
      sanitizeFilename(cap.title) || 'sxm-episode'
    );
    if (cap.variantBody) {
      let seq = 0;
      let t = 0;
      let pdt = null;
      let dur = null;
      const rows = ['seq\tstart_sec\tpdt\tduration\tfragment'];
      for (const raw of cap.variantBody.split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
          pdt = line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length).trim();
        } else if (line.startsWith('#EXTINF:')) {
          dur = parseFloat(line.slice('#EXTINF:'.length));
        } else if (line && !line.startsWith('#')) {
          rows.push([seq, t.toFixed(3), pdt || '', isNaN(dur) ? '' : String(dur), line].join('\t'));
          t += isNaN(dur) ? 0 : dur;
          seq++;
          pdt = null;
          dur = null;
        }
      }
      fs.writeFileSync(outBase + '.fragments.tsv', rows.join('\n'), 'utf8');
      sxmDebug('fragment index written: ' + outBase + '.fragments.tsv (' + seq + ' fragments)');
    }
    if (cap.lookAroundBodies && cap.lookAroundBodies.length) {
      const payload = cap.lookAroundBodies.map((l) => {
        let parsed = l.body;
        try {
          parsed = JSON.parse(l.body);
        } catch {}
        return { name: l.name, data: parsed };
      });
      fs.writeFileSync(
        outBase + '.lookaround.json',
        JSON.stringify(payload, null, 2),
        'utf8'
      );
      sxmDebug('lookaround metadata written: ' + outBase + '.lookaround.json');
    } else {
      sxmDebug('no lookAround metadata captured');
    }
  } catch (e) {
    sxmDebug('sidecar write failed: ' + e.message);
  }

  let child;
  try {
    child = spawn(ytdlp, ytDlpArgs, { windowsHide: true, env: ytdlpEnv() });
  } catch (err) {
    if (activeJob === job) activeJob = null;
    const message = 'Failed to launch yt-dlp: ' + err.message;
    send('download:error', { id: job.id, message });
    return { ok: false, error: message };
  }
  job.child = child;
  monitorYtDlpChild(child, job);
  return { ok: true, id: job.id };
}


const BROWSER_PATHS = [
  {
    name: 'Edge',
    exe: path.join(process.env['PROGRAMFILES(X86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  },
  {
    name: 'Edge',
    exe: path.join(process.env.PROGRAMFILES || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  },
  {
    name: 'Chrome',
    exe: path.join(process.env['PROGRAMFILES(X86)'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  },
  {
    name: 'Chrome',
    exe: path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  },
  {
    name: 'Chrome',
    exe: path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  }
];

function findBrowser() {
  for (const b of BROWSER_PATHS) {
    if (b.exe && fs.existsSync(b.exe)) return b;
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function getJson(url) {
  return new Promise((resolve) => {
    http
      .get(url, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve(null);
          }
        });
      })
      .on('error', () => resolve(null));
  });
}

class CdpClient {
  constructor() {
    this.id = 0;
    this.pending = new Map();
    this.onEvent = null;
    this.ws = null;
  }
  connect(wsUrl) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(wsUrl);
      this.ws.on('open', () => resolve());
      this.ws.on('error', reject);
      this.ws.on('message', (data) => {
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        } else if (!msg.id && this.onEvent) {
          try {
            this.onEvent(msg.method, msg.params);
          } catch {}
        }
      });
    });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP timeout: ' + method));
      }, 8000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

function normalizeCdpCookie(c) {
  return {
    domain: c.domain,
    name: c.name,
    value: c.value,
    path: c.path,
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    expirationDate: c.expires && c.expires > 0 ? c.expires : 0
  };
}

let edgeLogin = { child: null, cdp: null, done: false };

function closeEdgeLogin() {
  const e = edgeLogin;
  if (e.cdp) {
    try {
      e.cdp.close();
    } catch {}
  }
  if (e.child) killProcessTree(e.child);
  edgeLogin = { child: null, cdp: null, done: true };
}

async function openBrowserLogin() {
  if (edgeLogin.child) return;
  const found = findBrowser();
  if (!found) {
    openLoginWindow();
    return;
  }
  const port = await getFreePort();
  const profile = path.join(app.getPath('userData'), 'browser-login-profile');
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--start-maximized',
    LOGIN_ACCOUNT_URL
  ];
  const child = spawn(found.exe, args, { windowsHide: false, stdio: 'ignore' });
  child.on('error', () => {
    openLoginWindow();
  });

  let page = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const list = await getJson(`http://127.0.0.1:${port}/json/list`);
    if (list) {
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    }
  }
  if (!page) {
    killProcessTree(child);
    openLoginWindow();
    return;
  }

  const cdp = new CdpClient();
  try {
    await cdp.connect(page.webSocketDebuggerUrl);
  } catch {
    killProcessTree(child);
    openLoginWindow();
    return;
  }
  await cdp.send('Network.enable');
  edgeLogin = { child, cdp, done: false };

  const poll = setInterval(async () => {
    if (edgeLogin.done) {
      clearInterval(poll);
      return;
    }
    let res;
    try {
      res = await cdp.send('Network.getAllCookies');
    } catch {
      return;
    }
    const cookies = (res && res.cookies ? res.cookies : []).map(normalizeCdpCookie);
    if (isLoggedIn(cookies)) {
      clearInterval(poll);
      edgeLogin.done = true;
      let channelName = null;
      try {
        await cdp.send('Runtime.enable');
        for (let i = 0; i < 6 && !channelName; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          const r = await cdp.send('Runtime.evaluate', {
            expression: ACCOUNT_NAME_EXPR,
            returnByValue: true,
            awaitPromise: true
          });
          if (r && r.result && r.result.value) channelName = String(r.result.value);
        }
      } catch {}
      let finalCookies = cookies;
      try {
        const res2 = await cdp.send('Network.getAllCookies');
        if (res2 && res2.cookies) finalCookies = res2.cookies.map(normalizeCdpCookie);
      } catch {}
      try {
        writeCookiesFile(finalCookies);
        saveConfig({ auth: { type: 'file', cookieFile: getCookieFilePath(), channelName } });
        send('auth:state', { signedIn: true, channelName });
        send('login:success', { cookieFile: getCookieFilePath(), channelName });
        closeEdgeLogin();
        retryPendingWithCookies();
      } catch (e) {
        send('login:error', { message: e.message });
      }
    }
  }, 2000);

  child.on('exit', () => {
    clearInterval(poll);
    if (edgeLogin.done) return;
    edgeLogin = { child: null, cdp: null, done: false };
    send('login:closed', {});
  });
}

async function probeLogin() {
  try {
    const cookies = await session.fromPartition(LOGIN_PARTITION).cookies.get({});
    if (isLoggedIn(cookies)) {
      writeCookiesFile(cookies);
      saveConfig({ auth: { type: 'file', cookieFile: getCookieFilePath() } });
    }
  } catch {}
  const cfg = loadConfig();
  const file = cfg.auth && cfg.auth.type === 'file' ? cfg.auth.cookieFile : null;
  send('auth:state', {
    signedIn: !!(file && fs.existsSync(file) && cookiesFileHasYoutubeAuth(file)),
    channelName: cfg.auth ? cfg.auth.channelName || null : null
  });
  const sxm = cfg.siriusAuth && cfg.siriusAuth.type === 'file' ? cfg.siriusAuth.cookieFile : null;
  send('sxm-auth:state', {
    signedIn: !!(sxm && fs.existsSync(sxm) && cookiesFileHasSiriusAuth(sxm))
  });
}

function parseProgress(line) {
  const out = {};
  const pct = line.match(/([\d.]+)%\s+of\s+~?\s*([\d.]+\w*)/);
  if (pct) {
    out.percent = Math.min(parseFloat(pct[1]), 100);
    out.total = pct[2].replace('~', '');
  }
  const speed = line.match(/at\s+([\d.]+\w*\/s)/);
  if (speed) out.speed = speed[1];
  const eta = line.match(/ETA\s+([\d:]+|unknown)/);
  if (eta) out.eta = eta[1];
  return out;
}

function statOr0(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

function audioCodecArgs(fmt, quality) {
  const k = String(quality || 'best').toLowerCase();
  const kbps = k.endsWith('k') ? k : k + 'k';
  if (fmt === 'mp3') {
    if (quality === 'best') return ['-c:a', 'libmp3lame', '-q:a', '0'];
    if (quality === 'worst') return ['-c:a', 'libmp3lame', '-q:a', '9'];
    return ['-c:a', 'libmp3lame', '-b:a', kbps];
  }
  if (fmt === 'wav') return ['-c:a', 'pcm_s16le'];
  if (fmt === 'flac') return ['-c:a', 'flac'];
  if (fmt === 'opus') return ['-c:a', 'libopus', '-b:a', quality === 'best' ? '160k' : kbps];
  return ['-c:a', 'aac', '-b:a', quality === 'best' ? '256k' : kbps];
}

function extractAudioFromVideo(job) {
  const mp4 = job.finalFile;
  const fmt = job.settings.format || 'mp3';
  const quality = job.settings.quality || 'best';
  const audioPath = mp4.replace(/\.\w+$/, '') + '.' + fmt;
  const ff = path.join(RESOURCES_BIN, 'ffmpeg.exe');
  const args = ['-y', '-i', mp4, '-vn', ...audioCodecArgs(fmt, quality), audioPath];
  send('download:converting', { id: job.id, file: audioPath });
  return new Promise((resolve) => {
    const child = spawn(ff, args, { windowsHide: true });
    child.on('error', () => resolve());
    child.on('exit', () => resolve());
  }).then(() => {
    if (fs.existsSync(audioPath)) job.audioFile = audioPath;
  });
}

function pushHistory(entries) {
  const history = loadConfig().history || [];
  history.unshift(...entries);
  saveConfig({ history: history.slice(0, 100) });
}

function finishJob(job) {
  const file = job.finalFile || null;
  const size = statOr0(file);
  if (job.audioFile) {
    const audioSize = statOr0(job.audioFile);
    pushHistory([
      {
        name: path.basename(job.audioFile),
        path: job.audioFile,
        size: audioSize,
        format: job.settings.format || 'mp3',
        at: Date.now()
      },
      { name: path.basename(file), path: file, size, format: 'mp4', at: Date.now() }
    ]);
    send('download:done', { id: job.id, file: job.audioFile, dir: job.outDir, size: audioSize, url: job.url });
  } else if (file) {
    pushHistory([
      { name: path.basename(file), path: file, size, format: job.format, at: Date.now() }
    ]);
    send('download:done', { id: job.id, file, dir: job.outDir, size, url: job.url });
  } else {
    send('download:done', { id: job.id, file: null, dir: job.outDir, size, url: job.url });
  }
}

function removeVenevisionInfo(job) {
  if (!job || !job.venevision || !job.venevision.infoFile) return;
  try {
    fs.rmSync(job.venevision.infoFile, { force: true });
  } catch {}
  job.venevision.infoFile = null;
}

function handleExit(job, code) {
  sxmDebug('[yt-dlp] exited code=' + code + (job.lastError ? ' lastError=' + job.lastError : ''));
  if (job.keyServer) {
    try {
      job.keyServer.close();
    } catch {}
    job.keyServer = null;
  }
  removeVenevisionInfo(job);
  if (activeJob === job) activeJob = null;
  if (!job) return;
  if (job.ageGateTriggered) return;
  if (job.canceled) {
    send('download:canceled', { id: job.id });
    return;
  }
  if (code === 0) {
    if (job.settings.type === 'both' && job.finalFile && fs.existsSync(job.finalFile)) {
      extractAudioFromVideo(job).then(() => finishJob(job));
      return;
    }
    finishJob(job);
  } else {
    const msg = job.lastError || `yt-dlp exited with code ${code}`;
    send('download:error', { id: job.id, message: msg });
    if (!job.sirius && FORMAT_ERROR_PATTERN.test(msg)) {
      const formatsUrl = job.venevision ? job.venevision.entries[0].url : job.url;
      listFormats(formatsUrl, !job.venevision && !!job.settings.playlist).then((res) => {
        if (res.ok) {
          send('download:formats', {
            id: job.id,
            url: job.url,
            requested: job.settings.format || '',
            audio: res.formats.audio,
            video: res.formats.video
          });
        }
      });
    }
  }
}

function pruneHistory(cfg) {
  const history = (cfg.history || []).filter((h) => h.path && fs.existsSync(h.path));
  if (history.length !== (cfg.history || []).length) {
    saveConfig({ history });
  }
  return history;
}

ipcMain.handle('app:get-state', () => {
  const cfg = loadConfig();
  const bundled = bundledYtDlp();
  const outDir = cfg.outDir || path.join(os.homedir(), 'Music', 'TubeGrab');
  if (!fs.existsSync(outDir)) ensureDir(outDir);
  return {
    ytdlpPath: ytdlpPath || resolveYtDlp(),
    ytdlpBundled: !!bundled,
    outDir,
    type: cfg.type || 'audio',
    format: cfg.format || 'mp3',
    formatId: cfg.formatId || null,
    quality: cfg.quality || 'best',
    videoQuality: cfg.videoQuality || 'best',
    playlist: !!cfg.playlist,
    metadata: cfg.metadata !== false,
    thumbnail: !!cfg.thumbnail,
    history: pruneHistory(cfg),
    active: !!activeJob,
    sxmSignedIn: !!currentSiriusAuth()
  };
});

ipcMain.handle('history:delete', async (event, filePath) => {
  if (!filePath) return { ok: false, error: 'No file path.' };
  const cfg = loadConfig();
  saveConfig({ history: (cfg.history || []).filter((h) => h.path !== filePath) });
  try {
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true };
});

ipcMain.handle('dialog:pick-dir', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

ipcMain.handle('dialog:pick-cookie', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Select cookies.txt file',
    properties: ['openFile'],
    filters: [
      { name: 'Netscape cookies', extensions: ['txt'] },
      { name: 'All files', extensions: ['*'] }
    ]
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

ipcMain.handle('ytdlp:pick', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Locate yt-dlp.exe',
    properties: ['openFile'],
    filters: [{ name: 'Executables', extensions: ['exe'] }]
  });
  if (res.canceled || !res.filePaths.length) return null;
  const p = res.filePaths[0];
  ytdlpPath = p;
  saveConfig({ ytdlpPath: p });
  return p;
});

ipcMain.handle('ytdlp:check-update', async () => runYtDlpUpdateCheck(true));

function ensureDir(dir) {
  if (!dir) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

// `vv` (optional): a resolveVenevision() result; the job then reads a generated
// info JSON instead of passing settings.url to yt-dlp.
function launchDownload(settings, auth, vv) {
  const url = String(settings.url || '').trim();
  if (!/^https?:\/\/.+/.test(url)) return { ok: false, error: 'Enter a valid YouTube URL.' };
  const outDir = String(settings.outDir || '').trim();
  if (!outDir) return { ok: false, error: 'Output folder is not set. Choose a folder first.' };
  if (!ensureDir(outDir)) return { ok: false, error: 'Could not create the output folder: ' + outDir };

  const ytdlp = resolveYtDlp();
  if (!ytdlp) {
    send('ytdlp:missing');
    return { ok: false, error: 'yt-dlp could not be found. Choose its location manually.' };
  }
  if (!fs.existsSync(ytdlp)) return { ok: false, error: 'yt-dlp path no longer exists.' };
  ytdlpPath = ytdlp;

  let venevision = null;
  let inputArgs = null;
  if (vv) {
    let infoFile;
    try {
      infoFile = writeVenevisionInfoJson(vv);
    } catch (e) {
      return { ok: false, error: 'Could not write the Venevision Play episode list: ' + e.message };
    }
    venevision = { infoFile, entries: vv.entries };
    inputArgs = ['--no-clean-info-json', '--load-info-json', infoFile];
  }

  const args = [...buildArgs(settings, inputArgs), ...buildAuthArgs(auth)];

  const job = {
    id: Date.now(),
    child: null,
    url,
    outDir,
    format: settings.format || 'mp3',
    canceled: false,
    lastError: null,
    finalFile: null,
    title: null,
    settings,
    usedCookies: !!auth,
    ageGateTriggered: false,
    sirius: false,
    venevision,
    sxmWindow: null,
    captureCancel: null
  };
  activeJob = job;

  let child;
  try {
    child = spawn(ytdlp, args, { windowsHide: true, env: ytdlpEnv() });
  } catch (err) {
    if (activeJob === job) activeJob = null;
    removeVenevisionInfo(job);
    return { ok: false, error: 'Failed to launch yt-dlp: ' + err.message };
  }
  monitorYtDlpChild(child, job);

  return { ok: true, id: job.id };
}

function monitorYtDlpChild(child, job) {
  job.child = child;
  let buffer = '';
  let lastProgress = 0;

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      sxmDebug('[yt-dlp] ' + line);
      send('download:log', { id: job.id, line });

      let title = line.match(/^\[youtube\]\s+[\w-]{11}:\s+(.+)$/);
      if (title) {
        job.title = title[1];
        send('download:title', { id: job.id, title: title[1] });
      }

      if (job.venevision) {
        const item = line.match(/^\[download\]\s+Downloading item (\d+) of (\d+)$/);
        const entry = item && job.venevision.entries[Number(item[1]) - 1];
        if (entry) {
          job.title = item[2] === '1' ? entry.title : entry.title + ' (' + item[1] + ' of ' + item[2] + ')';
          send('download:title', { id: job.id, title: job.title });
        }
      }

      let dest = line.match(/^\[download\]\s+Destination:\s+(.+)$/);
      if (dest) job.finalFile = dest[1].trim();

      let merger = line.match(/^\[Merger\]\s+Merging formats into\s+"(.+)"$/);
      if (merger) {
        job.finalFile = merger[1].trim();
        send('download:converting', { id: job.id, file: job.finalFile });
        continue;
      }

      let conv = line.match(/^\[ExtractAudio\]\s+Destination:\s+(.+)$/);
      if (conv) {
        job.finalFile = conv[1].trim();
        send('download:converting', { id: job.id, file: job.finalFile });
        continue;
      }

      if (line.includes('[download]')) {
        const p = parseProgress(line);
        if (p.percent !== undefined && p.percent !== lastProgress) {
          lastProgress = p.percent;
          send('download:progress', { id: job.id, ...p, title: job.title });
        }
      }
    }
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    sxmDebug('[yt-dlp:err] ' + text.trim());
    send('download:log', { id: job.id, line: text.trim() });
    const m = text.match(/^ERROR:\s*(.+)$/m);
    if (m) {
      const msg = m[1].trim();
      job.lastError = msg;
      if (!job.sirius && !job.venevision && isAgeGate(msg) && !job.ageGateTriggered) {
        job.ageGateTriggered = true;
        job.canceled = true;
        activeJob = null;
        pendingRetryJob = job;
        const auth = currentAuth();
        const canAutoRetry = !job.usedCookies && !!auth;
        killProcessTree(child).then(() => {
          if (canAutoRetry) {
            retryPendingWithCookies();
          } else {
            send('download:agegate', { id: job.id, url: job.url, message: msg });
          }
        });
      }
    }
  });

  child.on('error', (err) => {
    if (err.code === 'ENOENT') {
      job.lastError = 'yt-dlp executable not found.';
      send('ytdlp:missing');
    } else {
      job.lastError = err.message;
    }
    if (activeJob === job) {
      activeJob = null;
      send('download:error', { id: job.id, message: job.lastError });
    }
  });

  child.on('exit', (code) => handleExit(job, code));
}

ipcMain.handle('download:start', async (event, settings) => {
  if (activeJob) return { ok: false, error: 'A download is already in progress.' };
  if (isSiriusUrl(settings.url)) {
    saveConfig({
      format: settings.format || 'mp3',
      quality: settings.quality || 'best',
      outDir: settings.outDir || ''
    });
    return launchSiriusDownload(settings);
  }
  let vv = null;
  if (isVenevisionUrl(settings.url)) {
    try {
      vv = await resolveVenevision(settings.url, !!settings.playlist);
    } catch (e) {
      sxmDebug('[venevision] resolve failed for ' + settings.url + ': ' + e.message);
      return { ok: false, error: e.message };
    }
    sxmDebug(
      '[venevision] resolved ' + settings.url + ' -> "' + vv.title + '", ' + vv.entries.length + ' episode(s)' +
        (vv.skipped ? ', ' + vv.skipped + ' skipped (no stream URL or not authorized)' : '')
    );
    if (activeJob) return { ok: false, error: 'A download is already in progress.' };
  }
  saveConfig({
    type: settings.type || 'audio',
    format: settings.format || 'mp3',
    formatId: settings.formatId || null,
    quality: settings.quality || 'best',
    videoQuality: settings.videoQuality || 'best',
    outDir: settings.outDir || ''
  });
  return vv ? launchDownload(settings, null, vv) : launchDownload(settings, currentAuth());
});

ipcMain.handle('formats:list', async (event, settings) => {
  const url = String((settings && settings.url) || '').trim();
  if (!/^https?:\/\/.+/.test(url)) return { ok: false, error: 'Enter a valid YouTube URL.' };
  if (isVenevisionUrl(url)) {
    try {
      const vv = await resolveVenevision(url, true);
      return listFormats(vv.entries[0].url, false);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
  return listFormats(url, !!(settings && settings.playlist));
});

ipcMain.handle('login:open', async () => {
  openBrowserLogin();
  return { ok: true };
});

ipcMain.handle('auth:get', async () => {
  const cfg = loadConfig();
  const file = cfg.auth && cfg.auth.type === 'file' ? cfg.auth.cookieFile : null;
  return {
    signedIn: !!(file && fs.existsSync(file) && cookiesFileHasYoutubeAuth(file)),
    cookieFile: file,
    channelName: cfg.auth ? cfg.auth.channelName || null : null
  };
});

ipcMain.handle('auth:clear', async () => {
  closeEdgeLogin();
  try {
    fs.rmSync(getCookieFilePath(), { force: true });
  } catch {}
  try {
    fs.rmSync(path.join(app.getPath('userData'), 'browser-login-profile'), {
      recursive: true,
      force: true
    });
  } catch {}
  try {
    await session.fromPartition(LOGIN_PARTITION).clearStorageData();
  } catch {}
  const cfg = loadConfig();
  delete cfg.auth;
  saveConfig(cfg);
  send('auth:state', { signedIn: false });
  return { ok: true };
});

ipcMain.handle('download:retry', async (event, auth) => {
  if (activeJob) return { ok: false, error: 'A download is already in progress.' };
  if (!pendingRetryJob) return { ok: false, error: 'Nothing to retry.' };
  const job = pendingRetryJob;
  pendingRetryJob = null;
  return launchDownload(job.settings, auth);
});

ipcMain.handle('download:cancel', async () => {
  closeSxmEdge();
  if (pendingSxmJob) {
    pendingSxmJob = null;
    if (sxmLoginWindow && !sxmLoginWindow.isDestroyed()) sxmLoginWindow.close();
  }
  if (!activeJob) return { ok: false };
  activeJob.canceled = true;
  if (activeJob.captureCancel) activeJob.captureCancel();
  if (activeJob.sxmWindow && !activeJob.sxmWindow.isDestroyed()) activeJob.sxmWindow.destroy();
  if (activeJob.child) await killProcessTree(activeJob.child);
  return { ok: true };
});

async function openSxmBrowserStandalone() {
  const found = findBrowser();
  if (!found) {
    openSxmLoginWindow();
    return;
  }
  const profile = path.join(app.getPath('userData'), 'sxm-browser-profile');
  spawn(
    found.exe,
    ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', SXM_SIGNIN_URL],
    { windowsHide: false, stdio: 'ignore' }
  );
}

ipcMain.handle('sxm:login-open', async () => {
  openSxmBrowserStandalone();
  return { ok: true };
});

ipcMain.handle('sxm:auth-get', async () => {
  const cfg = loadConfig();
  const a = cfg.siriusAuth;
  const file = a && a.type === 'file' ? a.cookieFile : null;
  return { signedIn: !!(file && fs.existsSync(file) && cookiesFileHasSiriusAuth(file)) };
});

ipcMain.handle('sxm:auth-clear', async () => {
  closeSxmEdge();
  if (sxmLoginWindow && !sxmLoginWindow.isDestroyed()) sxmLoginWindow.close();
  if (pendingSxmJob) pendingSxmJob = null;
  try {
    fs.rmSync(getSxmCookieFilePath(), { force: true });
  } catch {}
  try {
    fs.rmSync(path.join(app.getPath('userData'), 'sxm-browser-profile'), {
      recursive: true,
      force: true
    });
  } catch {}
  try {
    await session.fromPartition(SXM_LOGIN_PARTITION).clearStorageData();
  } catch {}
  const cfg = loadConfig();
  delete cfg.siriusAuth;
  saveConfig(cfg);
  send('sxm-auth:state', { signedIn: false });
  return { ok: true };
});

ipcMain.handle('shell:open', async (event, p) => {
  if (p) require('electron').shell.openPath(p);
});

ipcMain.handle('shell:reveal', async (event, p) => {
  if (p) require('electron').shell.showItemInFolder(p);
});

app.whenReady().then(() => {
  ytdlpPath = resolveYtDlp();
  createWindow();
  probeLogin();
  // Fire and forget: never block the window on a network round trip.
  setTimeout(async () => {
    try {
      const pruned = await pruneStaleManaged({
        managedPath: path.join(MANAGED_BIN(), 'yt-dlp.exe'),
        bundledPath: bundledYtDlp(),
        spawn,
        log: (m) => sxmDebug('[yt-dlp-update] ' + m)
      });
      if (pruned) ytdlpPath = resolveYtDlp();
    } catch {}
    runYtDlpUpdateCheck(false).catch(() => {});
  }, 2000);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    closeEdgeLogin();
    app.quit();
  }
});
