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
const sdk = require('./lib/sdk');
const policy = require('./lib/policy');
const audit = require('./lib/audit');
const { complete: aiComplete } = require('./lib/complete');
const scan = require('./lib/scan');
const scanReport = require('./lib/scan-report');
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

// ---- environment protection & audit ----
// Production profiles (and instances the organization's policy protects) are read-only:
// saves, new records, background scripts, non-GET API calls, folder push and SDK deploys are refused.
function envState(c = client) {
  if (!c) return null;
  const protectedByPolicy = policy.isProtected(c.base);
  const prod = c.env === 'prod' || protectedByPolicy;
  return {
    env: protectedByPolicy && !c.env ? 'prod' : c.env || '',
    readOnly: prod && !c.unlocked,
    protectedByPolicy,
    canUnlock: prod && !c.unlocked && !protectedByPolicy && policy.load().allowProductionUnlock !== false,
    unlocked: !!c.unlocked,
  };
}
function guardWrite(c, what) {
  const st = envState(c);
  if (st?.readOnly) {
    audit.log({ action: 'blocked', what, instance: c.base, user: c.username, reason: 'read-only environment' });
    throw new Error(`${new URL(c.base).host} is ${st.protectedByPolicy ? 'protected by your organization’s policy' : 'marked as Production'} and is read-only, so “${what}” was blocked.${st.canUnlock ? ' Unlock it for this session from the environment badge in the title bar if you really need to.' : ''}`);
  }
}
async function checkUpdateSet(c) {
  if (!policy.load().requireUpdateSet) return;
  let cur = null;
  try { cur = await c.currentUpdateSet(); } catch { return; }
  if (cur && /^default$/i.test(String(cur.name || '').trim())) {
    throw new Error('Your organization requires an update set: switch from “Default” to a named update set (Changes view) before saving.');
  }
}
const record = (c, action, extra = {}) => audit.log({ action, instance: c?.base, user: c?.username, ...extra });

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
  const creds = profiles.credentials(id);
  const c = new ServiceNowClient(creds);
  const { user } = await c.testConnection();
  c.profileId = id;
  c.env = creds.env;
  c.username = creds.username;
  client = c;
  record(c, 'connect');
  agent?.reset(); cancelPendingCalls(); // a new instance starts a new assistant chat
  let scopes = [];
  try { scopes = await c.listScopes(); } catch { /* user may lack read on sys_scope */ }
  return { user, instance: c.base, scopes, envState: envState(c) };
});
handle('env:state', () => ({ ...envState(), policy: publicPolicy() }));
handle('env:unlock', async () => {
  const c = requireClient();
  const st = envState(c);
  if (!st.canUnlock) throw new Error(st.protectedByPolicy ? 'Your organization’s policy keeps this instance read-only.' : 'Nothing to unlock');
  const r = await dialog.showMessageBox(win, { type: 'warning', message: `Allow changes to ${new URL(c.base).host}?`, detail: 'This instance is marked as Production. Unlocking allows saves, background scripts and deploys until you disconnect. The unlock is recorded in the audit log.', buttons: ['Unlock for this session', 'Cancel'], defaultId: 1, cancelId: 1 });
  if (r.response !== 0) return envState(c);
  c.unlocked = true;
  record(c, 'unlock-production');
  return envState(c);
});
function publicPolicy() {
  const p = policy.load();
  return { managed: p.managed, source: p.source, error: p.error, ai: p.ai, requireUpdateSet: p.requireUpdateSet, protectedInstances: p.protectedInstances, auditDir: audit.dir() };
}
handle('policy:get', publicPolicy);
handle('audit:recent', (limit) => audit.recent(Math.min(Number(limit) || 500, 5000)));
handle('audit:reveal', () => { fs.mkdirSync(audit.dir(), { recursive: true }); shell.openPath(audit.dir()); return true; });
handle('sn:disconnect', () => { if (client) record(client, 'disconnect'); client = null; return true; });

handle('sn:list', (table, opts) => requireClient().listRecords(table, opts));
handle('sn:get', (table, sysId, fields) => requireClient().getRecord(table, sysId, fields));
handle('sn:save', async (table, sysId, field, content, expected, force) => {
  const c = requireClient();
  guardWrite(c, `save ${table}.${field}`);
  await checkUpdateSet(c);
  const r = await c.saveField(table, sysId, field, content, expected, force);
  if (r.ok) record(c, 'save', { table, sys_id: sysId, fields: [field], forced: !!force });
  if (r.ok) { try { r.updateSet = await c.lastUpdateFor(table, sysId); } catch { /* no read access to sys_update_xml */ } }
  return r;
});
handle('sn:create', async (table, opts) => {
  const c = requireClient();
  guardWrite(c, `create ${table}`);
  await checkUpdateSet(c);
  const rec = await c.createRecord(table, templates.build(table, opts));
  record(c, 'create', { table, sys_id: rec.sys_id, name: rec.name });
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
handle('sn:createApp', async (o) => {
  const c = requireClient();
  guardWrite(c, 'create application');
  const r = await c.createApp(o || {});
  record(c, 'create-application', { name: o?.name, scope: o?.scope });
  return r;
});
handle('sn:appFiles', (scope) => requireClient().appFiles(scope));
handle('sn:schema', (table) => requireClient().tableSchema(table));
handle('sn:record', (table, sysId) => requireClient().getFullRecord(table, sysId));
handle('sn:saveFields', async (table, sysId, values, expected, force) => {
  const c = requireClient();
  guardWrite(c, `save ${table}`);
  await checkUpdateSet(c);
  const r = await c.saveFields(table, sysId, values, expected, force);
  if (r.ok) record(c, 'save', { table, sys_id: sysId, fields: Object.keys(values || {}), forced: !!force });
  if (r.ok) { try { r.updateSet = await c.lastUpdateFor(table, sysId); } catch { /* no read access to sys_update_xml */ } }
  return r;
});

// ---- Developer tools ----
handle('sn:logs', (opts) => requireClient().listLogs(opts));
handle('sn:rest', (method, path, headers, body) => {
  const c = requireClient();
  if (String(method).toUpperCase() !== 'GET') { guardWrite(c, `${method} ${path}`); record(c, 'rest', { method, path }); }
  return c.request(method, path, headers, body);
});
handle('us:current', () => requireClient().currentUpdateSet());
handle('us:list', () => requireClient().listUpdateSets());
handle('us:set', (id) => { record(client, 'switch-update-set', { sys_id: id }); return requireClient().setUpdateSet(id); });
handle('us:create', (name, description, application) => { record(client, 'create-update-set', { name }); return requireClient().createUpdateSet(name, description, application); });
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
handle('sync:push', async (force) => {
  const c = requireClient();
  guardWrite(c, 'push folder changes');
  await checkUpdateSet(c);
  const r = await sync.push(c, syncDir(), { force });
  record(c, 'sync-push', { forced: !!force, pushed: r?.pushed?.length ?? r?.pushed });
  return r;
});
handle('sync:read', (rel) => sync.readFile(syncDir(), rel));
handle('sync:open', () => shell.openPath(syncDir()));
handle('sn:find', (term) => requireClient().findByName(term));
handle('sn:search', (term, tables, scope) => requireClient().searchContent(term, tables, scope));
handle('sn:run', (script, scope) => {
  const c = requireClient();
  guardWrite(c, 'run background script');
  record(c, 'background-script', { scope, chars: String(script).length, script: String(script).slice(0, 4000) });
  return c.runBackgroundScript(script, scope);
});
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
// ---- Best-practice health scan ----
// Results are kept per instance: the latest full scan (with its AI summary) and a score history for the trend.
const scanFile = (instance) => path.join(app.getPath('userData'), 'scans', `${new URL(instance).host.replace(/[^\w.-]/g, '_')}.json`);
const scanStore = (instance) => { try { return JSON.parse(fs.readFileSync(scanFile(instance), 'utf8')); } catch { return { history: [] }; } };
function scanSave(instance, st) {
  fs.mkdirSync(path.dirname(scanFile(instance)), { recursive: true });
  fs.writeFileSync(scanFile(instance), JSON.stringify(st), { mode: 0o600 });
}
async function runScan() {
  const c = requireClient();
  const result = await scan.run(c, { onProgress: (done, total) => win?.webContents.send('scan:progress', { done, total }) });
  const st = scanStore(c.base);
  st.last = result; st.summary = '';
  st.history = [...(st.history || []), { at: result.at, score: result.score, counts: result.counts, categories: Object.fromEntries(result.categories.map((x) => [x.id, x.score])) }].slice(-50);
  scanSave(c.base, st);
  audit.log({ action: 'health-scan', instance: c.base, user: c.username, score: result.score, failed: result.counts.fail });
  return result;
}
handle('scan:run', async () => {
  const result = await runScan();
  return { scan: result, history: scanStore(result.instance).history, summary: '' };
});
handle('scan:last', () => {
  const c = requireClient();
  const st = scanStore(c.base);
  return { scan: st.last || null, history: st.history || [], summary: st.summary || '' };
});
let scanAi = null;
handle('scan:summary', async () => {
  requireAi();
  const c = requireClient();
  const st = scanStore(c.base);
  if (!st.last) throw new Error('Run a scan first');
  scanAi ||= new Anthropic({ ...(settings.apiKey() ? { apiKey: settings.apiKey() } : {}), fetch: netFetch });
  const prev = (st.history || []).slice(-6, -1).map((h) => ({ at: h.at, score: h.score }));
  try {
    const res = await scanAi.messages.create({
      model: MODEL,
      max_tokens: 8000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      system: 'You are a senior ServiceNow platform architect writing the executive summary of a best-practice health scan for the platform owner and the development team. Base every statement on the scan data you are given; do not invent numbers, records or findings. Some checks are marked not available (no access or no data): say what that means for confidence, briefly. Write in plain, direct English in Markdown with these sections: "## Overall posture" (2–4 sentences, with the score and grade and the trend if previous scores are given), "## Top risks" (up to 5 bullets, most severe first, each naming the finding and why it matters for this instance), "## Remediation plan" with "### Next 30 days", "### 30–90 days" and "### Ongoing" (concrete actions; name the records given as examples where useful), and "## Quick wins" (up to 4 bullets of low-effort fixes). Keep it under 450 words.',
      messages: [{ role: 'user', content: `Scan results (JSON):\n${JSON.stringify(scan.brief(st.last))}\n\nPrevious scores: ${JSON.stringify(prev)}` }],
    });
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    st.summary = text;
    scanSave(c.base, st);
    return text;
  } catch (err) { throw new Error(describeError(err)); }
});
handle('scan:export', async (format) => {
  const c = requireClient();
  const st = scanStore(c.base);
  if (!st.last) throw new Error('Run a scan first');
  const fmt = ['html', 'pdf', 'csv'].includes(format) ? format : 'html';
  const host = new URL(c.base).host.split('.')[0];
  const r = await dialog.showSaveDialog(win, {
    title: 'Save health scan report', defaultPath: `health-scan-${host}-${st.last.at.slice(0, 10)}.${fmt}`,
    filters: [{ name: { html: 'Web page', pdf: 'PDF', csv: 'CSV (spreadsheet)' }[fmt], extensions: [fmt] }],
  });
  if (r.canceled || !r.filePath) return null;
  if (fmt === 'csv') fs.writeFileSync(r.filePath, scanReport.csv(st.last));
  else {
    const page = scanReport.html(st.last, { history: st.history || [], summary: st.summary || '' });
    if (fmt === 'html') fs.writeFileSync(r.filePath, page);
    else {
      // Render the same page off-screen (scripts off) and print it.
      const pdfWin = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, contextIsolation: true } });
      pdfWin.webContents.on('will-navigate', (e) => e.preventDefault());
      try {
        await pdfWin.loadURL(`data:text/html;charset=utf-8;base64,${Buffer.from(page).toString('base64')}`);
        const pdf = await pdfWin.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { marginType: 'default' } });
        fs.writeFileSync(r.filePath, pdf);
      } finally { pdfWin.destroy(); }
    }
  }
  audit.log({ action: 'health-scan-export', instance: c.base, user: c.username, format: fmt, file: r.filePath });
  shell.showItemInFolder(r.filePath);
  return r.filePath;
});

// ---- ServiceNow SDK (Fluent) projects ----
// Projects are chosen in a native dialog and remembered; the window can only reopen remembered ones.
const sdkFile = () => path.join(app.getPath('userData'), 'sdk.json');
const sdkStore = () => { try { return JSON.parse(fs.readFileSync(sdkFile(), 'utf8')); } catch { return { recent: [] }; } };
const sdkSave = (st) => fs.writeFileSync(sdkFile(), JSON.stringify(st, null, 2));
let sdkDir = null;
function requireProject() {
  if (!sdkDir) throw new Error('No ServiceNow SDK project is open. Open one from the SDK view.');
  return sdkDir;
}
function useProject(dir) {
  const info = sdk.info(dir);
  sdkDir = dir;
  const st = sdkStore();
  st.recent = [dir, ...(st.recent || []).filter((d) => d !== dir)].slice(0, 10);
  st.current = dir;
  sdkSave(st);
  return info;
}
handle('sdk:state', () => {
  const st = sdkStore();
  if (!sdkDir && st.current && fs.existsSync(path.join(st.current, 'now.config.json'))) sdkDir = st.current;
  let current = null;
  try { current = sdkDir ? sdk.info(sdkDir) : null; } catch { sdkDir = null; }
  const recent = (st.recent || []).filter((d) => fs.existsSync(path.join(d, 'now.config.json'))).map((d) => {
    try { const i = sdk.info(d); return { dir: d, name: i.name, scope: i.scope }; } catch { return null; }
  }).filter(Boolean);
  return { current, recent, connected: client ? { instance: client.base, user: client.username, ...envState() } : null };
});
handle('sdk:open', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Open ServiceNow SDK project', buttonLabel: 'Open project', message: 'Choose the folder that contains now.config.json', properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  return useProject(r.filePaths[0]);
});
handle('sdk:use', (dir) => {
  if (!(sdkStore().recent || []).includes(dir)) throw new Error('Open that project with Open Project first');
  return useProject(dir);
});
handle('sdk:close', () => { sdkDir = null; const st = sdkStore(); delete st.current; sdkSave(st); return true; });
handle('sdk:info', () => sdk.info(requireProject()));
handle('sdk:files', () => sdk.listFiles(requireProject()));
handle('sdk:read', (rel) => sdk.readFile(requireProject(), rel));
handle('sdk:write', (rel, content, mtime, force) => {
  const dir = requireProject();
  const r = sdk.writeFile(dir, rel, content, mtime, force);
  if (r.ok) audit.log({ action: 'sdk-save', project: dir, file: rel, chars: String(content).length });
  return r;
});
handle('sdk:reveal', (rel) => { shell.showItemInFolder(sdk.resolveIn(requireProject(), rel || '.')); return true; });
handle('sdk:stop', (id) => sdk.stop(id));

// Runs one SDK command in the open project, streaming output to the window.
// useConnection: authenticate as the connected SN Editor instance (credentials only in the child's env).
async function runSdk(command, args = [], { useConnection = false, confirmed = false, via = 'editor', npm = false, dir } = {}) {
  dir ||= command === 'explain' && !sdkDir ? app.getPath('temp') : requireProject();
  const quiet = command === 'explain'; // docs lookups don't clutter the Console
  const argv = npm ? ['install'] : sdk.checkArgs(command, args);
  const spec = sdk.COMMANDS[command] || {};
  let credentials = null;
  if (useConnection) {
    const c = requireClient();
    if (spec.writesInstance) guardWrite(c, `SDK ${command}`);
    const creds = profiles.credentials(c.profileId);
    credentials = { instance: c.base, username: creds.username, password: creds.password };
  }
  const target = useConnection ? new URL(client.base).host : (args.includes('--auth') ? `SDK credential “${args[args.indexOf('--auth') + 1]}”` : 'the SDK’s default credential');
  if (!confirmed && (spec.writesInstance || spec.rewritesSource) && !args.includes('--info')) {
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      message: spec.writesInstance ? `Deploy ${sdk.info(dir).name} to ${target}?` : 'Transform records into Fluent source?',
      detail: spec.writesInstance
        ? `now-sdk ${argv.join(' ')}\n\nThis installs or updates the application on the instance${args.includes('--reinstall') ? ' and REINSTALLS it: metadata created on the instance that is not in this project is lost' : ''}.`
        : `now-sdk ${argv.join(' ')}\n\nThis writes and reformats source files in the project. Commit or back up your work first.`,
      buttons: [spec.writesInstance ? 'Deploy' : 'Transform', 'Cancel'], defaultId: 1, cancelId: 1,
    });
    if (r.response !== 0) return { cancelled: true };
  }
  if (spec.writesInstance || spec.rewritesSource || npm) audit.log({ action: npm ? 'npm-install' : `sdk-${command}`, project: dir, args: argv, target, via, instance: useConnection ? client.base : undefined });
  const job = sdk.run({ dir, args: argv, npm, credentials, onData: quiet ? null : (chunk) => win?.webContents.send('sdk:output', { id: job.id, chunk }) });
  const shown = job.command.replace(/^npx(\.cmd)? --yes @servicenow\/sdk/, 'now-sdk').replace(/^now-sdk\.cmd/, 'now-sdk');
  if (!quiet) win?.webContents.send('sdk:started', { id: job.id, command: shown, via });
  const res = await job.promise;
  if (!quiet) win?.webContents.send('sdk:done', { id: job.id, code: res.code, ms: res.ms });
  if (spec.writesInstance && res.code === 0) audit.log({ action: `sdk-${command}-done`, project: dir, target, via });
  return { id: job.id, code: res.code, ms: res.ms, output: res.output, command: job.command };
}
handle('sdk:run', (command, args, opts) => runSdk(command, args, { ...opts, confirmed: false, via: 'editor' }));
handle('sdk:npmInstall', () => runSdk('npm', [], { npm: true }));
handle('sdk:init', async (o = {}) => {
  const name = String(o.packageName || '').trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,213}$/.test(name)) throw new Error('Package name must be lowercase letters, numbers, dots, dashes or underscores');
  if (o.scopeName && !/^[a-z][a-z0-9_]{1,17}$/.test(o.scopeName)) throw new Error('Scope must be lowercase, start with a letter and be at most 18 characters');
  if (!String(o.appName || '').trim() && !o.from) throw new Error('Application name is required');
  const r = await dialog.showOpenDialog(win, { title: 'Where should the project folder go?', buttonLabel: 'Create here', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const dir = path.join(r.filePaths[0], name);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} already exists and is not empty`);
  fs.mkdirSync(dir, { recursive: true });
  const args = ['init', '--packageName', name];
  if (o.from) args.push('--from', String(o.from));
  else args.push('--appName', String(o.appName).trim(), '--scopeName', String(o.scopeName), '--template', String(o.template || 'typescript.basic'));
  const useConnection = !!client;
  let credentials = null;
  if (useConnection) {
    const creds = profiles.credentials(client.profileId);
    credentials = { instance: client.base, username: creds.username, password: creds.password };
  }
  audit.log({ action: 'sdk-init', project: dir, from: o.from || undefined, instance: client?.base });
  const job = sdk.run({ dir, args, credentials, onData: (chunk) => win?.webContents.send('sdk:output', { id: job.id, chunk }) });
  win?.webContents.send('sdk:started', { id: job.id, command: `now-sdk ${args.join(' ')}`, via: 'editor' });
  const res = await job.promise;
  win?.webContents.send('sdk:done', { id: job.id, code: res.code, ms: res.ms });
  if (res.code !== 0 || !fs.existsSync(path.join(dir, 'now.config.json'))) throw new Error(`now-sdk init failed (exit ${res.code}). See the Console.`);
  return useProject(dir);
});

// What the assistant can do with the open project. Changes to files go through the editor (unsaved,
// reviewable); deploys and transforms are approved in the chat before they run.
const sdkAdapter = {
  info: () => sdk.info(requireProject()),
  files: () => sdk.listFiles(requireProject()),
  read: (rel) => sdk.readFile(requireProject(), rel),
  run: (command, args, opts) => runSdk(command, args, { ...opts, confirmed: true, via: 'assistant' }),
  hasProject: () => !!sdkDir,
};

// ---- AI assistant ----
let agent = null;
const pendingCalls = new Map(); // callId -> { resolve, reject }
let callSeq = 0;
function getAgent() {
  if (!agent) {
    agent = new AgentSession({
      getClient: requireClient,
      guard: (what) => guardWrite(requireClient(), what),
      checkUpdateSet: () => checkUpdateSet(requireClient()),
      audit: (action, extra) => record(client, action, { via: 'assistant', ...extra }),
      policy: () => policy.load(),
      sdk: sdkAdapter,
      scan: { run: runScan, brief: scan.brief },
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
function requireAi() { if (!policy.load().ai.enabled) throw new Error('AI features are turned off by your organization’s policy.'); }
handle('agent:send', async (text, context, scope) => {
  requireAi();
  const a = getAgent();
  try { await a.send(text, context, scope); } catch (err) { if (!a.stopped) throw new Error(describeError(err)); }
  return { stopped: a.stopped };
});
// Best-practice review with Claude (one request per review; the window decides when).
let reviewClient = null;
handle('advisor:review', async (payload) => {
  requireAi();
  reviewClient ||= new Anthropic({ ...(settings.apiKey() ? { apiKey: settings.apiKey() } : {}), fetch: netFetch });
  try { return await reviewScript(reviewClient, payload); } catch (err) { throw new Error(describeError(err)); }
});

handle('agent:stop', () => { agent?.stop(); cancelPendingCalls(); return true; });
handle('agent:reset', () => { agent?.reset(); cancelPendingCalls(); return true; });
handle('agent:settings', () => {
  const p = policy.load();
  return { hasApiKey: settings.hasApiKey(), model: MODEL, envKey: !!process.env.ANTHROPIC_API_KEY, aiEnabled: p.ai.enabled, inlineAllowed: p.ai.enabled && p.ai.inlineCompletions, inline: settings.get('inlineCompletions') === true };
});
handle('agent:setInline', (on) => { settings.set('inlineCompletions', !!on); return !!on; });
// Inline ghost-text completions with a small fast model.
let completeClient = null;
handle('ai:complete', async (payload) => {
  const p = policy.load();
  if (!p.ai.enabled || !p.ai.inlineCompletions || settings.get('inlineCompletions') !== true) return { text: '' };
  completeClient ||= new Anthropic({ ...(settings.apiKey() ? { apiKey: settings.apiKey() } : {}), fetch: netFetch, maxRetries: 0 });
  try { return await aiComplete(completeClient, payload || {}); } catch (err) { throw new Error(describeError(err)); }
});
handle('agent:setApiKey', (key) => {
  settings.setApiKey(key);
  reviewClient = null; completeClient = null;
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
      cmd('Best-Practice Health Scan', 'CmdOrCtrl+Shift+U', 'scan'),
      cmd('History & Compare', 'CmdOrCtrl+Shift+H', 'history'),
      cmd('ServiceNow SDK', 'CmdOrCtrl+Shift+K', 'sdk'),
      cmd('Audit Log', 'CmdOrCtrl+Shift+L', 'audit'),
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

app.on('before-quit', () => sdk.stopAll());
app.on('window-all-closed', () => { if (process.platform !== 'darwin' || process.env.SNE_SELFTEST) app.quit(); });
