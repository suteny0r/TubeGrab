const $ = (id) => document.getElementById(id);

const el = {
  engineStatus: $('engine-status'),
  urlInput: $('url-input'),
  urlHint: $('url-hint'),
  pasteBtn: $('paste-btn'),
  downloadBtn: $('download-btn'),
  formatSelect: $('format-select'),
  qualitySelect: $('quality-select'),
  formatWarning: $('format-warning'),
  typeSelect: $('type-select'),
  videoQualitySelect: $('video-quality-select'),
  folderInput: $('folder-input'),
  folderBtn: $('folder-btn'),
  optPlaylist: $('opt-playlist'),
  optMetadata: $('opt-metadata'),
  optThumbnail: $('opt-thumbnail'),
  progressCard: $('progress-card'),
  progressTitle: $('progress-title'),
  progressStatus: $('progress-status'),
  progressPercent: $('progress-percent'),
  progressBar: $('progress-bar'),
  progressSpeed: $('progress-speed'),
  progressEta: $('progress-eta'),
  cancelBtn: $('cancel-btn'),
  historyList: $('history-list'),
  logToggle: $('log-toggle'),
  logBox: $('log-box'),
  statusbar: $('statusbar'),
  loginModal: $('login-modal'),
  loginMsg: $('login-msg'),
  loginAppBtn: $('login-app-btn'),
  browserSelect: $('browser-select'),
  cookieFileInput: $('cookie-file-input'),
  cookieBrowseBtn: $('cookie-browse-btn'),
  loginHint: $('login-hint'),
  loginCancelBtn: $('login-cancel-btn'),
  loginRetryBtn: $('login-retry-btn'),
  signinBtn: $('signin-btn'),
  youtubeStatus: $('youtube-status'),
  youtubeStatusText: $('youtube-status-text'),
  signoutBtn: $('signout-btn'),
  sxmStatus: $('sxm-status'),
  sxmStatusText: $('sxm-status-text'),
  sxmSigninBtn: $('sxm-signin-btn'),
  sxmSignoutBtn: $('sxm-signout-btn'),
  sxmModal: $('sxm-modal'),
  sxmMsg: $('sxm-msg'),
  sxmLoginOpenBtn: $('sxm-login-open-btn'),
  sxmCancelBtn: $('sxm-cancel-btn')
};

let state = null;
let busy = false;
let logLines = [];
let pendingAuth = { browser: 'edge', cookieFile: null };
let formatListActive = false;
let containerFormat = 'mp3';

const CONTAINER_OPTIONS = [
  ['mp3', 'MP3'],
  ['m4a', 'M4A (AAC)'],
  ['opus', 'Opus'],
  ['aac', 'AAC'],
  ['wav', 'WAV (lossless)'],
  ['flac', 'FLAC (lossless)']
];

const FORMATS_WITHOUT_QUALITY = ['wav', 'flac'];

function setStatus(msg) {
  el.statusbar.textContent = msg;
}

function friendlyError(msg) {
  if (/DPAPI|failed to decrypt|could not extract cookies/i.test(msg)) {
    return msg + '  Tip: close the browser fully and retry, or export a cookies.txt and choose it in the login prompt.';
  }
  if (/is currently running|browser.*running/i.test(msg)) {
    return msg + '  Tip: close the browser fully, then retry.';
  }
  return msg;
}

function showHint(msg) {
  if (msg) {
    el.urlHint.textContent = msg;
    el.urlHint.classList.remove('hidden');
  } else {
    el.urlHint.classList.add('hidden');
  }
}

function showFormatWarning(msg) {
  if (msg) {
    el.formatWarning.textContent = msg;
    el.formatWarning.classList.remove('hidden');
  } else {
    el.formatWarning.classList.add('hidden');
  }
}

function restoreContainerOptions() {
  el.formatSelect.innerHTML = '';
  for (const [value, label] of CONTAINER_OPTIONS) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    el.formatSelect.appendChild(o);
  }
}

let lastFormatData = { audio: [], video: [] };

function populateFormats(d) {
  containerFormat = state && state.format ? state.format : 'mp3';
  lastFormatData = { audio: d.audio || [], video: d.video || [] };
  const type = el.typeSelect.value;
  const wantVideo = type === 'video' || type === 'both';
  const formats = wantVideo ? lastFormatData.video : lastFormatData.audio;
  const label = wantVideo ? 'video' : 'audio';
  if (!formats.length) {
    formatListActive = false;
    restoreContainerOptions();
    showFormatWarning(
      'No downloadable ' + label + ' formats were found for this video (only images/storyboards are listed). YouTube is likely requiring a PO token for this video; check the log for details.'
    );
    setStatus('No ' + label + ' formats available for this video.');
    return;
  }
  formatListActive = true;
  el.formatSelect.innerHTML = '';
  const best = document.createElement('option');
  best.value = 'code:best';
  best.textContent = 'best - best available ' + label;
  el.formatSelect.appendChild(best);
  for (const f of formats) {
    const o = document.createElement('option');
    o.value = 'code:' + f.code;
    o.textContent = f.code + ' - ' + (f.ext || '') + '  ' + (f.desc.split('|')[0] || '').trim();
    el.formatSelect.appendChild(o);
  }
  const prev = state && state.formatId;
  if (prev) {
    const v = 'code:' + prev;
    if (Array.from(el.formatSelect.options).some((o) => o.value === v)) el.formatSelect.value = v;
  }
  syncQualityVisibility();
  showFormatWarning(
    'The selected ' + label + ' format is not available for this video. Choose one of the available formats, then click Download.'
  );
  el.formatSelect.focus();
  setStatus('Format unavailable. Pick a format from the list and click Download again.');
}

function formatBytes(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return v.toFixed(1) + ' ' + units[i];
}

function qualityVisible() {
  return !FORMATS_WITHOUT_QUALITY.includes(el.formatSelect.value);
}

function syncTypeVisibility() {
  const type = el.typeSelect.value;
  const audioMode = type === 'audio' || type === 'both';
  const videoMode = type === 'video' || type === 'both';
  el.formatSelect.closest('.field').style.display = audioMode ? '' : 'none';
  el.qualitySelect.closest('.field').style.display = audioMode && qualityVisible() ? '' : 'none';
  el.videoQualitySelect.closest('.field').style.display = videoMode ? '' : 'none';
  if (!audioMode && el.formatSelect.value.startsWith('code:')) {
    restoreContainerOptions();
    formatListActive = false;
  }
  showFormatWarning('');
}

function syncQualityVisibility() {
  const type = el.typeSelect.value;
  const audioMode = type === 'audio' || type === 'both';
  const hide = formatListActive || !qualityVisible() || !audioMode;
  el.qualitySelect.closest('.field').style.display = hide ? 'none' : '';
}

function renderEngineStatus() {
  const s = state;
  if (!s) return;
  if (s.ytdlpPath) {
    const label = s.ytdlpBundled
      ? 'Engine: yt-dlp (bundled)'
      : 'Engine: yt-dlp (' + (s.ytdlpPath.split(/[\\/]/).pop() === 'yt-dlp.exe' ? 'system' : 'custom') + ')';
    el.engineStatus.textContent = label;
    el.engineStatus.classList.add('ok');
    el.engineStatus.classList.remove('missing');
    el.engineStatus.title = s.ytdlpPath;
  } else {
    el.engineStatus.textContent = 'Engine: yt-dlp missing';
    el.engineStatus.classList.add('missing');
    el.engineStatus.classList.remove('ok');
  }
}

function renderHistory() {
  const items = state.history || [];
  el.historyList.innerHTML = '';
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nothing downloaded yet.';
    el.historyList.appendChild(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'history-item';

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = item.name;
    name.title = item.path;

    const meta = document.createElement('span');
    meta.className = 'meta';
    const d = new Date(item.at);
    const when = d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    meta.textContent = (item.format || '').toUpperCase() + ' ' + formatBytes(item.size) + ' - ' + when;

    const actions = document.createElement('div');
    actions.className = 'actions';

    const playBtn = document.createElement('button');
    playBtn.className = 'mini-btn';
    playBtn.textContent = 'Play';
    playBtn.addEventListener('click', () => window.api.openPath(item.path));

    const openBtn = document.createElement('button');
    openBtn.className = 'mini-btn';
    openBtn.textContent = 'Open folder';
    openBtn.addEventListener('click', () => window.api.reveal(item.path));

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'mini-btn danger';
    deleteBtn.textContent = 'Delete';
    deleteBtn.addEventListener('click', async () => {
      if (!window.confirm('Delete "' + item.name + '" from disk and remove it from history?')) return;
      const res = await window.api.deleteHistoryItem(item.path);
      if (res && !res.ok) {
        setStatus('Could not delete file: ' + (res.error || 'unknown error'));
      }
      const s = await window.api.getState();
      state = s;
      renderHistory();
      setStatus('Deleted: ' + item.name);
    });

    actions.appendChild(playBtn);
    actions.appendChild(openBtn);
    actions.appendChild(deleteBtn);

    li.appendChild(name);
    li.appendChild(meta);
    li.appendChild(actions);
    el.historyList.appendChild(li);
  }
}

function pushLog(line) {
  if (!line) return;
  logLines.push(line);
  if (logLines.length > 400) logLines.shift();
  el.logBox.textContent = logLines.join('\n');
  el.logBox.scrollTop = el.logBox.scrollHeight;
}

function setDownloading(active) {
  busy = active;
  el.downloadBtn.disabled = active;
  el.cancelBtn.disabled = !active;
  el.progressCard.classList.toggle('hidden', !active);
}

function renderAuth(auth) {
  const signedIn = auth ? !!auth.signedIn : false;
  const name = auth ? auth.channelName : null;
  if (signedIn) {
    el.youtubeStatus.classList.add('logged-in');
    el.youtubeStatus.classList.remove('logged-out');
    el.youtubeStatusText.textContent = name ? 'Logged in as ' + name : 'Logged in to YouTube';
    el.youtubeStatus.title = name ? 'Signed in to YouTube as ' + name : 'Signed in to YouTube';
    el.signinBtn.classList.add('hidden');
    el.signoutBtn.classList.remove('hidden');
  } else {
    el.youtubeStatus.classList.remove('logged-in');
    el.youtubeStatus.classList.add('logged-out');
    el.youtubeStatusText.textContent = 'Not signed in';
    el.youtubeStatus.title = '';
    el.signinBtn.classList.remove('hidden');
    el.signoutBtn.classList.add('hidden');
  }
}

function renderSxmAuth(auth) {
  const signedIn = auth ? !!auth.signedIn : false;
  if (signedIn) {
    el.sxmStatus.classList.add('logged-in');
    el.sxmStatus.classList.remove('logged-out');
    el.sxmStatusText.textContent = 'SiriusXM: on';
    el.sxmStatus.title = 'Signed in to SiriusXM';
    el.sxmSigninBtn.classList.add('hidden');
    el.sxmSignoutBtn.classList.remove('hidden');
  } else {
    el.sxmStatus.classList.remove('logged-in');
    el.sxmStatus.classList.add('logged-out');
    el.sxmStatusText.textContent = 'SiriusXM: off';
    el.sxmStatus.title = '';
    el.sxmSigninBtn.classList.remove('hidden');
    el.sxmSignoutBtn.classList.add('hidden');
  }
}

function openAppLogin() {
  el.loginHint.textContent =
    'Sign in to YouTube in the Edge window that just opened. It will close automatically. Passkey or password both work.';
  el.loginHint.classList.remove('hidden');
  setStatus('Sign-in window opened. Log in to YouTube in that window.');
  window.api.openLogin();
}

function showLoginModal(msg) {
  el.loginMsg.textContent = msg;
  el.cookieFileInput.value = '';
  pendingAuth.cookieFile = null;
  el.loginHint.classList.add('hidden');
  el.loginModal.classList.remove('hidden');
}

function hideLoginModal() {
  el.loginModal.classList.add('hidden');
}

function showSxmModal(msg) {
  if (msg) el.sxmMsg.textContent = msg;
  el.sxmModal.classList.remove('hidden');
}

function hideSxmModal() {
  el.sxmModal.classList.add('hidden');
}

async function retryWithLogin() {
  const auth = { type: 'browser', browser: el.browserSelect.value };
  if (el.cookieFileInput.value) {
    auth.type = 'file';
    auth.cookieFile = el.cookieFileInput.value;
  }
  hideLoginModal();
  el.progressTitle.textContent = 'Retrying with login...';
  el.progressStatus.textContent =
    auth.type === 'file' ? 'Using cookies.txt' : 'Using ' + el.browserSelect.options[el.browserSelect.selectedIndex].text + ' cookies';
  el.progressPercent.textContent = '0%';
  el.progressBar.classList.remove('busy');
  el.progressBar.style.width = '0%';
  setStatus('Retrying with login...');
  const res = await window.api.retryDownload(auth);
  if (!res.ok) {
    setDownloading(false);
    showHint(res.error);
    setStatus(res.error);
  }
}

async function startDownload() {
  showHint('');
  showFormatWarning('');
  const url = el.urlInput.value.trim();
  if (!url) {
    showHint('Enter a URL first.');
    return;
  }
  const sel = el.formatSelect.value;
  const formatId = sel.startsWith('code:') ? sel.slice(5) : null;
  const settings = {
    url,
    outDir: el.folderInput.value,
    type: el.typeSelect.value,
    format: formatListActive ? containerFormat : el.formatSelect.value,
    formatId,
    quality: el.qualitySelect.value,
    videoQuality: el.videoQualitySelect.value,
    playlist: el.optPlaylist.checked,
    metadata: el.optMetadata.checked,
    thumbnail: el.optThumbnail.checked
  };
  setDownloading(true);
  el.progressTitle.textContent = 'Preparing...';
  el.progressStatus.textContent = /^https:\/\/(www\.)?siriusxm\.com\//i.test(url)
    ? 'Contacting SiriusXM...'
    : /^https?:\/\/(www\.)?venevisionplay\.com\//i.test(url)
      ? 'Contacting Venevision Play...'
      : 'Contacting YouTube...';
  el.progressPercent.textContent = '0%';
  el.progressBar.classList.remove('busy');
  el.progressBar.style.width = '0%';
  el.progressSpeed.textContent = '';
  el.progressEta.textContent = '';
  setStatus('Starting download...');
  const res = await window.api.startDownload(settings);
  if (!res.ok) {
    setDownloading(false);
    showHint(res.error);
    setStatus(res.error);
  }
}

function handleProgress(d) {
  if (!busy) return;
  const pct = d.percent !== undefined ? d.percent : 0;
  el.progressPercent.textContent = pct.toFixed(1) + '%';
  if (pct > 0) {
    el.progressBar.classList.remove('busy');
    el.progressBar.style.width = pct + '%';
  }
  if (d.title) el.progressTitle.textContent = d.title;
  if (d.eta) el.progressEta.textContent = 'ETA ' + d.eta;
  if (d.speed) el.progressSpeed.textContent = d.speed + ' /s';
}

async function init() {
  state = await window.api.getState();
  el.folderInput.value = state.outDir || '';
  el.typeSelect.value = state.type || 'audio';
  el.formatSelect.value = state.format || 'mp3';
  el.qualitySelect.value = state.quality || 'best';
  el.videoQualitySelect.value = state.videoQuality || 'best';
  el.optPlaylist.checked = !!state.playlist;
  el.optMetadata.checked = state.metadata !== false;
  el.optThumbnail.checked = !!state.thumbnail;

  syncTypeVisibility();
  syncQualityVisibility();
  renderEngineStatus();
  renderHistory();

  const auth = await window.api.getAuth();
  renderAuth(auth);

  renderSxmAuth({ signedIn: !!state.sxmSignedIn });
  window.api.getSxmAuth().then(renderSxmAuth).catch(() => {});

  if (state.active) setDownloading(true);
}

el.pasteBtn.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text && /^https?:\/\//.test(text.trim())) {
      el.urlInput.value = text.trim();
      showHint('');
    }
  } catch {}
});

el.downloadBtn.addEventListener('click', startDownload);

el.urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') startDownload();
});

el.formatSelect.addEventListener('change', () => {
  syncQualityVisibility();
  if (FORMATS_WITHOUT_QUALITY.includes(el.formatSelect.value)) {
    el.qualitySelect.value = 'best';
  }
});

el.typeSelect.addEventListener('change', () => {
  syncTypeVisibility();
  syncQualityVisibility();
});

el.folderBtn.addEventListener('click', async () => {
  const dir = await window.api.pickDir();
  if (dir) {
    el.folderInput.value = dir;
    setStatus('Output folder: ' + dir);
  }
});

el.cancelBtn.addEventListener('click', async () => {
  setStatus('Canceling...');
  await window.api.cancelDownload();
});

el.loginRetryBtn.addEventListener('click', retryWithLogin);

el.loginAppBtn.addEventListener('click', openAppLogin);

el.loginCancelBtn.addEventListener('click', () => {
  hideLoginModal();
  setDownloading(false);
  setStatus('Login prompt canceled.');
});

el.signinBtn.addEventListener('click', openAppLogin);

el.signoutBtn.addEventListener('click', async () => {
  await window.api.clearAuth();
  renderAuth({ signedIn: false });
  setStatus('Logged out. Cached YouTube identity cleared; age-gated videos will prompt for login again.');
});

el.sxmSigninBtn.addEventListener('click', () => {
  setStatus('Opening Edge with the SiriusXM sign-in page. Sign in there with your email and password.');
  window.api.openSxmLogin();
});

el.sxmSignoutBtn.addEventListener('click', async () => {
  await window.api.clearSxmAuth();
  renderSxmAuth({ signedIn: false });
  setStatus('Logged out of SiriusXM. You will be prompted to sign in on the next SiriusXM download.');
});

el.sxmLoginOpenBtn.addEventListener('click', () => {
  hideSxmModal();
  el.progressTitle.textContent = 'Waiting for SiriusXM playback...';
  el.progressStatus.textContent = 'In the Edge window: sign in, open the episode, press Play.';
  el.progressBar.classList.add('busy');
  setStatus('Sign in and play the episode in the Edge window; TubeGrab takes over automatically.');
  window.api.openSxmLogin();
});

el.sxmCancelBtn.addEventListener('click', async () => {
  hideSxmModal();
  await window.api.cancelDownload();
  setDownloading(false);
  setStatus('SiriusXM download canceled.');
});

el.cookieBrowseBtn.addEventListener('click', async () => {
  const f = await window.api.pickCookieFile();
  if (f) {
    el.cookieFileInput.value = f;
    pendingAuth.cookieFile = f;
  }
});

el.logToggle.addEventListener('click', () => {
  el.logBox.classList.toggle('hidden');
  el.logToggle.textContent = el.logBox.classList.contains('hidden') ? 'Show log' : 'Hide log';
});

el.engineStatus.addEventListener('click', () => {
  if (state && !state.ytdlpPath) {
    window.api.pickYtDlp().then((p) => {
      if (p) {
        state.ytdlpPath = p;
        renderEngineStatus();
      }
    });
  }
});

el.optPlaylist.addEventListener('change', () => {
  setStatus(el.optPlaylist.checked ? 'Playlist mode enabled' : 'Single video mode');
});

window.api.onProgress(handleProgress);

window.api.onTitle((d) => {
  el.progressTitle.textContent = d.title;
  el.progressStatus.textContent = 'Downloading audio...';
});

window.api.onConverting((d) => {
  el.progressStatus.textContent = 'Converting audio...';
  el.progressTitle.textContent = d.file ? d.file.split(/[\\/]/).pop() : 'Converting...';
  el.progressBar.classList.add('busy');
});

window.api.onDone((d) => {
  setDownloading(false);
  el.progressBar.classList.remove('busy');
  el.progressBar.style.width = '100%';
  el.progressPercent.textContent = '100%';
  el.progressStatus.textContent = 'Complete';
  const name = d.file ? d.file.split(/[\\/]/).pop() : 'File saved';
  setStatus('Downloaded: ' + name);
  window.api.getState().then((s) => {
    state = s;
    renderHistory();
  });
});

window.api.onError((d) => {
  setDownloading(false);
  setStatus('Download failed');
  showHint(friendlyError(d.message || 'Unknown error'));
});

window.api.onFormats((d) => {
  populateFormats(d);
});

window.api.onCanceled(() => {
  setDownloading(false);
  setStatus('Download canceled.');
});

window.api.onAgeGate((d) => {
  el.progressTitle.textContent = 'Login required';
  el.progressStatus.textContent = 'This video needs a signed-in YouTube account.';
  el.progressBar.classList.add('busy');
  el.progressPercent.textContent = '';
  setStatus('Login required to download this video.');
  showLoginModal(d.message || 'Sign in to confirm your age.');
});

window.api.onLoginSuccess((d) => {
  hideLoginModal();
  renderAuth({ signedIn: true, channelName: d.channelName });
  el.progressTitle.textContent = 'Signed in';
  el.progressStatus.textContent = 'Retrying download with your YouTube session...';
  el.progressBar.classList.add('busy');
  setStatus('Signed in to YouTube as ' + (d.channelName || 'your account') + '. Retrying download...');
});

window.api.onLoginClosed(() => {
  if (el.loginModal.classList.contains('hidden')) return;
  el.loginHint.textContent = 'Sign-in window closed without completing login.';
  el.loginHint.classList.remove('hidden');
  setStatus('Sign-in window closed.');
});

window.api.onLoginError((d) => {
  el.loginHint.textContent = 'Could not save login: ' + (d.message || 'unknown error');
  el.loginHint.classList.remove('hidden');
});

window.api.onAuthState((d) => renderAuth(d));

window.api.onSxmAuthState((d) => renderSxmAuth(d));

window.api.onSxmLoginRequired((d) => {
  el.progressTitle.textContent = 'SiriusXM login required';
  el.progressStatus.textContent = 'Opening the SiriusXM sign-in window...';
  el.progressBar.classList.add('busy');
  el.progressPercent.textContent = '';
  setStatus('A SiriusXM subscription is required. Sign in to continue.');
  showSxmModal();
});

window.api.onSxmLoginSuccess(() => {
  hideSxmModal();
  renderSxmAuth({ signedIn: true });
  el.progressTitle.textContent = 'Signed in to SiriusXM';
  el.progressStatus.textContent = 'Preparing download...';
  setStatus('Signed in to SiriusXM. Starting your download...');
});

window.api.onSxmLoginClosed(() => {
  if (!el.sxmModal.classList.contains('hidden')) return;
  setStatus('SiriusXM sign-in window closed without completing login.');
});

window.api.onSxmLoginError((d) => {
  setStatus('SiriusXM login could not be saved: ' + (d && d.message ? d.message : 'unknown error'));
});

window.api.onSxmStatus((d) => {
  if (d && d.stage === 'capturing') {
    el.progressTitle.textContent = 'Preparing SiriusXM episode...';
    el.progressStatus.textContent = 'Opening the episode page and capturing the audio stream...';
    el.progressPercent.textContent = '';
    el.progressBar.classList.add('busy');
    setStatus('Playing the episode in a background window to locate the stream.');
  } else if (d && d.stage === 'waiting') {
    el.progressTitle.textContent = 'Waiting for playback...';
    el.progressStatus.textContent = 'In the SiriusXM window: paste the episode URL in the TubeGrab bar (or use the app Search), then press Play.';
    setStatus('Waiting: navigate to the episode in the SiriusXM window and press Play.');
  }
});

window.api.onLog((d) => pushLog(d.line));

window.api.onYtDlpMissing(() => {
  setDownloading(false);
  setStatus('yt-dlp not found. Click the engine badge to locate it.');
});

window.api.onYtDlpUpdate((res) => {
  if (!res) return;
  if (res.status === 'updated') {
    setStatus('Downloader updated to yt-dlp ' + res.version + '.');
    pushLog('[updater] yt-dlp ' + (res.from || 'unknown') + ' -> ' + res.version);
  } else if (res.status === 'failed') {
    pushLog('[updater] update check failed: ' + res.error);
  } else if (res.status === 'current') {
    pushLog('[updater] yt-dlp ' + res.version + ' is current');
  } else if (res.status === 'skipped') {
    pushLog('[updater] update check skipped: ' + res.reason);
  }
});

init();
