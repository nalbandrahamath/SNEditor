/* global sn, state, el, icon, $, commands, keymap, hooks, activate, renderActions, setStatus, reportError, card, statusBadge, svgEl,
   fmtNum, openPath, openRecord, renderMarkdown, sendToAssistant, toggleAssistant, hostOf, fmtDateTime */
'use strict';

// ===================== Best-practice health scan =====================
// Scores the instance against platform best practices (lib/scan.js) and shows a dashboard:
// overall score, areas, trend over earlier scans, findings with fixes, an AI summary and exports.
const scanView = { tab: null, data: null, history: [], summary: '', busy: false, progress: null, summarizing: false, filterStatus: 'issues', filterCat: '', error: '' };

const RESULT = { // reuses the Health dashboard's validated status colours (always with icon + label)
  pass: ['good', 'Pass'], warn: ['warning', 'Warning'], fail: ['critical', 'Fail'], info: ['unknown', 'Info'], na: ['unknown', 'Not checked'],
};
const GRADE_LABEL = { good: 'Healthy', warning: 'Needs attention', critical: 'At risk', unknown: 'No data' };
const fmtWhen = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const STATUS_ORDER = { fail: 0, warn: 1, info: 2, na: 3, pass: 4 };
const CAT_ICON = { performance: 'dashboard', security: 'shield', code: 'code', upgrade: 'arrow-circle-up', operations: 'pulse' };

function openScan() {
  if (!scanView.tab) {
    scanView.tab = {
      id: 'scan', kind: 'scan', name: 'Health scan', icon: 'checklist', page: 'scan-page',
      actions: () => [
        scanView.data ? el('span', { class: 'muted small' }, `Scanned ${fmtWhen(scanView.data.at)}`) : null,
        el('button', { class: 'icon-btn', title: 'Export report as a web page', onclick: () => exportScan('html'), disabled: !scanView.data }, icon('file-code')),
        el('button', { class: 'icon-btn', title: 'Export report as PDF', onclick: () => exportScan('pdf'), disabled: !scanView.data }, icon('file-pdf')),
        el('button', { class: 'icon-btn', title: 'Export findings as CSV (for tickets or spreadsheets)', onclick: () => exportScan('csv'), disabled: !scanView.data }, icon('table')),
        el('button', { title: 'Run the scan again', onclick: runScanNow, disabled: !state.conn || scanView.busy }, icon(scanView.busy ? 'loading' : 'play', scanView.busy ? 'codicon-modifier-spin' : ''), scanView.busy ? 'Scanning…' : 'Run scan'),
      ].filter(Boolean),
    };
    state.tabs.push(scanView.tab);
  }
  activate(scanView.tab);
  scanReload();
}

async function scanReload() {
  if (!state.conn) { scanView.data = null; renderScan(); return; }
  try {
    const r = await sn.scan.last();
    scanView.data = r.scan; scanView.history = r.history; scanView.summary = r.summary;
  } catch (err) { scanView.error = err.message; }
  if (state.active === scanView.tab) renderActions();
  renderScan();
}

async function runScanNow() {
  if (!state.conn || scanView.busy) return;
  scanView.busy = true; scanView.progress = { done: 0, total: 0 }; scanView.error = '';
  renderActions(); renderScan();
  try {
    const r = await sn.scan.run();
    scanView.data = r.scan; scanView.history = r.history; scanView.summary = '';
    setStatus(`Health scan: ${r.scan.score ?? '–'}/100 · ${r.scan.counts.fail} failed, ${r.scan.counts.warn} warnings`, 'ok');
  } catch (err) { scanView.error = err.message; reportError('Health scan', err); }
  scanView.busy = false; scanView.progress = null;
  if (state.active === scanView.tab) renderActions();
  renderScan();
}

async function summarizeScan() {
  if (scanView.summarizing) return;
  scanView.summarizing = true; renderScan();
  try { scanView.summary = await sn.scan.summary(); } catch (err) { reportError('AI summary', err); }
  scanView.summarizing = false; renderScan();
}

async function exportScan(fmt) {
  try { const f = await sn.scan.export(fmt); if (f) setStatus(`Saved ${f.split(/[\\/]/).pop()}`, 'ok'); } catch (err) { reportError('Export', err); }
}

sn.scan.onProgress(({ done, total }) => {
  scanView.progress = { done, total };
  const p = $('#scan-progress');
  if (p) { p.querySelector('.sc-prog-fill').style.width = `${Math.round((done / total) * 100)}%`; p.querySelector('.sc-prog-text').textContent = `${done} of ${total} checks`; }
});

// ---------- rendering ----------
function renderScan() {
  const page = $('#scan-page');
  if (!page || !scanView.tab) return;
  const d = scanView.data;
  if (!state.conn) { page.replaceChildren(el('div', { class: 'h-empty' }, icon('plug'), 'Connect to an instance to scan it.')); return; }
  const head = el('div', { class: 'h-head' },
    el('div', { class: 'h-title' },
      el('h2', {}, 'Best-practice health scan'),
      el('span', { class: 'muted small' }, d ? `${hostOf()}${d.build ? ` · ${d.build}` : ''} · ${d.checks.length} checks in ${(d.ms / 1000).toFixed(1)} s · by ${d.user || '?'}` : hostOf())),
    scanView.busy ? el('div', { id: 'scan-progress', class: 'sc-prog' },
      el('div', { class: 'sc-prog-bar' }, el('div', { class: 'sc-prog-fill', style: `width:${scanView.progress?.total ? Math.round((scanView.progress.done / scanView.progress.total) * 100) : 3}%` })),
      el('span', { class: 'sc-prog-text muted small' }, scanView.progress?.total ? `${scanView.progress.done} of ${scanView.progress.total} checks` : 'Starting…')) : null);
  if (!d) {
    page.replaceChildren(head, el('section', { class: 'card sc-intro' },
      el('div', { class: 'sc-intro-icon' }, icon('checklist')),
      el('h3', {}, 'How healthy is this instance?'),
      el('p', { class: 'muted' }, 'The scan checks the instance against ServiceNow platform best practices — performance, security hardening, code quality, upgradeability and operations — and scores it out of 100. Every check is a read-only query; nothing on the instance changes.'),
      el('p', { class: 'muted small' }, 'Results are saved on this computer, so you can track the score over time and export the report as a web page, PDF or CSV.'),
      el('button', { class: 'primary', onclick: runScanNow, disabled: scanView.busy }, icon('play'), scanView.busy ? ' Scanning…' : ' Run the scan'),
      scanView.error ? el('p', { class: 'error small' }, scanView.error) : null));
    return;
  }
  page.replaceChildren(
    head,
    el('div', { class: 'sc-hero' }, scoreCard(d), countTiles(d), trendCard()),
    el('div', { class: 'h-grid sc-grid' }, areasCard(d), summaryCard()),
    findingsCard(d));
}

function scoreCard(d) {
  return el('section', { class: `card sc-score ${d.grade}` },
    el('span', { class: 'muted small' }, 'Overall score'),
    el('div', { class: 'sc-score-n' }, el('b', {}, d.score ?? '–'), el('span', { class: 'muted' }, ' / 100')),
    statusBadge(d.grade, GRADE_LABEL[d.grade]));
}
function countTiles(d) {
  const t = (key, label, value, status) => el('button', {
    class: `h-tile ${status}` + (scanView.filterStatus === key ? ' sel' : ''), title: `Show ${label.toLowerCase()}`,
    onclick: () => { scanView.filterStatus = key; scanView.filterCat = ''; renderScan(); $('#scan-findings')?.scrollIntoView({ behavior: 'smooth' }); },
  }, el('span', { class: 'h-tile-label' }, label), el('span', { class: 'h-tile-value' }, fmtNum(value)), statusBadge(status, RESULT[key === 'na' ? 'na' : key][1]));
  return el('div', { class: 'sc-tiles' },
    t('fail', 'Failed', d.counts.fail, 'critical'),
    t('warn', 'Warnings', d.counts.warn, 'warning'),
    t('pass', 'Passed', d.counts.pass, 'good'),
    t('na', 'Not checked', d.counts.na + d.counts.info, 'unknown'));
}

// Score over earlier scans: one series, one axis (0–100), last value labelled, hover for each scan.
function trendCard() {
  const pts = scanView.history.filter((h) => h.score != null).slice(-20);
  const body = el('div', { class: 'h-chart sc-trend' });
  const c = card('Score over time', pts.length > 1 ? `last ${pts.length} scans` : '', body);
  if (pts.length < 2) { body.append(el('p', { class: 'muted small' }, 'Run the scan again later to see the trend.')); return c; }
  requestAnimationFrame(() => drawTrend(body, pts));
  return c;
}
function drawTrend(host, pts) {
  const W = Math.max(240, host.clientWidth || 320), H = 150, L = 30, R = 28, T = 14, B = 22;
  const x = (i) => L + (i * (W - L - R)) / (pts.length - 1);
  const y = (v) => T + (1 - v / 100) * (H - T - B);
  const svg = svgEl('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Health score over the last ${pts.length} scans` });
  for (const v of [0, 50, 100]) {
    svg.append(svgEl('line', { class: 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    svg.append(svgEl('text', { class: 'tick', x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, String(v)));
  }
  svg.append(svgEl('path', { d: pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.score).toFixed(1)}`).join(' '), fill: 'none', stroke: '#338ced', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  pts.forEach((p, i) => svg.append(svgEl('circle', { cx: x(i), cy: y(p.score), r: 4, fill: '#338ced', stroke: '#161a21', 'stroke-width': 2 })));
  const last = pts[pts.length - 1];
  svg.append(svgEl('text', { class: 'dlabel', x: x(pts.length - 1) + 8, y: y(last.score) + 4 }, String(last.score)));
  [0, pts.length - 1].forEach((i) => svg.append(svgEl('text', { class: 'tick', x: x(i), y: H - 4, 'text-anchor': i ? 'end' : 'start' }, new Date(pts[i].at).toLocaleDateString([], { month: 'short', day: 'numeric' }))));
  const cross = svgEl('line', { class: 'cross', y1: T, y2: H - B, visibility: 'hidden' });
  svg.append(cross);
  const tip = el('div', { class: 'h-tip', hidden: true });
  svg.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(pts.length - 1, Math.round(((e.clientX - r.left - L) / (W - L - R)) * (pts.length - 1))));
    const p = pts[i];
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.replaceChildren(el('b', {}, fmtWhen(p.at)), el('span', {}, el('i', { style: 'background:#338ced' }), 'Score', el('em', {}, `${p.score}`)),
      el('span', { class: 'muted' }, `${p.counts?.fail ?? '–'} failed · ${p.counts?.warn ?? '–'} warnings`));
    tip.style.left = `${Math.min(x(i) + 12, W - 200)}px`; tip.style.top = '6px';
  });
  svg.addEventListener('mouseleave', () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; });
  host.replaceChildren(svg, tip);
}

function areasCard(d) {
  return card('Scores by area', 'click an area to see its checks',
    el('div', { class: 'sc-areas' }, d.categories.map((c) => el('button', {
      class: 'sc-area' + (scanView.filterCat === c.id ? ' sel' : ''), title: `Show ${c.label} checks`,
      onclick: () => { scanView.filterCat = scanView.filterCat === c.id ? '' : c.id; scanView.filterStatus = 'all'; renderScan(); $('#scan-findings')?.scrollIntoView({ behavior: 'smooth' }); },
    },
    el('span', { class: 'sc-area-label' }, icon(CAT_ICON[c.id] || 'circle'), c.label),
    el('span', { class: 'sc-track' }, el('span', { class: `sc-fill ${c.grade}`, style: `width:${c.score ?? 0}%` })),
    el('b', { class: 'sc-area-n' }, c.score ?? '–'),
    el('span', { class: 'sc-area-meta muted small' }, `${c.counts.fail} fail · ${c.counts.warn} warn`)))));
}

function summaryCard() {
  if (scanView.summary) {
    return card('Executive summary', 'written by Claude from these results — check before acting',
      el('div', { class: 'sc-summary ai-text' }, renderMarkdown(scanView.summary)),
      el('div', { class: 'row' }, el('button', { class: 'soft', onclick: summarizeScan, disabled: scanView.summarizing }, icon('refresh', scanView.summarizing ? 'codicon-modifier-spin' : ''), ' Rewrite')));
  }
  return card('Executive summary', '',
    el('p', { class: 'muted small' }, 'Claude can turn these results into a summary for the platform owner: overall posture, top risks, a 30/60/90-day remediation plan and quick wins. It\'s included in the exported report.'),
    el('div', { class: 'row' }, el('button', { class: 'primary', onclick: summarizeScan, disabled: scanView.summarizing },
      icon(scanView.summarizing ? 'loading' : 'sparkle', scanView.summarizing ? 'codicon-modifier-spin' : ''), scanView.summarizing ? ' Writing…' : ' Write summary with Claude')));
}

function findingsCard(d) {
  const st = scanView.filterStatus, cat = scanView.filterCat;
  const list = d.checks
    .filter((c) => !cat || c.category === cat)
    .filter((c) => st === 'all' || (st === 'issues' ? c.status === 'fail' || c.status === 'warn' : st === 'na' ? c.status === 'na' || c.status === 'info' : c.status === st))
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || SEV_ORDER[a.severity] - SEV_ORDER[b.severity]);
  const chip = (key, label) => el('button', { class: 'sc-chip' + (st === key ? ' on' : ''), onclick: () => { scanView.filterStatus = key; renderScan(); } }, label);
  const catName = d.categories.find((c) => c.id === cat)?.label;
  return el('section', { class: 'card h-card', id: 'scan-findings' },
    el('div', { class: 'h-card-head' }, el('h3', {}, catName ? `${catName} checks` : 'Findings'), el('span', { class: 'muted small' }, `${list.length} shown`),
      el('span', { class: 'spacer' }),
      el('span', { class: 'sc-chips' }, chip('issues', 'Issues'), chip('fail', 'Failed'), chip('warn', 'Warnings'), chip('pass', 'Passed'), chip('na', 'Not checked'), chip('all', 'All')),
      cat ? el('button', { class: 'sc-chip', onclick: () => { scanView.filterCat = ''; renderScan(); } }, icon('close'), ' ', catName) : null),
    list.length ? el('div', { class: 'sc-list' }, list.map(findingRow)) : el('p', { class: 'muted small' }, st === 'issues' ? 'No failed checks or warnings. 🎉' : 'Nothing here.'));
}

function findingRow(c) {
  const [s, label] = RESULT[c.status] || RESULT.na;
  const unit = c.unit && c.value === 1 ? c.unit.replace(/(?<=[a-z])s$/, '') : c.unit; // "1 script", "2 scripts"
  const value = c.value == null ? '' : `${typeof c.value === 'number' ? fmtNum(c.value) : c.value}${unit ? ` ${unit}` : ''}`;
  const issue = c.status === 'fail' || c.status === 'warn';
  return el('div', { class: `sc-finding ${c.status}` },
    el('div', { class: 'sc-fh' },
      statusBadge(s, label),
      el('span', { class: `sc-sev ${c.severity}` }, c.severity),
      el('b', { class: 'sc-ft' }, c.title),
      el('span', { class: 'sc-fv' }, value)),
    c.detail ? el('div', { class: 'muted small' }, c.detail) : null,
    issue || c.status === 'info' ? el('div', { class: 'sc-rec' }, c.recommendation) : null,
    c.evidence?.length ? el('div', { class: 'sc-ev' }, el('span', { class: 'muted small' }, 'Examples:'),
      c.evidence.map((e) => el('button', {
        class: 'sc-evb', title: e.openable ? `Open ${e.name} in the editor` : `${e.table} › ${e.name}`,
        onclick: () => (e.openable ? openRecord(e.table, e.sys_id, null, e.name) : sn.openInBrowser(e.table, e.sys_id)),
      }, icon(e.openable ? 'go-to-file' : 'link-external'), e.name))) : null,
    el('div', { class: 'sc-actions' },
      c.link ? el('button', { class: 'soft', onclick: () => openPath(c.link) }, icon('link-external'), ' Open on instance') : null,
      issue ? el('button', { class: 'soft', onclick: () => askAboutFinding(c) }, icon('sparkle'), ' Ask assistant to fix') : null));
}

function askAboutFinding(c) {
  toggleAssistant(true);
  const ex = (c.evidence || []).map((e) => `${e.table} "${e.name}" (sys_id ${e.sys_id})`).join('; ');
  sendToAssistant(`The best-practice health scan reported: "${c.title}" — ${c.status === 'fail' ? 'failed' : 'warning'} (${c.severity} severity)${c.value != null ? `, value ${c.value} ${c.unit || ''}` : ''}.${c.detail ? ` ${c.detail}.` : ''}${ex ? ` Examples: ${ex}.` : ''}\nRecommendation: ${c.recommendation}\n\nInvestigate it on this instance and fix what can be fixed safely: for scripts, read each affected record and put the corrected code in the editor for me to review. For configuration changes, tell me exactly what to change and why.`);
}

// ---------- wiring ----------
commands.scan = openScan;
keymap['shift+u'] = 'scan';
hooks.connect.push(() => { if (scanView.tab) scanReload(); });
hooks.disconnect.push(() => { scanView.data = null; if (scanView.tab) renderScan(); });
hooks.close.push((t) => { if (t === scanView.tab) scanView.tab = null; });
hooks.activate.push((t) => { if (t === scanView.tab) renderScan(); });
