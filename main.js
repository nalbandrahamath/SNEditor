const { app, BrowserWindow, ipcMain, protocol, net, shell, dialog, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const profiles = require('./lib/profiles');
const { ServiceNowClient } = require('./lib/servicenow');
const { TABLES, languageFor } = require('./lib/tables');
const settings = require('./lib/settings');
const { AgentSession, describeError, MODEL } = require('./lib/agent');
const { reviewScript, Anthropic } = require('./lib/advisor-ai');
const templates = require('./lib/templates');
const filetypes = require('./lib/filetypes');
const sync = require('./lib/sync');
const monitor = require('./lib/monitor');
const updaterLib = require('./lib/updater');
let updater = null;

// Serve the UI and Monaco from app://local so Monaco's web workers load from the same origin.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

// Optional separate profile folder (used for testing).
if (process.env.SNE_USERDATA) app.setPath('userData', process.env.SNE_USERDATA);

let win;
let client = null; // active ServiceNowClient

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#0f1217',
    icon: process.platform === 'darwin' ? undefined : path.join(__dirname, 'build', 'icon.png'),
    // macOS: traffic lights float over our top bar. Windows/Linux: native buttons drawn over its right end.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 18 } }
      : { titleBarStyle: 'hidden', titleBarOverlay: { color: '#0f1217', symbolColor: '#d9dee7', height: 52 }, autoHideMenuBar: true }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadURL('app://local/src/index.html');

  // Links open in the real browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  // The renderer blocks unload while tabs have unsaved changes; ask before discarding them.
  win.webContents.on('will-prevent-unload', (e) => {
    const r = dialog.showMessageBoxSync(win, {
      type: 'warning', message: 'You have unsaved changes', detail: 'Close anyway and lose them?',
      buttons: ['Discard and close', 'Cancel'], defaultId: 1, cancelId: 1,
    });
    if (r === 0) e.preventDefault();
  });

  if (process.env.SNE_DEBUG) {
    win.webContents.on('console-message', (_e, level, message, line, src) => console.log(`[renderer:${level}] ${message} (${src}:${line})`));
  }
  if (process.env.SNE_SELFTEST) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      if (process.env.SNE_SELFTEST_JS) await win.webContents.executeJavaScript(process.env.SNE_SELFTEST_JS).catch((e) => console.log('selftest js error', e));
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.SNE_SELFTEST, img.toPNG());
        console.log('screenshot saved');
        app.quit();
      }, Number(process.env.SNE_SELFTEST_WAIT || 1500));
    }, 2500));
  }
}

function requireClient() {
  if (!client) throw new Error('Not connected to an instance');
  return client;
}

// Wrap handlers so errors reach the renderer as { error } instead of noisy rejections.
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { data: await fn(...args) }; } catch (err) { return { error: err.message || String(err) }; }
  });
}

handle('meta:tables', () => TABLES.map((t) => ({ ...t, languages: Object.fromEntries(t.fields.map((f) => [f, languageFor(f)])) })));

handle('profiles:list', () => profiles.list());
handle('profiles:remove', (id) => { profiles.remove(id); if (client?.profileId === id) client = null; return true; });
handle('profiles:save', async (p) => {
  // Test before saving; reuse the stored password when editing without typing a new one.
  const creds = p.password ? p : { ...p, password: profiles.credentials(p.id).password };
  await new ServiceNowClient(creds).testConnection();
  return profiles.save(p);
});

handle('sn:connect', async (id) => {
  const c = new ServiceNowClient(profiles.credentials(id));
  const { user } = await c.testConnection();
  c.profileId = id;
  client = c;
  agent?.reset(); cancelPendingCalls(); // a new instance starts a new assistant chat
  let scopes = [];
  try { scopes = await c.listScopes(); } catch { /* user may lack read on sys_scope */ }
  return { user, instance: c.base, scopes };
});
handle('sn:disconnect', () => { client = null; return true; });

handle('sn:list', (table, opts) => requireClient().listRecords(table, opts));
handle('sn:get', (table, sysId, fields) => requireClient().getRecord(table, sysId, fields));
handle('sn:save', async (table, sysId, field, content, expected, force) => {
  const c = requireClient();
  const r = await c.saveField(table, sysId, field, content, expected, force);
  if (r.ok) { try { r.updateSet = await c.lastUpdateFor(table, sysId); } catch { /* no read access to sys_update_xml */ } }
  return r;
});
handle('sn:create', async (table, opts) => {
  const c = requireClient();
  const rec = await c.createRecord(table, templates.build(table, opts));
  try { rec.updateSet = await c.lastUpdateFor(table, rec.sys_id); } catch { /* optional */ }
  return rec;
});
handle('sn:templates', () => ({ form: templates.FORM, clientTypes: templates.CLIENT_TYPES, when: templates.WHEN, operations: templates.OPERATIONS, propTypes: templates.PROP_TYPES }));

// ---- Studio ----
handle('meta:filetypes', () => filetypes.CATEGORIES);
handle('sn:apps', async () => {
  const c = requireClient();
  const [apps, pref, companyCode] = await Promise.all([c.listScopes(), c.currentAppPref().catch(() => null), c.companyCode()]);
  return { apps, current: pref?.value || 'global', companyCode };
});
handle('sn:setApp', (id) => requireClient().setCurrentApp(id));
handle('sn:createApp', (o) => requireClient().createApp(o || {}));
handle('sn:appFiles', (scope) => requireClient().appFiles(scope));
handle('sn:schema', (table) => requireClient().tableSchema(table));
handle('sn:record', (table, sysId) => requireClient().getFullRecord(table, sysId));
handle('sn:saveFields', async (table, sysId, values, expected, force) => {
  const c = requireClient();
  const r = await c.saveFields(table, sysId, values, expected, force);
  if (r.ok) { try { r.updateSet = await c.lastUpdateFor(table, sysId); } catch { /* no read access to sys_update_xml */ } }
  return r;
});

// ---- Developer tools ----
handle('sn:logs', (opts) => requireClient().listLogs(opts));
handle('sn:rest', (method, path, headers, body) => requireClient().request(method, path, headers, body));
handle('us:current', () => requireClient().currentUpdateSet());
handle('us:list', () => requireClient().listUpdateSets());
handle('us:set', (id) => requireClient().setUpdateSet(id));
handle('us:create', (name, description, application) => requireClient().createUpdateSet(name, description, application));
handle('us:contents', (id) => requireClient().updateSetContents(id));
handle('sn:versions', (table, sysId) => requireClient().listVersions(table, sysId));
handle('sn:versionField', (versionId, field) => requireClient().versionField(versionId, field));
handle('sn:counterpart', async (profileId, table, sysId, name, field) => {
  const other = new ServiceNowClient(profiles.credentials(profileId));
  return { instance: other.base, ...(await other.findCounterpart(table, sysId, name, field)) };
});

// Folder sync: the folder for each instance is chosen in a native dialog and remembered here,
// so the window can never point file writes somewhere else.
const syncFile = () => path.join(app.getPath('userData'), 'sync.json');
const syncFolders = () => { try { return JSON.parse(fs.readFileSync(syncFile(), 'utf8')); } catch { return {}; } };
function syncDir() {
  const dir = syncFolders()[requireClient().profileId];
  if (!dir) throw new Error('Choose a folder first');
  return dir;
}
handle('sync:info', async () => {
  const dir = syncFolders()[requireClient().profileId];
  if (!dir) return { dir: null };
  if (!fs.existsSync(dir)) return { dir, missing: true };
  return { dir, ...(await sync.status(dir)) };
});
handle('sync:choose', async () => {
  const c = requireClient();
  const r = await dialog.showOpenDialog(win, { title: 'Folder for scripts', buttonLabel: 'Use folder', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const all = syncFolders();
  all[c.profileId] = r.filePaths[0];
  fs.writeFileSync(syncFile(), JSON.stringify(all, null, 2));
  return r.filePaths[0];
});
handle('sync:pull', (scope, tables) => sync.pull(requireClient(), syncDir(), { scope, tables }));
handle('sync:push', (force) => sync.push(requireClient(), syncDir(), { force }));
handle('sync:read', (rel) => sync.readFile(syncDir(), rel));
handle('sync:open', () => shell.openPath(syncDir()));
handle('sn:find', (term) => requireClient().findByName(term));
handle('sn:search', (term, tables, scope) => requireClient().searchContent(term, tables, scope));
handle('sn:run', (script, scope) => requireClient().runBackgroundScript(script, scope));
handle('update:state', () => updater.state());
handle('update:check', () => updater.check(true));
handle('update:install', () => updater.install());
handle('update:open', () => updater.open());
handle('sn:health', (minutes) => monitor.snapshot(requireClient(), { minutes }));
// Opens an instance page (stats.do, a list…) in the browser. Only paths on the connected instance.
handle('sn:openPath', (p) => {
  const c = requireClient();
  if (!/^\/[\w$][\w$.\-/]*(\?[^\s]*)?$/.test(String(p))) throw new Error('Bad path');
  shell.openExternal(c.base + p);
  return true;
});
handle('sn:openInBrowser', (table, sysId) => {
  const c = requireClient();
  shell.openExternal(sysId ? `${c.base}/${table}.do?sys_id=${sysId}` : `${c.base}/${table}_list.do`);
  return true;
});
// ---- AI assistant ----
let agent = null;
const pendingCalls = new Map(); // callId -> { resolve, reject }
let callSeq = 0;
function getAgent() {
  if (!agent) {
    agent = new AgentSession({
      getClient: requireClient,
      apiKey: settings.apiKey(),
      netFetch,
      instances: { list: () => profiles.list(), client: (id) => new ServiceNowClient(profiles.credentials(id)) },
      ui: {
        emit: (e) => win?.webContents.send('agent:event', e),
        callRenderer: (name, input) => new Promise((resolve, reject) => {
          const callId = ++callSeq;
          pendingCalls.set(callId, { resolve, reject });
          win.webContents.send('agent:call', { callId, name, input });
        }),
      },
    });
  }
  return agent;
}
function cancelPendingCalls() {
  for (const p of pendingCalls.values()) p.reject(new Error('Stopped by the developer.'));
  pendingCalls.clear();
}
ipcMain.handle('agent:call-result', (_e, { callId, result, error }) => {
  const p = pendingCalls.get(callId);
  if (!p) return;
  pendingCalls.delete(callId);
  error ? p.reject(new Error(error)) : p.resolve(result);
});
handle('agent:send', async (text, context, scope) => {
  const a = getAgent();
  try { await a.send(text, context, scope); } catch (err) { if (!a.stopped) throw new Error(describeError(err)); }
  return { stopped: a.stopped };
});
// Best-practice review with Claude (one request per review; the window decides when).
let reviewClient = null;
handle('advisor:review', async (payload) => {
  reviewClient ||= new Anthropic({ ...(settings.apiKey() ? { apiKey: settings.apiKey() } : {}), fetch: netFetch });
  try { return await reviewScript(reviewClient, payload); } catch (err) { throw new Error(describeError(err)); }
});

handle('agent:stop', () => { agent?.stop(); cancelPendingCalls(); return true; });
handle('agent:reset', () => { agent?.reset(); cancelPendingCalls(); return true; });
handle('agent:settings', () => ({ hasApiKey: settings.hasApiKey(), model: MODEL, envKey: !!process.env.ANTHROPIC_API_KEY }));
handle('agent:setApiKey', (key) => {
  settings.setApiKey(key);
  reviewClient = null;
  agent?.stop(); agent = null; // recreate with the new credentials, starting a fresh chat
  return { hasApiKey: settings.hasApiKey() };
});

handle('dialog:confirm', async (message, detail, buttons) => {
  const r = await dialog.showMessageBox(win, { type: 'warning', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1 });
  return r.response;
});

// Keyboard shortcuts like ⌘S, ⌘W, ⌘P and ⌘Z are handled by the editor page, so the menu
// only registers accelerators that must stay native (clipboard, quit, devtools).
function buildMenu() {
  const page = { registerAccelerator: false };
  const checkItem = { label: 'Check for Updates…', enabled: updater?.state().status !== 'disabled', click: () => updater?.check(true) };
  const cmd = (label, accelerator, id) => ({ label, accelerator, ...page, click: () => win?.webContents.send('menu', id) });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: app.name, submenu: [
      { role: 'about' }, checkItem, { type: 'separator' }, { role: 'services' }, { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ] }] : []),
    { label: 'File', submenu: [
      cmd('Create Application File…', 'CmdOrCtrl+N', 'newRecord'),
      cmd('Switch Application…', 'CmdOrCtrl+Shift+O', 'switchApp'),
      cmd('Save', 'CmdOrCtrl+S', 'save'),
      cmd('Go to File…', 'CmdOrCtrl+P', 'quickopen'),
      cmd('Close Tab', 'CmdOrCtrl+W', 'close'),
      { type: 'separator' },
      { role: 'close', accelerator: 'CmdOrCtrl+Shift+W' },
      ...(process.platform === 'darwin' ? [] : [{ type: 'separator' }, { role: 'quit' }]),
    ] },
    { label: 'Edit', submenu: [
      { role: 'undo', ...page }, { role: 'redo', ...page }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll', ...page },
    ] },
    { label: 'View', submenu: [
      cmd('Explorer', 'CmdOrCtrl+Shift+E', 'explorer'),
      cmd('Search', 'CmdOrCtrl+Shift+F', 'search'),
      cmd('Background Script', 'CmdOrCtrl+Shift+B', 'bg'),
      cmd('Toggle Output', 'CmdOrCtrl+J', 'output'),
      cmd('Assistant', 'CmdOrCtrl+I', 'assistant'),
      { type: 'separator' },
      cmd('API Explorer', 'CmdOrCtrl+Shift+A', 'api'),
      cmd('Changes (Update Sets & Sync)', 'CmdOrCtrl+Shift+G', 'changes'),
      cmd('System Log', 'CmdOrCtrl+Shift+Y', 'logs'),
      cmd('Instance Health', 'CmdOrCtrl+Shift+M', 'health'),
      cmd('History & Compare', 'CmdOrCtrl+Shift+H', 'history'),
      { type: 'separator' },
      { role: 'toggleDevTools' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' },
    ] },
    { role: 'windowMenu' },
    ...(process.platform === 'darwin' ? [] : [{ label: 'Help', submenu: [checkItem, { type: 'separator' }, { role: 'about' }] }]),
  ]));
}

// Network calls go through Chromium's stack so they follow the system proxy and trusted certificates.
const netFetch = (url, init) => net.fetch(String(url), init);

app.whenReady().then(() => {
  ServiceNowClient.fetchImpl = netFetch;
  updater = updaterLib.create({ send: (s) => win?.webContents.send('update:state', s) });
  app.setAboutPanelOptions({ applicationName: 'SN Editor', applicationVersion: app.getVersion(), copyright: 'ServiceNow script editor' });
  buildMenu();
  const root = path.resolve(__dirname);
  protocol.handle('app', (req) => {
    const p = path.normalize(path.join(root, decodeURIComponent(new URL(req.url).pathname)));
    if (!p.startsWith(root + path.sep)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(p).toString());
  });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin' || process.env.SNE_SELFTEST) app.quit(); });
