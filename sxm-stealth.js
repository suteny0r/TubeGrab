// Preload for SiriusXM windows. Runs in the page's main world
// (contextIsolation: false) BEFORE site scripts, presenting a consistent
// Chrome-on-Windows JavaScript identity. No Node APIs are used here.
(function () {
  try {
    const UA =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
    const UA_FULL = '150.0.7871.224';

    const defineNav = (prop, value) => {
      try {
        Object.defineProperty(navigator, prop, { get: () => value, configurable: true });
      } catch {}
    };

    defineNav('webdriver', false);
    defineNav('userAgent', UA);
    defineNav('appVersion', UA.replace('Mozilla/', ''));
    defineNav('vendor', 'Google Inc.');
    defineNav('languages', ['en-US', 'en']);

    const brands = [
      { brand: 'Not_A Brand', version: '8' },
      { brand: 'Chromium', version: '150' },
      { brand: 'Google Chrome', version: '150' }
    ];
    const fullList = [
      { brand: 'Not_A Brand', version: '8.0.0.0' },
      { brand: 'Chromium', version: UA_FULL },
      { brand: 'Google Chrome', version: UA_FULL }
    ];
    const userAgentData = {
      brands,
      mobile: false,
      platform: 'Win32',
      getHighEntropyValues(hints) {
        const out = {};
        for (const h of hints || []) {
          if (h === 'architecture') out.architecture = 'x86';
          else if (h === 'bitness') out.bitness = '64';
          else if (h === 'model') out.model = '';
          else if (h === 'platformVersion') out.platformVersion = '15.0.0';
          else if (h === 'uaFullVersion') out.uaFullVersion = UA_FULL;
          else if (h === 'fullVersionList') out.fullVersionList = fullList;
          else if (h === 'platform') out.platform = 'Win32';
        }
        return Promise.resolve(out);
      },
      toJSON() {
        return { brands, mobile: false, platform: 'Win32' };
      }
    };
    try {
      Object.defineProperty(Navigator.prototype, 'userAgentData', {
        get: () => userAgentData,
        configurable: true
      });
    } catch {}

    const makePlugin = (name) => {
      const p = { name, description: 'Portable Document Format', filename: 'internal-pdf-viewer', length: 1 };
      p[0] = { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: p };
      return p;
    };
    const pluginList = [
      makePlugin('PDF Viewer'),
      makePlugin('Chrome PDF Viewer'),
      makePlugin('Chromium PDF Viewer'),
      makePlugin('Microsoft Edge PDF Viewer'),
      makePlugin('WebKit built-in PDF')
    ];
    try {
      Object.defineProperty(navigator, 'plugins', {
        get: () => {
          const arr = pluginList.slice();
          arr.item = (i) => pluginList[i] || null;
          arr.namedItem = (n) => pluginList.find((p) => p.name === n) || null;
          arr.refresh = () => {};
          return arr;
        },
        configurable: true
      });
      Object.defineProperty(navigator, 'mimeTypes', {
        get: () => {
          const m = {
            0: { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' },
            length: 1,
            item: (i) => (i === 0 ? m[0] : null),
            namedItem: (n) => (n === 'application/pdf' ? m[0] : null)
          };
          return m;
        },
        configurable: true
      });
    } catch {}

    if (!window.chrome) {
      window.chrome = {
        app: { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' } },
        runtime: { OnInstalledReason: {}, OnRestartRequiredReason: {}, PlatformArch: {}, PlatformNaclArch: {}, PlatformOs: {}, RequestUpdateCheckStatus: {}, connect: () => {}, sendMessage: () => {} },
        csi: () => ({ startE: Date.now(), onloadT: Date.now(), pageT: Date.now(), tran: 0 }),
        loadTimes: () => ({})
      };
    }
  } catch {}
})();
