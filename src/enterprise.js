/* global sn, state, el, icon, $, activate, renderActions, setStatus, reportError, commands, keymap, hooks, debounce */
'use strict';

// ===================== Environments, policy and audit log =====================
const ENV_LABEL = { dev: 'DEV', test: 'TEST', prod: 'PROD' };

function renderEnvBadge() {
  const b = $('#env-badge');
  const st = state.conn?.envState;
  document.body.classList.toggle('read-only', !!st?.readOnly);
  if (!state.conn || !st || (!st.env && !st.readOnly)) { b.hidden = true; return; }
  b.hidden = false;
  b.className = `env-badge env-${st.env || 'prod'}${st.readOnly ? ' locked' : ''}`;
  b.replaceChildren(icon(st.readOnly ? 'lock' : st.unlocked ? 'unlock' : 'server-environment'), ' ', ENV_LABEL[st.env] || 'PROD', st.readOnly ? ' · read-only' : st.unlocked ? ' · unlocked' : '');
  b.title = st.readOnly
    ? `${st.protectedByPolicy ? 'Protected by your organization’s policy' : 'Marked as Production'}: saves, scripts and deploys are blocked.${st.canUnlock ? ' Click to unlock for this session.' : ''}`
    : st.unlocked ? 'Production instance, unlocked for this session. Changes are recorded in the audit log.' : `Environment: ${ENV_LABEL[st.env]}`;
}
async function onEnvBadge() {
  const st = state.conn?.envState;
  if (!st) return;
  if (st.canUnlock) {
    try { state.conn.envState = await sn.env.unlock(); renderEnvBadge(); if (!state.conn.envState.readOnly) setStatus('Production unlocked for this session', 'ok'); } catch (err) { reportError('Unlock', err); }
  } else commands.audit();
}

// ---------- audit log page ----------
const auditView = { tab: null, rows: [], filter: '', busy: false };
const ACTION_LABEL = {
  connect: 'Connected', disconnect: 'Disconnected', save: 'Saved', create: 'Created record', 'create-application': 'Created application',
  'background-script': 'Ran background script', rest: 'REST call', 'sync-push': 'Pushed folder', 'switch-update-set': 'Switched update set',
  'create-update-set': 'Created update set', 'switch-application': 'Switched application', 'unlock-production': 'Unlocked production',
  blocked: 'Blocked (read-only)', 'sdk-save': 'Saved project file', 'sdk-install': 'SDK deploy started', 'sdk-install-done': 'SDK deploy finished',
  'sdk-transform': 'SDK transform', 'sdk-init': 'Created SDK project', 'npm-install': 'npm install',
};
function openAudit() {
  if (!auditView.tab) {
    auditView.tab = {
      id: 'audit', kind: 'audit', name: 'Audit log', icon: 'shield', page: 'audit-page',
      actions: () => [
        el('button', { class: 'icon-btn', title: 'Show the log files', onclick: () => sn.audit.reveal() }, icon('folder-opened')),
        el('button', { class: 'icon-btn', title: 'Refresh', onclick: loadAudit }, icon('refresh', auditView.busy ? 'codicon-modifier-spin' : '')),
      ],
    };
    state.tabs.push(auditView.tab);
  }
  activate(auditView.tab);
  loadAudit();
}
async function loadAudit() {
  auditView.busy = true; renderActions();
  try {
    const [rows, pol] = await Promise.all([sn.audit.recent(1000), sn.policy()]);
    auditView.rows = rows; auditView.policy = pol;
  } catch (err) { reportError('Audit log', err); }
  auditView.busy = false;
  renderActions(); renderAudit();
}
function auditDetail(r) {
  const parts = [];
  if (r.table) parts.push(`${r.table}${r.sys_id ? `/${r.sys_id.slice(0, 8)}…` : ''}`);
  if (r.fields) parts.push(r.fields.join(', '));
  if (r.name) parts.push(r.name);
  if (r.what) parts.push(r.what);
  if (r.method) parts.push(`${r.method} ${r.path}`);
  if (r.file) parts.push(r.file);
  if (r.args) parts.push(`now-sdk ${r.args.join(' ')}`);
  if (r.target) parts.push(`→ ${r.target}`);
  if (r.reason && r.action !== 'blocked') parts.push(`“${r.reason}”`);
  if (r.forced) parts.push('(overwrote a newer version)');
  return parts.join(' · ');
}
function renderAudit() {
  const page = $('#audit-page');
  const pol = auditView.policy;
  const q = auditView.filter.toLowerCase();
  const rows = auditView.rows.filter((r) => !q || JSON.stringify(r).toLowerCase().includes(q));
  page.replaceChildren(
    el('div', { class: 'audit-head' },
      el('div', {},
        el('h2', {}, 'Audit log'),
        el('p', { class: 'muted small' }, 'Every change SN Editor makes to an instance or a project — by you or by the assistant — with who, where and when. Stored on this computer', pol?.auditDir ? ` in ${pol.auditDir}` : '', '.')),
      el('input', { class: 'audit-filter', placeholder: 'Filter (instance, table, action, user…)', value: auditView.filter, oninput: debounce((e) => { auditView.filter = e.target.value; renderAudit(); $('.audit-filter')?.focus(); }, 150) })),
    pol ? el('div', { class: 'policy-card' + (pol.managed ? ' managed' : '') },
      icon(pol.managed ? 'organization' : 'info'),
      el('div', {},
        el('b', {}, pol.managed ? 'Managed by your organization' : 'No organization policy'),
        el('div', { class: 'muted small' }, pol.managed
          ? `Policy: ${pol.source}. AI ${pol.ai.enabled ? 'on' : 'off'}; inline completions ${pol.ai.inlineCompletions ? 'allowed' : 'off'}; assistant background scripts ${pol.ai.backgroundScripts ? 'allowed' : 'off'}; named update set ${pol.requireUpdateSet ? 'required' : 'optional'}; protected instances: ${pol.protectedInstances.join(', ') || 'none'}.`
          : 'IT can manage AI use, protected instances and update-set rules with a policy.json file (see README).'),
        pol.error ? el('div', { class: 'error small' }, pol.error) : null)) : '',
    rows.length ? el('table', { class: 'audit-table' },
      el('thead', {}, el('tr', {}, ['Time', 'Action', 'Instance / project', 'Details', 'By'].map((h) => el('th', {}, h)))),
      el('tbody', {}, rows.slice(0, 500).map((r) => el('tr', { class: r.action === 'blocked' ? 'blocked' : r.action === 'unlock-production' ? 'warn' : '' },
        el('td', { class: 'mono' }, new Date(r.ts).toLocaleString()),
        el('td', {}, ACTION_LABEL[r.action] || r.action, r.via === 'assistant' ? el('span', { class: 'via-ai', title: 'Requested by the assistant and approved by you' }, ' AI') : null),
        el('td', { class: 'mono' }, r.instance ? new URL(r.instance).host : r.project ? r.project.split(/[\\/]/).pop() : ''),
        el('td', { class: 'detail' }, auditDetail(r)),
        el('td', {}, [r.user, r.osUser].filter(Boolean).join(' / ')))))) : el('p', { class: 'muted' }, auditView.rows.length ? 'Nothing matches the filter.' : 'Nothing recorded yet.'));
}

// ---------- wiring ----------
commands.audit = openAudit;
keymap['shift+l'] = 'audit';
$('#env-badge').addEventListener('click', onEnvBadge);
hooks.connect.push(async () => {
  try { state.conn.envState = (await sn.env.state()) || state.conn.envState; } catch { /* keep the value from connect */ }
  renderEnvBadge();
});
hooks.disconnect.push(renderEnvBadge);
hooks.save.push(() => { if (auditView.tab && state.active === auditView.tab) loadAudit(); });
hooks.close.push((t) => { if (t === auditView.tab) auditView.tab = null; });
