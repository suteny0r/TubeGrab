const { app, BrowserWindow, ipcMain, dialog, session } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');

const RESOURCES_BIN = app.isPackaged
  ? path.join(process.resourcesPath, 'bin')
  : path.join(__dirname, 'resources', 'bin');

let mainWindow = null;
let ytdlpPath = null;
let activeJob = null;
let pendingRetryJob = null;
let loginWindow = null;

const LOGIN_PARTITION = 'persist:youtube-login';
const LOGIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.117 Safari/537.36';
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

function buildArgs(settings) {
  const args = ['--newline'];
  args.push(settings.playlist ? '--yes-playlist' : '--no-playlist');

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
  args.push(settings.url);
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

function writeCookiesFile(cookies) {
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
  fs.writeFileSync(getCookieFilePath(), lines.join('\n'), 'utf8');
}

const YOUTUBE_AUTH_COOKIES = ['__Secure-1PSID', '__Secure-1PAPISID', 'SID', 'SAPISID', 'LOGIN_INFO'];

function isLoggedIn(cookies) {
  return cookies.some(
    (c) =>
      /youtube\.com$/.test(c.domain || '') && YOUTUBE_AUTH_COOKIES.includes(c.name)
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

function retryPendingWithCookies() {
  if (!pendingRetryJob) return;
  const job = pendingRetryJob;
  pendingRetryJob = null;
  const file = getCookieFilePath();
  if (!fs.existsSync(file)) return;
  const res = launchDownload(job.settings, { type: 'file', cookieFile: file });
  if (!res.ok) send('download:error', { id: Date.now(), message: res.error });
}

function openLoginWindow() {
  if (loginWindow) {
    loginWindow.focus();
    return;
  }
  const ses = session.fromPartition(LOGIN_PARTITION);
  ses.setUserAgent(LOGIN_UA);
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    headers['User-Agent'] = LOGIN_UA;
    headers['Sec-CH-UA'] = '"Not_A Brand";v="8", "Chromium";v="130", "Google Chrome";v="130"';
    headers['Sec-CH-UA-Full-Version-List'] =
      '"Not_A Brand";v="8.0.0.0", "Chromium";v="130.0.6723.117", "Google Chrome";v="130.0.6723.117"';
    headers['Sec-CH-UA-Mobile'] = '?0';
    headers['Sec-CH-UA-Platform'] = '"Windows"';
    headers['Sec-CH-UA-Platform-Version'] = '"15.0.0"';
    headers['Sec-CH-UA-Arch'] = '"x86"';
    headers['Sec-CH-UA-Bitness'] = '"64"';
    headers['Sec-CH-UA-Model'] = '""';
    callback({ requestHeaders: headers });
  });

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
}

function parseProgress(line) {
  const out = {};
  const pct = line.match(/([\d.]+)%\s+of\s+(~?[\d.]+\w*)/);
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

function handleExit(job, code) {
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
    if (FORMAT_ERROR_PATTERN.test(msg)) {
      listFormats(job.url, !!job.settings.playlist).then((res) => {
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
    active: !!activeJob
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

function ensureDir(dir) {
  if (!dir) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

function launchDownload(settings, auth) {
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

  const args = [...buildArgs(settings), ...buildAuthArgs(auth)];

  let child;
  try {
    child = spawn(ytdlp, args, { windowsHide: true, env: ytdlpEnv() });
  } catch (err) {
    return { ok: false, error: 'Failed to launch yt-dlp: ' + err.message };
  }

  const job = {
    id: Date.now(),
    child,
    url,
    outDir,
    format: settings.format || 'mp3',
    canceled: false,
    lastError: null,
    finalFile: null,
    title: null,
    settings,
    usedCookies: !!auth,
    ageGateTriggered: false
  };
  activeJob = job;

  let buffer = '';
  let lastProgress = 0;

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      send('download:log', { id: job.id, line });

      let title = line.match(/^\[youtube\]\s+[\w-]{11}:\s+(.+)$/);
      if (title) {
        job.title = title[1];
        send('download:title', { id: job.id, title: title[1] });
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
    send('download:log', { id: job.id, line: text.trim() });
    const m = text.match(/^ERROR:\s*(.+)$/m);
    if (m) {
      const msg = m[1].trim();
      job.lastError = msg;
      if (isAgeGate(msg) && !job.ageGateTriggered) {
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

  return { ok: true, id: job.id };
}

ipcMain.handle('download:start', async (event, settings) => {
  if (activeJob) return { ok: false, error: 'A download is already in progress.' };
  saveConfig({
    type: settings.type || 'audio',
    format: settings.format || 'mp3',
    formatId: settings.formatId || null,
    quality: settings.quality || 'best',
    videoQuality: settings.videoQuality || 'best',
    outDir: settings.outDir || ''
  });
  return launchDownload(settings, currentAuth());
});

ipcMain.handle('formats:list', async (event, settings) => {
  const url = String((settings && settings.url) || '').trim();
  if (!/^https?:\/\/.+/.test(url)) return { ok: false, error: 'Enter a valid YouTube URL.' };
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
  if (!activeJob) return { ok: false };
  activeJob.canceled = true;
  await killProcessTree(activeJob.child);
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
