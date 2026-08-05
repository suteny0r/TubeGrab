const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  pickDir: () => ipcRenderer.invoke('dialog:pick-dir'),
  pickCookieFile: () => ipcRenderer.invoke('dialog:pick-cookie'),
  pickYtDlp: () => ipcRenderer.invoke('ytdlp:pick'),
  startDownload: (settings) => ipcRenderer.invoke('download:start', settings),
  listFormats: (settings) => ipcRenderer.invoke('formats:list', settings),
  retryDownload: (auth) => ipcRenderer.invoke('download:retry', auth),
  cancelDownload: () => ipcRenderer.invoke('download:cancel'),
  openLogin: () => ipcRenderer.invoke('login:open'),
  getAuth: () => ipcRenderer.invoke('auth:get'),
  clearAuth: () => ipcRenderer.invoke('auth:clear'),
  openPath: (p) => ipcRenderer.invoke('shell:open', p),
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  deleteHistoryItem: (p) => ipcRenderer.invoke('history:delete', p),

  onProgress: (cb) => ipcRenderer.on('download:progress', (_e, d) => cb(d)),
  onTitle: (cb) => ipcRenderer.on('download:title', (_e, d) => cb(d)),
  onConverting: (cb) => ipcRenderer.on('download:converting', (_e, d) => cb(d)),
  onDone: (cb) => ipcRenderer.on('download:done', (_e, d) => cb(d)),
  onError: (cb) => ipcRenderer.on('download:error', (_e, d) => cb(d)),
  onFormats: (cb) => ipcRenderer.on('download:formats', (_e, d) => cb(d)),
  onCanceled: (cb) => ipcRenderer.on('download:canceled', (_e, d) => cb(d)),
  onAgeGate: (cb) => ipcRenderer.on('download:agegate', (_e, d) => cb(d)),
  onLog: (cb) => ipcRenderer.on('download:log', (_e, d) => cb(d)),
  onYtDlpMissing: (cb) => ipcRenderer.on('ytdlp:missing', () => cb()),
  onLoginSuccess: (cb) => ipcRenderer.on('login:success', (_e, d) => cb(d)),
  onLoginClosed: (cb) => ipcRenderer.on('login:closed', () => cb()),
  onLoginError: (cb) => ipcRenderer.on('login:error', (_e, d) => cb(d)),
  onAuthState: (cb) => ipcRenderer.on('auth:state', (_e, d) => cb(d))
});
