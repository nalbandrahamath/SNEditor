/* global monaco, require, sn, SN_TYPES */
'use strict';

// ---------- tiny DOM helpers (record names come from the instance: never use innerHTML with data) ----------
const $ = (s) => document.querySelector(s);
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'style') n.style.cssText = v;
    else if (k in n && typeof v !== 'string') n[k] = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) n.append(k instanceof Node ? k : String(k));
  return n;
}
const icon = (name, cls = '') => el('i', { class: `codicon codicon-${name} ${cls}` });
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

// ---------- platform ----------
// Labels are written with Mac symbols; on Windows/Linux show Ctrl/Shift/Alt instead.
const IS_MAC = sn.platform === 'darwin';
document.body.classList.add(`platform-${sn.platform}`);
const KEY_WORD = { '⌘': 'Ctrl', '⇧': 'Shift', '⌥': 'Alt', '↵': 'Enter' };
function keyText(s) {
  if (IS_MAC || !/[⌘⇧⌥↵]/.test(s)) return s;
  return s.replace(/⇧⌘/g, 'Ctrl+Shift+').replace(/⌘⇧/g, 'Ctrl+Shift+').replace(/⌘/g, 'Ctrl+').replace(/⇧/g, 'Shift+').replace(/⌥/g, 'Alt+').replace(/↵/g, 'Enter').replace(/\+(\s|$)/g, '$1');
}
function localizeKeys(root) {
  if (IS_MAC || !root) return;
  if (root.nodeType === Node.TEXT_NODE) {
    if (root.parentElement?.closest('.monaco-editor, pre, textarea')) return;
    const t = root.nodeValue, trimmed = t.trim();
    const v = root.parentElement?.tagName === 'KBD' && KEY_WORD[trimmed] ? t.replace(trimmed, KEY_WORD[trimmed]) : keyText(t);
    if (v !== t) root.nodeValue = v;
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE || root.closest('.monaco-editor')) return;
  for (const attr of ['title', 'placeholder']) if (root.hasAttribute?.(attr)) { const v = keyText(root.getAttribute(attr)); if (v !== root.getAttribute(attr)) root.setAttribute(attr, v); }
  for (const child of root.childNodes) localizeKeys(child);
}
if (!IS_MAC) {
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'characterData') localizeKeys(m.target);
      else if (m.type === 'attributes') localizeKeys(m.target);
      else m.addedNodes.forEach(localizeKeys);
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'placeholder'] });
  document.addEventListener('DOMContentLoaded', () => localizeKeys(document.body));
  localizeKeys(document.body);
}

// ---------- state ----------
const state = {
  tables: [],
  profiles: [],
  conn: null,          // { profile, user, instance, scopes }
  scope: '',           // sys_scope sys_id filter ('' = all)
  tree: {},            // table -> { open, loading, loaded, error, rows }
  openRecords: new Set(),
  selectedKey: null,
  tabs: [],
  active: null,
  filter: '',
  categories: [],      // Studio file-type groups (lib/filetypes.js)
  fileTypes: [],
  app: null,           // scoped application: { loading } | { error } | { labels, truncated, total }
  catClosed: new Set(JSON.parse(localStorage.getItem('catClosed') || '[]')),
  forms: {},           // `${table}:${sysId}` -> { schema, record, changes } for form fields (studio.js)
};
let editor;
const cfgOf = (table) => state.tables.find((t) => t.table === table);
const langOf = (table, field) => cfgOf(table)?.languages?.[field] || 'javascript';
const formOf = (t) => (t?.table ? state.forms[`${t.table}:${t.sysId}`] : null);
const formDirty = (t) => !!formOf(t) && Object.keys(formOf(t).changes).length > 0;
const isDirty = (t) => ((t.kind === 'record' || t.kind === 'local') && (t.model.getAlternativeVersionId() !== t.saved || formDirty(t))) || (t.kind === 'form' && formDirty(t));
// Other scripts (devtools.js) register here to react to connecting and disconnecting.
const hooks = { connect: [], disconnect: [], save: [], activate: [], close: [], reload: [], app: [], init: [] };
const runHooks = (name, ...a) => hooks[name].forEach((fn) => { try { fn(...a); } catch (err) { console.error(err); } });

// ---------- status / output ----------
let statusTimer;
function setStatus(text, kind = '', sticky = false) {
  const s = $('#sb-msg');
  s.replaceChildren(kind === 'busy' ? icon('loading', 'codicon-modifier-spin') : kind === 'error' ? icon('error') : kind === 'ok' ? icon('check') : '', ' ', text);
  clearTimeout(statusTimer);
  if (!sticky && kind !== 'busy') statusTimer = setTimeout(() => s.replaceChildren(), kind === 'error' ? 8000 : 3000);
}
function showPanel(show = true) { $('#panel').hidden = !show; }
function selectPanelTab(name) {
  document.querySelectorAll('[data-ptab]').forEach((b) => b.classList.toggle('active', b.dataset.ptab === name));
  $('#output').hidden = name !== 'output';
  $('#advice').hidden = name !== 'advice';
  $('#logs-wrap').hidden = name !== 'logs';
  $('#btn-clear-output').hidden = name !== 'output';
  $('#btn-ai-review').hidden = $('#ai-advice-toggle').hidden = name !== 'advice';
  showPanel(true);
}
function appendOutput(title, text = '', error = false) {
  selectPanelTab('output');
  const pre = el('pre', {}, text);
  const head = el('div', { class: 'head' }, `[${new Date().toLocaleTimeString()}] ${title}`);
  const entry = el('div', { class: 'out-entry' + (error ? ' err' : '') }, head, pre);
  $('#output').append(entry);
  $('#output').scrollTop = $('#output').scrollHeight;
  return {
    update(t, txt, err) {
      head.textContent = `[${new Date().toLocaleTimeString()}] ${t}`; pre.textContent = txt; entry.classList.toggle('err', !!err);
      $('#output').scrollTop = $('#output').scrollHeight;
    },
  };
}
function reportError(context, err) {
  setStatus(`${context}: ${err.message}`, 'error');
  appendOutput(context, err.message, true);
}

// ---------- Monaco ----------
function loadMonaco() {
  return new Promise((resolve, reject) => {
    require.config({ paths: { vs: new URL('../node_modules/monaco-editor/min/vs', location.href).href } });
    require(['vs/editor/editor.main'], () => {
      const js = monaco.languages.typescript.javascriptDefaults;
      js.setCompilerOptions({ target: monaco.languages.typescript.ScriptTarget.ES2020, allowNonTsExtensions: true, allowJs: true, checkJs: false });
      // Each open script is its own global script: ignore cross-file redeclarations and top-level returns.
      js.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false, diagnosticCodesToIgnore: [1108, 2300, 2451, 2393] });
      js.addExtraLib(SN_TYPES, 'ts:servicenow.d.ts');

      monaco.editor.defineTheme('sn-ink', {
        base: 'vs-dark', inherit: true,
        rules: [
          { token: '', foreground: 'd9dee7' },
          { token: 'comment', foreground: '667085', fontStyle: 'italic' },
          { token: 'keyword', foreground: 'f2b872' },
          { token: 'string', foreground: '9fdcb8' },
          { token: 'number', foreground: 'f4a8c0' },
          { token: 'regexp', foreground: 'f4a8c0' },
          { token: 'type', foreground: '8fc7ff' },
          { token: 'identifier', foreground: 'd9dee7' },
          { token: 'delimiter', foreground: '9aa4b2' },
          { token: 'tag', foreground: 'f2b872' },
          { token: 'attribute.name', foreground: '8fc7ff' },
          { token: 'attribute.value', foreground: '9fdcb8' },
        ],
        colors: {
          'editor.background': '#161a21',
          'editor.foreground': '#d9dee7',
          'editorLineNumber.foreground': '#3d4554',
          'editorLineNumber.activeForeground': '#7fd1ae',
          'editor.lineHighlightBackground': '#1d222b',
          'editor.lineHighlightBorder': '#00000000',
          'editor.selectionBackground': '#2f4a43',
          'editor.inactiveSelectionBackground': '#263832',
          'editorCursor.foreground': '#7fd1ae',
          'editorIndentGuide.background1': '#232935',
          'editorIndentGuide.activeBackground1': '#3a4352',
          'editorBracketMatch.background': '#7fd1ae22',
          'editorBracketMatch.border': '#7fd1ae66',
          'editorWidget.background': '#1d222b',
          'editorWidget.border': '#2c3340',
          'editorSuggestWidget.background': '#1d222b',
          'editorSuggestWidget.selectedBackground': '#2a3a36',
          'editorHoverWidget.background': '#1d222b',
          'scrollbarSlider.background': '#ffffff14',
          'scrollbarSlider.hoverBackground': '#ffffff22',
          'minimap.background': '#161a21',
          'editorGutter.background': '#161a21',
        },
      });
      editor = monaco.editor.create($('#editor'), {
        model: null,
        theme: 'sn-ink',
        padding: { top: 12 },
        lineHeight: 21,
        renderLineHighlight: 'all',
        cursorBlinking: 'smooth',
        cursorSmoothCaretAnimation: 'on',
        roundedSelection: true,
        automaticLayout: true,
        fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Code", Consolas, monospace',
        fontSize: 13,
        minimap: { enabled: true, renderCharacters: false, scale: 2 },
        scrollBeyondLastLine: false,
        renderWhitespace: 'selection',
        bracketPairColorization: { enabled: true },
        smoothScrolling: true,
        fixedOverflowWidgets: true,
      });
      editor.onDidChangeCursorPosition((e) => { $('#sb-pos').textContent = `Ln ${e.position.lineNumber}, Col ${e.position.column}`; });
      resolve();
    }, reject);
  });
}

// ---------- views / activity bar ----------
function showView(name) {
  const sidebar = $('#sidebar');
  const btn = document.querySelector(`#nav button[data-view="${name}"]`);
  if (btn.classList.contains('active') && sidebar.style.display !== 'none') {
    sidebar.style.display = 'none'; $('#sash').style.display = 'none'; btn.classList.remove('active');
    return;
  }
  sidebar.style.display = ''; $('#sash').style.display = '';
  document.querySelectorAll('#nav button[data-view]').forEach((b) => b.classList.toggle('active', b === btn));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === name));
  if (name === 'search') setTimeout(() => $('#search-input').focus(), 0);
}
function ensureView(name) {
  const btn = document.querySelector(`#nav button[data-view="${name}"]`);
  if (!btn.classList.contains('active') || $('#sidebar').style.display === 'none') {
    btn.classList.remove('active'); showView(name);
  }
}

// ---------- connections ----------
async function refreshProfiles() {
  state.profiles = await sn.profiles.list();
  renderProfiles();
}
function renderProfiles() {
  const list = $('#profile-list');
  list.replaceChildren(
    ...state.profiles.map((p) =>
      el('div', { class: 'profile' + (state.conn?.profile.id === p.id ? ' connected' : ''), title: 'Connect', onclick: () => connect(p) },
        el('span', { class: 'dot' }),
        el('div', { class: 'meta' }, el('div', {}, p.name), el('div', { class: 'muted small' }, `${p.username} @ ${new URL(p.instance).host}`)),
        el('span', { class: 'actions' },
          el('button', { title: 'Edit', onclick: (e) => { e.stopPropagation(); openProfileForm(p); } }, icon('edit')),
          el('button', { title: 'Remove', onclick: (e) => { e.stopPropagation(); removeProfile(p); } }, icon('trash'))))
    )
  );
  if (!state.profiles.length) {
    list.append(el('div', { class: 'tree-msg' }, 'No instances yet.'));
    openProfileForm();
  }
}
function openProfileForm(p) {
  const f = $('#profile-form');
  f.hidden = false; f.reset();
  $('#profile-error').textContent = '';
  $('#profile-form-title').textContent = p ? `Edit ${p.name}` : 'Add instance';
  f.elements.id.value = p?.id || '';
  f.elements.name.value = p?.name || '';
  f.elements.instance.value = p?.instance || '';
  f.elements.username.value = p?.username || '';
  f.elements.env.value = p?.env || '';
  f.elements.password.required = !p;
  f.elements.password.placeholder = p ? 'Leave blank to keep the saved password' : '';
  f.elements[p ? 'name' : 'instance'].focus();
}
async function removeProfile(p) {
  const r = await sn.confirm(`Remove ${p.name}?`, 'The saved password is deleted too.', ['Remove', 'Cancel']);
  if (r !== 0) return;
  await sn.profiles.remove(p.id);
  if (state.conn?.profile.id === p.id) disconnected();
  await refreshProfiles();
}
async function submitProfile(e) {
  e.preventDefault();
  const f = e.target;
  const data = Object.fromEntries(new FormData(f));
  const btn = f.querySelector('button[type=submit]');
  btn.disabled = true; $('#profile-error').textContent = 'Testing connection…';
  try {
    const p = await sn.profiles.save(data);
    f.hidden = true;
    await refreshProfiles();
    await connect(p);
  } catch (err) {
    $('#profile-error').textContent = err.message;
  } finally { btn.disabled = false; }
}

async function connect(p) {
  if (state.conn?.profile.id === p.id) { ensureView('explorer'); return; }
  if (!(await closeRecordTabs())) return;
  setStatus(`Connecting to ${p.name}…`, 'busy');
  try {
    const res = await sn.connect(p.id);
    state.conn = { profile: p, ...res };
    localStorage.setItem('lastProfile', p.id);
    state.tree = {}; state.forms = {}; state.openRecords.clear();
    const saved = localStorage.getItem(`scope:${p.id}`);
    state.scope = saved != null && (saved === '' || res.scopes.some((s) => s.sys_id === saved)) ? saved : 'global';
    state.needsAppPick = saved == null && res.scopes.length > 1;
    document.body.classList.add('connected');
    $('#title-text').textContent = res.instance;
    $('#sb-conn span:last-child').textContent = `${p.name} · ${res.user}`;
    updateScopeStatus();
    setStatus(`Connected to ${new URL(res.instance).host}`, 'ok');
    renderProfiles(); renderWelcome(); renderActions();
    loadExplorer();
    ensureView('explorer');
    runHooks('connect');
  } catch (err) {
    reportError(`Could not connect to ${p.name}`, err);
    ensureView('connections');
  }
}
function disconnected() {
  state.conn = null; state.tree = {}; state.app = null; state.forms = {};
  document.body.classList.remove('connected');
  $('#title-text').textContent = '';
  $('#sb-conn span:last-child').textContent = 'Not connected';
  $('#sb-scope').textContent = '';
  sn.disconnect();
  renderTree(); renderWelcome(); renderProfiles();
  runHooks('disconnect');
}
function updateScopeStatus() {
  const s = state.conn?.scopes.find((x) => x.sys_id === state.scope);
  $('#sb-scope').textContent = state.conn ? `App: ${state.scope === '' ? 'All applications' : s ? s.name : 'Global'}` : '';
  renderActions();
  runHooks('app');
}

// ---------- application explorer (grouped like Studio) ----------
// Scoped application: every file comes from one sys_metadata query, so empty types are hidden.
// Global / all applications: each file type loads when it is expanded.
const isScoped = () => !!state.scope && state.scope !== 'global';
const typeOf = (table) => state.fileTypes.find((t) => t.table === table);
const typeLabel = (table) => typeOf(table)?.label || cfgOf(table)?.label || state.app?.labels?.[table] || table;
const singular = (label) => String(label).replace(/ies$/, 'y').replace(/sses$/, 'ss').replace(/s$/, '');
async function toggleTable(table, force) {
  const node = (state.tree[table] ||= { open: false, loaded: false, rows: [] });
  node.open = force ?? !node.open;
  if (node.open && !node.loaded && !node.loading && !isScoped()) await loadTable(table);
  else renderTree();
}
async function loadTable(table) {
  if (isScoped()) return loadExplorer(true);
  const node = (state.tree[table] ||= { open: true, rows: [] });
  node.loading = true; node.error = null; renderTree();
  try {
    node.rows = await sn.list(table, { scope: state.scope });
    node.loaded = true;
  } catch (err) { node.error = err.message; }
  node.loading = false;
  renderTree();
}
// keepOpen: refresh after a create or save without collapsing what's expanded.
let explorerSeq = 0;
async function loadExplorer(keepOpen = false) {
  const open = new Set(Object.entries(state.tree).filter(([, n]) => n.open).map(([t]) => t));
  const seq = ++explorerSeq;
  state.tree = {}; state.app = null;
  if (!state.conn) { renderTree(); return; }
  if (!isScoped()) {
    if (keepOpen) for (const t of open) toggleTable(t, true);
    renderTree();
    return;
  }
  state.app = { loading: true };
  renderTree();
  try {
    const r = await sn.studio.files(state.scope);
    if (seq !== explorerSeq) return;
    state.app = { labels: r.labels || {}, truncated: r.truncated, total: r.rows.length };
    for (const row of r.rows) {
      const n = (state.tree[row.sys_class_name] ||= { open: keepOpen && open.has(row.sys_class_name), loaded: true, rows: [] });
      n.rows.push({ sys_id: row.sys_id, name: row.sys_name || row.sys_id, sys_updated_on: row.sys_updated_on });
    }
  } catch (err) {
    if (seq !== explorerSeq) return;
    state.app = { error: err.message };
  }
  renderTree();
}
function langIcon(lang) {
  const kind = lang === 'javascript' ? 'js' : lang === 'scss' ? 'css' : 'html';
  return el('span', { class: `lmark ${kind}`, title: lang }, { js: 'JS', css: 'CSS', html: '</>' }[kind]);
}
// Short colored badge per file type.
const TABLE_BADGES = {
  sys_script_include: ['SI', '#7fd1ae'], sys_script: ['BR', '#f2b872'], sys_script_client: ['CS', '#8ab4f8'],
  sys_ui_action: ['UA', '#f28b82'], sys_ui_script: ['US', '#c58af9'], sys_ui_policy: ['UP', '#fdd663'],
  sys_script_fix: ['FX', '#ff9e7a'], sysauto_script: ['SJ', '#78d9ec'], sys_ws_operation: ['RS', '#a8dab5'],
  sys_script_email: ['MS', '#f6aea9'], sys_ui_page: ['PG', '#aecbfa'], sp_widget: ['SP', '#d7aefb'],
  sys_db_object: ['TB', '#8fc7ff'], sys_ui_macro: ['UM', '#aecbfa'], sysevent_script_action: ['SA', '#f2b872'],
  sys_ws_definition: ['RA', '#a8dab5'], sys_user_role: ['RL', '#fdd663'], sys_security_acl: ['AC', '#f28b82'],
  sys_app_application: ['MN', '#78d9ec'], sys_app_module: ['MD', '#78d9ec'], sysevent_email_action: ['NT', '#f6aea9'],
  sysevent_register: ['EV', '#ff9e7a'], sp_page: ['PP', '#d7aefb'], sys_properties: ['PR', '#c58af9'], sys_atf_test: ['TS', '#7fd1ae'],
};
function tableBadge(table) {
  const [abbr, color] = TABLE_BADGES[table] || ['··', '#9aa4b2'];
  return el('span', { class: 'badge', style: `--c:${color}` }, abbr);
}
// Opens a file the Studio way: script types in the code editor (with the form above it), others as a form.
function openFile(table, sysId, name) {
  const cfg = cfgOf(table);
  if (cfg) openRecord(table, sysId, cfg.fields[0], name);
  else openForm(table, sysId, name);
}
function renderTree() {
  const tree = $('#tree');
  if (!state.conn) {
    tree.replaceChildren(el('div', { class: 'tree-msg' }, 'Connect to an instance to browse its applications.'),
      el('div', { class: 'tree-msg' }, el('button', { class: 'empty-cta', onclick: () => ensureView('connections') }, 'Add or choose an instance')));
    return;
  }
  if (state.app?.loading) { tree.replaceChildren(el('div', { class: 'tree-msg' }, icon('loading', 'codicon-modifier-spin'), ' Loading application files…')); return; }
  if (state.app?.error) { tree.replaceChildren(el('div', { class: 'tree-msg error' }, state.app.error)); return; }
  const filter = state.filter.toLowerCase();
  const pad = (lvl) => `padding-left:${8 + lvl * 12}px`;
  const scoped = isScoped();
  const out = [];
  const known = new Set(state.fileTypes.map((t) => t.table));
  const categories = state.categories.map((c) => ({ ...c, types: c.types }));
  if (scoped) {
    const other = Object.keys(state.tree).filter((t) => !known.has(t)).sort((a, b) => typeLabel(a).localeCompare(typeLabel(b)));
    if (other.length) categories.push({ id: 'other', label: 'Other files', icon: 'files', types: other.map((t) => ({ table: t, label: typeLabel(t) })) });
  }
  for (const c of categories) {
    const types = c.types.filter((t) => !scoped || state.tree[t.table]?.rows.length);
    if (!types.length) continue;
    const catOpen = !state.catClosed.has(c.id) || !!filter;
    const catRows = [];
    let catCount = 0;
    for (const t of types) {
      const node = state.tree[t.table] || {};
      const rows = filter ? (node.rows || []).filter((r) => String(r.name).toLowerCase().includes(filter)) : node.rows || [];
      catCount += rows.length;
      if (filter && (!node.loaded || !rows.length)) continue;
      const open = node.open || (filter && node.loaded);
      catRows.push(el('div', { class: 'node' + (node.loading ? ' loading' : ''), style: pad(1), role: 'treeitem', title: t.description || t.label, onclick: () => toggleTable(t.table) },
        el('span', { class: 'twistie' + (open ? ' open' : '') }, icon('chevron-right')),
        tableBadge(t.table),
        el('span', { class: 'label' }, t.label),
        node.loaded ? el('span', { class: 'count' }, rows.length >= 1000 ? '1000+' : rows.length) : null));
      if (!open) continue;
      if (node.error) catRows.push(el('div', { class: 'tree-msg error', style: pad(3) }, node.error));
      else if (node.loaded && !rows.length) catRows.push(el('div', { class: 'tree-msg', style: pad(3) }, 'No files'));
      const cfg = cfgOf(t.table);
      for (const r of rows) {
        const key = `${t.table}:${r.sys_id}`;
        const multi = cfg?.fields.length > 1;
        const recOpen = state.openRecords.has(key);
        const sub = typeOf(t.table)?.sub || cfg?.sub;
        const desc = sub && r[sub] && typeof r[sub] !== 'object' && r[sub] !== r.name ? r[sub] : '';
        catRows.push(el('div', {
          class: 'node' + (r.active === 'false' ? ' inactive' : '') + (state.selectedKey === key ? ' selected' : ''),
          style: pad(2), title: `${r.name}\nUpdated ${r.sys_updated_on || ''}`,
          onclick: () => {
            state.selectedKey = key;
            if (multi) { recOpen ? state.openRecords.delete(key) : state.openRecords.add(key); renderTree(); }
            else openFile(t.table, r.sys_id, r.name);
          },
          ondblclick: () => { if (multi) openForm(t.table, r.sys_id, r.name); },
        },
        el('span', { class: 'twistie' + (recOpen ? ' open' : '') }, multi ? icon('chevron-right') : null),
        multi ? el('span', { class: 'lmark multi' }, cfg.fields.length) : cfg ? langIcon(langOf(t.table, cfg.fields[0])) : icon('symbol-field', 'fmark'),
        el('span', { class: 'label' }, r.name || '(no name)'),
        desc ? el('span', { class: 'desc' }, desc) : null));
        if (multi && recOpen) {
          catRows.push(el('div', { class: 'node' + (state.selectedKey === `${key}:form` ? ' selected' : ''), style: pad(3),
            onclick: () => { state.selectedKey = `${key}:form`; openForm(t.table, r.sys_id, r.name); } },
          el('span', { class: 'twistie' }), icon('symbol-field', 'fmark'), el('span', { class: 'label' }, 'Record')));
          for (const f of cfg.fields) {
            const fkey = `${key}:${f}`;
            catRows.push(el('div', { class: 'node' + (state.selectedKey === fkey ? ' selected' : ''), style: pad(3),
              onclick: () => { state.selectedKey = fkey; openRecord(t.table, r.sys_id, f, r.name); } },
            el('span', { class: 'twistie' }), langIcon(langOf(t.table, f)), el('span', { class: 'label' }, f)));
          }
        }
      }
    }
    if (filter && !catRows.length) continue;
    out.push(el('div', { class: 'node cat', style: pad(0), role: 'treeitem',
      onclick: () => { state.catClosed.has(c.id) ? state.catClosed.delete(c.id) : state.catClosed.add(c.id); localStorage.setItem('catClosed', JSON.stringify([...state.catClosed])); renderTree(); } },
    el('span', { class: 'twistie' + (catOpen ? ' open' : '') }, icon('chevron-right')),
    icon(c.icon || 'folder', 'cat-icon'),
    el('span', { class: 'label' }, c.label),
    scoped ? el('span', { class: 'count' }, catCount) : null));
    if (catOpen) out.push(...catRows);
  }
  if (scoped && !out.length && !filter) out.push(el('div', { class: 'tree-msg' }, 'This application has no files yet.'),
    el('div', { class: 'tree-msg' }, el('button', { class: 'empty-cta', onclick: () => commands.newRecord() }, 'Create application file')));
  if (state.app?.truncated) out.push(el('div', { class: 'tree-msg' }, `Showing the first ${state.app.total} files.`));
  if (filter && !out.length) out.push(el('div', { class: 'tree-msg' }, scoped ? 'No files match.' : 'No loaded files match. Expand a type to load it, or use ⌘P to search the instance.'));
  tree.replaceChildren(...out);
}

// ---------- tabs & editor ----------
const tabId = (table, sysId, field) => `${table}:${sysId}:${field}`;

async function openRecord(table, sysId, field, name, opts = {}) {
  if (!state.conn) return;
  field ||= cfgOf(table)?.fields[0];
  if (!field) { openForm(table, sysId, name); return; }
  const id = tabId(table, sysId, field);
  let tab = state.tabs.find((t) => t.id === id);
  if (!tab) {
    setStatus(`Opening ${name || sysId}…`, 'busy');
    let rec;
    try { rec = await sn.get(table, sysId, [field]); } catch (err) { reportError(`Could not open ${name || sysId}`, err); return; }
    tab = state.tabs.find((t) => t.id === id); // opened meanwhile by a double click
    if (!tab) {
      const lang = opts.lang || langOf(table, field);
      const ext = { javascript: 'js', xml: 'xml', html: 'html', scss: 'scss' }[lang] || 'txt';
      const uri = monaco.Uri.parse(`sn://${table}/${sysId}/${field}.${ext}`);
      monaco.editor.getModel(uri)?.dispose();
      const model = monaco.editor.createModel(rec[field] || '', lang, uri);
      const fields = cfgOf(table)?.fields || opts.fields || [field];
      tab = { id, kind: 'record', table, sysId, field, fields, lang, name: rec.name || name || sysId, updatedOn: rec.sys_updated_on, updatedBy: rec.sys_updated_by, model };
      tab.saved = model.getAlternativeVersionId();
      model.onDidChangeContent(() => renderTabs());
      state.tabs.push(tab);
      pushRecent({ table, sys_id: sysId, field, name: tab.name });
    }
    setStatus('');
  }
  activate(tab);
  if (opts.line) {
    editor.revealLineInCenter(opts.line);
    editor.setSelection(new monaco.Selection(opts.line, 1, opts.line, tab.model.getLineMaxColumn(opts.line)));
  }
}

function openBackgroundScript() {
  let tab = state.tabs.find((t) => t.kind === 'bg');
  if (!tab) {
    const model = monaco.editor.createModel(
      localStorage.getItem('bgScript') ?? "// Runs on the instance as Scripts - Background (admin).\n// ⌘↵ runs the whole script, or just the selection.\n\nvar gr = new GlideRecord('incident');\ngr.addActiveQuery();\ngr.setLimit(5);\ngr.query();\nwhile (gr.next()) {\n\tgs.info(gr.getValue('number') + ' ' + gr.getValue('short_description'));\n}\n",
      'javascript', monaco.Uri.parse('sn://background/script.js'));
    const persist = debounce(() => localStorage.setItem('bgScript', model.getValue()), 400);
    model.onDidChangeContent(persist);
    tab = { id: 'bg', kind: 'bg', name: 'Script Runner', model };
    state.tabs.push(tab);
  }
  activate(tab);
}

function activate(tab) {
  if (state.active?.model && state.active !== tab) state.active.viewState = editor.saveViewState();
  state.active = tab;
  $('#welcome').style.display = 'none';
  if (!tab.model) { // HTML tabs (the Health dashboard)
    editor.setModel(null);
    $('#editor').classList.remove('show');
    document.querySelectorAll('#editor-host > .page').forEach((p) => (p.hidden = p.id !== tab.page));
    $('#sb-lang').textContent = ''; $('#sb-pos').textContent = '';
    renderTabs(); renderBreadcrumbs(); renderActions();
    runHooks('activate', tab);
    return;
  }
  document.querySelectorAll('#editor-host > .page').forEach((p) => (p.hidden = true));
  editor.setModel(tab.model);
  editor.updateOptions({ readOnly: tab.kind === 'resp' });
  if (tab.viewState) editor.restoreViewState(tab.viewState);
  $('#editor').classList.add('show');
  $('#welcome').style.display = 'none';
  $('#sb-lang').textContent = { javascript: 'JavaScript', xml: 'Jelly / XML', html: 'HTML', scss: 'SCSS', json: 'JSON', typescript: 'TypeScript', markdown: 'Markdown', css: 'CSS', snrest: 'HTTP request', plaintext: 'Text' }[tab.model.getLanguageId()] || tab.model.getLanguageId();
  renderTabs(); renderBreadcrumbs(); renderActions();
  runHooks('activate', tab);
  editor.focus();
}

async function closeTab(tab) {
  if (isDirty(tab)) {
    const r = await sn.confirm(`Save changes to “${tab.name}”${tab.field ? ` (${tab.field})` : ''}?`, 'Your changes will be lost if you don’t save them.', ['Save', 'Don’t Save', 'Cancel']);
    if (r === 2) return false;
    if (r === 0 && !(await saveTab(tab))) return false;
    if (r === 1 && formOf(tab)) formOf(tab).changes = {};
  }
  const i = state.tabs.indexOf(tab);
  state.tabs.splice(i, 1);
  if (tab.kind === 'bg') localStorage.setItem('bgScript', tab.model.getValue());
  if (tab.kind === 'rest') localStorage.setItem('restRequests', tab.model.getValue());
  if (state.active === tab) {
    state.active = null;
    const next = state.tabs[i] || state.tabs[i - 1];
    if (next) activate(next);
    else { editor.setModel(null); $('#editor').classList.remove('show'); document.querySelectorAll('#editor-host > .page').forEach((p) => (p.hidden = true)); $('#welcome').style.display = ''; $('#sb-pos').textContent = ''; $('#sb-lang').textContent = ''; renderTabs(); renderBreadcrumbs(); renderActions(); }
  } else renderTabs();
  tab.model?.dispose();
  runHooks('close', tab);
  return true;
}
async function closeRecordTabs() {
  for (const t of state.tabs.filter((x) => x.kind === 'record' || x.kind === 'form')) if (!(await closeTab(t))) return false;
  return true;
}

function renderTabs() {
  $('#tabs').replaceChildren(...state.tabs.map((t) =>
    el('div', {
      class: 'tab' + (t === state.active ? ' active' : '') + (isDirty(t) ? ' dirty' : ''), role: 'tab',
      title: t.kind === 'record' ? `${typeLabel(t.table)} › ${t.name} › ${t.field}` : t.kind === 'form' ? `${typeLabel(t.table)} › ${t.name}` : t.name,
      onclick: () => activate(t),
      onauxclick: (e) => { if (e.button === 1) closeTab(t); },
    },
    t.kind === 'bg' ? el('span', { class: 'lmark run' }, '▶') : t.kind === 'rest' ? el('span', { class: 'lmark api' }, 'API')
      : t.kind === 'resp' ? el('span', { class: 'lmark api' }, '{ }') : t.icon ? icon(t.icon) : langIcon(t.model.getLanguageId()),
    el('span', { class: 'name' }, t.name),
    t.kind === 'record' && t.fields?.length > 1 ? el('span', { class: 'field' }, t.field) : null,
    el('span', { class: 'close', title: 'Close (⌘W)', onclick: (e) => { e.stopPropagation(); closeTab(t); } }, icon('close')))));
  $('#tabs .tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderBreadcrumbs() {
  const t = state.active;
  const bc = $('#breadcrumbs');
  if (!t || t.kind !== 'record') { bc.replaceChildren(); return; }
  bc.replaceChildren(
    el('span', {}, typeLabel(t.table)), icon('chevron-right'),
    el('span', {}, t.name), icon('chevron-right'),
    ...(t.fields || [t.field]).map((f) =>
      el('span', { class: 'chip' + (f === t.field ? ' active' : ''), onclick: () => openRecord(t.table, t.sysId, f, t.name, { fields: t.fields, lang: f === t.field ? t.lang : undefined }) }, f)),
    el('span', { class: 'updated' }, `Updated ${t.updatedOn} by ${t.updatedBy || '?'}`));
}

function renderActions() {
  const t = state.active;
  const box = $('#editor-actions');
  if (!t) { box.replaceChildren(); return; }
  if (t.kind === 'bg') {
    const s = state.conn?.scopes.find((x) => x.sys_id === state.scope);
    box.replaceChildren(
      el('span', { class: 'muted small', title: 'Change it with Switch application (⇧⌘O)' }, `in ${s ? s.scope : 'global'}`),
      el('button', { class: 'run', title: 'Run (⌘↵)', onclick: runBackground, disabled: !state.conn }, icon('play'), 'Run'));
  } else if (t.kind === 'rest') {
    box.replaceChildren(
      el('span', { class: 'muted small' }, 'Request under the cursor'),
      el('button', { class: 'run', title: 'Send (⌘↵)', onclick: () => commands.run(), disabled: !state.conn }, icon('send'), 'Send'));
  } else if (t.actions) {
    box.replaceChildren(...t.actions());
  } else if (t.kind === 'resp') {
    box.replaceChildren(el('span', { class: 'muted small' }, t.summary || ''));
  } else {
    box.replaceChildren(
      el('button', { class: 'icon-btn', title: 'History & compare (⇧⌘H)', onclick: () => commands.history() }, icon('history')),
      el('button', { class: 'icon-btn', title: 'Reload from instance', onclick: () => reloadTab(t) }, icon('refresh')),
      el('button', { class: 'icon-btn', title: 'Open record in browser', onclick: () => sn.openInBrowser(t.table, t.sysId) }, icon('link-external')),
      el('button', { title: 'Save to instance (⌘S)', onclick: () => saveTab(t) }, icon('cloud-upload'), 'Save'));
  }
}

async function saveTab(tab = state.active) {
  if (tab?.kind === 'local') return saveLocal(tab);
  if (!tab || (tab.kind !== 'record' && tab.kind !== 'form')) return true;
  if (!isDirty(tab)) { setStatus('No changes to save'); return true; }
  const form = formOf(tab);
  const values = { ...(form?.changes || {}) };
  const scriptDirty = tab.kind === 'record' && tab.model.getAlternativeVersionId() !== tab.saved;
  const version = scriptDirty ? tab.model.getAlternativeVersionId() : null;
  if (scriptDirty) values[tab.field] = tab.model.getValue();
  const updatedOn = tab.updatedOn || form?.record.sys_updated_on?.value;
  setStatus(`Saving ${tab.name}…`, 'busy');
  try {
    let r = await sn.studio.saveFields(tab.table, tab.sysId, values, updatedOn, false);
    if (r.conflict) {
      setStatus('');
      const c = await sn.confirm(`“${tab.name}” changed on the instance`,
        `${r.serverUpdatedBy} updated it at ${r.serverUpdatedOn}, after you opened it (${updatedOn}). Saving now overwrites their change to ${Object.keys(values).length > 1 ? 'these fields' : 'this field'}.`,
        ['Overwrite', 'Cancel']);
      if (c !== 0) return false;
      r = await sn.studio.saveFields(tab.table, tab.sysId, values, updatedOn, true);
    }
    if (scriptDirty) tab.saved = version;
    for (const t of state.tabs) if (t.table === tab.table && t.sysId === tab.sysId) { t.updatedOn = r.sys_updated_on; t.updatedBy = state.conn.profile.username; }
    if (form) {
      for (const [k, v] of Object.entries(form.changes)) form.record[k] = { value: v, display: form.displays?.[k] ?? v };
      form.changes = {}; form.displays = {};
      form.record.sys_updated_on = { value: r.sys_updated_on, display: r.sys_updated_on };
    }
    renderTabs(); renderBreadcrumbs();
    setStatus(r.updateSet?.name ? `Saved ${tab.name} → update set “${r.updateSet.name}”` : `Saved ${tab.name}`, 'ok');
    runHooks('save', tab, r, values);
    return true;
  } catch (err) { reportError(`Save failed for ${tab.name}`, err); return false; }
}

async function reloadTab(tab) {
  if (isDirty(tab) && (await sn.confirm(`Discard your changes to “${tab.name}”?`, 'The file is reloaded from the instance.', ['Discard & reload', 'Cancel'])) !== 0) return;
  delete state.forms[`${tab.table}:${tab.sysId}`];
  if (tab.kind === 'form') { runHooks('reload', tab); setStatus('Reloaded', 'ok'); return; }
  try {
    const rec = await sn.get(tab.table, tab.sysId, [tab.field]);
    tab.model.setValue(rec[tab.field] || '');
    tab.saved = tab.model.getAlternativeVersionId();
    tab.updatedOn = rec.sys_updated_on; tab.updatedBy = rec.sys_updated_by;
    renderTabs(); renderBreadcrumbs(); setStatus('Reloaded', 'ok');
    runHooks('reload', tab);
  } catch (err) { reportError('Reload failed', err); }
}

// ---------- background scripts ----------
let running = false;
async function runBackground() {
  const tab = state.active;
  if (!tab || tab.kind !== 'bg' || running) return;
  if (!state.conn) { setStatus('Connect to an instance first', 'error'); return; }
  const sel = editor.getSelection();
  const script = sel && !sel.isEmpty() ? tab.model.getValueInRange(sel) : tab.model.getValue();
  if (!script.trim()) return;
  const scope = state.scope || 'global';
  const label = state.conn.scopes.find((s) => s.sys_id === scope)?.scope || 'global';
  const host = new URL(state.conn.instance).host;
  const entry = appendOutput(`Running ${sel && !sel.isEmpty() ? 'selection' : 'script'} on ${host} (${label})…`);
  running = true; setStatus('Running background script…', 'busy');
  try {
    const r = await sn.run(script, scope);
    entry.update(`${host} (${label}) · ${(r.ms / 1000).toFixed(1)}s`, r.output);
    setStatus('Script finished', 'ok');
  } catch (err) {
    entry.update(`${host} (${label}) · failed`, err.message, true);
    setStatus('Script failed', 'error');
  } finally { running = false; }
}

// ---------- search ----------
function renderSearchTables() {
  const saved = JSON.parse(localStorage.getItem('searchTables') || 'null');
  $('#search-table-list').replaceChildren(...state.tables.map((t) =>
    el('label', {}, el('input', { type: 'checkbox', value: t.table, checked: !saved || saved.includes(t.table),
      onchange: () => localStorage.setItem('searchTables', JSON.stringify(selectedSearchTables())) }), t.label)));
}
const selectedSearchTables = () => [...document.querySelectorAll('#search-table-list input:checked')].map((i) => i.value);

function highlight(text, term) {
  const i = text.toLowerCase().indexOf(term.toLowerCase());
  if (i < 0) return [text];
  return [text.slice(0, i), el('mark', {}, text.slice(i, i + term.length)), text.slice(i + term.length)];
}

async function runSearch(e) {
  e?.preventDefault();
  const term = $('#search-input').value.trim();
  if (!state.conn) { $('#search-summary').textContent = 'Connect to an instance first.'; return; }
  if (term.length < 2) { $('#search-summary').textContent = 'Type at least 2 characters.'; return; }
  $('#search-summary').textContent = 'Searching…';
  $('#search-results').replaceChildren();
  try {
    const { results, errors } = await sn.search(term, selectedSearchTables(), state.scope);
    const hits = results.reduce((n, r) => n + r.hits.length, 0);
    $('#search-summary').textContent = `${hits} matches in ${results.length} records` + (results.length >= 100 ? ' (capped at 100 per table)' : '') + (errors.length ? ` · ${errors.length} tables failed` : '');
    const out = [];
    for (const r of results) {
      const firstField = r.hits[0]?.field || cfgOf(r.table).fields[0];
      out.push(el('div', { class: 'node', style: 'padding-left:8px', title: r.label, onclick: () => openRecord(r.table, r.sys_id, firstField, r.name) },
        tableBadge(r.table), el('span', { class: 'label' }, r.name), el('span', { class: 'desc' }, r.label), el('span', { class: 'count' }, r.hits.length)));
      for (const h of r.hits) {
        out.push(el('div', { class: 'node hit', title: `${h.field}:${h.line}`, onclick: () => openRecord(r.table, r.sys_id, h.field, r.name, { line: h.line }) },
          el('span', { class: 'ln' }, h.line), el('span', { class: 'label' }, ...highlight(h.text, term))));
      }
    }
    for (const msg of errors) out.push(el('div', { class: 'tree-msg error' }, msg));
    $('#search-results').replaceChildren(...out);
  } catch (err) { $('#search-summary').textContent = err.message; }
}

// ---------- quick open (⌘P) ----------
const recentKey = () => `recent:${state.conn?.profile.id}`;
function pushRecent(item) {
  const list = JSON.parse(localStorage.getItem(recentKey()) || '[]').filter((x) => !(x.table === item.table && x.sys_id === item.sys_id && x.field === item.field));
  list.unshift(item);
  localStorage.setItem(recentKey(), JSON.stringify(list.slice(0, 20)));
}
let qoItems = [], qoSel = 0, qoSeq = 0;
function openQuickOpen() {
  if (!state.conn) { setStatus('Connect to an instance first', 'error'); return; }
  $('#quickopen').hidden = false;
  $('#qo-input').value = '';
  showQo(JSON.parse(localStorage.getItem(recentKey()) || '[]').map((r) => ({ ...r, label: 'recently opened' })), 'No recent records. Type to search.');
  $('#qo-input').focus();
}
function closeQuickOpen() { $('#quickopen').hidden = true; editor?.focus(); }
function showQo(items, empty) {
  qoItems = items; qoSel = 0;
  $('#qo-list').replaceChildren(...(items.length ? items.map((it, i) =>
    el('li', { class: i === 0 ? 'sel' : '', onmousedown: (e) => { e.preventDefault(); pickQo(i); } },
      langIcon(langOf(it.table, it.field || cfgOf(it.table)?.fields[0])), el('span', {}, it.name), el('span', { class: 'desc' }, it.field && cfgOf(it.table)?.fields.length > 1 ? `${it.label} · ${it.field}` : it.label)))
    : [el('li', { class: 'msg' }, empty)]));
}
function pickQo(i) {
  const it = qoItems[i];
  if (!it) return;
  closeQuickOpen();
  openRecord(it.table, it.sys_id, it.field || cfgOf(it.table).fields[0], it.name);
}
const qoSearch = debounce(async (term) => {
  const seq = ++qoSeq;
  if (term.length < 2) return;
  showQo([], 'Searching…');
  try {
    const rows = await sn.find(term);
    if (seq === qoSeq) showQo(rows, 'No records found');
  } catch (err) { if (seq === qoSeq) showQo([], err.message); }
}, 250);

// ---------- welcome ----------
function renderWelcome() {
  $('#welcome-connect').replaceChildren(state.conn ? `Connected to ${new URL(state.conn.instance).host} as ${state.conn.user}.` :
    el('button', { class: 'empty-cta', onclick: () => ensureView('connections') }, 'Connect to an instance'));
}

// ---------- commands & keyboard ----------
const commands = {
  save: () => saveTab(),
  quickopen: openQuickOpen,
  close: () => state.active && closeTab(state.active),
  output: () => showPanel($('#panel').hidden),
  run: () => (state.active?.kind === 'rest' ? commands.sendRequest() : runBackground()),
  search: () => ensureView('search'),
  explorer: () => ensureView('explorer'),
  bg: openBackgroundScript,
};
const keymap = {
  s: 'save', p: 'quickopen', w: 'close', j: 'output', enter: 'run', 'shift+f': 'search', 'shift+e': 'explorer', 'shift+b': 'bg',
  n: 'newRecord', 'shift+a': 'api', 'shift+g': 'changes', 'shift+h': 'history', 'shift+y': 'logs', 'shift+m': 'health',
};
window.addEventListener('keydown', (e) => {
  if (!e.metaKey && !e.ctrlKey) {
    if (e.key === 'Escape' && !$('#quickopen').hidden) closeQuickOpen();
    return;
  }
  const id = keymap[(e.shiftKey ? 'shift+' : '') + e.key.toLowerCase()];
  if (id && commands[id]) { e.preventDefault(); e.stopPropagation(); commands[id](); }
}, true);
sn.onMenu((id) => commands[id]?.());
window.addEventListener('beforeunload', (e) => { if (state.tabs.some(isDirty)) e.returnValue = false; });

// ---------- wiring ----------
function wire() {
  document.querySelectorAll('#nav button[data-view]').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $('#act-bg').addEventListener('click', openBackgroundScript);
  $('#sb-conn').addEventListener('click', () => ensureView('connections'));
  $('#btn-new-profile').addEventListener('click', () => openProfileForm());
  $('#btn-cancel-profile').addEventListener('click', () => { $('#profile-form').hidden = true; });
  $('#profile-form').addEventListener('submit', submitProfile);
  $('#btn-quickopen').addEventListener('click', openQuickOpen);
  $('#cmdbar').addEventListener('click', openQuickOpen);
  $('#btn-refresh').addEventListener('click', () => {
    if (isScoped()) { loadExplorer(true); return; }
    for (const [table, n] of Object.entries(state.tree)) { n.loaded = false; if (n.open) loadTable(table); }
    renderTree();
  });
  $('#btn-collapse').addEventListener('click', () => {
    Object.values(state.tree).forEach((n) => (n.open = false)); state.openRecords.clear();
    state.catClosed = new Set(state.categories.map((c) => c.id).concat('other')); localStorage.setItem('catClosed', JSON.stringify([...state.catClosed]));
    renderTree();
  });
  $('#tree-filter').addEventListener('input', debounce((e) => { state.filter = e.target.value.trim(); renderTree(); }, 120));
  $('#search-form').addEventListener('submit', runSearch);
  $('#btn-clear-output').addEventListener('click', () => $('#output').replaceChildren());
  $('#btn-close-panel').addEventListener('click', () => showPanel(false));
  $('#qo-input').addEventListener('input', (e) => qoSearch(e.target.value.trim()));
  $('#qo-input').addEventListener('keydown', (e) => {
    const lis = $('#qo-list').children;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!qoItems.length) return;
      lis[qoSel]?.classList.remove('sel');
      qoSel = (qoSel + (e.key === 'ArrowDown' ? 1 : -1) + qoItems.length) % qoItems.length;
      lis[qoSel].classList.add('sel'); lis[qoSel].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') { e.preventDefault(); pickQo(qoSel); }
  });
  $('#quickopen').addEventListener('mousedown', (e) => { if (e.target.id === 'quickopen') closeQuickOpen(); });

  // Sidebar resize
  const sash = $('#sash');
  sash.addEventListener('mousedown', (e) => {
    e.preventDefault(); sash.classList.add('dragging');
    const startX = e.clientX, startW = $('#sidebar').offsetWidth;
    const move = (ev) => { $('#sidebar').style.width = `${Math.max(180, startW + ev.clientX - startX)}px`; };
    const up = () => { sash.classList.remove('dragging'); localStorage.setItem('sidebarWidth', $('#sidebar').style.width); removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  });
  const w = localStorage.getItem('sidebarWidth');
  if (w) $('#sidebar').style.width = w;
}

async function init() {
  wire();
  try {
    state.tables = await sn.tables();
    state.categories = await sn.fileTypes();
    state.fileTypes = state.categories.flatMap((c) => c.types.map((t) => ({ display: 'name', ...t, category: c.id })));
    renderSearchTables(); renderTree(); renderWelcome();
    await loadMonaco();
    await refreshProfiles();
    const last = state.profiles.find((p) => p.id === localStorage.getItem('lastProfile'));
    runHooks('init');
    if (last) await connect(last);
    else if (!state.profiles.length) ensureView('connections');
  } catch (err) {
    reportError('Startup failed', err);
  }
}
// Start once every script has loaded, so their hooks are registered before connecting.
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
