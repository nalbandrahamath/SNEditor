/* global sn, state, editor, el, icon, $, debounce, cfgOf, commands, keymap, hooks, setStatus, reportError, ensureView, openRecord,
   activate, renderTabs, renderActions, renderTree, loadTable, loadExplorer, tableBadge, typeOf, typeLabel, singular, isScoped,
   formOf, isDirty, saveTab, reloadTab, closeTab, updateScopeStatus, openFile, langIcon */
'use strict';
// Studio: application picker, Create Application File, and record forms (fields above the script, or a whole form).

// ---------------------------------------------------------------- forms
// Field order per file type, like the Studio forms. Anything else is under "More fields".
const LAYOUT = {
  sys_script_include: ['name', 'api_name', 'client_callable', 'active', 'access', 'description'],
  sys_script: ['name', 'collection', 'active', 'advanced', 'when', 'order', 'action_insert', 'action_update', 'action_delete', 'action_query', 'filter_condition', 'condition', 'description'],
  sys_script_client: ['name', 'table', 'ui_type', 'type', 'field_name', 'active', 'global', 'isolate_script', 'description'],
  sys_ui_action: ['name', 'table', 'action_name', 'order', 'active', 'client', 'form_button', 'form_link', 'list_button', 'onclick', 'condition', 'hint', 'comments'],
  sys_ui_policy: ['short_description', 'table', 'active', 'on_load', 'reverse_if_false', 'run_scripts', 'order', 'global', 'conditions'],
  sys_ui_script: ['name', 'active', 'global', 'ui_type', 'description'],
  sys_script_fix: ['name', 'active', 'record_for_rollback', 'before', 'description'],
  sysauto_script: ['name', 'active', 'run_type', 'run_dayofweek', 'run_dayofmonth', 'run_time', 'conditional', 'condition'],
  sys_ws_operation: ['name', 'web_service_definition', 'http_method', 'relative_path', 'active', 'requires_authentication', 'short_description'],
  sys_ws_definition: ['name', 'service_id', 'base_uri', 'namespace', 'active', 'short_description'],
  sys_script_email: ['name', 'new_lines_to_html'],
  sys_ui_page: ['name', 'category', 'description', 'direct'],
  sys_ui_macro: ['name', 'active', 'category', 'description'],
  sp_widget: ['name', 'id', 'description', 'public', 'roles', 'has_preview'],
  sp_page: ['id', 'title', 'short_description', 'public', 'roles'],
  sys_db_object: ['label', 'name', 'super_class', 'is_extendable', 'create_access_controls', 'user_role', 'number_ref', 'access'],
  sys_properties: ['name', 'description', 'type', 'value', 'choices', 'is_private', 'read_roles', 'write_roles'],
  sys_user_role: ['name', 'description', 'elevated_privilege', 'assignable_by', 'requires_subscription'],
  sys_security_acl: ['type', 'operation', 'name', 'active', 'admin_overrides', 'advanced', 'description', 'condition'],
  sys_app_application: ['title', 'order', 'roles', 'active', 'hint', 'category', 'description'],
  sys_app_module: ['title', 'application', 'order', 'link_type', 'name', 'filter', 'view_name', 'roles', 'active', 'hint'],
  sysevent_register: ['event_name', 'table', 'fired_by', 'queue', 'description'],
  sysevent_script_action: ['name', 'event_name', 'order', 'active', 'condition_script', 'description'],
  sysevent_email_action: ['name', 'collection', 'active', 'event_name', 'action_insert', 'action_update', 'condition', 'subject'],
  sys_atf_test: ['name', 'active', 'description'],
};
// Field types edited in the code editor, and their language.
const SCRIPT_TYPES = {
  script: 'javascript', script_plain: 'javascript', script_server: 'javascript', script_client: 'javascript', email_script: 'javascript',
  html_script: 'xml', xml: 'xml', html_template: 'html', html: 'html', translated_html: 'html', css: 'scss', json: 'json',
};
const READ_ONLY_TYPES = new Set(['reference', 'glide_list', 'document_id', 'sys_class_name', 'GUID', 'domain_id', 'domain_path', 'user_roles', 'field_name', 'variables']);
const HIDDEN_TYPES = new Set(['password', 'password2', 'user_image', 'image', 'video', 'collection', 'journal_input', 'journal_list', 'composite_name', 'documentation_field']);
const LONG_TYPES = new Set(['conditions', 'condition_string', 'journal', 'string_full_utf8', 'multi_two_lines', 'html_text']);
const SYSTEM_FIELDS = ['sys_scope', 'sys_package', 'sys_updated_on', 'sys_updated_by', 'sys_created_on', 'sys_created_by'];

const formLoads = {};
async function ensureForm(tab) {
  const key = `${tab.table}:${tab.sysId}`;
  if (state.forms[key]) return state.forms[key];
  formLoads[key] ||= Promise.all([sn.studio.schema(tab.table), sn.studio.record(tab.table, tab.sysId)]).finally(() => delete formLoads[key]);
  const [schema, record] = await formLoads[key];
  return (state.forms[key] ||= { schema, record, changes: {}, displays: {} });
}
function formFields(form, table) {
  const defs = form.schema.fields;
  const present = (n) => defs[n] && n in form.record && !HIDDEN_TYPES.has(defs[n].type);
  const isScript = (n) => !!SCRIPT_TYPES[defs[n].type];
  const all = Object.keys(defs).filter((n) => present(n) && !n.startsWith('sys_'));
  const byLabel = (a, b) => defs[a].label.localeCompare(defs[b].label);
  const layout = (LAYOUT[table] || []).filter(present);
  const scripts = all.filter(isScript).sort((a, b) => (cfgOf(table)?.fields.indexOf(a) ?? 0) - (cfgOf(table)?.fields.indexOf(b) ?? 0) || byLabel(a, b));
  let main = layout.filter((n) => !isScript(n));
  let more = all.filter((n) => !isScript(n) && !layout.includes(n)).sort(byLabel);
  if (!main.length) { // unknown type: names and mandatory fields first
    const first = (n) => (/^(name|label|title|short_description|number|id)$/.test(n) ? 0 : defs[n].mandatory ? 1 : n === 'active' ? 2 : 3);
    more.sort((a, b) => first(a) - first(b) || byLabel(a, b));
    main = more.slice(0, 12); more = more.slice(12);
  }
  return { main, more, scripts };
}
function setField(form, name, value, display) {
  const orig = form.record[name]?.value ?? '';
  if (value === orig) { delete form.changes[name]; delete form.displays[name]; } else { form.changes[name] = value; if (display != null) form.displays[name] = display; }
  renderTabs();
  return name in form.changes;
}
function fieldWidget(form, def, { onChange } = {}) {
  const name = def.name;
  const rec = form.record[name] || { value: '', display: '' };
  const cur = name in form.changes ? form.changes[name] : rec.value;
  const ro = def.readOnly || READ_ONLY_TYPES.has(def.type) || !!SCRIPT_TYPES[def.type];
  const wide = LONG_TYPES.has(def.type) || (def.type === 'string' && def.maxLength > 255) || ['description', 'comments'].includes(name);
  const wrap = el('label', { class: 'sf' + (wide ? ' wide' : '') + (name in form.changes ? ' changed' : '') + (def.type === 'boolean' ? ' bool' : ''), title: `${def.label} (${name} · ${def.type})` });
  const changed = (v, display) => { wrap.classList.toggle('changed', setField(form, name, v, display)); onChange?.(); };
  const label = el('span', { class: 'sf-label' }, def.mandatory ? el('span', { class: 'req', title: 'Mandatory' }, '*') : null, def.label);
  let input;
  if (def.type === 'boolean') {
    input = el('input', { type: 'checkbox', checked: cur === 'true' || cur === true, disabled: ro, onchange: (e) => changed(e.target.checked ? 'true' : 'false') });
    wrap.append(input, label);
    return wrap;
  }
  if (ro && def.type === 'reference' && rec.value) {
    const target = def.reference && typeOf(def.reference) ? def.reference : null;
    input = el('div', { class: 'sf-ref' }, el('input', { value: rec.display || rec.value, readOnly: true, title: rec.value }),
      target ? el('button', { type: 'button', class: 'icon-only soft', title: `Open this ${singular(typeLabel(target)).toLowerCase()}`, onclick: (e) => { e.preventDefault(); openFile(target, rec.value, rec.display); } }, icon('go-to-file')) : null);
  } else if (def.choices?.length && !ro) {
    const opts = def.choices.map((c) => el('option', { value: c.value }, c.label));
    if (!def.choices.some((c) => c.value === cur)) opts.unshift(el('option', { value: cur }, cur || '-- None --'));
    else if (!def.mandatory) opts.unshift(el('option', { value: '' }, '-- None --'));
    input = el('select', { onchange: (e) => changed(e.target.value, e.target.selectedOptions[0]?.textContent) }, opts);
    input.value = cur;
  } else if (wide) {
    input = el('textarea', { rows: LONG_TYPES.has(def.type) ? 2 : 3, readOnly: ro, spellcheck: false, class: LONG_TYPES.has(def.type) ? 'mono' : '' }, cur);
    input.addEventListener('input', debounce(() => changed(input.value), 150));
  } else {
    const num = ['integer', 'decimal', 'float', 'longint', 'order_index', 'numeric'].includes(def.type);
    input = el('input', { type: num ? 'number' : 'text', value: ro ? rec.display || rec.value : cur, readOnly: ro, spellcheck: false, maxLength: def.maxLength > 0 ? def.maxLength : null });
    input.addEventListener('input', debounce(() => changed(input.value), 150));
  }
  wrap.append(label, input);
  return wrap;
}
const scriptPreview = (text) => String(text || '').split('\n').map((l) => l.trim()).find((l) => l && !/^\/\/\s*$/.test(l)) || '(empty)';

// The fields strip above the code editor.
function stripOpen() { return localStorage.getItem('formStrip') !== '0'; }
async function renderStrip(tab) {
  const box = $('#record-form');
  if (!tab || tab.kind !== 'record') { box.hidden = true; return; }
  box.hidden = false;
  const head = (summary) => el('div', { class: 'rf-head', onclick: () => { localStorage.setItem('formStrip', stripOpen() ? '0' : '1'); renderStrip(state.active); } },
    el('span', { class: 'twistie' + (stripOpen() ? ' open' : '') }, icon('chevron-right')),
    el('span', { class: 'rf-title' }, `${singular(typeLabel(tab.table))} fields`),
    summary, el('span', { class: 'spacer' }),
    el('button', { class: 'icon-only soft', title: 'Open the whole form', onclick: (e) => { e.stopPropagation(); openForm(tab.table, tab.sysId, tab.name); } }, icon('symbol-field')));
  let form = formOf(tab);
  if (!form) {
    box.replaceChildren(head(el('span', { class: 'muted small' }, 'Loading…')));
    try { form = await ensureForm(tab); } catch (err) { box.replaceChildren(head(el('span', { class: 'error small' }, err.message))); return; }
    if (state.active !== tab) return;
  }
  const { main, more } = formFields(form, tab.table);
  const defs = form.schema.fields;
  const chips = main.filter((n) => defs[n].type === 'boolean' || defs[n].choices?.length || n === 'collection' || n === 'table').slice(0, 5).map((n) => {
    const v = n in form.changes ? form.changes[n] : form.record[n]?.value;
    const d = defs[n].type === 'boolean' ? (v === 'true' ? defs[n].label : null) : form.displays[n] || form.record[n]?.display || v;
    return d ? el('span', { class: 'rf-chip' + (n in form.changes ? ' changed' : '') }, d) : null;
  });
  if (!stripOpen()) { box.replaceChildren(head(el('span', { class: 'rf-chips' }, chips))); return; }
  const rerenderChips = () => { const c = box.querySelector('.rf-chips'); if (c) renderStrip(tab); };
  box.replaceChildren(head(el('span', { class: 'rf-chips' }, chips)),
    el('div', { class: 'rf-body scroll' },
      el('div', { class: 'sform' }, main.map((n) => fieldWidget(form, defs[n], { onChange: debounce(rerenderChips, 600) }))),
      more.length ? el('details', { class: 'rf-more' }, el('summary', {}, `More fields (${more.length})`), el('div', { class: 'sform' }, more.map((n) => fieldWidget(form, defs[n])))) : null));
}

// A whole record as a tab (types without scripts, or "Open the whole form").
function openForm(table, sysId, name) {
  if (!state.conn) return;
  const id = `form:${table}:${sysId}`;
  let tab = state.tabs.find((t) => t.id === id);
  if (!tab) {
    tab = { id, kind: 'form', page: 'form-page', icon: 'symbol-field', table, sysId, name: name || sysId };
    tab.actions = () => [
      el('button', { class: 'icon-btn', title: 'Reload from instance', onclick: () => reloadTab(tab) }, icon('refresh')),
      el('button', { class: 'icon-btn', title: 'Open record in browser', onclick: () => sn.openInBrowser(tab.table, tab.sysId) }, icon('link-external')),
      el('button', { title: 'Save to instance (⌘S)', onclick: () => saveTab(tab) }, icon('cloud-upload'), 'Save'),
    ];
    state.tabs.push(tab);
  }
  activate(tab);
}
async function renderFormPage(tab) {
  const page = $('#form-page');
  page.replaceChildren(el('div', { class: 'fp-loading muted' }, icon('loading', 'codicon-modifier-spin'), ' Loading form…'));
  let form;
  try { form = await ensureForm(tab); } catch (err) { if (state.active === tab) page.replaceChildren(el('p', { class: 'error' }, err.message)); return; }
  if (state.active !== tab) return;
  const defs = form.schema.fields;
  const display = typeOf(tab.table)?.display || 'name';
  const nameNow = form.record[display]?.value || form.record.name?.value;
  if (nameNow && nameNow !== tab.name) { tab.name = nameNow; renderTabs(); }
  const { main, more, scripts } = formFields(form, tab.table);
  const sys = SYSTEM_FIELDS.filter((n) => form.record[n]);
  page.replaceChildren(el('div', { class: 'fp' },
    el('div', { class: 'fp-head' }, tableBadge(tab.table),
      el('div', { class: 'fp-titles' }, el('div', { class: 'fp-type' }, singular(form.schema.label || typeLabel(tab.table))), el('h2', {}, tab.name)),
      el('span', { class: 'spacer' }),
      el('span', { class: 'muted small' }, form.record.sys_scope?.display ? `${form.record.sys_scope.display} · ` : '', `Updated ${form.record.sys_updated_on?.display || ''}`)),
    el('section', { class: 'fp-sec' }, el('div', { class: 'sform' }, main.map((n) => fieldWidget(form, defs[n])))),
    scripts.length ? el('section', { class: 'fp-sec' }, el('h3', {}, 'Scripts'),
      el('div', { class: 'fp-scripts' }, scripts.map((n) => el('button', { class: 'fp-script', title: `Open ${defs[n].label} in the editor`,
        onclick: () => openRecord(tab.table, tab.sysId, n, tab.name, { fields: scripts, lang: SCRIPT_TYPES[defs[n].type] }) },
      langIcon(SCRIPT_TYPES[defs[n].type]), el('span', { class: 'fp-script-label' }, defs[n].label),
      el('code', {}, scriptPreview(form.record[n]?.value)), icon('go-to-file'))))) : null,
    more.length ? el('details', { class: 'fp-sec fp-more' }, el('summary', {}, `More fields (${more.length})`), el('div', { class: 'sform' }, more.map((n) => fieldWidget(form, defs[n])))) : null,
    el('section', { class: 'fp-sec fp-sys' }, el('h3', {}, 'System'),
      el('dl', {}, sys.map((n) => [el('dt', {}, defs[n]?.label || n), el('dd', {}, form.record[n].display || form.record[n].value || '—')])),
      el('p', { class: 'muted small' }, 'Reference fields are read-only here. Change them in the browser (', el('a', { href: '#', onclick: (e) => { e.preventDefault(); sn.openInBrowser(tab.table, tab.sysId); } }, 'open record'), ').'))));
}

hooks.activate.push((tab) => {
  renderStrip(tab);
  if (tab.kind === 'form') renderFormPage(tab);
});
hooks.reload.push((tab) => { if (state.active === tab) { renderStrip(tab); if (tab.kind === 'form') renderFormPage(tab); } });
hooks.close.push((tab) => {
  if (!tab.table) return;
  if (!state.tabs.some((t) => t.table === tab.table && t.sysId === tab.sysId)) delete state.forms[`${tab.table}:${tab.sysId}`];
  if (!state.active || state.active.kind !== 'record') $('#record-form').hidden = true;
});
hooks.save.push((tab, r, values) => {
  if (state.active?.table === tab.table && state.active?.sysId === tab.sysId) { renderStrip(state.active); if (state.active.kind === 'form') renderFormPage(state.active); }
  const display = typeOf(tab.table)?.display || 'name';
  if (values && display in values) {
    for (const t of state.tabs) if (t.table === tab.table && t.sysId === tab.sysId) t.name = values[display];
    renderTabs();
    if (state.tree[tab.table]?.loaded) loadTable(tab.table);
  }
});
hooks.disconnect.push(() => { $('#record-form').hidden = true; });

// ---------------------------------------------------------------- application picker
const appOf = (id) => state.conn?.scopes.find((s) => s.sys_id === id);
const appName = () => (state.scope === '' ? 'All applications' : appOf(state.scope)?.name || 'Global');
const isCustomApp = (a) => a.sys_class_name === 'sys_app';
const snake = (s) => String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
let companyCode = '';

const appModal = el('div', { id: 'app-modal', class: 'modal', hidden: true, onmousedown: (e) => { if (e.target.id === 'app-modal' && !state.needsAppPick) closeAppPicker(); } });
document.body.append(appModal);
function closeAppPicker() { appModal.hidden = true; state.needsAppPick = false; editor?.focus(); }

async function openAppPicker() {
  if (!state.conn) { setStatus('Connect to an instance first', 'error'); return; }
  appModal.hidden = false;
  renderAppList('');
  try { // refresh: the list, the current application and the company code
    const r = await sn.studio.apps();
    state.conn.scopes = r.apps;
    companyCode = r.companyCode || '';
    if (!appModal.hidden && !appModal.querySelector('form.app-create')) renderAppList(appModal.querySelector('input')?.value || '');
  } catch { /* the list from connecting is good enough */ }
}
function renderAppList(term) {
  const t = term.trim().toLowerCase();
  const match = (a) => !t || a.name?.toLowerCase().includes(t) || a.scope?.toLowerCase().includes(t);
  const apps = state.conn.scopes.filter((a) => a.sys_id !== 'global' && match(a));
  const custom = apps.filter(isCustomApp);
  const others = apps.filter((a) => !isCustomApp(a));
  const row = (a, extra) => el('button', { class: 'app-row' + (state.scope === a.sys_id ? ' current' : ''), onclick: () => chooseApp(a.sys_id) },
    el('span', { class: 'app-ico' }, icon(a.sys_id === '' ? 'layers' : a.sys_id === 'global' ? 'globe' : isCustomApp(a) ? 'package' : 'extensions')),
    el('span', { class: 'app-text' }, el('b', {}, a.name), el('span', { class: 'muted small' }, extra || [a.scope, a.version && `v${a.version}`, a.vendor].filter(Boolean).join(' · '))),
    state.scope === a.sys_id ? el('span', { class: 'app-cur' }, icon('check'), 'Current') : null);
  const search = el('input', { type: 'search', placeholder: 'Filter applications', spellcheck: false, value: term,
    oninput: debounce((e) => { renderAppList(e.target.value); appModal.querySelector('input')?.focus(); }, 120) });
  const list = [];
  if (!t || 'global'.includes(t)) list.push(row({ sys_id: 'global', name: 'Global', scope: 'global' }, 'global · the platform scope'));
  if (custom.length) list.push(el('div', { class: 'app-group' }, 'Your applications'), ...custom.map((a) => row(a)));
  if (others.length) list.push(el('div', { class: 'app-group' }, 'Store and platform applications'), ...others.slice(0, t ? 200 : 60).map((a) => row(a)),
    others.length > (t ? 200 : 60) ? el('div', { class: 'tree-msg' }, `${others.length - (t ? 200 : 60)} more. Type to filter.`) : null);
  if (!t) list.push(el('div', { class: 'app-group' }, 'Browse'), row({ sys_id: '', name: 'All applications' }, 'Files from every scope. New files go to Global.'));
  if (!list.length) list.push(el('div', { class: 'tree-msg' }, 'No applications match.'));
  appModal.replaceChildren(el('div', { class: 'modal-box app-box' },
    el('div', { class: 'modal-head' }, el('span', {}, 'Select application'),
      state.needsAppPick ? null : el('button', { type: 'button', class: 'icon-only soft', title: 'Close', onclick: closeAppPicker }, icon('close'))),
    el('div', { class: 'app-search' }, search),
    el('div', { class: 'app-list scroll' }, list),
    el('div', { class: 'modal-foot' },
      el('button', { type: 'button', class: 'soft', onclick: renderCreateApp }, icon('add'), ' Create application'),
      el('span', { class: 'spacer' }),
      state.needsAppPick ? el('button', { type: 'button', class: 'soft', onclick: () => chooseApp('global') }, 'Use Global') : el('button', { type: 'button', class: 'soft', onclick: closeAppPicker }, 'Cancel'))));
  setTimeout(() => search.focus(), 0);
}
function renderCreateApp() {
  const prefix = `x_${companyCode || 'acme'}_`;
  const err = el('p', { class: 'error small' });
  const f = el('form', { class: 'modal-box app-box app-create' },
    el('div', { class: 'modal-head' }, el('span', {}, 'Create application'), el('button', { type: 'button', class: 'icon-only soft', title: 'Back', onclick: () => renderAppList('') }, icon('arrow-left'))),
    el('div', { class: 'new-fields' },
      el('label', {}, 'Name', el('input', { name: 'name', required: true, spellcheck: false, autocomplete: 'off', placeholder: 'HR Onboarding' })),
      el('label', {}, 'Scope', el('input', { name: 'scope', required: true, spellcheck: false, autocomplete: 'off', value: prefix, maxLength: 18 })),
      el('label', {}, 'Version', el('input', { name: 'version', value: '1.0.0', spellcheck: false })),
      el('label', {}, 'Description', el('input', { name: 'description', spellcheck: false })),
      el('p', { class: 'muted small' }, companyCode ? `Scopes on this instance start with ${prefix} (company code “${companyCode}”).` : 'Scopes look like x_<company code>_<name>. Your company code is in the glide.appcreator.company.code property.'),
      err),
    el('div', { class: 'modal-foot' }, el('button', { type: 'button', class: 'soft', onclick: () => renderAppList('') }, 'Cancel'), el('button', { type: 'submit', class: 'primary' }, 'Create')));
  let scopeEdited = false;
  f.elements.scope.addEventListener('input', () => { scopeEdited = true; });
  f.elements.name.addEventListener('input', () => { if (!scopeEdited) f.elements.scope.value = (prefix + snake(f.elements.name.value)).slice(0, 18).replace(/_+$/, ''); });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = f.querySelector('button[type=submit]');
    btn.disabled = true; err.textContent = '';
    try {
      const a = await sn.studio.createApp(Object.fromEntries(new FormData(f)));
      state.conn.scopes = [...state.conn.scopes.filter((x) => x.sys_id !== a.sys_id), a].sort((x, y) => String(x.name).localeCompare(y.name));
      await chooseApp(a.sys_id, true);
      setStatus(`Created application ${a.name} (${a.scope})`, 'ok');
    } catch (ex) { err.textContent = ex.message; } finally { btn.disabled = false; }
  });
  appModal.replaceChildren(f);
  setTimeout(() => f.elements.name.focus(), 0);
}
async function chooseApp(id, alreadyCurrent = false) {
  closeAppPicker();
  state.scope = id;
  localStorage.setItem(`scope:${state.conn.profile.id}`, id);
  updateScopeStatus();
  loadExplorer();
  ensureView('explorer');
  if (!alreadyCurrent) {
    try { await sn.studio.setApp(id || 'global'); } catch (err) { setStatus(`Couldn't make ${appName()} your current application on the instance: ${err.message}`, 'error'); return; }
  }
  checkUpdateSetApp();
}
// Saves go to the current update set; warn when it belongs to another application.
async function checkUpdateSetApp() {
  if (typeof refreshChanges === 'function') refreshChanges(); // eslint-disable-line no-undef
  try {
    const cur = await sn.updateSets.current();
    const want = state.scope === '' ? 'global' : appOf(state.scope)?.scope || 'global';
    const has = cur['application.scope'] || 'global';
    if (cur.sys_id && has !== want) setStatus(`Your update set “${cur.name}” belongs to ${has}. Pick one for ${appName()} in Changes (⇧⌘G).`, 'error', true);
  } catch { /* no access to update sets */ }
}
function renderAppChrome() {
  const a = appOf(state.scope);
  const sub = state.scope === '' ? 'every scope' : a?.scope || 'global';
  const label = [icon(state.scope === '' ? 'layers' : isScoped() ? 'package' : 'globe'), el('span', { class: 'app-name' }, appName()), el('span', { class: 'app-scope' }, sub), icon('chevron-down', 'app-caret')];
  $('#app-chip').replaceChildren(...label.map((n) => n.cloneNode(true)));
  $('#app-chip').hidden = !state.conn;
  $('#app-btn').replaceChildren(...label);
  $('#app-btn').hidden = !state.conn;
  renderWelcomeApp();
}
function renderWelcomeApp() {
  const box = $('#welcome-app');
  if (!state.conn) { box.replaceChildren(); return; }
  const a = appOf(state.scope);
  box.replaceChildren(el('div', { class: 'wa-card' },
    el('div', { class: 'wa-top' }, el('span', { class: 'app-ico' }, icon(isScoped() ? 'package' : 'globe')),
      el('div', {}, el('div', { class: 'wa-name' }, appName()), el('div', { class: 'muted small' }, [a?.scope || (state.scope === '' ? 'every scope' : 'global'), a?.version && `v${a.version}`, a?.vendor].filter(Boolean).join(' · ')))),
    el('div', { class: 'wa-actions' },
      el('button', { class: 'primary', onclick: () => commands.newRecord() }, icon('new-file'), ' Create application file'),
      el('button', { class: 'soft', onclick: openAppPicker }, icon('arrow-swap'), ' Switch application'),
      el('button', { class: 'soft', onclick: () => commands.search() }, icon('search'), ' Code search'))));
}
hooks.app.push(renderAppChrome);
hooks.connect.push(() => { renderAppChrome(); if (state.needsAppPick) openAppPicker(); else sn.studio.setApp(state.scope || 'global').catch(() => {}); });
hooks.disconnect.push(() => { renderAppChrome(); appModal.hidden = true; });
$('#app-chip').addEventListener('click', openAppPicker);
$('#app-btn').addEventListener('click', openAppPicker);
commands.switchApp = openAppPicker;
keymap['shift+o'] = 'switchApp';

// ---------------------------------------------------------------- Create Application File
let cfTmpl = null;
let cfSel = localStorage.getItem('cfType') || 'sys_script_include';
const cfModal = el('div', { id: 'cf-modal', class: 'modal', hidden: true, onmousedown: (e) => { if (e.target.id === 'cf-modal') closeCreateFile(); } });
document.body.append(cfModal);
function closeCreateFile() { cfModal.hidden = true; editor?.focus(); }

async function openCreateFile(table) {
  if (!state.conn) { setStatus('Connect to an instance first', 'error'); return; }
  try { cfTmpl ||= await sn.templates(); } catch (err) { reportError('Could not load templates', err); return; }
  if (table) cfSel = table;
  if (!creatable().some((t) => t.table === cfSel)) cfSel = creatable()[0].table;
  cfModal.hidden = false;
  renderCreateFile('');
}
const creatable = () => state.fileTypes.filter((t) => t.create && cfTmpl.form[t.table]);
function renderCreateFile(term) {
  const t = term.trim().toLowerCase();
  const search = el('input', { type: 'search', placeholder: 'Filter file types', spellcheck: false, value: term,
    oninput: debounce((e) => { renderCreateFile(e.target.value); cfModal.querySelector('.cf-left input')?.focus(); }, 100),
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); cfModal.querySelector('input[name=name]')?.focus(); } } });
  const groups = state.categories.map((c) => ({ c, types: creatable().filter((x) => x.category === c.id && (!t || x.label.toLowerCase().includes(t) || c.label.toLowerCase().includes(t))) })).filter((g) => g.types.length);
  if (t && groups.length && !groups.some((g) => g.types.some((x) => x.table === cfSel))) cfSel = groups[0].types[0].table;
  const left = el('div', { class: 'cf-left' }, el('div', { class: 'app-search' }, search), el('div', { class: 'cf-types scroll' },
    groups.length ? groups.map((g) => [el('div', { class: 'app-group' }, icon(g.c.icon), ' ', g.c.label),
      ...g.types.map((x) => el('button', { type: 'button', class: 'cf-type' + (x.table === cfSel ? ' sel' : ''), onclick: () => { cfSel = x.table; renderCreateFile(search.value); } },
        tableBadge(x.table), el('span', {}, singular(x.label))))]) : el('div', { class: 'tree-msg' }, 'No file types match.')));
  const type = typeOf(cfSel);
  const need = cfTmpl.form[cfSel] || {};
  const err = el('p', { class: 'error small' });
  const opt = (v, l = v) => el('option', { value: v }, l);
  const fieldRow = (key, node) => el('label', { 'data-need': key }, node);
  const f = el('form', { class: 'cf-right' },
    el('div', { class: 'cf-title' }, tableBadge(cfSel), el('div', {}, el('h2', {}, singular(type.label)), el('p', { class: 'muted' }, type.description))),
    el('div', { class: 'new-fields' },
      el('label', {}, need.nameLabel || 'Name', el('input', { name: 'name', required: true, spellcheck: false, autocomplete: 'off' })),
      need.targetTable || need.targetTableOptional ? fieldRow('targetTable', ['Table', el('input', { name: 'targetTable', placeholder: cfSel === 'sys_security_acl' ? 'incident, or incident.priority' : need.targetTableOptional ? 'Optional, e.g. incident' : 'incident', spellcheck: false, autocomplete: 'off', required: !!need.targetTable })]) : null,
      need.when ? fieldRow('when', ['When', el('select', { name: 'when' }, cfTmpl.when.map((w) => opt(w)))]) : null,
      need.clientType ? fieldRow('clientType', ['Type', el('select', { name: 'clientType', onchange: () => { f.querySelector('[data-need=fieldName]').hidden = f.elements.clientType.value !== 'onChange'; } }, cfTmpl.clientTypes.map((w) => opt(w)))]) : null,
      need.clientType ? Object.assign(fieldRow('fieldName', ['Field', el('input', { name: 'fieldName', placeholder: 'Field to watch, e.g. caller_id', spellcheck: false, autocomplete: 'off' })]), { hidden: true }) : null,
      need.operation ? fieldRow('operation', ['Operation', el('select', { name: 'operation' }, cfTmpl.operations.map((w) => opt(w)))]) : null,
      need.propType ? fieldRow('propType', ['Type', el('select', { name: 'propType' }, cfTmpl.propTypes.map((w) => opt(w)))]) : null,
      need.value ? fieldRow('value', ['Value', el('input', { name: 'value', spellcheck: false, autocomplete: 'off' })]) : null,
      need.eventName ? fieldRow('eventName', ['Event name', el('input', { name: 'eventName', placeholder: 'incident.assigned', spellcheck: false, autocomplete: 'off', required: true })]) : null,
      need.clientCallable ? el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'clientCallable' }), 'Callable from the browser (GlideAjax)') : null,
      cfSel === 'sys_security_acl' ? el('p', { class: 'muted small' }, 'Created inactive with answer = false. Add roles or conditions in the form, then activate it.') : null,
      el('p', { class: 'muted small' }, `Created in ${appName() === 'All applications' ? 'Global' : appName()}${typeof us !== 'undefined' && us.current ? `, captured in update set “${us.current.name}”` : ''}.`), // eslint-disable-line no-undef
      err),
    el('div', { class: 'modal-foot' }, el('button', { type: 'button', class: 'soft', onclick: closeCreateFile }, 'Cancel'), el('button', { type: 'submit', class: 'primary' }, 'Create')));
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = f.querySelector('button[type=submit]');
    const opts = Object.fromEntries(new FormData(f));
    opts.clientCallable = !!f.elements.clientCallable?.checked;
    opts.scope = state.scope === '' ? 'global' : appOf(state.scope)?.scope || 'global';
    btn.disabled = true; err.textContent = '';
    try {
      const rec = await sn.create(cfSel, opts);
      localStorage.setItem('cfType', cfSel);
      closeCreateFile();
      const table = cfSel;
      loadTable(table);
      openFile(table, rec.sys_id, rec.name || opts.name);
      setStatus(`Created ${singular(type.label).toLowerCase()} ${rec.name || opts.name}${rec.updateSet?.name ? ` in update set “${rec.updateSet.name}”` : ''}`, 'ok');
      if (typeof loadUpdateSetContents === 'function') loadUpdateSetContents(); // eslint-disable-line no-undef
    } catch (ex) { err.textContent = ex.message; } finally { btn.disabled = false; }
  });
  cfModal.replaceChildren(el('div', { class: 'modal-box cf-box' },
    el('div', { class: 'modal-head' }, el('span', {}, 'Create application file'), el('button', { type: 'button', class: 'icon-only soft', title: 'Close', onclick: closeCreateFile }, icon('close'))),
    el('div', { class: 'cf-body' }, left, f)));
  setTimeout(() => (term ? search : f.elements.name).focus(), 0);
}
commands.newRecord = () => openCreateFile();
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!cfModal.hidden) { e.preventDefault(); closeCreateFile(); } else if (!appModal.hidden && !state.needsAppPick) { e.preventDefault(); closeAppPicker(); }
}, true);
renderAppChrome();
