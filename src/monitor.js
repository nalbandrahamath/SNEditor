/* global sn, state, el, icon, $, commands, hooks, activate, renderTabs, renderActions, setStatus, hostOf, fmtDateTime, fmtTime */
'use strict';

// ===================== Instance health =====================
// An administrator's dashboard: response times, queues, nodes, memory, slow pages and queries.
// Data comes from lib/monitor.js (sn:health); nothing here changes the instance.

const SERIES = { avg: '#338ced', p95: '#e76624' }; // validated against the dark panel (#161a21)
const STATUS = {
  good: { color: '#0aac23', icon: 'pass-filled', label: 'Healthy' },
  warning: { color: '#fbb315', icon: 'warning', label: 'Watch' },
  critical: { color: '#dc3c3d', icon: 'error', label: 'Problem' },
  unknown: { color: '#7c8696', icon: 'circle-slash', label: 'No data' },
};
const WINDOWS = [[15, '15 min'], [60, '1 hour'], [240, '4 hours'], [1440, '24 hours']];
const REFRESH_MS = 30000;

// Where each tile leads on the instance.
const TILE_LINKS = {
  avg: '/syslog_transaction_list.do?sysparm_query=sys_created_onONLast%20hour%40javascript%3Ags.hoursAgoStart(1)%40javascript%3Ags.hoursAgoEnd(0)%5EORDERBYDESCresponse_time',
  p95: '/syslog_transaction_list.do?sysparm_query=ORDERBYDESCresponse_time',
  errors: '/syslog_list.do?sysparm_query=level%3D2%5EORDERBYDESCsys_created_on',
  scheduler: '/sys_trigger_list.do?sysparm_query=state%3D0%5Enext_action%3Cjavascript%3Ags.minutesAgoStart(1)%5EORDERBYnext_action',
  events: '/sysevent_list.do?sysparm_query=state%3Dready%5EORDERBYDESCsys_created_on',
  email: '/sys_email_list.do?sysparm_query=type%3Dsend-ready',
  ecc: '/ecc_queue_list.do?sysparm_query=queue%3Doutput%5Estate%3Dready',
};
const RESOURCES = [
  ['Performance', [
    ['stats.do', '/stats.do', 'Node statistics: memory, sessions, semaphores, uptime'],
    ['threads.do', '/threads.do', 'What every worker thread is doing right now'],
    ['Active transactions', '/v_cluster_transaction_list.do', 'Running requests across all nodes (kill long ones here)'],
    ['Transaction log', '/syslog_transaction_list.do?sysparm_query=ORDERBYDESCsys_created_on', 'Every request with response, SQL and business rule time'],
    ['Slow queries', '/sys_query_pattern_list.do?sysparm_query=ORDERBYDESCtotal_execution_time', 'SQL patterns ranked by total time'],
    ['Slow scripts', '/sys_script_pattern_list.do', 'Script patterns ranked by execution time'],
    ['Slow events', '/sysevent_pattern_list.do', 'Event processing patterns'],
  ]],
  ['Nodes and queues', [
    ['Cluster nodes', '/sys_cluster_state_list.do', 'Node status and heartbeat'],
    ['Scheduled jobs', '/sys_trigger_list.do?sysparm_query=state%3D0%5EORDERBYnext_action', 'Upcoming and overdue jobs'],
    ['Event queue', '/sysevent_list.do?sysparm_query=ORDERBYDESCsys_created_on', 'Events waiting and processed'],
    ['Email outbox', '/sys_email_list.do?sysparm_query=type%3Dsend-ready', 'Emails waiting to send'],
    ['MID server queue', '/ecc_queue_list.do?sysparm_query=ORDERBYDESCsys_created_on', 'ECC queue for MID servers'],
    ['MID servers', '/ecc_agent_list.do', 'MID server status'],
  ]],
  ['Diagnostics', [
    ['System log', '/syslog_list.do?sysparm_query=ORDERBYDESCsys_created_on', 'All log entries'],
    ['Instance scan', '/scan_check_list.do', 'Run health and best-practice scans'],
    ['Table rotation', '/sys_table_rotation_list.do', 'Large rotated tables'],
    ['Upgrade history', '/sys_upgrade_history_list.do', 'Upgrades and patches applied'],
    ['Slow transaction quotas', '/sysrule_quota_list.do', 'Rules that cancel long transactions'],
    ['System properties', '/sys_properties_list.do', 'Instance configuration'],
  ]],
];

const health = { tab: null, minutes: Number(localStorage.getItem('healthWindow')) || 60, data: null, busy: false, timer: null, error: '', gen: 0 };

const fmtMs = (v) => (v == null || isNaN(v) ? '–' : v >= 120000 ? `${Math.round(v / 60000)} min` : v >= 10000 ? `${(v / 1000).toFixed(0)} s` : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
const fmtNum = (v) => (v == null || isNaN(v) ? '–' : Number(v).toLocaleString());
const statusBadge = (s, text) => {
  const st = STATUS[s] || STATUS.unknown;
  return el('span', { class: `hstatus ${s}` }, el('i', { class: `codicon codicon-${st.icon}`, style: `color:${st.color}` }), text ?? st.label);
};
const openPath = (p) => sn.openPath(p).catch((err) => setStatus(err.message, 'error'));
const svgEl = (tag, attrs = {}, ...kids) => {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  for (const k of kids) if (k != null) n.append(k);
  return n;
};

function openHealth() {
  if (!health.tab) {
    health.tab = {
      id: 'health', kind: 'monitor', name: 'Instance health', icon: 'pulse', page: 'health',
      actions: () => [
        el('span', { class: 'muted small' }, health.data ? `Updated ${new Date(health.data.at).toLocaleTimeString()}` : ''),
        el('button', { class: 'icon-btn', title: 'Refresh', onclick: () => refreshHealth(), disabled: !state.conn || health.busy }, icon('refresh', health.busy ? 'codicon-modifier-spin' : '')),
      ],
    };
    state.tabs.push(health.tab);
  }
  activate(health.tab);
}

async function refreshHealth() {
  if (!state.conn) { health.data = null; health.error = ''; renderHealth(); return; }
  if (health.busy) return;
  health.busy = true; health.error = '';
  const gen = health.gen;
  if (state.active === health.tab) renderActions();
  if (!health.data) renderHealth();
  try {
    const r = await sn.health(health.minutes);
    if (gen === health.gen) health.data = r;
  } catch (err) {
    if (gen === health.gen) health.error = err.message;
  } finally {
    health.busy = false;
    if (gen === health.gen) renderHealth();
    if (state.active === health.tab) renderActions();
    schedule();
  }
}
function schedule() {
  clearTimeout(health.timer);
  // Refresh only while the dashboard is the tab in front, and the window is visible.
  if (health.tab && state.active === health.tab && state.conn) health.timer = setTimeout(() => (document.hidden ? schedule() : refreshHealth()), REFRESH_MS);
}

// ---------------------------------------------------------------- rendering
function renderHealth() {
  const root = $('#health');
  if (!state.conn) { root.replaceChildren(el('div', { class: 'h-empty' }, icon('plug'), el('p', {}, 'Connect to an instance to see its health.'))); return; }
  const d = health.data;
  if (!d) {
    root.replaceChildren(el('div', { class: 'h-empty' }, health.error ? icon('error') : icon('loading', 'codicon-modifier-spin'),
      el('p', {}, health.error || `Reading performance data from ${hostOf()}…`)));
    return;
  }
  const scrollTop = root.scrollTop;
  root.replaceChildren(...[
    header(d),
    health.error ? el('div', { class: 'h-error' }, icon('error'), `Refresh failed: ${health.error}`) : null,
    el('div', { class: 'h-tiles' }, ...d.checks.map(tile)),
    chartCard(d),
    el('div', { class: 'h-grid' }, slowPathsCard(d), slowTxCard(d)),
    el('div', { class: 'h-grid' }, nodesCard(d), nodeStatsCard(d)),
    el('div', { class: 'h-grid' }, activeCard(d), slowQueriesCard(d)),
    resourcesCard(),
  ].filter(Boolean));
  root.scrollTop = scrollTop;
}

function header(d) {
  const worst = d.checks.filter((c) => c.status === d.overall && d.overall !== 'good').map((c) => c.label.toLowerCase());
  return el('div', { class: 'h-head' },
    el('div', { class: 'h-title' },
      el('h2', {}, 'Instance health'),
      el('span', { class: 'muted small' }, [hostOf(), d.info.ok && d.info.build ? d.info.build : null].filter(Boolean).join(' · '))),
    el('div', { class: `h-overall ${d.overall}` }, statusBadge(d.overall,
      d.overall === 'good' ? 'All checks healthy' : `${STATUS[d.overall].label}: ${worst.join(', ')}`)),
    el('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Time window' }, ...WINDOWS.map(([m, label]) =>
      el('button', { class: m === health.minutes ? 'on' : '', role: 'radio', 'aria-checked': String(m === health.minutes),
        onclick: () => { if (m === health.minutes) return; health.minutes = m; localStorage.setItem('healthWindow', m); health.gen++; health.busy = false; health.data = null; refreshHealth(); } }, label))),
    el('button', { class: 'soft', title: 'Score the instance against platform best practices (⇧⌘U)', onclick: () => commands.scan() }, icon('checklist'), ' Best-practice scan'));
}

function tile(c) {
  const link = TILE_LINKS[c.id];
  const value = !c.ok ? '–' : c.unit === 'ms' ? fmtMs(c.value) : fmtNum(c.value);
  return el('button', { class: `h-tile ${c.status}`, title: c.error ? `Not available: ${c.error}` : link ? 'Open the list on the instance' : '', onclick: link ? () => openPath(link) : null },
    el('span', { class: 'h-tile-label' }, c.label),
    el('span', { class: 'h-tile-value' }, value),
    statusBadge(c.ok ? c.status : 'unknown', c.ok ? undefined : 'Not available'));
}

function card(title, sub, ...body) {
  return el('section', { class: 'card h-card' }, el('div', { class: 'h-card-head' }, el('h3', {}, title), sub ? el('span', { class: 'muted small' }, sub) : null), ...body);
}
const unavailable = (s) => el('p', { class: 'muted small' }, icon('circle-slash'), ` Not available: ${s.error || 'no data'}`);
function table(cols, rows, onRow) {
  if (!rows.length) return el('p', { class: 'muted small' }, 'Nothing to show.');
  return el('div', { class: 'h-table-wrap' }, el('table', { class: 'h-table' },
    el('thead', {}, el('tr', {}, ...cols.map((c) => el('th', { class: c.num ? 'num' : '' }, c.label)))),
    el('tbody', {}, ...rows.map((r) => el('tr', { class: onRow ? 'link' : '', onclick: onRow ? () => onRow(r) : null, title: onRow ? 'Open on the instance' : '' },
      ...cols.map((c) => { const v = c.get(r); return el('td', { class: (c.num ? 'num ' : '') + (c.cls || ''), title: c.title ? c.title(r) : String(v ?? '') }, v ?? ''); }))))));
}

// ---- response time chart: avg vs p95, one axis, legend + direct labels, crosshair tooltip
function chartCard(d) {
  const p = d.perf;
  if (!p.ok) return card('Response time', null, unavailable(p));
  const body = el('div', { class: 'h-chart' });
  const legend = el('div', { class: 'h-legend' },
    el('span', {}, el('i', { style: `background:${SERIES.avg}` }), 'Average'),
    el('span', {}, el('i', { style: `background:${SERIES.p95}` }), '95th percentile'));
  const sub = `${fmtNum(p.count)} transactions${p.truncated ? ` (chart uses the latest ${fmtNum(p.sampled)})` : ''} · median ${fmtMs(p.p50)} · slowest ${fmtMs(p.max)}`;
  const c = card('Response time', sub, legend, body);
  requestAnimationFrame(() => drawChart(body, p.timeline));
  return c;
}
function niceMax(v) {
  if (!v) return 1000;
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  return [1, 2, 2.5, 5, 10].map((m) => m * e).find((x) => x >= v);
}
function drawChart(host, tl) {
  const W = Math.max(320, host.clientWidth), H = 220, m = { l: 52, r: 96, t: 12, b: 26 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const raw = Math.max(0, ...tl.map((b) => b.p95 || 0));
  const step = niceMax(raw / 4 || 250), nTicks = Math.max(1, Math.ceil(raw / step)), max = step * nTicks;
  const x = (i) => m.l + (i / (tl.length - 1)) * iw;
  const y = (v) => m.t + ih - (v / max) * ih;
  const svg = svgEl('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Response time over the selected window: average and 95th percentile' });
  for (let k = 0; k <= nTicks; k++) {
    const v = step * k;
    svg.append(svgEl('line', { x1: m.l, x2: m.l + iw, y1: y(v), y2: y(v), class: k ? 'grid' : 'axis' }),
      svgEl('text', { x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'tick' }, fmtMs(v)));
  }
  const span = Date.parse(tl[tl.length - 1].t) - Date.parse(tl[0].t);
  const fmtTick = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  for (const i of [0, 6, 12, 18, tl.length - 1]) svg.append(svgEl('text', { x: x(i), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === tl.length - 1 ? 'end' : 'middle', class: 'tick' }, fmtTick(tl[i].t)));
  // Lines break where a bucket had no transactions.
  const path = (key) => {
    let dstr = '', pen = false;
    tl.forEach((b, i) => { if (b[key] == null) { pen = false; return; } dstr += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(b[key]).toFixed(1)}`; pen = true; });
    return dstr;
  };
  for (const key of ['p95', 'avg']) {
    svg.append(svgEl('path', { d: path(key), fill: 'none', stroke: SERIES[key], 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    tl.forEach((b, i) => { // lone points (no neighbours) would otherwise be invisible
      if (b[key] != null && tl[i - 1]?.[key] == null && tl[i + 1]?.[key] == null) svg.append(svgEl('circle', { cx: x(i), cy: y(b[key]), r: 3, fill: SERIES[key] }));
    });
  }
  // Direct labels at the last point of each line, nudged apart if they collide.
  const last = (key) => { for (let i = tl.length - 1; i >= 0; i--) if (tl[i][key] != null) return { i, v: tl[i][key] }; return null; };
  const la = last('avg'), lp = last('p95');
  if (la && lp) {
    let ya = y(la.v) + 4, yp = y(lp.v) + 4;
    if (Math.abs(ya - yp) < 14) { const mid = (ya + yp) / 2; yp = mid - 7; ya = mid + 7; }
    svg.append(svgEl('text', { x: m.l + iw + 8, y: yp, class: 'dlabel' }, `p95 ${fmtMs(lp.v)}`), svgEl('text', { x: m.l + iw + 8, y: ya, class: 'dlabel' }, `avg ${fmtMs(la.v)}`));
  }
  // Hover: crosshair + tooltip for the nearest bucket.
  const cross = svgEl('line', { y1: m.t, y2: m.t + ih, class: 'cross', visibility: 'hidden' });
  const dots = ['avg', 'p95'].map((k) => svgEl('circle', { r: 4, fill: SERIES[k], stroke: '#161a21', 'stroke-width': 2, visibility: 'hidden' }));
  svg.append(cross, ...dots);
  const tip = el('div', { class: 'h-tip', hidden: true });
  const hit = svgEl('rect', { x: m.l, y: m.t, width: iw, height: ih, fill: 'transparent' });
  svg.append(hit);
  const bucketMin = Math.round(span / (tl.length - 1) / 60000);
  hit.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(tl.length - 1, Math.round(((e.clientX - r.left - m.l) / iw) * (tl.length - 1))));
    const b = tl[i];
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    ['avg', 'p95'].forEach((k, n) => {
      if (b[k] == null) return dots[n].setAttribute('visibility', 'hidden');
      dots[n].setAttribute('cx', x(i)); dots[n].setAttribute('cy', y(b[k])); dots[n].setAttribute('visibility', 'visible');
    });
    const t0 = new Date(b.t);
    tip.replaceChildren(
      el('b', {}, `${t0.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} – ${new Date(+t0 + bucketMin * 60000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
      el('span', {}, el('i', { style: `background:${SERIES.avg}` }), 'Average', el('em', {}, fmtMs(b.avg))),
      el('span', {}, el('i', { style: `background:${SERIES.p95}` }), '95th percentile', el('em', {}, fmtMs(b.p95))),
      el('span', { class: 'muted' }, `${fmtNum(b.count)} transactions`));
    tip.hidden = false;
    const left = x(i) + 12 + 190 > W ? x(i) - 12 - 190 : x(i) + 12;
    tip.style.left = `${left}px`; tip.style.top = `${m.t}px`;
  });
  hit.addEventListener('mouseleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dots.forEach((n) => n.setAttribute('visibility', 'hidden')); });
  host.replaceChildren(svg, tip);
}

function slowPathsCard(d) {
  const p = d.perf;
  if (!p.ok) return card('Slowest pages', null, unavailable(p));
  return card('Slowest pages', 'by average, seen at least twice', table([
    { label: 'Page', get: (r) => r.path, cls: 'mono ellipsis' },
    { label: 'Hits', get: (r) => fmtNum(r.count), num: true },
    { label: 'Average', get: (r) => fmtMs(r.avg), num: true },
    { label: 'Slowest', get: (r) => fmtMs(r.max), num: true },
  ], p.slowPaths, (r) => openPath(`/syslog_transaction_list.do?sysparm_query=urlSTARTSWITH${encodeURIComponent(r.path)}%5EORDERBYDESCresponse_time`)));
}
function slowTxCard(d) {
  const p = d.perf;
  if (!p.ok) return card('Slowest transactions', null, unavailable(p));
  return card('Slowest transactions', 'where the time went', table([
    { label: 'When', get: (r) => fmtTime(r.sys_created_on) },
    { label: 'Total', get: (r) => fmtMs(r.response_time), num: true },
    { label: 'SQL', get: (r) => fmtMs(r.sql_time), num: true, title: (r) => `${r.sql_count} queries` },
    { label: 'Rules', get: (r) => fmtMs(r.business_rule_time), num: true, title: () => 'Business rule time' },
    { label: 'User', get: (r) => r.sys_created_by, cls: 'ellipsis' },
    { label: 'URL', get: (r) => r.url, cls: 'mono ellipsis' },
  ], p.slowest.slice(0, 10), (r) => sn.openInBrowser('syslog_transaction', r.sys_id)));
}
function nodesCard(d) {
  const n = d.nodes;
  if (!n.ok) return card('Nodes', null, unavailable(n));
  const stale = (r) => Date.now() - Date.parse(String(r.sys_updated_on).replace(' ', 'T') + 'Z') > 5 * 60000;
  return card('Nodes', `${n.rows.length} in the cluster`, table([
    { label: 'Node', get: (r) => r.system_id, cls: 'mono ellipsis' },
    { label: 'Status', get: (r) => statusBadge(r.status !== 'online' ? 'critical' : stale(r) ? 'warning' : 'good', stale(r) && r.status === 'online' ? 'No heartbeat' : r.status || '?') },
    { label: 'Heartbeat', get: (r) => fmtTime(r.sys_updated_on) },
    { label: 'Message', get: (r) => r.most_recent_message, cls: 'ellipsis' },
  ], n.rows, () => openPath('/sys_cluster_state_list.do')));
}
function nodeStatsCard(d) {
  const n = d.node;
  if (!n.ok) return card('This node', 'from xmlstats.do', unavailable(n), el('button', { class: 'soft', onclick: () => openPath('/stats.do') }, icon('link-external'), 'Open stats.do'));
  const s = n.stats, num = (k) => (s[k] != null && !isNaN(parseFloat(s[k])) ? parseFloat(s[k]) : null);
  const used = num('system.memory.in.use'), maxMem = num('system.memory.max');
  const rows = [];
  if (used != null && maxMem) {
    const pct = Math.round((used / maxMem) * 100);
    const st = pct >= 90 ? 'critical' : pct >= 75 ? 'warning' : 'good';
    rows.push(el('div', { class: 'h-meter' },
      el('div', { class: 'h-meter-top' }, el('span', {}, 'Memory'), el('span', {}, `${fmtNum(used)} of ${fmtNum(maxMem)} MB (${pct}%)`), statusBadge(st)),
      el('div', { class: 'h-meter-bar' }, el('div', { style: `width:${Math.min(100, pct)}%;background:${STATUS[st].color}` }))));
  }
  const sems = Object.keys(s).filter((k) => /semaphore/i.test(k) && /available$/.test(k));
  for (const k of sems.slice(0, 4)) {
    const base = k.replace(/\.available$/, ''), avail = num(k), max = num(`${base}.max`), queue = num(`${base}.queue_depth`);
    if (avail == null || !max) continue;
    const busy = max - avail, pct = Math.round((busy / max) * 100);
    const st = queue > 5 || pct >= 100 ? 'critical' : queue > 0 || pct >= 80 ? 'warning' : 'good';
    rows.push(el('div', { class: 'h-meter' },
      el('div', { class: 'h-meter-top' }, el('span', {}, `Semaphores · ${base.split('.').pop()}`), el('span', {}, `${busy} of ${max} busy${queue ? `, ${queue} queued` : ''}`), statusBadge(st)),
      el('div', { class: 'h-meter-bar' }, el('div', { style: `width:${Math.min(100, pct)}%;background:${STATUS[st].color}` }))));
  }
  const facts = [['Sessions', 'servlet.active.sessions'], ['Threads', 'system.threads'], ['Scheduler queue', 'scheduler.queue.length'], ['Up for', 'servlet.uptime']]
    .filter(([, k]) => s[k] != null).map(([label, k]) => el('div', {}, el('span', { class: 'muted small' }, label), el('b', {}, isNaN(s[k]) ? s[k] : fmtNum(s[k]))));
  if (!rows.length && !facts.length) {
    const any = Object.entries(s).slice(0, 12).map(([k, v]) => el('div', {}, el('span', { class: 'muted small' }, k), el('b', {}, v)));
    return card('This node', 'from xmlstats.do', el('div', { class: 'h-facts' }, ...any));
  }
  return card('This node', 'from xmlstats.do; the node that answered', ...rows, el('div', { class: 'h-facts' }, ...facts),
    el('button', { class: 'soft', onclick: () => openPath('/stats.do') }, icon('link-external'), 'Open stats.do'));
}
function activeCard(d) {
  const a = d.active;
  if (!a.ok) return card('Running now', null, unavailable(a));
  const keys = a.rows.length ? Object.keys(a.rows[0]).filter((k) => !/^sys_(?!id$)|^sys_id$/.test(k)).slice(0, 5) : [];
  return card('Running now', `${a.rows.length} active transaction${a.rows.length === 1 ? '' : 's'}`, table(
    keys.map((k) => ({ label: k.replace(/_/g, ' '), get: (r) => r[k], cls: /url|sql/.test(k) ? 'mono ellipsis' : 'ellipsis' })),
    a.rows, () => openPath('/v_cluster_transaction_list.do')));
}
function slowQueriesCard(d) {
  const q = d.slowQueries;
  if (!q.ok) return card('Slow queries', null, unavailable(q));
  return card('Slow queries', 'by total time', table([
    { label: 'Query', get: (r) => r.example, cls: 'mono ellipsis' },
    { label: 'Runs', get: (r) => fmtNum(r.count), num: true },
    { label: 'Average', get: (r) => fmtMs(Number(r.average_execution_time)), num: true },
    { label: 'Total', get: (r) => fmtMs(Number(r.total_execution_time)), num: true },
  ], q.rows, (r) => sn.openInBrowser('sys_query_pattern', r.sys_id)));
}
function resourcesCard() {
  return card('Admin resources', 'open on the instance; most need the admin role',
    el('div', { class: 'h-res' }, ...RESOURCES.map(([group, links]) => el('div', {},
      el('div', { class: 'sub-title' }, group),
      ...links.map(([label, path, desc]) => el('button', { class: 'h-res-link', title: path, onclick: () => openPath(path) },
        el('span', {}, label, ' ', icon('link-external')), el('span', { class: 'muted small' }, desc)))))));
}

// ---------------------------------------------------------------- wiring
commands.health = openHealth;
$('#act-health').addEventListener('click', openHealth);
new ResizeObserver(() => { if (state.active === health.tab && health.data) { const b = $('#health .h-chart'); if (b) drawChart(b, health.data.perf.timeline); } }).observe($('#health'));
hooks.activate.push((tab) => {
  if (tab !== health.tab) { clearTimeout(health.timer); return; }
  if (!health.data || Date.now() - Date.parse(health.data.at) > REFRESH_MS) refreshHealth(); else { renderHealth(); schedule(); }
});
hooks.close.push((tab) => { if (tab === health.tab) { clearTimeout(health.timer); health.tab = null; health.gen++; health.busy = false; } });
hooks.connect.push(() => { health.data = null; health.gen++; health.busy = false; if (health.tab && state.active === health.tab) refreshHealth(); });
hooks.disconnect.push(() => { health.data = null; health.gen++; clearTimeout(health.timer); if (health.tab) renderHealth(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.active === health.tab && health.data && Date.now() - Date.parse(health.data.at) > REFRESH_MS) refreshHealth(); });
