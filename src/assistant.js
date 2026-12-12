/* global monaco, sn, state, editor, el, icon, $, openRecord, openBackgroundScript, activate, cfgOf, isDirty,
   appendOutput, commands, keymap, setStatus, renderTabs */
'use strict';

// ===================== AI assistant panel =====================
const ai = { busy: false, current: null, tools: new Map() };

const SUGGESTIONS = [
  ['Explain this script', 'Explain what the script in my active tab does, step by step, and point out anything surprising.'],
  ['Review for bugs', 'Review the script in my active tab for bugs, performance problems and risky patterns. List the issues by severity, then offer fixes.'],
  ['Add JSDoc comments', 'Add clear JSDoc comments to the functions in my active tab. Keep the code itself unchanged.'],
  ['Where is this used?', 'Find where the Script Include in my active tab is called from across the instance.'],
  ['Why is it slow?', 'Check the health of the instance over the last hour. Tell me what is slow or backed up, the likely causes, and what I should fix first.'],
  ['Check recent errors', 'Read the errors and warnings in the system log from the last 30 minutes, group them by cause, and tell me which scripts they come from and how to fix them.'],
  ['What changed?', 'Show me what changed in the script in my active tab since its previous saved version, and whether it differs on my other instances.'],
];

function toggleAssistant(show) {
  const panel = $('#assistant');
  const open = show ?? panel.hidden;
  panel.hidden = !open;
  $('#act-ai').classList.toggle('active', open);
  if (open) { $('#ai-input').focus(); refreshAiMeta(); }
}
commands.assistant = () => toggleAssistant();
keymap.i = 'assistant';

async function refreshAiMeta() {
  try {
    const s = await sn.agent.settings();
    $('#ai-meta').textContent = `${s.model.replace('claude-', '').replace(/-(\d)-(\d)$/, ' $1.$2')}${s.hasApiKey ? '' : ' · sign-in: ant or env'}`;
    $('#ai-key-status').textContent = s.hasApiKey ? 'An API key is saved.' : s.envKey ? 'Using ANTHROPIC_API_KEY from the environment.' : 'No key saved.';
  } catch { /* ignore */ }
}

// ---------- context sent with each message ----------
function editorContext() {
  const lines = [];
  if (state.conn) {
    const scope = state.conn.scopes.find((s) => s.sys_id === state.scope);
    lines.push(`Instance: ${state.conn.instance} (user ${state.conn.user})${state.conn.envState?.env ? `, environment ${state.conn.envState.env}${state.conn.envState.readOnly ? ' (read-only)' : ''}` : ''}`,
      `Application (Studio): ${state.scope === '' ? 'all applications' : scope ? `${scope.name} (${scope.scope})` : 'Global'}`);
  } else lines.push('Not connected to an instance.');
  if (typeof sdkState !== 'undefined' && sdkState.project) {
    const p = sdkState.project;
    lines.push(`ServiceNow SDK project open: ${p.name} (scope ${p.scope}, @servicenow/sdk ${p.sdkInstalled || p.sdkVersion || 'unknown'}${p.depsInstalled ? '' : ', dependencies not installed'}) at ${p.dir}`);
  }
  const t = state.active;
  if (t?.kind === 'local') {
    lines.push(`Active tab: SDK project file ${t.path} (${t.model.getLanguageId()}, ${t.model.getLineCount()} lines${isDirty(t) ? ', has unsaved changes' : ''}) — read it with sdk_read_file`);
  } else if (t?.kind === 'record') {
    lines.push(`Active tab: ${cfgOf(t.table)?.label || t.table} "${t.name}" — table ${t.table}, sys_id ${t.sysId}, field ${t.field}, ${t.model.getLineCount()} lines${isDirty(t) ? ', has unsaved changes' : ''}`);
  } else if (t?.kind === 'bg') lines.push(`Active tab: Script Runner (background script scratchpad, ${t.model.getLineCount()} lines)`);
  else if (t?.kind === 'form') lines.push(`Active tab: ${typeLabel(t.table)} form "${t.name}" — table ${t.table}, sys_id ${t.sysId} (read its fields with query_records)`);
  else if (t?.kind === 'monitor') lines.push('Active tab: Instance health dashboard (use check_instance_health for the numbers)');
  else lines.push('Active tab: none');
  const sel = editor?.getSelection();
  if (t && sel && !sel.isEmpty()) lines.push(`Selection: lines ${sel.startLineNumber}-${sel.endLineNumber}`);
  const others = state.tabs.filter((x) => x !== t && x.kind === 'record').map((x) => `${x.name} (${x.table}/${x.field})`);
  if (others.length) lines.push(`Other open tabs: ${others.join(', ')}`);
  return lines.join('\n');
}

// ---------- tools the assistant runs in this window ----------
const snapshots = new Map(); // edit id -> { tab, before, after }
let editSeq = 0;

async function tabFor(table, sysId, field) {
  if (table === 'background') { openBackgroundScript(); return state.tabs.find((t) => t.kind === 'bg'); }
  await openRecord(table, sysId, field, null);
  const tab = state.tabs.find((t) => t.id === `${table}:${sysId}:${field}`);
  if (!tab) throw new Error(`Could not open ${table}/${sysId} field ${field}`);
  return tab;
}

function lineDelta(before, after) {
  const a = before.split('\n'), b = after.split('\n');
  const count = (arr) => arr.reduce((m, l) => m.set(l, (m.get(l) || 0) + 1), new Map());
  const ca = count(a), cb = count(b);
  let added = 0, removed = 0;
  for (const [l, n] of cb) added += Math.max(0, n - (ca.get(l) || 0));
  for (const [l, n] of ca) removed += Math.max(0, n - (cb.get(l) || 0));
  return { added, removed };
}

function setContent(tab, text) {
  const m = tab.model;
  editor.pushUndoStop?.();
  m.pushStackElement();
  m.pushEditOperations([], [{ range: m.getFullModelRange(), text }], () => null);
  m.pushStackElement();
}

const rendererTools = {
  get_editor_context() {
    const t = state.active;
    const sel = editor?.getSelection();
    return {
      instance: state.conn?.instance || null,
      scope: state.conn?.scopes.find((s) => s.sys_id === state.scope)?.scope || 'global',
      active: t?.kind === 'local' ? {
        kind: 'sdk_project_file', path: t.path, language: t.model.getLanguageId(), unsaved_changes: isDirty(t), content: t.model.getValue(),
        selection: sel && !sel.isEmpty() ? { start_line: sel.startLineNumber, end_line: sel.endLineNumber, text: t.model.getValueInRange(sel) } : null,
      } : t?.model ? {
        kind: t.kind === 'bg' ? 'script_runner' : 'record',
        table: t.table, sys_id: t.sysId, field: t.field, name: t.name,
        language: t.model.getLanguageId(),
        unsaved_changes: isDirty(t),
        content: t.model.getValue(),
        selection: sel && !sel.isEmpty() ? { start_line: sel.startLineNumber, end_line: sel.endLineNumber, text: t.model.getValueInRange(sel) } : null,
      } : null,
      open_tabs: state.tabs.map((x) => ({ name: x.name, table: x.table, sys_id: x.sysId, field: x.field })),
    };
  },

  async edit_script({ table, sys_id, field, new_content, summary }) {
    if (!state.conn && table !== 'background') throw new Error('Not connected to an instance');
    if (table !== 'background' && !sys_id) throw new Error('sys_id is required');
    const tab = await tabFor(table, sys_id, field);
    const before = tab.model.getValue();
    setContent(tab, new_content);
    activate(tab);
    const id = ++editSeq;
    snapshots.set(id, { tab, before, after: new_content });
    const d = lineDelta(before, new_content);
    ai.lastEdit = { id, name: tab.name, field: tab.field, ...d };
    return { summary: `${summary} (+${d.added} −${d.removed} lines, unsaved — the developer reviews and saves)`, added: d.added, removed: d.removed };
  },

  async open_record({ table, sys_id, field, line }) {
    const f = field || cfgOf(table)?.fields[0] || 'script';
    await openRecord(table, sys_id, f, null, { line });
    return { summary: `Opened ${state.active?.name || sys_id}` };
  },

  approve_script({ script, reason }) {
    return new Promise((resolve) => {
      const code = el('pre', { class: 'ai-code' }, el('code', {}, script));
      const card = el('div', { class: 'ai-approval' },
        el('div', { class: 'ai-approval-head' }, icon('shield'), ' Run this on ', el('b', {}, new URL(state.conn.instance).host), '?'),
        el('p', {}, reason), code);
      const done = (ok) => {
        buttons.replaceChildren(el('span', { class: ok ? 'ok' : 'muted' }, ok ? '✓ Approved' : 'Declined'));
        card.classList.add('settled');
        resolve(ok);
      };
      const buttons = el('div', { class: 'row' },
        el('button', { class: 'primary', onclick: () => done(true) }, icon('play'), ' Run script'),
        el('button', { onclick: () => done(false) }, 'Don’t run'));
      card.append(buttons);
      card.cancel = () => { if (!card.classList.contains('settled')) done(false); };
      ai.pendingApproval = card;
      currentBody().append(card);
      scrollChat();
    });
  },

  // Approval for actions that change the instance (update sets, new records, non-GET API calls).
  approve_action({ title, reason, detail, confirm }) {
    return new Promise((resolve) => {
      const card = el('div', { class: 'ai-approval' },
        el('div', { class: 'ai-approval-head' }, icon('shield'), ' ', title),
        el('p', {}, reason, el('span', { class: 'muted' }, ` · on ${new URL(state.conn.instance).host}`)),
        detail ? el('pre', { class: 'ai-code' }, el('code', {}, detail)) : null);
      const done = (ok) => {
        buttons.replaceChildren(el('span', { class: ok ? 'ok' : 'muted' }, ok ? '✓ Approved' : 'Declined'));
        card.classList.add('settled');
        resolve(ok);
      };
      const buttons = el('div', { class: 'row' },
        el('button', { class: 'primary', onclick: () => done(true) }, icon('check'), ` ${confirm || 'Approve'}`),
        el('button', { onclick: () => done(false) }, 'Don’t'));
      card.append(buttons);
      card.cancel = () => { if (!card.classList.contains('settled')) done(false); };
      ai.pendingApproval = card;
      currentBody().append(card);
      scrollChat();
    });
  },
};

sn.agent.onCall(async (name, input) => {
  const fn = rendererTools[name];
  if (!fn) throw new Error(`Unknown editor tool ${name}`);
  return fn(input);
});

// ---------- rendering ----------
const chat = () => $('#chat');
function scrollChat() {
  const c = chat();
  if (c.scrollHeight - c.scrollTop - c.clientHeight < 160 || ai.busy) c.scrollTop = c.scrollHeight;
}
function currentBody() {
  if (!ai.current) {
    ai.current = el('div', { class: 'ai-msg assistant' });
    chat().append(ai.current);
  }
  return ai.current;
}

// Minimal, DOM-safe markdown: fenced code, paragraphs, bullet lists, `code`, **bold**, # headings.
function inline(text) {
  const out = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(m[0][0] === '`' ? el('code', {}, m[0].slice(1, -1)) : el('strong', {}, m[0].slice(2, -2)));
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
function codeBlock(code, lang) {
  const pre = el('pre', { class: 'ai-code' }, el('code', {}, code));
  const tools = el('div', { class: 'ai-code-tools' },
    el('button', { title: 'Copy', onclick: () => { navigator.clipboard.writeText(code); setStatus('Copied', 'ok'); } }, icon('copy')),
    /^(js|javascript)?$/i.test(lang) ? el('button', { title: 'Put in Script Runner', onclick: () => { openBackgroundScript(); setContent(state.active, code); } }, icon('play-circle')) : null);
  return el('div', { class: 'ai-code-wrap' }, tools, pre);
}
function renderMarkdown(src) {
  const nodes = [];
  const parts = src.split(/^```/m);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const lang = nl >= 0 ? part.slice(0, nl).trim() : '';
      nodes.push(codeBlock(nl >= 0 ? part.slice(nl + 1).replace(/\n$/, '') : '', lang));
      return;
    }
    for (const block of part.split(/\n{2,}/)) {
      if (!block.trim()) continue;
      const lines = block.split('\n');
      if (lines.every((l) => /^\s*([-*]|\d+\.)\s+/.test(l) || !l.trim())) {
        const ordered = /^\s*\d+\./.test(lines[0]);
        nodes.push(el(ordered ? 'ol' : 'ul', {}, lines.filter((l) => l.trim()).map((l) => el('li', {}, inline(l.replace(/^\s*([-*]|\d+\.)\s+/, ''))))));
      } else if (/^#{1,4}\s/.test(lines[0]) && lines.length === 1) {
        nodes.push(el('h4', {}, inline(lines[0].replace(/^#+\s*/, ''))));
      } else {
        nodes.push(el('p', {}, lines.flatMap((l, j) => [j ? el('br') : null, ...inline(l)])));
      }
    }
  });
  return nodes;
}

const TOOL_LABEL = {
  get_editor_context: () => 'Looked at your editor',
  search_scripts: (i) => `Searched scripts for “${i.term}”`,
  find_records: (i) => `Looked up records named “${i.name}”`,
  read_script: (i) => `Read a ${cfgOf(i.table)?.label.replace(/s$/, '') || i.table} record`,
  query_records: (i) => `Queried ${i.table}${i.query ? ` where ${i.query}` : ''}`,
  edit_script: (i) => i.table === 'background' ? 'Wrote in the Script Runner' : `Edited ${i.field}`,
  open_record: () => 'Opened a record',
  run_background_script: () => 'Background script',
  check_instance_health: (i) => `Checked instance health (last ${({ 15: '15 minutes', 240: '4 hours', 1440: '24 hours' })[i.minutes] || 'hour'})`,
  read_logs: (i) => `Read the system log${i.levels?.length ? ` (${i.levels.join(', ')})` : ''}${i.text ? ` for “${i.text}”` : ''}`,
  get_update_sets: () => 'Checked update sets',
  set_update_set: (i) => (i.new_name ? `Create update set “${i.new_name}”` : 'Switch update set'),
  create_record: (i) => `Create ${cfgOf(i.table)?.label.replace(/s$/, '') || i.table || 'record'}${i.name ? ` “${i.name}”` : ''}`,
  script_history: (i) => (i.version_id ? 'Read an old version' : 'Looked at version history'),
  compare_with_instance: (i) => (i.instance ? `Read the script on ${i.instance}` : 'Listed saved instances'),
  api_request: (i) => `${i.method || 'API'} ${i.path || ''}`.trim(),
};
const TOOL_ICON = { get_editor_context: 'eye', search_scripts: 'search', find_records: 'go-to-file', read_script: 'file-code', query_records: 'database', edit_script: 'edit', open_record: 'link-external', run_background_script: 'play-circle',
  read_logs: 'output', check_instance_health: 'pulse', get_update_sets: 'versions', set_update_set: 'versions', create_record: 'new-file', script_history: 'history', compare_with_instance: 'compare-changes', api_request: 'globe' };

let textNode = null, textBuf = '', rafPending = false;
function flushText() {
  rafPending = false;
  if (textNode) { textNode.replaceChildren(...renderMarkdown(textBuf)); scrollChat(); }
}
let thinkNode = null;

sn.agent.onEvent((ev) => {
  const body = currentBody();
  body.querySelector(':scope > .ai-working')?.remove();
  switch (ev.type) {
    case 'text_start':
      textBuf = ''; textNode = el('div', { class: 'ai-text' }); body.append(textNode); thinkNode = null;
      break;
    case 'text':
      textBuf += ev.delta;
      if (!rafPending) { rafPending = true; requestAnimationFrame(flushText); }
      break;
    case 'thinking_start': {
      const d = el('details', { class: 'ai-thinking' }, el('summary', {}, 'Thinking'), el('div', { class: 'ai-thinking-text' }));
      body.append(d); thinkNode = d.lastChild; textNode = null;
      break;
    }
    case 'thinking':
      if (thinkNode) thinkNode.textContent += ev.delta;
      break;
    case 'tool_start': {
      const row = el('div', { class: 'ai-tool running' }, icon(TOOL_ICON[ev.name] || 'tools'), el('span', { class: 'label' }, TOOL_LABEL[ev.name]?.({}) || ev.name), el('span', { class: 'result' }, ''));
      ai.tools.set(ev.id, { row, name: ev.name });
      body.append(row); textNode = null; thinkNode = null;
      scrollChat();
      break;
    }
    case 'tool_input': {
      const t = ai.tools.get(ev.id);
      if (t) { try { t.row.querySelector('.label').textContent = TOOL_LABEL[ev.name](ev.input); } catch { /* keep default */ } }
      break;
    }
    case 'tool_result': {
      const t = ai.tools.get(ev.id);
      if (!t) break;
      t.row.classList.remove('running');
      t.row.classList.toggle('error', !!ev.isError);
      t.row.querySelector('.result').textContent = ev.summary || '';
      if (t.name === 'edit_script' && !ev.isError && ai.lastEdit) {
        const { id } = ai.lastEdit;
        t.row.append(el('span', { class: 'ai-edit-actions' },
          el('button', { onclick: () => openDiff(id) }, icon('diff'), ' Review'),
          el('button', { onclick: () => revertEdit(id) }, icon('discard'), ' Undo')));
        ai.lastEdit = null;
      }
      break;
    }
    case 'refresh':
      if (ev.what === 'update_sets' && typeof loadUpdateSets === 'function') loadUpdateSets();
      if (ev.what === 'sdk_files' && typeof sdkRefreshFiles === 'function') sdkRefreshFiles();
      if (ev.what === 'scan' && typeof scanReload === 'function') scanReload();
      break;
    case 'script_output':
      appendOutput(`Assistant ran a background script (${(ev.ms / 1000).toFixed(1)}s)`, ev.output);
      break;
    case 'notice':
      body.append(el('div', { class: 'ai-notice' }, ev.text));
      break;
  }
});

function addUserMessage(text) {
  $('#ai-empty')?.remove();
  chat().append(el('div', { class: 'ai-msg user' }, el('div', { class: 'ai-text' }, text)));
  ai.current = null; textNode = null; thinkNode = null;
  currentBody().append(el('div', { class: 'ai-working' }, el('span', { class: 'dots' }, el('i'), el('i'), el('i'))));
  scrollChat();
}

function setBusy(busy) {
  ai.busy = busy;
  const b = $('#ai-send');
  b.classList.toggle('stop', busy);
  b.replaceChildren(icon(busy ? 'debug-stop' : 'send'), busy ? ' Stop' : ' Send');
  $('#assistant').classList.toggle('busy', busy);
}

async function sendToAssistant(text) {
  text = text.trim();
  if (!text || ai.busy) return;
  const hasProject = typeof sdkState !== 'undefined' && !!sdkState.project;
  if (!state.conn && !hasProject) { toggleAssistant(true); currentBody().append(el('div', { class: 'ai-error' }, 'Connect to an instance (Instances in the top bar) or open a ServiceNow SDK project first.')); ai.current = null; return; }
  toggleAssistant(true);
  $('#ai-input').value = '';
  addUserMessage(text);
  setBusy(true);
  try {
    await sn.agent.send(text, editorContext(), state.scope);
  } catch (err) {
    currentBody().append(el('div', { class: 'ai-error' }, renderMarkdown(err.message)));
  } finally {
    flushText();
    ai.pendingApproval?.cancel?.(); ai.pendingApproval = null;
    ai.current?.querySelector('.ai-working')?.remove();
    for (const t of ai.tools.values()) if (t.row.classList.contains('running')) { t.row.classList.remove('running'); t.row.classList.add('error'); t.row.querySelector('.result').textContent = 'stopped'; }
    ai.tools.clear();
    ai.current = null; textNode = null; thinkNode = null;
    setBusy(false);
    renderTabs();
  }
}

async function stopAssistant() {
  ai.pendingApproval?.cancel?.();
  await sn.agent.stop();
  currentBody().append(el('div', { class: 'ai-notice' }, 'Stopped.'));
}

async function newChat() {
  if (ai.busy) await stopAssistant();
  await sn.agent.reset();
  chat().replaceChildren(emptyState());
  snapshots.clear();
}

function emptyState() {
  return el('div', { id: 'ai-empty' },
    el('div', { class: 'ai-orb', 'aria-hidden': 'true' }),
    el('h2', {}, 'Ask about your scripts'),
    el('p', { class: 'muted' }, 'The assistant reads, searches and edits scripts on your instance. Edits stay unsaved until you press ⌘S, and every background script waits for your OK.'),
    el('div', { id: 'ai-suggestions' }, SUGGESTIONS.map(([label, prompt]) => el('button', { class: 'ai-chip', onclick: () => sendToAssistant(prompt) }, label))));
}

// ---------- review / revert edits ----------
let diffEditor = null, diffId = null;
function openDiff(id) {
  const s = snapshots.get(id);
  if (!s) return;
  if (s.tab.model.isDisposed()) { setStatus('That tab was closed', 'error'); return; }
  diffId = id;
  $('#diff-modal').hidden = false;
  $('#diff-title').textContent = `Assistant’s change to ${s.tab.name}${s.tab.field ? ` · ${s.tab.field}` : ''}`;
  if (!diffEditor) diffEditor = monaco.editor.createDiffEditor($('#diff-editor'), { theme: 'sn-ink', automaticLayout: true, readOnly: true, renderSideBySide: true, fontSize: 12, minimap: { enabled: false } });
  const lang = s.tab.model.getLanguageId();
  diffEditor.setModel({ original: monaco.editor.createModel(s.before, lang), modified: monaco.editor.createModel(s.tab.model.getValue(), lang) });
}
function closeDiff() {
  $('#diff-modal').hidden = true;
  const m = diffEditor?.getModel();
  diffEditor?.setModel(null);
  m?.original.dispose(); m?.modified.dispose();
}
function revertEdit(id) {
  const s = snapshots.get(id);
  if (!s || s.tab.model.isDisposed()) { setStatus('That tab was closed', 'error'); return; }
  setContent(s.tab, s.before);
  activate(s.tab);
  setStatus(`Reverted the assistant’s change to ${s.tab.name}`, 'ok');
}

// ---------- wiring ----------
$('#act-ai').addEventListener('click', () => toggleAssistant());
$('#ai-close').addEventListener('click', () => toggleAssistant(false));
$('#ai-new').addEventListener('click', newChat);
$('#ai-form').addEventListener('submit', (e) => { e.preventDefault(); ai.busy ? stopAssistant() : sendToAssistant($('#ai-input').value); });
$('#ai-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#ai-form').requestSubmit(); }
});
$('#ai-gear').addEventListener('click', () => { $('#ai-settings').hidden = !$('#ai-settings').hidden; refreshAiMeta(); });
$('#ai-settings-close').addEventListener('click', () => { $('#ai-settings').hidden = true; });
$('#ai-settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const key = e.target.elements.key.value.trim();
  if (!key) return;
  try { await sn.agent.setApiKey(key); e.target.reset(); setStatus('API key saved', 'ok'); chat().replaceChildren(emptyState()); } catch (err) { setStatus(err.message, 'error'); }
  refreshAiMeta();
});
$('#ai-key-remove').addEventListener('click', async () => { await sn.agent.setApiKey(''); setStatus('API key removed', 'ok'); refreshAiMeta(); });
$('#diff-keep').addEventListener('click', closeDiff);
$('#diff-revert').addEventListener('click', () => { revertEdit(diffId); closeDiff(); });
$('#diff-modal').addEventListener('mousedown', (e) => { if (e.target.id === 'diff-modal') closeDiff(); });
chat().replaceChildren(emptyState());

// "Ask the assistant" from the editor's right-click menu.
(function addEditorAction() {
  if (!editor) return setTimeout(addEditorAction, 300);
  editor.addAction({
    id: 'sn.askAssistant',
    label: 'Ask Assistant About Selection',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 0,
    run: (ed) => {
      const sel = ed.getSelection();
      toggleAssistant(true);
      const input = $('#ai-input');
      input.value = sel && !sel.isEmpty() ? `Explain lines ${sel.startLineNumber}-${sel.endLineNumber} of my active tab.` : 'Explain this script.';
      input.focus(); input.select();
    },
  });
})();
