/* global monaco, sn, state, editor, el, icon, $, debounce, cfgOf, commands, hooks, setStatus, selectPanelTab, appendOutput,
   reportError, ensureView, openRecord, activate, loadTable, tableBadge, renderActions, renderTabs */
'use strict';

// ===================== Developer tools =====================
// Logs (panel tab), update sets + folder sync (Changes view), New record, History & compare, API explorer.

const hostOf = () => (state.conn ? new URL(state.conn.instance).host : '');
// Table API dates are UTC ("2026-12-07 10:00:00"); show them in local time.
const toDate = (v) => new Date(String(v).replace(' ', 'T') + 'Z');
const fmtDateTime = (v) => { const d = toDate(v); return v && !isNaN(d) ? d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : v || ''; };
const fmtTime = (v) => { const d = toDate(v); return v && !isNaN(d) ? d.toLocaleTimeString() : v || ''; };
const scopeLabel = () => state.conn?.scopes.find((s) => s.sys_id === state.scope)?.scope || '';
const isVisible = (sel) => { const n = $(sel); return !!n && !n.hidden && n.offsetParent !== null; };

// ---------------------------------------------------------------- Logs
const LEVELS = { '-1': ['debug', 'Debug'], 0: ['info', 'Info'], 1: ['warn', 'Warn'], 2: ['error', 'Error'] };
const logs = { rows: 0, seen: new Set(), live: true, lastPoll: 0, busy: false, gen: 0 };
const logsShown = () => !$('#panel').hidden && !$('#logs-wrap').hidden;

function logFilter(minutes) {
  const lv = $('#logs-level').value;
  return { minutes, levels: lv ? lv.split(',') : undefined, text: $('#logs-text').value.trim(), source: $('#logs-source').value.trim(), mine: $('#logs-mine').checked };
}
async function pollLogs(reset = false) {
  if (!state.conn) { $('#logs-status').textContent = 'Connect to an instance to see its system log.'; return; }
  if (reset) { logs.gen++; logs.seen.clear(); logs.rows = 0; logs.lastPoll = 0; $('#logs').replaceChildren(); }
  if (logs.busy) return;
  const gen = logs.gen;
  // First load: the last 15 minutes. After that, a short window (duplicates are dropped by sys_id).
  const minutes = logs.lastPoll ? Math.ceil((Date.now() - logs.lastPoll) / 60000) + 1 : 15;
  const started = Date.now();
  logs.busy = true;
  if (!logs.lastPoll) $('#logs-status').textContent = 'Loading…';
  try {
    const rows = await sn.logs(logFilter(minutes));
    if (gen !== logs.gen) return;
    logs.lastPoll = started;
    const fresh = rows.filter((r) => !logs.seen.has(r.sys_id)).reverse(); // oldest first
    fresh.forEach((r) => logs.seen.add(r.sys_id));
    appendLogRows(fresh);
    $('#logs-status').textContent = `${logs.rows} entries · ${logs.live ? 'live' : 'paused'} · ${new Date().toLocaleTimeString()}`;
    if (!logs.rows) $('#logs').replaceChildren(el('div', { class: 'tree-msg' }, 'No log entries in the last 15 minutes match. New entries appear here as they are written (gs.info, gs.warn, gs.error and script errors).'));
  } catch (err) {
    if (gen === logs.gen) $('#logs-status').textContent = err.message;
  } finally { logs.busy = false; }
}

// Script references in messages ("sys_script_include.IncidentUtils", "sys_script.<sys_id>") become links.
function logLinks(msg) {
  const names = state.tables.map((t) => t.table).join('|');
  const re = new RegExp(`\\b(${names})\\.([\\w$]+)(?:[^\\n]*?\\bline (\\d+))?`, 'g');
  const out = []; const seen = new Set(); let m;
  while ((m = re.exec(msg)) && out.length < 3) {
    const key = `${m[1]}.${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [, table, ref, line] = m;
    out.push(el('button', { class: 'log-link', title: `Open ${key}${line ? ` at line ${line}` : ''}`, onclick: (e) => { e.stopPropagation(); openRef(table, ref, line ? Number(line) : 0); } },
      icon('go-to-file'), key + (line ? `:${line}` : '')));
  }
  return out;
}
async function openRef(table, ref, line) {
  const cfg = cfgOf(table);
  if (/^[0-9a-f]{32}$/.test(ref)) return openRecord(table, ref, cfg.fields[0], ref, { line });
  try {
    const rows = await sn.list(table, { filter: ref, limit: 20 });
    const r = rows.find((x) => x.name === ref) || rows[0];
    if (!r) return setStatus(`No ${cfg.label.replace(/s$/, '')} named ${ref}`, 'error');
    openRecord(table, r.sys_id, cfg.fields[0], r.name, { line });
  } catch (err) { reportError(`Could not open ${ref}`, err); }
}

function appendLogRows(rows) {
  if (!rows.length) return;
  const box = $('#logs');
  if (!logs.rows) box.replaceChildren();
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  for (const r of rows) {
    const [cls, label] = LEVELS[r.level] || ['info', r.level || 'Info'];
    const msg = String(r.message || '');
    const multi = msg.includes('\n') || msg.length > 220;
    box.append(el('div', { class: `log-row lv-${cls}${multi ? ' multi' : ''}`, onclick: (e) => multi && e.currentTarget.classList.toggle('open'), title: fmtDateTime(r.sys_created_on) },
      el('span', { class: 't' }, fmtTime(r.sys_created_on)),
      el('span', { class: 'lv' }, label),
      el('span', { class: 'src', title: `Source: ${r.source}\nBy: ${r.sys_created_by}` }, r.source || ''),
      el('span', { class: 'msg' }, el('span', { class: 'txt' }, msg), ...logLinks(msg))));
    logs.rows++;
  }
  while (box.children.length > 1000) { box.firstChild.remove(); }
  if (atBottom || rows.length === logs.rows) box.scrollTop = box.scrollHeight;
}
function setLive(on) {
  logs.live = on;
  $('#logs-toggle').replaceChildren(icon(on ? 'debug-pause' : 'debug-start'), on ? ' Pause' : ' Resume');
  updateLiveDot();
  if (on) pollLogs(false);
}
function updateLiveDot() { $('#logs-live').hidden = !(logs.live && state.conn); }
setInterval(() => { if (logs.live && state.conn && logsShown() && document.visibilityState === 'visible') pollLogs(false); }, 4000);

commands.logs = () => { selectPanelTab('logs'); if (!logs.lastPoll) pollLogs(true); };
document.querySelector('[data-ptab="logs"]').addEventListener('click', () => { if (!logs.lastPoll) pollLogs(true); });
const refilterLogs = debounce(() => pollLogs(true), 400);
['#logs-text', '#logs-source'].forEach((s) => $(s).addEventListener('input', refilterLogs));
['#logs-level', '#logs-mine'].forEach((s) => $(s).addEventListener('change', () => pollLogs(true)));
$('#logs-toggle').addEventListener('click', () => setLive(!logs.live));
$('#logs-clear').addEventListener('click', () => { $('#logs').replaceChildren(); logs.rows = 0; });

// ---------------------------------------------------------------- Update sets
const us = { current: null, sets: [], contents: [] };

async function loadUpdateSets() {
  if (!state.conn) { us.current = null; renderUpdateSets(); return; }
  try {
    const [cur, sets] = await Promise.all([sn.updateSets.current(), sn.updateSets.list()]);
    us.current = cur; us.sets = sets; us.error = null;
  } catch (err) { us.error = err.message; }
  renderUpdateSets();
  if (isVisible('[data-view="changes"].view')) loadUpdateSetContents();
}
function setLabel(s) { return s['application.scope'] && s['application.scope'] !== 'global' ? `${s.name} (${s['application.scope']})` : s.name; }
function renderUpdateSets() {
  const chip = $('#sb-updateset');
  chip.hidden = !state.conn || !us.current;
  if (us.current) chip.replaceChildren(icon('versions'), ` ${us.current.name}`);
  const sel = $('#us-select');
  const opts = [...us.sets];
  if (us.current && !opts.some((s) => s.sys_id === us.current.sys_id)) opts.unshift(us.current);
  sel.replaceChildren(...opts.map((s) => el('option', { value: s.sys_id }, setLabel(s))));
  sel.value = us.current?.sys_id ?? '';
  sel.disabled = !state.conn;
  $('#us-error').textContent = us.error || '';
  $('#us-open').disabled = !us.current?.sys_id;
}
async function loadUpdateSetContents() {
  const box = $('#us-contents');
  if (!us.current?.sys_id) { box.replaceChildren(el('div', { class: 'tree-msg' }, state.conn ? 'Using the Default update set.' : '')); $('#us-count').textContent = ''; return; }
  try {
    us.contents = await sn.updateSets.contents(us.current.sys_id);
    $('#us-count').textContent = us.contents.length ? `(${us.contents.length >= 500 ? '500+' : us.contents.length})` : '';
    box.replaceChildren(...(us.contents.length ? us.contents.map((x) => {
      const m = /^(.+)_([0-9a-f]{32})$/.exec(x.name || '');
      const cfg = m && cfgOf(m[1]);
      return el('div', { class: 'node chg' + (cfg ? '' : ' plain'), title: `${x.type} · ${x.name}\n${x.action} by ${x.sys_updated_by} · ${fmtDateTime(x.sys_updated_on)}`,
        onclick: () => cfg && x.action !== 'DELETE' && openRecord(m[1], m[2], cfg.fields[0], x.target_name) },
      cfg ? tableBadge(m[1]) : el('span', { class: 'badge', style: '--c:#9aa4b2' }, '··'),
      el('span', { class: 'label' }, x.target_name || x.name),
      x.action === 'DELETE' ? el('span', { class: 'tag del' }, 'deleted') : null,
      el('span', { class: 'desc' }, cfg ? '' : x.type));
    }) : [el('div', { class: 'tree-msg' }, 'Nothing captured yet. Save a script to add it here.')]));
  } catch (err) { box.replaceChildren(el('div', { class: 'tree-msg error' }, err.message)); }
}
$('#us-select').addEventListener('change', async (e) => {
  try {
    us.current = await sn.updateSets.set(e.target.value);
    setStatus(`Saves now go to update set “${us.current.name}”`, 'ok');
  } catch (err) { reportError('Could not switch update set', err); }
  renderUpdateSets(); loadUpdateSetContents();
});
$('#us-new').addEventListener('click', () => { $('#us-new-form').hidden = false; $('#us-new-form').elements.name.focus(); });
$('#us-new-cancel').addEventListener('click', () => { $('#us-new-form').hidden = true; });
$('#us-new-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    us.current = await sn.updateSets.create(f.elements.name.value);
    f.reset(); f.hidden = true;
    setStatus(`Created update set “${us.current.name}”; saves now go there`, 'ok');
    await loadUpdateSets();
  } catch (err) { $('#us-error').textContent = err.message; }
});
$('#us-open').addEventListener('click', () => us.current?.sys_id && sn.openInBrowser('sys_update_set', us.current.sys_id));
$('#sb-updateset').addEventListener('click', () => commands.changes());

// ---------------------------------------------------------------- Folder sync
const syncState = { info: null };
async function loadSync() {
  const box = $('#sync-changes');
  if (!state.conn) { syncState.info = null; renderSync(); return; }
  try { syncState.info = await sn.sync.info(); } catch (err) { syncState.info = null; box.replaceChildren(el('div', { class: 'tree-msg error' }, err.message)); }
  renderSync();
}
function renderSync() {
  const info = syncState.info;
  const has = !!info?.dir && !info.missing;
  $('#sync-folder').replaceChildren(!info?.dir ? 'No folder chosen.' : info.missing ? el('span', { class: 'error' }, `Folder not found: ${info.dir}`)
    : el('span', { title: info.dir }, icon('folder'), ' ', info.dir, info.pulledAt ? el('span', { class: 'muted' }, ` · ${info.files} files · pulled ${new Date(info.pulledAt).toLocaleString()}`) : el('span', { class: 'muted' }, ' · not pulled yet')));
  for (const id of ['#sync-pull', '#sync-push', '#sync-reveal']) $(id).disabled = !has;
  $('#sync-choose').disabled = !state.conn;
  const changes = info?.changes || [];
  $('#sync-count').textContent = changes.length ? `(${changes.length})` : '';
  $('#sync-changes').replaceChildren(...(changes.length ? changes.map((c) =>
    el('div', { class: 'node chg', title: `${c.rel}\n${c.state === 'deleted' ? 'Deleted locally (the record is not deleted on push)' : 'Click to compare with the instance'}`, onclick: () => c.state === 'modified' && compareLocal(c.rel) },
      tableBadge(c.table), el('span', { class: 'label' }, c.name), el('span', { class: 'desc' }, cfgOf(c.table)?.fields.length > 1 ? c.field : ''),
      el('span', { class: `tag ${c.state === 'deleted' ? 'del' : 'mod'}` }, c.state === 'deleted' ? 'deleted' : 'modified')))
    : [el('div', { class: 'tree-msg' }, has ? 'No local changes.' : '')]));
}
$('#sync-choose').addEventListener('click', async () => {
  try { if (await sn.sync.choose()) await loadSync(); } catch (err) { reportError('Could not choose folder', err); }
});
$('#sync-reveal').addEventListener('click', () => sn.sync.open().catch((err) => reportError('Could not open folder', err)));
$('#sync-pull').addEventListener('click', async () => {
  const scope = state.scope, label = scopeLabel();
  if (!scope && (await sn.confirm('Pull scripts from every scope?', '“All applications” is selected, so this downloads every script on the instance (up to 1000 per type). Switch to one application (⇧⌘O) to pull just its scripts.', ['Pull everything', 'Cancel'])) !== 0) return;
  setStatus('Pulling scripts…', 'busy');
  try {
    const r = await sn.sync.pull(scope);
    const lines = [`${r.written} files written, ${r.unchanged} unchanged.`];
    if (r.keptLocal.length) lines.push(`Kept your local edits (not overwritten): ${r.keptLocal.join(', ')}`);
    if (r.truncated.length) lines.push(`Only the first 1000 records were pulled for: ${r.truncated.join(', ')}. Pick a scope to narrow it down.`);
    if (r.errors.length) lines.push(...r.errors);
    appendOutput(`Pulled ${label || 'all scopes'} from ${hostOf()}`, lines.join('\n'), r.errors.length > 0);
    setStatus('Pull finished', 'ok');
  } catch (err) { reportError('Pull failed', err); }
  loadSync();
});
$('#sync-push').addEventListener('click', async () => {
  await loadSync();
  const mod = (syncState.info?.changes || []).filter((c) => c.state === 'modified');
  if (!mod.length) { setStatus('No local changes to push'); return; }
  const list = mod.slice(0, 12).map((c) => `• ${c.rel}`).join('\n') + (mod.length > 12 ? `\n…and ${mod.length - 12} more` : '');
  if ((await sn.confirm(`Push ${mod.length} file${mod.length > 1 ? 's' : ''} to ${hostOf()}?`, `${list}\n\nChanges are captured in update set “${us.current?.name || 'Default'}”.`, ['Push', 'Cancel'])) !== 0) return;
  setStatus('Pushing…', 'busy');
  try {
    let r = await sn.sync.push([]);
    const pushed = [...r.pushed];
    if (r.conflicts.length) {
      const detail = r.conflicts.map((c) => `• ${c.rel} (by ${c.by}, ${fmtDateTime(c.at)})`).join('\n');
      if ((await sn.confirm(`${r.conflicts.length} file${r.conflicts.length > 1 ? 's' : ''} changed on the instance since your last pull`, `${detail}\n\nOverwrite those changes with your local files? Or skip them, pull, and merge first.`, ['Overwrite', 'Skip'])) === 0) {
        const again = await sn.sync.push(r.conflicts.map((c) => c.rel));
        pushed.push(...again.pushed); r = { ...again, conflicts: again.conflicts };
      }
    }
    const lines = [`${pushed.length} pushed${pushed.length ? ': ' + pushed.join(', ') : '.'}`];
    if (r.conflicts.length) lines.push(`Skipped (changed on the instance): ${r.conflicts.map((c) => c.rel).join(', ')}`);
    if (r.errors.length) lines.push(...r.errors);
    appendOutput(`Pushed to ${hostOf()}`, lines.join('\n'), r.errors.length > 0);
    setStatus(`Pushed ${pushed.length} file${pushed.length === 1 ? '' : 's'}`, 'ok');
    loadUpdateSetContents();
  } catch (err) { reportError('Push failed', err); }
  loadSync();
});

// ---------------------------------------------------------------- Changes view
commands.changes = () => { ensureView('changes'); refreshChanges(); };
function refreshChanges() { loadUpdateSets().then(loadUpdateSetContents); loadSync(); }
document.querySelector('#nav button[data-view="changes"]').addEventListener('click', () => { if (isVisible('[data-view="changes"].view')) refreshChanges(); });
$('#btn-changes-refresh').addEventListener('click', refreshChanges);

// ---------------------------------------------------------------- Compare modal
const cmp = { diff: null, original: null, modified: null, ownModified: false, text: null, onPick: null };

function openCompare({ title, sources, readOnly, language, modifiedModel, modifiedText, rightLabel, actions }) {
  closeCompare();
  $('#cmp-title').textContent = title;
  $('#compare-modal').hidden = false;
  if (!cmp.diff) {
    cmp.diff = monaco.editor.createDiffEditor($('#cmp-editor'), {
      theme: 'sn-ink', automaticLayout: true, originalEditable: false, renderSideBySide: true, minimap: { enabled: false }, renderGutterMenu: false, renderMarginRevertIcon: false,
      fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Code", Consolas, monospace', fontSize: 13, lineHeight: 20, scrollBeyondLastLine: false,
    });
  }
  cmp.original = monaco.editor.createModel('', language);
  cmp.ownModified = !modifiedModel;
  cmp.modified = modifiedModel || monaco.editor.createModel(modifiedText ?? '', language);
  cmp.diff.setModel({ original: cmp.original, modified: cmp.modified });
  cmp.diff.updateOptions({ readOnly: !!readOnly });
  $('#cmp-left').textContent = 'Pick something to compare';
  $('#cmp-right').textContent = rightLabel;
  $('#cmp-sources').hidden = !sources;
  $('#cmp-sources').replaceChildren(...(sources || []));
  $('#cmp-actions').replaceChildren(...actions.map((a) => el('button', { class: a.primary ? 'primary' : 'soft', id: a.id, disabled: a.disabled, onclick: a.onClick }, a.icon ? icon(a.icon) : null, ` ${a.label}`)),
    el('button', { class: 'soft', onclick: closeCompare }, 'Close'));
}
function setOriginal(text, label) {
  cmp.text = text;
  cmp.original.setValue(text);
  $('#cmp-left').textContent = label;
  setTimeout(() => cmp.diff?.revealFirstDiff?.(), 50);
}
function closeCompare() {
  if ($('#compare-modal').hidden && !cmp.original) return;
  $('#compare-modal').hidden = true;
  cmp.diff?.setModel(null);
  cmp.original?.dispose();
  if (cmp.ownModified) cmp.modified?.dispose();
  cmp.original = cmp.modified = cmp.text = null;
  editor?.focus();
}

// History of the active record, plus the same script on your other instances.
async function openHistory(tab = state.active) {
  if (tab?.kind !== 'record') { setStatus('Open a script to see its history', 'error'); return; }
  const others = state.profiles.filter((p) => p.id !== state.conn.profile.id);
  const list = el('div', { class: 'cmp-list' }, el('div', { class: 'tree-msg' }, 'Loading versions…'));
  const pick = async (row, load, label) => {
    $('#cmp-sources').querySelectorAll('.node').forEach((n) => n.classList.toggle('selected', n === row));
    $('#cmp-left').textContent = 'Loading…';
    $('#cmp-restore').disabled = true;
    try { setOriginal(await load(), label()); $('#cmp-restore').disabled = false; } catch (err) { $('#cmp-left').textContent = err.message; }
  };
  const instRows = others.map((p) => {
    const row = el('div', { class: 'node', title: p.instance }, icon('server-environment'), el('span', { class: 'label' }, p.name), el('span', { class: 'desc' }, new URL(p.instance).host));
    let info;
    row.addEventListener('click', () => pick(row, async () => { info = await sn.counterpart(p.id, tab.table, tab.sysId, tab.name, tab.field); return info.content; },
      () => `${p.name} (${new URL(info.instance).host}) · matched by ${info.matchedBy} · updated ${fmtDateTime(info.sys_updated_on)} by ${info.sys_updated_by}`));
    return row;
  });
  openCompare({
    title: `History & compare · ${tab.name} › ${tab.field}`,
    language: tab.model.getLanguageId(),
    modifiedModel: tab.model,
    rightLabel: 'Your editor (edits here change the tab; nothing is saved until ⌘S)',
    sources: [el('div', { class: 'sub-title' }, 'Versions on this instance'), list,
      el('div', { class: 'sub-title' }, 'Same script on another instance'),
      ...(instRows.length ? instRows : [el('div', { class: 'tree-msg' }, 'Add another instance to compare across instances.')])],
    actions: [{ id: 'cmp-restore', label: 'Use this version', icon: 'discard', primary: true, disabled: true, onClick: () => {
      if (cmp.text == null) return;
      const m = tab.model;
      m.pushStackElement();
      m.pushEditOperations([], [{ range: m.getFullModelRange(), text: cmp.text }], () => null);
      m.pushStackElement();
      setStatus('Copied into the editor. Review, then ⌘S to save (⌘Z undoes it).', 'ok');
    } }],
  });
  try {
    const versions = await sn.versions(tab.table, tab.sysId);
    list.replaceChildren(...(versions.length ? versions.map((v, i) => {
      const row = el('div', { class: 'node', title: `${v.action || ''} ${v.state || ''}` },
        icon(i === 0 ? 'circle-filled' : 'circle-outline'),
        el('span', { class: 'label' }, fmtDateTime(v.sys_created_on)),
        el('span', { class: 'desc' }, v.sys_created_by + (v.state === 'current' ? ' · current' : '')));
      row.addEventListener('click', () => pick(row, () => sn.versionField(v.sys_id, tab.field), () => `Version of ${fmtDateTime(v.sys_created_on)} by ${v.sys_created_by}`));
      return row;
    }) : [el('div', { class: 'tree-msg' }, 'No saved versions (version history needs read access to sys_update_version).')]));
    list.querySelector('.node')?.click();
  } catch (err) { list.replaceChildren(el('div', { class: 'tree-msg error' }, err.message)); }
}
commands.history = () => openHistory();

// A pulled file vs the record on the instance.
async function compareLocal(rel) {
  try {
    const f = await sn.sync.read(rel);
    const rec = await sn.get(f.table, f.sys_id, [f.field]);
    const lang = cfgOf(f.table)?.languages?.[f.field] || 'javascript';
    openCompare({
      title: `${f.name} › ${f.field}`, language: lang, readOnly: true, modifiedText: f.text ?? '',
      rightLabel: `Local file · ${rel}`,
      actions: [{ label: 'Open record', icon: 'go-to-file', onClick: () => { closeCompare(); openRecord(f.table, f.sys_id, f.field, f.name); } }],
    });
    setOriginal(rec[f.field] || '', `${hostOf()} · updated ${fmtDateTime(rec.sys_updated_on)} by ${rec.sys_updated_by}${rec.sys_updated_on !== f.updated ? ' · changed since your pull' : ''}`);
  } catch (err) { reportError(`Could not compare ${rel}`, err); }
}

// ---------------------------------------------------------------- New record
let tmpl = null;
async function openNewRecord() {
  if (!state.conn) { setStatus('Connect to an instance first', 'error'); return; }
  try { tmpl ||= await sn.templates(); } catch (err) { reportError('Could not load templates', err); return; }
  const f = $('#new-form');
  f.reset();
  const tables = state.tables.filter((t) => tmpl.form[t.table]);
  $('#new-table').replaceChildren(...tables.map((t) => el('option', { value: t.table }, t.label.replace(/s$/, '').replace(/Polic$/, 'Policy'))));
  const sel = state.selectedKey?.split(':')[0];
  f.elements.table.value = tables.some((t) => t.table === sel) ? sel : localStorage.getItem('newRecordTable') || tables[0].table;
  f.elements.when.replaceChildren(...tmpl.when.map((w) => el('option', { value: w }, w)));
  f.elements.clientType.replaceChildren(...tmpl.clientTypes.map((w) => el('option', { value: w }, w)));
  $('#new-error').textContent = '';
  updateNewForm();
  $('#new-modal').hidden = false;
  f.elements.name.focus();
}
function updateNewForm() {
  const f = $('#new-form');
  const need = tmpl.form[f.elements.table.value] || {};
  f.querySelectorAll('[data-need]').forEach((l) => {
    const k = l.dataset.need;
    l.hidden = k === 'fieldName' ? !(need.clientType && f.elements.clientType.value === 'onChange') : !need[k];
  });
  $('#new-where').textContent = `Created in your current application on ${hostOf()}, captured in update set “${us.current?.name || 'Default'}”.`;
}
function closeNew() { $('#new-modal').hidden = true; editor?.focus(); }
$('#new-form').addEventListener('change', (e) => { if (['table', 'clientType'].includes(e.target.name)) updateNewForm(); });
$('#new-close').addEventListener('click', closeNew);
$('#new-cancel').addEventListener('click', closeNew);
$('#new-modal').addEventListener('mousedown', (e) => { if (e.target.id === 'new-modal') closeNew(); });
$('#new-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, table = f.elements.table.value;
  const btn = f.querySelector('button[type=submit]');
  const opts = Object.fromEntries(new FormData(f));
  opts.clientCallable = f.elements.clientCallable.checked;
  btn.disabled = true; $('#new-error').textContent = '';
  try {
    const rec = await sn.create(table, opts);
    localStorage.setItem('newRecordTable', table);
    closeNew();
    const cfg = cfgOf(table);
    if (state.tree[table]?.loaded) loadTable(table);
    await openRecord(table, rec.sys_id, cfg.fields[0], rec.name);
    setStatus(`Created ${rec.name}${rec.updateSet?.name ? ` in update set “${rec.updateSet.name}”` : ''}`, 'ok');
    loadUpdateSetContents();
  } catch (err) { $('#new-error').textContent = err.message; }
  finally { btn.disabled = false; }
});
commands.newRecord = openNewRecord;
$('#btn-new-record').addEventListener('click', () => commands.newRecord());

// ---------------------------------------------------------------- API explorer
const REST_DEFAULT = `# API explorer. Put the cursor in a request and press ⌘↵ (or Send).
# Requests go to the connected instance with your saved login. Separate requests with ###.
# Format: METHOD /path, then headers, a blank line, and the body.

GET /api/now/table/incident?sysparm_limit=5&sysparm_fields=number,short_description,state

###
GET /api/now/stats/incident?sysparm_count=true&sysparm_query=active=true

###
POST /api/now/table/incident
Content-Type: application/json

{ "short_description": "Created from SN Editor" }
`;
let restLang = false;
function registerRestLanguage() {
  if (restLang) return;
  restLang = true;
  monaco.languages.register({ id: 'snrest' });
  monaco.languages.setMonarchTokensProvider('snrest', {
    tokenizer: {
      root: [
        [/^#.*$/, 'comment'],
        [/^(GET|POST|PUT|PATCH|DELETE|HEAD)(\s+)(\S+)/, ['keyword', '', 'string']],
        [/^[\w-]+(?=\s*:)/, 'type'],
        [/"(?:[^"\\]|\\.)*"(?=\s*:)/, 'attribute.name'],
        [/"(?:[^"\\]|\\.)*"/, 'string'],
        [/-?\d+(\.\d+)?/, 'number'],
        [/\b(true|false|null)\b/, 'keyword'],
      ],
    },
  });
  monaco.languages.setLanguageConfiguration('snrest', { comments: { lineComment: '#' }, brackets: [['{', '}'], ['[', ']']], autoClosingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '"', close: '"' }] });
}
function openRestTab() {
  registerRestLanguage();
  let tab = state.tabs.find((t) => t.kind === 'rest');
  if (!tab) {
    const model = monaco.editor.createModel(localStorage.getItem('restRequests') || REST_DEFAULT, 'snrest', monaco.Uri.parse('sn://api/requests.http'));
    const persist = debounce(() => localStorage.setItem('restRequests', model.getValue()), 400);
    model.onDidChangeContent(persist);
    tab = { id: 'rest', kind: 'rest', name: 'API explorer', model };
    state.tabs.push(tab);
  }
  activate(tab);
}
// The request block (between ### lines) that contains `line`.
function requestAt(model, line) {
  const lines = model.getLinesContent();
  const sep = (i) => /^###/.test(lines[i] || '');
  let i = line - 1;
  if (sep(i)) i++;
  let start = i, end = i;
  while (start > 0 && !sep(start - 1)) start--;
  while (end < lines.length - 1 && !sep(end + 1)) end++;
  const block = lines.slice(start, end + 1);
  let k = 0;
  while (k < block.length && (!block[k].trim() || block[k].trim().startsWith('#'))) k++;
  const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD)\s+(\S+)/i.exec((block[k] || '').trim());
  if (!m) throw new Error('No request under the cursor. Write a line like: GET /api/now/table/incident');
  let path = m[2];
  if (/^https?:\/\//i.test(path)) {
    const u = new URL(path);
    if (u.origin !== new URL(state.conn.instance).origin) throw new Error(`Requests can only go to the connected instance (${hostOf()})`);
    path = u.pathname + u.search;
  }
  const headers = {};
  k++;
  for (; k < block.length && block[k].trim(); k++) {
    if (block[k].trim().startsWith('#')) continue;
    const h = /^([\w-]+)\s*:\s*(.*)$/.exec(block[k].trim());
    if (!h) throw new Error(`Line ${start + k + 1}: expected a header like "Content-Type: application/json", or a blank line before the body`);
    headers[h[1]] = h[2];
  }
  const body = block.slice(k + 1).filter((l) => !l.trim().startsWith('#')).join('\n').trim();
  return { method: m[1].toUpperCase(), path, headers, body };
}
let sending = false;
async function sendRequest() {
  const tab = state.active;
  if (tab?.kind !== 'rest' || sending) return;
  if (!state.conn) { setStatus('Connect to an instance first', 'error'); return; }
  let req;
  try { req = requestAt(tab.model, editor.getPosition().lineNumber); } catch (err) { setStatus(err.message, 'error'); return; }
  if (req.method === 'DELETE' && (await sn.confirm(`Send DELETE ${req.path}?`, `This deletes data on ${hostOf()}.`, ['Delete', 'Cancel'])) !== 0) return;
  sending = true;
  setStatus(`${req.method} ${req.path}…`, 'busy');
  try {
    const r = await sn.rest(req.method, req.path, req.headers, req.body);
    showResponse(req, r);
    setStatus(`${r.status} ${r.statusText} · ${r.ms} ms`, r.status < 400 ? 'ok' : 'error');
  } catch (err) { reportError(`${req.method} ${req.path} failed`, err); }
  finally { sending = false; }
}
function showResponse(req, r) {
  let text = r.body, lang = 'plaintext';
  const type = r.headers['content-type'] || '';
  try { text = JSON.stringify(JSON.parse(r.body), null, 2); lang = 'json'; } catch { if (/html|xml/.test(type)) lang = 'html'; }
  const size = r.body.length > 1024 ? `${(r.body.length / 1024).toFixed(1)} KB` : `${r.body.length} B`;
  const summary = `${req.method} ${req.path} → ${r.status} ${r.statusText} · ${r.ms} ms · ${size}`;
  let tab = state.tabs.find((t) => t.kind === 'resp');
  if (!tab) {
    const model = monaco.editor.createModel('', lang, monaco.Uri.parse('sn://api/response'));
    tab = { id: 'resp', kind: 'resp', model };
    state.tabs.push(tab);
  }
  monaco.editor.setModelLanguage(tab.model, lang);
  tab.model.setValue(text || '(empty body)');
  tab.name = `Response ${r.status}`;
  tab.summary = summary;
  tab.viewState = null;
  appendOutput(summary, Object.entries(r.headers).filter(([k]) => /content-type|x-total-count|link|location/i.test(k)).map(([k, v]) => `${k}: ${v}`).join('\n'), r.status >= 400);
  activate(tab);
}
commands.api = openRestTab;
commands.sendRequest = sendRequest;
$('#act-api').addEventListener('click', openRestTab);

// ---------------------------------------------------------------- wiring
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#compare-modal').hidden) { e.preventDefault(); e.stopPropagation(); closeCompare(); }
  else if (!$('#new-modal').hidden) { e.preventDefault(); e.stopPropagation(); closeNew(); }
}, true);
$('#compare-modal').addEventListener('mousedown', (e) => { if (e.target.id === 'compare-modal') closeCompare(); });

hooks.connect.push(() => {
  us.current = null; us.sets = [];
  updateLiveDot();
  loadUpdateSets();
  if (isVisible('[data-view="changes"].view')) loadSync();
  logs.lastPoll = 0;
  if (logsShown()) pollLogs(true); else { logs.gen++; logs.seen.clear(); logs.rows = 0; $('#logs').replaceChildren(); }
});
hooks.disconnect.push(() => {
  us.current = null; renderUpdateSets(); renderSync(); updateLiveDot();
  logs.gen++; logs.lastPoll = 0; $('#logs').replaceChildren(); $('#logs-status').textContent = '';
});
hooks.save.push((tab, r) => {
  if (r.updateSet && us.current?.sys_id && r.updateSet.sys_id !== us.current.sys_id) {
    setStatus(`Saved ${tab.name}, but the instance captured it in “${r.updateSet.name}” (the record's application has its own update set)`, 'error', true);
  }
  if (isVisible('[data-view="changes"].view')) loadUpdateSetContents();
});
renderUpdateSets(); renderSync();
// Monaco rejects in-flight diff/worker work with "Canceled" when models close; that's expected, not an error.
window.addEventListener('unhandledrejection', (e) => { if (e.reason?.name === 'Canceled' || e.reason?.message === 'Canceled') e.preventDefault(); });
