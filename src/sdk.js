/* global monaco, sn, state, editor, el, icon, $, activate, closeTab, isDirty, renderTabs, renderActions, setStatus,
   reportError, appendOutput, selectPanelTab, commands, keymap, hooks, ensureView, snapshots, setContent, lineDelta, ai, rendererTools, debounce */
'use strict';

// ===================== ServiceNow SDK (Fluent) workspace =====================
// A local project folder (now.config.json) with a file tree, editor tabs that save to disk,
// and the now-sdk commands with their output streamed into the Console.
const sdkState = { project: null, recent: [], files: [], truncated: false, open: new Set(JSON.parse(localStorage.getItem('sdkOpenDirs') || '["src","src/fluent"]')), runs: new Map(), busy: null, auth: localStorage.getItem('sdkAuth') || 'connection', loading: false, error: '' };

const SDK_LANG = { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', json: 'json', xml: 'xml', html: 'html', htm: 'html', css: 'css', scss: 'scss', md: 'markdown', yml: 'yaml', yaml: 'yaml' };
const sdkLangOf = (p) => (/\.now\.ts$/.test(p) ? 'typescript' : SDK_LANG[(p.split('.').pop() || '').toLowerCase()] || 'plaintext');
const sdkUri = (p) => monaco.Uri.parse(`file:///sdk-project/${p.split('/').map(encodeURIComponent).join('/')}`);

// ---------- TypeScript for Fluent files ----------
// Imports from @servicenow/sdk aren't resolvable inside the editor, so only syntax is checked;
// `now-sdk build` is the real type check.
function configureTypescript() {
  const ts = monaco.languages.typescript;
  ts.typescriptDefaults.setCompilerOptions({
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.NodeJs,
    allowJs: true, allowNonTsExtensions: true, jsx: ts.JsxEmit.React, esModuleInterop: true, experimentalDecorators: true,
  });
  ts.typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
}

// ---------- project state ----------
async function sdkLoadState() {
  try {
    const st = await sn.sdk.state();
    sdkState.project = st.current;
    sdkState.recent = st.recent;
    if (st.current) await sdkRefreshFiles(false);
  } catch (err) { sdkState.error = err.message; }
  sdkRender();
}
async function sdkRefreshFiles(render = true) {
  if (!sdkState.project) return;
  try {
    const [info, files] = await Promise.all([sn.sdk.info(), sn.sdk.files()]);
    sdkState.project = info;
    sdkState.files = files.files; sdkState.truncated = files.truncated; sdkState.error = '';
  } catch (err) { sdkState.error = err.message; }
  if (render) sdkRender();
}
async function sdkOpenProject(dir) {
  if (!(await sdkCloseTabs())) return;
  try {
    const info = dir ? await sn.sdk.use(dir) : await sn.sdk.open();
    if (!info) return;
    sdkState.project = info;
    await sdkRefreshFiles(false);
    sdkRender();
    ensureView('sdk');
    setStatus(`Opened ${info.name}`, 'ok');
    const main = sdkState.files.find((f) => /\.now\.ts$/.test(f.path)) || sdkState.files.find((f) => !f.dir && /^src\//.test(f.path));
    if (main) sdkOpenFile(main.path);
  } catch (err) { reportError('Could not open the project', err); }
}
async function sdkCloseProject() {
  if (!(await sdkCloseTabs())) return;
  await sn.sdk.close();
  sdkState.project = null; sdkState.files = [];
  sdkRender();
}
async function sdkCloseTabs() {
  for (const t of state.tabs.filter((x) => x.kind === 'local')) if (!(await closeTab(t))) return false;
  return true;
}

// ---------- local file tabs ----------
async function sdkOpenFile(rel, opts = {}) {
  let tab = state.tabs.find((t) => t.id === `local:${rel}`);
  if (!tab) {
    let file;
    try { file = await sn.sdk.read(rel); } catch (err) { if (!opts.create) { reportError(`Could not open ${rel}`, err); return null; } file = { content: '', mtime: 0, isNew: true }; }
    tab = state.tabs.find((t) => t.id === `local:${rel}`);
    if (!tab) {
      const uri = sdkUri(rel);
      monaco.editor.getModel(uri)?.dispose();
      const model = monaco.editor.createModel(file.content, sdkLangOf(rel), uri);
      tab = {
        id: `local:${rel}`, kind: 'local', path: rel, name: rel.split('/').pop(), model, mtime: file.mtime, isNew: !!file.isNew,
        icon: /\.now\.ts$/.test(rel) ? 'symbol-misc' : undefined,
        actions: () => [
          el('span', { class: 'muted small', title: rel }, tab.isNew ? 'new file' : rel),
          el('button', { class: 'icon-btn', title: 'Reveal in Finder', onclick: () => sn.sdk.reveal(rel) }, icon('folder-opened')),
          el('button', { class: 'icon-btn', title: 'Build project', onclick: () => sdkRun('build') , disabled: !!sdkState.busy }, icon('tools')),
          el('button', { title: 'Save to disk (⌘S)', onclick: () => saveLocal(tab) }, icon('save'), 'Save'),
        ],
      };
      tab.saved = file.isNew ? -1 : model.getAlternativeVersionId();
      model.onDidChangeContent(() => renderTabs());
      state.tabs.push(tab);
    }
  }
  activate(tab);
  if (opts.line) { editor.revealLineInCenter(opts.line); editor.setPosition({ lineNumber: opts.line, column: 1 }); }
  sdkRenderTree();
  return tab;
}

async function saveLocal(tab) {
  if (!isDirty(tab)) { setStatus('No changes to save'); return true; }
  const version = tab.model.getAlternativeVersionId();
  try {
    let r = await sn.sdk.write(tab.path, tab.model.getValue(), tab.isNew ? 0 : tab.mtime, false);
    if (r.conflict) {
      const c = await sn.confirm(`${tab.path} changed on disk`, 'Another program changed the file after you opened it. Saving overwrites that change.', ['Overwrite', 'Cancel']);
      if (c !== 0) return false;
      r = await sn.sdk.write(tab.path, tab.model.getValue(), 0, true);
    }
    tab.mtime = r.mtime; tab.saved = version;
    if (tab.isNew) { tab.isNew = false; sdkRefreshFiles(); }
    renderTabs(); renderActions();
    setStatus(`Saved ${tab.path}`, 'ok');
    return true;
  } catch (err) { reportError(`Save failed for ${tab.path}`, err); return false; }
}

// ---------- running SDK commands ----------
// Output arrives as events, so runs the assistant starts show up in the Console too.
sn.sdk.onStarted(({ id, command, via }) => {
  const entry = appendOutput(`${via === 'assistant' ? 'Assistant ran ' : ''}${command}…`, '');
  sdkState.runs.set(id, { entry, text: '', command, started: Date.now() });
  sdkState.busy = { id, command };
  sdkRender(); renderActions();
});
sn.sdk.onOutput(({ id, chunk }) => {
  const r = sdkState.runs.get(id);
  if (!r) return;
  r.text += chunk;
  if (r.text.length > 400000) r.text = r.text.slice(-300000);
  r.entry.update(`${r.command}…`, r.text);
});
sn.sdk.onDone(({ id, code, ms }) => {
  const r = sdkState.runs.get(id);
  if (!r) return;
  const ok = code === 0;
  r.entry.update(`${r.command} — ${ok ? 'done' : `failed (exit ${code})`} in ${(ms / 1000).toFixed(1)} s`, r.text || '(no output)', !ok);
  sdkState.runs.delete(id);
  if (sdkState.busy?.id === id) sdkState.busy = null;
  setStatus(ok ? `${r.command}: done` : `${r.command} failed`, ok ? 'ok' : 'error');
  sdkMarkProblems(r.text);
  sdkRefreshFiles();
  renderActions();
});

async function sdkRun(command, args = []) {
  if (!sdkState.project) { setStatus('Open an SDK project first', 'error'); return; }
  if (sdkState.busy) { setStatus(`${sdkState.busy.command} is still running`, 'error'); return; }
  const dirty = state.tabs.filter((t) => t.kind === 'local' && isDirty(t));
  if (dirty.length && ['build', 'install', 'pack'].includes(command)) {
    const r = await sn.confirm(`Save ${dirty.length} changed file${dirty.length > 1 ? 's' : ''} first?`, dirty.map((t) => t.path).join('\n'), ['Save all', 'Run without saving', 'Cancel']);
    if (r === 2) return;
    if (r === 0) for (const t of dirty) if (!(await saveLocal(t))) return;
  }
  const useConnection = sdkState.auth === 'connection';
  if (useConnection && !state.conn && ['install', 'transform', 'dependencies'].includes(command)) {
    setStatus('Connect to an instance first, or choose “SDK default credential”', 'error'); ensureView('connections'); return;
  }
  try {
    const r = await sn.sdk.run(command, args, { useConnection });
    if (r?.cancelled) setStatus('Cancelled');
  } catch (err) { reportError(`now-sdk ${command}`, err); sdkState.busy = null; sdkRender(); }
}
async function sdkNpmInstall() {
  if (sdkState.busy) return;
  try { await sn.sdk.npmInstall(); } catch (err) { reportError('npm install', err); }
}
function sdkStop() { if (sdkState.busy) sn.sdk.stop(sdkState.busy.id); }

function sdkTransform() { sdkState.showTransform = !sdkState.showTransform; sdkRender(); if (sdkState.showTransform) $('#sdk-tx-input')?.focus(); }
function sdkTransformForm() {
  return el('form', { class: 'sdk-tx', onsubmit: (e) => {
    e.preventDefault();
    const v = e.target.elements.tables.value.trim();
    sdkState.showTransform = false;
    sdkRun('transform', v ? ['--table', v] : []);
  } },
  el('label', { class: 'small muted' }, 'Tables to convert into Fluent (comma-separated). Empty converts the whole application.'),
  el('div', { class: 'row' },
    el('input', { id: 'sdk-tx-input', name: 'tables', placeholder: 'sys_script_include, sys_script', spellcheck: 'false', autocomplete: 'off' }),
    el('button', { class: 'primary', type: 'submit' }, 'Transform')));
}

// Build errors look like "src/fluent/x.now.ts:12:5 - error ..." or "(12,5)"; turn them into markers.
let sdkMarkers = [];
function sdkMarkProblems(text) {
  for (const m of sdkMarkers) { const model = monaco.editor.getModel(m); if (model) monaco.editor.setModelMarkers(model, 'now-sdk', []); }
  sdkMarkers = [];
  const byFile = new Map();
  const re = /((?:src|now|@types)[\w./-]*\.(?:ts|tsx|js|jsx|json))(?::(\d+):(\d+)|\((\d+),(\d+)\))?\s*[-:]?\s*(error|warning|warn)\b[:\s]*(.*)/gi;
  let m;
  while ((m = re.exec(text))) {
    const file = m[1], line = Number(m[2] || m[4] || 1), col = Number(m[3] || m[5] || 1);
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push({ line, col, sev: /warn/i.test(m[6]) ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error, msg: m[7].trim() || m[0] });
  }
  for (const [file, list] of byFile) {
    const model = monaco.editor.getModel(sdkUri(file));
    if (!model) continue;
    monaco.editor.setModelMarkers(model, 'now-sdk', list.map((x) => ({ startLineNumber: x.line, startColumn: x.col, endLineNumber: x.line, endColumn: model.getLineMaxColumn(Math.min(x.line, model.getLineCount())), message: x.msg, severity: x.sev, source: 'now-sdk build' })));
    sdkMarkers.push(model.uri);
  }
}

// ---------- sidebar ----------
function sdkRender() {
  const body = $('#sdk-body');
  if (!body) return;
  const p = sdkState.project;
  if (!p) {
    body.replaceChildren(
      el('div', { class: 'sdk-empty' },
        el('div', { class: 'sdk-empty-icon' }, icon('package')),
        el('h3', {}, 'Build apps as code'),
        el('p', { class: 'muted' }, 'Open a ServiceNow SDK (Fluent) project to edit its source, build it and deploy it to your instance — with the assistant helping.'),
        el('div', { class: 'col' },
          el('button', { class: 'primary', onclick: () => sdkOpenProject() }, icon('folder-opened'), ' Open project…'),
          el('button', { onclick: () => sdkNewProject('new') }, icon('new-folder'), ' New project…'),
          el('button', { onclick: () => sdkNewProject('convert'), disabled: !state.conn, title: state.conn ? 'Convert a scoped application on the instance into SDK source' : 'Connect to an instance first' }, icon('arrow-swap'), ' Convert an application…'))),
      sdkState.recent.length ? el('div', { class: 'sub-title' }, 'Recent') : '',
      ...sdkState.recent.map((r) => el('div', { class: 'node sdk-recent', title: r.dir, onclick: () => sdkOpenProject(r.dir) },
        icon('repo'), el('span', { class: 'label' }, r.name), el('span', { class: 'desc' }, r.scope))),
      sdkState.error ? el('div', { class: 'tree-msg error' }, sdkState.error) : '');
    return;
  }
  const busy = sdkState.busy;
  const host = state.conn ? new URL(state.conn.instance).host : null;
  const needsDeps = !p.depsInstalled;
  const btn = (label, ic, fn, title, extra = {}) => el('button', { class: 'sdk-cmd', title, onclick: fn, disabled: !!busy || extra.disabled }, icon(ic), el('span', {}, label));
  body.replaceChildren(
    el('div', { class: 'sdk-card' },
      el('div', { class: 'sdk-title' }, icon('repo'), el('b', {}, p.name),
        el('span', { class: 'spacer' }),
        el('button', { class: 'icon-btn', title: 'Close project', onclick: sdkCloseProject }, icon('close'))),
      el('div', { class: 'sdk-meta muted small' },
        el('span', {}, p.scope || 'no scope'), ' · ',
        el('span', {}, `SDK ${p.sdkInstalled || p.sdkVersion || '?'}`),
        p.version ? [' · ', el('span', {}, `v${p.version}`)] : null),
      needsDeps ? el('div', { class: 'sdk-warn' }, icon('warning'), el('span', {}, 'Dependencies aren’t installed.'),
        el('button', { class: 'soft', onclick: sdkNpmInstall, disabled: !!busy }, 'npm install')) : null,
      el('label', { class: 'sdk-auth small' }, 'Instance',
        el('select', { onchange: (e) => { sdkState.auth = e.target.value; localStorage.setItem('sdkAuth', e.target.value); } },
          el('option', { value: 'connection', selected: sdkState.auth === 'connection' }, host ? `Connected: ${host}${state.conn.envState?.readOnly ? ' (read-only)' : ''}` : 'Connected instance (not connected)'),
          el('option', { value: 'sdk', selected: sdkState.auth === 'sdk' }, 'SDK default credential (now-sdk auth)'))),
      el('div', { class: 'sdk-cmds' },
        btn('Build', 'tools', () => sdkRun('build'), 'Compile the project (now-sdk build)', { disabled: needsDeps }),
        btn('Deploy', 'cloud-upload', () => sdkRun('install'), 'Install or update the app on the instance (now-sdk install)', { disabled: needsDeps }),
        btn('Types', 'cloud-download', () => sdkRun('dependencies'), 'Download dependencies and type definitions (now-sdk dependencies)', { disabled: needsDeps }),
        btn('Transform', 'arrow-swap', sdkTransform, 'Convert instance records into Fluent source (now-sdk transform)', { disabled: needsDeps }),
        btn('Pack', 'archive', () => sdkRun('pack'), 'Zip the built app (now-sdk pack)', { disabled: needsDeps }),
        btn('CI check', 'verified', () => sdkRun('build', ['--frozenKeys']), 'Build with --frozenKeys: fails if keys.ts is out of date', { disabled: needsDeps })),
      sdkState.showTransform && !busy ? sdkTransformForm() : null,
      busy ? el('div', { class: 'sdk-running' }, icon('loading', 'codicon-modifier-spin'), el('span', {}, busy.command), el('button', { class: 'soft', onclick: sdkStop }, 'Stop')) : null),
    el('div', { class: 'sub-title' }, 'Files', sdkState.truncated ? el('span', { class: 'muted' }, ' (first 4000)') : null),
    el('div', { id: 'sdk-tree' }),
    sdkState.error ? el('div', { class: 'tree-msg error' }, sdkState.error) : '');
  sdkRenderTree();
}

function sdkRenderTree() {
  const box = $('#sdk-tree');
  if (!box) return;
  const rows = [];
  const hidden = (p) => { const parts = p.split('/'); for (let i = 1; i < parts.length; i++) if (!sdkState.open.has(parts.slice(0, i).join('/'))) return true; return false; };
  for (const f of sdkState.files) {
    if (hidden(f.path)) continue;
    const depth = f.path.split('/').length - 1;
    const name = f.path.split('/').pop();
    const active = state.active?.kind === 'local' && state.active.path === f.path;
    const dirty = state.tabs.find((t) => t.id === `local:${f.path}` && isDirty(t));
    rows.push(el('div', {
      class: 'node' + (active ? ' selected' : '') + (f.dir ? ' folder' : ''), style: `padding-left:${10 + depth * 14}px`, title: f.path,
      onclick: () => {
        if (f.dir) { sdkState.open.has(f.path) ? sdkState.open.delete(f.path) : sdkState.open.add(f.path); localStorage.setItem('sdkOpenDirs', JSON.stringify([...sdkState.open])); sdkRenderTree(); }
        else sdkOpenFile(f.path);
      },
    },
    f.dir ? el('span', { class: 'twistie' + (sdkState.open.has(f.path) ? ' open' : '') }, icon('chevron-right')) : el('span', { class: 'twistie' }),
    f.dir ? icon(sdkState.open.has(f.path) ? 'folder-opened' : 'folder') : sdkFileIcon(f.path),
    el('span', { class: 'label' }, name),
    dirty ? el('span', { class: 'dirty-dot', title: 'Unsaved changes' }) : null));
  }
  box.replaceChildren(...rows);
}
function sdkFileIcon(p) {
  if (/\.now\.ts$/.test(p)) return el('span', { class: 'lmark fluent', title: 'Fluent metadata' }, 'F');
  const ext = (p.split('.').pop() || '').toLowerCase();
  const label = { ts: 'TS', tsx: 'TS', js: 'JS', jsx: 'JS', json: '{}', xml: '<>', html: '<>', css: '#', scss: '#', md: 'M' }[ext];
  return label ? el('span', { class: `lmark ${ext}` }, label) : icon('file');
}

// ---------- new project / convert ----------
let sdkNewMode = 'new';
async function sdkNewProject(mode = 'new') {
  const f = $('#sdk-new-form');
  f.reset();
  $('#sdk-new-error').textContent = '';
  sdkSetMode(mode);
  $('#sdk-modal').hidden = false;
  $('#sdk-new-hint').textContent = state.conn
    ? `Signs in to ${new URL(state.conn.instance).host} as ${state.conn.user} to read the vendor prefix${mode === 'convert' ? ' and the application' : ''}. Nothing is changed on the instance.`
    : 'Not connected: the SDK uses its own default credential if it has one.';
  const sel = f.elements.from;
  sel.replaceChildren(...(state.conn?.scopes || []).filter((s) => s.scope && s.scope !== 'global').map((s) => el('option', { value: s.sys_id, selected: s.sys_id === state.scope }, `${s.name} (${s.scope})`)));
  if (mode === 'convert') {
    const s = state.conn?.scopes.find((x) => x.sys_id === sel.value);
    if (s) f.elements.packageName.value = s.scope.replace(/_/g, '-');
  }
  (mode === 'new' ? f.elements.appName : f.elements.packageName).focus();
}
function sdkSetMode(mode) {
  sdkNewMode = mode;
  document.querySelectorAll('.sdk-mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  document.querySelectorAll('#sdk-new-form [data-for]').forEach((l) => (l.hidden = l.dataset.for !== mode));
}
async function sdkSubmitNew(e) {
  e.preventDefault();
  const f = e.target;
  const d = Object.fromEntries(new FormData(f));
  const o = sdkNewMode === 'convert' ? { packageName: d.packageName.trim(), from: d.from } : { appName: d.appName.trim(), packageName: d.packageName.trim(), scopeName: d.scopeName.trim(), template: d.template };
  if (sdkNewMode === 'new' && (!o.appName || !o.scopeName)) { $('#sdk-new-error').textContent = 'Application name and scope are required.'; return; }
  const btn = f.querySelector('button[type=submit]');
  btn.disabled = true; $('#sdk-new-error').textContent = '';
  try {
    if (!(await sdkCloseTabs())) return;
    const info = await sn.sdk.init(o);
    if (!info) return;
    $('#sdk-modal').hidden = true;
    sdkState.project = info;
    await sdkRefreshFiles(false);
    sdkRender(); ensureView('sdk');
    setStatus(`Created ${info.name}. Run npm install to get started.`, 'ok', true);
  } catch (err) { $('#sdk-new-error').textContent = err.message; } finally { btn.disabled = false; }
}

// ---------- assistant tools that run in this window ----------
rendererTools.sdk_open_content = ({ path }) => {
  const t = state.tabs.find((x) => x.id === `local:${path}`);
  return t ? { content: t.model.getValue() } : null;
};
rendererTools.sdk_edit_file = async ({ path, new_content, summary }) => {
  const rel = String(path).replace(/^\.?\/+/, '');
  const exists = sdkState.files.some((f) => f.path === rel);
  const tab = await sdkOpenFile(rel, { create: !exists });
  if (!tab) throw new Error(`Could not open ${rel}`);
  const before = tab.model.getValue();
  setContent(tab, new_content);
  activate(tab);
  const id = ++editSeq;
  snapshots.set(id, { tab, before, after: new_content });
  const d = lineDelta(before, new_content);
  ai.lastEdit = { id, name: tab.path, field: '', ...d };
  return { summary: `${summary} (${exists ? '' : 'new file, '}+${d.added} −${d.removed} lines, unsaved — the developer reviews and saves)`, added: d.added, removed: d.removed };
};

// ---------- wiring ----------
commands.sdk = () => ensureView('sdk');
keymap['shift+k'] = 'sdk';
$('#sdk-btn-open').addEventListener('click', () => sdkOpenProject());
$('#sdk-btn-new').addEventListener('click', () => sdkNewProject('new'));
$('#sdk-btn-refresh').addEventListener('click', () => (sdkState.project ? sdkRefreshFiles() : sdkLoadState()));
$('#sdk-new-form').addEventListener('submit', sdkSubmitNew);
$('#sdk-new-cancel').addEventListener('click', () => { $('#sdk-modal').hidden = true; });
$('#sdk-new-close').addEventListener('click', () => { $('#sdk-modal').hidden = true; });
document.querySelectorAll('.sdk-mode button').forEach((b) => b.addEventListener('click', () => sdkSetMode(b.dataset.mode)));
$('#sdk-new-form').elements.appName.addEventListener('input', (e) => {
  const f = e.target.form;
  const slug = e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  f.elements.packageName.value = slug;
  if (!f.elements.scopeName.dataset.touched) f.elements.scopeName.value = slug ? `x_${slug.replace(/-/g, '_')}`.slice(0, 18) : '';
});
$('#sdk-new-form').elements.scopeName.addEventListener('input', (e) => { e.target.dataset.touched = '1'; });
$('#sdk-new-form').elements.from.addEventListener('change', (e) => {
  const s = state.conn?.scopes.find((x) => x.sys_id === e.target.value);
  if (s) e.target.form.elements.packageName.value = s.scope.replace(/_/g, '-');
});
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sdk-modal').hidden) $('#sdk-modal').hidden = true; });
hooks.activate.push(() => sdkRenderTree());
hooks.connect.push(() => sdkRender());
hooks.disconnect.push(() => sdkRender());
hooks.init.push(() => { configureTypescript(); sdkLoadState(); });
