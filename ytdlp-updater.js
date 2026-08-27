const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const RELEASE_API = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const UA = 'TubeGrab/yt-dlp-updater';
const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;

function get(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { 'User-Agent': UA, Accept: opts.accept || '*/*' },
        timeout: opts.timeout || 30000
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          resolve(get(res.headers.location, opts));
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('HTTP ' + res.statusCode + ' for ' + url));
          return;
        }
        if (opts.toFile) {
          const out = fs.createWriteStream(opts.toFile);
          const hash = crypto.createHash('sha256');
          res.on('data', (c) => hash.update(c));
          res.pipe(out);
          out.on('finish', () => out.close(() => resolve({ sha256: hash.digest('hex') })));
          out.on('error', reject);
          res.on('error', reject);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out: ' + url)));
    req.on('error', reject);
  });
}

// yt-dlp versions look like 2026.08.19 or 2026.08.27.003630
function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function readVersion(exePath, spawn) {
  return new Promise((resolve) => {
    if (!exePath || !fs.existsSync(exePath)) return resolve(null);
    let out = '';
    let child;
    try {
      child = spawn(exePath, ['--version'], { windowsHide: true });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      resolve(null);
    }, 15000);
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const m = out.match(/\d{4}\.\d{2}\.\d{2}(\.\d+)?/);
      resolve(m ? m[0] : null);
    });
  });
}

function parseChecksum(sumsBody, name) {
  for (const line of sumsBody.split('\n')) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (m && m[2].trim() === name) return m[1].toLowerCase();
  }
  return null;
}

/**
 * Check GitHub for a newer yt-dlp and install it into `installDir` when found.
 * Never touches the bundled binary; the managed copy lives in userData.
 *
 * @returns {Promise<{status: string, version?: string, from?: string, path?: string, error?: string}>}
 *   status: 'current' | 'updated' | 'skipped' | 'failed'
 */
async function checkForUpdate({ installDir, currentPath, spawn, force, lastCheckedAt, log }) {
  const note = typeof log === 'function' ? log : () => {};

  if (!force && lastCheckedAt && Date.now() - lastCheckedAt < CHECK_INTERVAL_MS) {
    return { status: 'skipped', reason: 'checked recently' };
  }

  const current = await readVersion(currentPath, spawn);
  note('current yt-dlp version: ' + (current || 'unknown'));

  let tag;
  try {
    const { body } = await get(RELEASE_API, { accept: 'application/vnd.github+json' });
    tag = (JSON.parse(body).tag_name || '').trim();
  } catch (err) {
    return { status: 'failed', error: 'could not reach GitHub: ' + err.message };
  }
  if (!/^\d{4}\.\d{2}\.\d{2}/.test(tag)) {
    return { status: 'failed', error: 'unexpected release tag: ' + tag };
  }
  note('latest release: ' + tag);

  if (current && compareVersions(current, tag) >= 0) {
    return { status: 'current', version: current };
  }

  const base = 'https://github.com/yt-dlp/yt-dlp/releases/download/' + tag + '/';
  let expected = null;
  try {
    const { body } = await get(base + 'SHA2-256SUMS');
    expected = parseChecksum(body, 'yt-dlp.exe');
  } catch (err) {
    note('checksum list unavailable: ' + err.message);
  }
  if (!expected) return { status: 'failed', error: 'no published checksum for yt-dlp.exe ' + tag };

  try {
    fs.mkdirSync(installDir, { recursive: true });
  } catch (err) {
    return { status: 'failed', error: 'cannot create ' + installDir + ': ' + err.message };
  }

  const finalPath = path.join(installDir, 'yt-dlp.exe');
  const tmpPath = path.join(installDir, 'yt-dlp.exe.download');
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch {}

  let sha256;
  try {
    note('downloading yt-dlp ' + tag);
    ({ sha256 } = await get(base + 'yt-dlp.exe', { toFile: tmpPath, timeout: 120000 }));
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    return { status: 'failed', error: 'download failed: ' + err.message };
  }

  if (sha256 !== expected) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    return { status: 'failed', error: 'checksum mismatch for yt-dlp ' + tag };
  }

  try {
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    // The running copy can be locked by a download in flight; leave the
    // staged file alone and let the next startup finish the swap.
    return { status: 'failed', error: 'could not replace yt-dlp.exe: ' + err.message };
  }

  const installed = await readVersion(finalPath, spawn);
  if (!installed) {
    return { status: 'failed', error: 'downloaded yt-dlp would not run' };
  }

  return { status: 'updated', version: installed, from: current, path: finalPath };
}

/**
 * Drop an auto-downloaded yt-dlp that a newer bundled build has overtaken,
 * which happens when the user installs a fresh TubeGrab release.
 * @returns {Promise<boolean>} true when the managed copy was removed
 */
async function pruneStaleManaged({ managedPath, bundledPath, spawn, log }) {
  const note = typeof log === 'function' ? log : () => {};
  if (!managedPath || !bundledPath) return false;
  if (!fs.existsSync(managedPath) || !fs.existsSync(bundledPath)) return false;
  const [managed, bundled] = await Promise.all([
    readVersion(managedPath, spawn),
    readVersion(bundledPath, spawn)
  ]);
  if (!managed || !bundled) return false;
  if (compareVersions(bundled, managed) <= 0) return false;
  try {
    fs.rmSync(managedPath, { force: true });
    note('removed managed yt-dlp ' + managed + '; bundled ' + bundled + ' is newer');
    return true;
  } catch (err) {
    note('could not remove stale managed yt-dlp: ' + err.message);
    return false;
  }
}

module.exports = { checkForUpdate, pruneStaleManaged, compareVersions, readVersion, CHECK_INTERVAL_MS };
