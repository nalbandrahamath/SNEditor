// Update checks against GitHub Releases (electron-updater).
// Windows: downloads in the background, then offers "Restart to update".
// macOS: Apple only lets an app replace itself when it has a Developer ID signature, so unsigned
// builds show "Update available" and open the release page instead.
// Builds made without a publish config (local builds) have no app-update.yml and skip checks.
const { app, shell, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

const CHECK_EVERY = 6 * 3600e3;

function create({ send }) {
  const configFile = path.join(process.resourcesPath || '', 'app-update.yml');
  const enabled = app.isPackaged && fs.existsSync(configFile);
  const state = { status: enabled ? 'idle' : 'disabled', version: app.getVersion(), available: null, progress: 0, error: null, canInstall: false, url: null };
  if (!enabled) return { state: () => state, check: async () => state, install: () => {}, open: () => {} };

  const { autoUpdater } = require('electron-updater');
  // Self-install works on Windows/Linux, and on macOS only for Developer ID-signed builds.
  let selfInstall = process.platform !== 'darwin';
  if (process.platform === 'darwin') {
    // codesign -dv prints to stderr. Unsigned/ad-hoc builds can't replace themselves.
    const r = require('child_process').spawnSync('codesign', ['-dv', path.resolve(process.execPath, '../../..')], { encoding: 'utf8' });
    const info = `${r.stdout || ''}${r.stderr || ''}`;
    selfInstall = r.status === 0 && /Authority=Developer ID Application/.test(info);
  }
  autoUpdater.autoDownload = selfInstall;
  autoUpdater.autoInstallOnAppQuit = selfInstall;
  autoUpdater.logger = null;

  const releaseUrl = (v) => {
    try {
      const cfg = fs.readFileSync(configFile, 'utf8');
      const owner = /owner:\s*(\S+)/.exec(cfg)?.[1], repo = /repo:\s*(\S+)/.exec(cfg)?.[1];
      if (owner && repo) return `https://github.com/${owner}/${repo}/releases/${v ? `tag/v${v}` : 'latest'}`;
    } catch { /* fall through */ }
    return null;
  };
  const update = (patch) => { Object.assign(state, patch); send(state); };

  autoUpdater.on('checking-for-update', () => update({ status: 'checking', error: null }));
  autoUpdater.on('update-not-available', () => update({ status: 'current', available: null }));
  autoUpdater.on('update-available', (info) => update({ status: selfInstall ? 'downloading' : 'available', available: info.version, url: releaseUrl(info.version), progress: 0 }));
  autoUpdater.on('download-progress', (p) => update({ status: 'downloading', progress: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => update({ status: 'ready', available: info.version, canInstall: true }));
  autoUpdater.on('error', (err) => update({ status: 'error', error: friendly(err) }));

  let manual = false;
  async function check(userAsked = false) {
    manual = userAsked;
    try {
      const r = await autoUpdater.checkForUpdates();
      r?.downloadPromise?.catch(() => {}); // failures arrive through the 'error' event
    } catch (err) { update({ status: 'error', error: friendly(err) }); }
    if (manual) {
      manual = false;
      if (state.status === 'current') dialog.showMessageBox({ type: 'info', message: 'SN Editor is up to date', detail: `You have version ${state.version}.` });
      else if (state.status === 'error') dialog.showMessageBox({ type: 'warning', message: 'Couldn’t check for updates', detail: state.error });
    }
    return state;
  }
  setTimeout(() => check(), 15000).unref?.();
  setInterval(() => check(), CHECK_EVERY).unref?.();

  return {
    state: () => state,
    check,
    install: () => { if (state.canInstall) autoUpdater.quitAndInstall(); },
    open: () => shell.openExternal(state.url || releaseUrl() || 'https://github.com'),
  };
}

function friendly(err) {
  const m = String(err?.message || err);
  if (/404|Not Found/i.test(m)) return 'No published release was found. A private repository needs a GH_TOKEN, or the release may still be a draft.';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|net::/i.test(m)) return 'Couldn’t reach GitHub. Check your connection or proxy.';
  return m.split('\n')[0].slice(0, 300);
}

module.exports = { create };
