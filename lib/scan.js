// Best-practice health scan: read-only checks of an instance against ServiceNow platform guidance
// (performance, security hardening, upgradeability, code quality, operations), scored 0–100.
// Every check is one or two REST reads; a check the user can't read is "not available", never a failure.
const monitor = require('./monitor');

const CATEGORIES = [
  { id: 'performance', label: 'Performance', icon: 'dashboard' },
  { id: 'security', label: 'Security', icon: 'shield' },
  { id: 'code', label: 'Code quality', icon: 'code' },
  { id: 'upgrade', label: 'Upgradeability', icon: 'arrow-circle-up' },
  { id: 'operations', label: 'Operations', icon: 'pulse' },
];
const SEVERITY = { critical: 10, high: 6, medium: 3, low: 1 };
const daysAgo = (n) => `javascript:gs.daysAgoStart(${n})`;

// ---- check builders --------------------------------------------------------------------
// Count records; warn/fail at thresholds. Optional evidence: the first matching records.
function count({ table, query, warn = 1, fail = Infinity, unit = 'records', evidence, scriptTable }) {
  return async (c) => {
    const n = (await c.aggregate(table, query)).count;
    const status = n >= fail ? 'fail' : n >= warn ? 'warn' : 'pass';
    const out = { status, value: n, unit };
    if (evidence && n > 0 && status !== 'pass') {
      try {
        const rows = await c.api(`/api/now/table/${table}`, { query: { sysparm_query: query, sysparm_fields: `sys_id,${evidence}`, sysparm_limit: 10, sysparm_display_value: 'true', sysparm_exclude_reference_link: 'true' } });
        out.evidence = rows.map((r) => ({ table, sys_id: r.sys_id, name: r[evidence.split(',')[0]] || r.sys_id, openable: !!scriptTable }));
      } catch { /* evidence is optional */ }
    }
    return out;
  };
}
// Several script tables searched for one risky pattern.
function pattern({ tables, like, warn = 1, fail = 10 }) {
  return async (c) => {
    let total = 0;
    const evidence = [];
    const per = [];
    for (const table of tables) {
      const query = `active=true^${like.map((l, i) => `${i ? '^OR' : ''}scriptLIKE${l}`).join('')}`;
      let n;
      try { n = (await c.aggregate(table, query)).count; } catch { continue; }
      total += n;
      if (n) per.push(`${table}: ${n}`);
      if (n && evidence.length < 12) {
        try {
          const rows = await c.api(`/api/now/table/${table}`, { query: { sysparm_query: query, sysparm_fields: 'sys_id,name', sysparm_limit: 12 - evidence.length } });
          evidence.push(...rows.map((r) => ({ table, sys_id: r.sys_id, name: r.name || r.sys_id, openable: true })));
        } catch { /* optional */ }
      }
    }
    return { status: total >= fail ? 'fail' : total >= warn ? 'warn' : 'pass', value: total, unit: 'scripts', detail: per.join(', '), evidence };
  };
}
// A system property compared with the recommended value. Not set → the platform default applies.
function property(name, ok, recommended) {
  return async (c, ctx) => {
    const p = ctx.props[name];
    if (p == null) return { status: 'info', value: 'not set', detail: `Not set, so the platform default applies. Recommended: ${recommended}.` };
    return { status: ok(String(p).trim()) ? 'pass' : 'fail', value: String(p).slice(0, 60), detail: `Recommended: ${recommended}.` };
  };
}
const bool = (v) => v.toLowerCase() === 'true';

const HARDENING = [
  ['glide.security.use_csrf_token', bool, 'true', 'high', 'CSRF protection is on', 'Turns on anti-CSRF tokens for form submissions. Without it, a malicious page can submit forms as a logged-in user.'],
  ['glide.script.use.sandbox', bool, 'true', 'high', 'Client-callable scripts run in the script sandbox', 'Restricts what client-callable script includes and filters can run, limiting script injection from the browser.'],
  ['glide.login.no_blank_password', bool, 'true', 'high', 'Blank passwords are refused', 'Stops accounts with an empty password from logging in.'],
  ['glide.sm.default_mode', (v) => v.toLowerCase() === 'deny', 'deny', 'medium', 'Default-deny for tables without ACLs', 'With High Security Settings, tables with no matching ACL are denied instead of allowed.'],
  ['glide.security.file.mime_type.validation', bool, 'true', 'medium', 'Attachment MIME types are validated', 'Checks that an upload\'s content matches its extension, blocking disguised executables.'],
  ['glide.ui.escape_text', bool, 'true', 'medium', 'Text is HTML-escaped in the UI', 'Escapes user-supplied text in forms and lists to prevent stored cross-site scripting.'],
  ['glide.cookies.http_only', bool, 'true', 'medium', 'Session cookies are HttpOnly', 'Prevents scripts in the page from reading the session cookie.'],
  ['glide.ui.session_timeout', (v) => Number(v) > 0 && Number(v) <= 30, '30 minutes or less', 'low', 'Idle sessions time out', 'Shorter idle timeouts limit the exposure of unattended sessions.'],
];

// ---- the checks ------------------------------------------------------------------------
const CHECKS = [
  // Performance
  { id: 'perf.avg', category: 'performance', severity: 'high', title: 'Average server response time', run: async (c, ctx) => {
    const p = ctx.health?.perf;
    if (!p?.ok || p.avg == null) return { status: 'na', detail: p?.error || 'No transactions in the last hour' };
    return { status: p.avg >= 4000 ? 'fail' : p.avg >= 1500 ? 'warn' : 'pass', value: p.avg, unit: 'ms', detail: `${p.count} transactions in the last hour` };
  }, recommendation: 'Keep average server response under 1.5 s. Look at the slowest pages and transactions in the Health dashboard, then the business rules and queries they run.', link: '/syslog_transaction_list.do?sysparm_query=ORDERBYDESCresponse_time' },
  { id: 'perf.p95', category: 'performance', severity: 'medium', title: '95th-percentile response time', run: async (c, ctx) => {
    const p = ctx.health?.perf;
    if (!p?.ok || p.p95 == null) return { status: 'na', detail: p?.error || 'No transactions in the last hour' };
    return { status: p.p95 >= 12000 ? 'fail' : p.p95 >= 5000 ? 'warn' : 'pass', value: p.p95, unit: 'ms' };
  }, recommendation: 'The slowest 5% of requests should finish within 5 s. Long tails usually come from unindexed queries, synchronous integrations or heavy list/report pages.', link: '/syslog_transaction_list.do?sysparm_query=ORDERBYDESCresponse_time' },
  { id: 'perf.slow_queries', category: 'performance', severity: 'medium', title: 'Slow SQL query patterns (over 5 s on average)', run: count({ table: 'sys_query_pattern', query: 'average_execution_time>5000', warn: 1, fail: 10, unit: 'patterns' }),
    recommendation: 'Add indexes for the slow patterns (Slow Queries › Suggest index), or filter on indexed fields. Avoid CONTAINS / LIKE searches on large tables.', link: '/sys_query_pattern_list.do?sysparm_query=average_execution_time%3E5000%5EORDERBYDESCaverage_execution_time' },
  { id: 'perf.query_rules', category: 'performance', severity: 'low', title: 'Query business rules', run: count({ table: 'sys_script', query: 'active=true^action_query=true', warn: 25, fail: 60, unit: 'rules', evidence: 'name,collection', scriptTable: true }),
    recommendation: 'Query business rules run on every list, report and API read of their table. Keep them few and cheap, or use ACLs / data filtration instead.', link: '/sys_script_list.do?sysparm_query=active%3Dtrue%5Eaction_query%3Dtrue' },
  { id: 'perf.current_update', category: 'performance', severity: 'high', title: 'current.update() in business rules', run: pattern({ tables: ['sys_script'], like: ['current.update()'], warn: 1, fail: 6 }),
    recommendation: 'Calling current.update() in a business rule re-runs every rule on the record and can recurse. In before rules just set fields; in after rules use a separate GlideRecord, or move the logic to a before rule.', link: '/sys_script_list.do?sysparm_query=active%3Dtrue%5EscriptLIKEcurrent.update()' },
  { id: 'perf.sync_client', category: 'performance', severity: 'high', title: 'Synchronous server calls from client scripts', run: pattern({ tables: ['sys_script_client', 'catalog_script_client'], like: ['getXMLWait', 'new GlideRecord', '.getReference('], warn: 1, fail: 10 }),
    recommendation: 'Synchronous GlideAjax (getXMLWait), client-side GlideRecord and getReference() without a callback freeze the browser. Use GlideAjax with getXMLAnswer, or g_scratchpad from a display business rule.', link: '/sys_script_client_list.do?sysparm_query=active%3Dtrue%5EscriptLIKEgetXMLWait%5EORscriptLIKEnew%20GlideRecord' },
  { id: 'perf.sleep', category: 'performance', severity: 'medium', title: 'gs.sleep() in server scripts', run: pattern({ tables: ['sys_script', 'sys_script_include', 'sysauto_script'], like: ['gs.sleep('], warn: 1, fail: 5 }),
    recommendation: 'gs.sleep() holds a worker thread doing nothing. Use scheduled jobs, events or Flow Designer waits instead.', link: '/sys_script_include_list.do?sysparm_query=active%3Dtrue%5EscriptLIKEgs.sleep(' },

  // Security
  ...HARDENING.map(([name, ok, rec, severity, title, why]) => ({
    id: `sec.${name}`, category: 'security', severity, title, property: name, run: property(name, ok, rec),
    recommendation: `${why} Set ${name} to ${rec} (System Properties; see also the Instance Security Center).`, link: `/sys_properties_list.do?sysparm_query=name%3D${encodeURIComponent(name)}`,
  })),
  { id: 'sec.admins', category: 'security', severity: 'medium', title: 'Active users with the admin role', run: async (c) => {
    const rows = await c.api('/api/now/table/sys_user_has_role', { query: { sysparm_query: 'role.name=admin^user.active=true^state=active', sysparm_fields: 'user', sysparm_limit: 1000 } });
    const n = new Set(rows.map((r) => (typeof r.user === 'object' ? r.user.value : r.user))).size;
    return { status: n > 25 ? 'fail' : n > 10 ? 'warn' : 'pass', value: n, unit: 'users' };
  }, recommendation: 'Limit admin to a small group. Give developers and support staff narrower roles, and review admin grants regularly.', link: '/sys_user_has_role_list.do?sysparm_query=role.name%3Dadmin%5Euser.active%3Dtrue' },
  { id: 'sec.unauth_rest', category: 'security', severity: 'high', title: 'Scripted REST resources without authentication', run: count({ table: 'sys_ws_operation', query: 'active=true^requires_authentication=false', warn: 1, fail: 5, unit: 'resources', evidence: 'name,web_service_definition', scriptTable: true }),
    recommendation: 'Every scripted REST resource should require authentication unless it is deliberately public, and then it should expose nothing sensitive.', link: '/sys_ws_operation_list.do?sysparm_query=active%3Dtrue%5Erequires_authentication%3Dfalse' },
  { id: 'sec.public_si', category: 'security', severity: 'medium', title: 'Script includes callable without login', run: count({ table: 'sys_script_include', query: 'active=true^client_callable=true^sandbox_callable=true', warn: 1, fail: 10, unit: 'script includes', evidence: 'name', scriptTable: true }),
    recommendation: 'Public (sandbox-callable) script includes can be called by anyone who can reach the instance. Make sure each one checks access and returns nothing sensitive.', link: '/sys_script_include_list.do?sysparm_query=active%3Dtrue%5Eclient_callable%3Dtrue' },
  { id: 'sec.eval', category: 'security', severity: 'high', title: 'eval() / GlideEvaluator in scripts', run: pattern({ tables: ['sys_script', 'sys_script_include', 'sys_ws_operation'], like: ['eval('], warn: 1, fail: 5 }),
    recommendation: 'eval() on data that a user can influence is code injection. Replace it with explicit logic or JSON.parse().', link: '/sys_script_include_list.do?sysparm_query=active%3Dtrue%5EscriptLIKEeval(' },

  // Code quality
  { id: 'code.row_count', category: 'code', severity: 'medium', title: 'getRowCount() used to count records', run: pattern({ tables: ['sys_script', 'sys_script_include', 'sysauto_script', 'sys_ws_operation'], like: ['getRowCount()'], warn: 3, fail: 20 }),
    recommendation: 'getRowCount() reads every matching row. Use GlideAggregate with COUNT, or setLimit(1) when you only need to know whether a record exists.', link: '/sys_script_include_list.do?sysparm_query=active%3Dtrue%5EscriptLIKEgetRowCount()' },
  { id: 'code.dom', category: 'code', severity: 'medium', title: 'DOM manipulation in client scripts', run: pattern({ tables: ['sys_script_client', 'catalog_script_client'], like: ['document.getElementById', 'gel(', '$j(', 'jQuery('], warn: 1, fail: 10 }),
    recommendation: 'Direct DOM access breaks in the Service Portal and Workspaces and on upgrades. Use the g_form API (setDisplay, setVisible, addDecoration…).', link: '/sys_script_client_list.do?sysparm_query=active%3Dtrue%5EscriptLIKEdocument.getElementById%5EORscriptLIKEgel(' },
  { id: 'code.gs_log', category: 'code', severity: 'low', title: 'gs.log() calls', run: pattern({ tables: ['sys_script', 'sys_script_include'], like: ['gs.log('], warn: 25, fail: 100 }),
    recommendation: 'gs.log() isn\'t available in scoped apps and floods the system log. Use gs.info/gs.warn/gs.error (or gs.debug with a property) and remove debug logging before release.', link: '/sys_script_include_list.do?sysparm_query=active%3Dtrue%5EscriptLIKEgs.log(' },
  { id: 'code.hardcoded_instance', category: 'code', severity: 'low', title: 'Hard-coded instance URLs', run: pattern({ tables: ['sys_script', 'sys_script_include', 'sys_script_client', 'sysauto_script'], like: ['.service-now.com'], warn: 1, fail: 10 }),
    recommendation: 'Hard-coded instance URLs break after clones. Use gs.getProperty(\'glide.servlet.uri\') or a system property.', link: '/sys_script_include_list.do?sysparm_query=active%3Dtrue%5EscriptLIKE.service-now.com' },

  // Upgradeability
  { id: 'upg.skipped', category: 'upgrade', severity: 'medium', title: 'Skipped upgrade changes not reviewed', run: count({ table: 'sys_upgrade_history_log', query: 'disposition=4^resolution_status=not_reviewed', warn: 1, fail: 200, unit: 'records' }),
    recommendation: 'Review skipped records after every upgrade (Upgrade Center › Upgrade History): revert to base where the customization is no longer needed, or merge.', link: '/sys_upgrade_history_log_list.do?sysparm_query=disposition%3D4%5Eresolution_status%3Dnot_reviewed' },
  { id: 'upg.default_set', category: 'upgrade', severity: 'medium', title: 'Customizations captured in the Default update set (90 days)', run: count({ table: 'sys_update_xml', query: `update_set.name=Default^sys_created_on>=${daysAgo(90)}`, warn: 1, fail: 50, unit: 'changes' }),
    recommendation: 'Changes in Default can\'t be moved between instances cleanly. Work in named update sets (or scoped apps) and move stray changes out of Default.', link: '/sys_update_xml_list.do?sysparm_query=update_set.name%3DDefault%5EORDERBYDESCsys_created_on' },
  { id: 'upg.stale_sets', category: 'upgrade', severity: 'low', title: 'Update sets in progress for more than 30 days', run: count({ table: 'sys_update_set', query: `state=in progress^sys_updated_on<${daysAgo(30)}`, warn: 5, fail: 25, unit: 'update sets', evidence: 'name,sys_updated_by' }),
    recommendation: 'Close or merge abandoned update sets. Old open sets cause collisions and get promoted by mistake.', link: '/sys_update_set_list.do?sysparm_query=state%3Din%20progress%5EORDERBYsys_updated_on' },
  { id: 'upg.global', category: 'upgrade', severity: 'low', title: 'Custom script includes in the global scope (90 days)', run: count({ table: 'sys_script_include', query: `sys_scope=global^sys_created_on>=${daysAgo(90)}^sys_created_by!=system`, warn: 10, fail: 50, unit: 'script includes', evidence: 'name', scriptTable: true }),
    recommendation: 'Build new functionality in scoped applications: they isolate code, survive upgrades better and can be moved as a unit.', link: '/sys_script_include_list.do?sysparm_query=sys_scope%3Dglobal%5EORDERBYDESCsys_created_on' },

  // Operations
  { id: 'ops.errors', category: 'operations', severity: 'medium', title: 'Errors in the system log (24 h)', run: count({ table: 'syslog', query: `level=2^sys_created_on>=${daysAgo(1)}`, warn: 500, fail: 5000, unit: 'errors' }),
    recommendation: 'Group the errors by source and fix the noisiest scripts first. A quiet log makes real problems visible.', link: '/syslog_list.do?sysparm_query=level%3D2%5EORDERBYDESCsys_created_on' },
  { id: 'ops.scheduler', category: 'operations', severity: 'medium', title: 'Scheduled jobs running late', run: async (c, ctx) => {
    const s = ctx.health?.scheduler;
    if (!s?.ok) return { status: 'na', detail: s?.error };
    return { status: s.overdue >= 200 ? 'fail' : s.overdue >= 25 ? 'warn' : 'pass', value: s.overdue, unit: 'jobs' };
  }, recommendation: 'A backlog of late jobs means workers are saturated. Find long-running jobs (sys_trigger, Active transactions) and spread heavy jobs over time.', link: '/sys_trigger_list.do?sysparm_query=state%3D0%5Enext_action%3Cjavascript%3Ags.minutesAgoStart(1)' },
  { id: 'ops.events', category: 'operations', severity: 'medium', title: 'Event queue backlog', run: count({ table: 'sysevent', query: 'state=ready', warn: 1000, fail: 10000, unit: 'events' }),
    recommendation: 'A growing event backlog delays notifications and script actions. Check for event storms and slow script actions.', link: '/sysevent_list.do?sysparm_query=state%3Dready' },
  { id: 'ops.email_failed', category: 'operations', severity: 'medium', title: 'Emails that failed to send (7 days)', run: count({ table: 'sys_email', query: `type=send-failed^sys_created_on>=${daysAgo(7)}`, warn: 1, fail: 50, unit: 'emails' }),
    recommendation: 'Check the SMTP account and the failed emails\' error strings (Email Diagnostics).', link: '/sys_email_list.do?sysparm_query=type%3Dsend-failed%5EORDERBYDESCsys_created_on' },
  { id: 'ops.flows', category: 'operations', severity: 'medium', title: 'Flows that ended in error (7 days)', run: count({ table: 'sys_flow_context', query: `state=ERROR^sys_created_on>=${daysAgo(7)}`, warn: 5, fail: 50, unit: 'flows', evidence: 'name' }),
    recommendation: 'Open the failed executions in Flow Designer, fix the failing step and add error handling to the flow.', link: '/sys_flow_context_list.do?sysparm_query=state%3DERROR%5EORDERBYDESCsys_created_on' },
  { id: 'ops.mid', category: 'operations', severity: 'high', title: 'MID servers that are not up', run: count({ table: 'ecc_agent', query: 'status!=Up', warn: 1, fail: 2, unit: 'MID servers', evidence: 'name,status' }),
    recommendation: 'Discovery, integrations and Orchestration stop when MID servers are down. Restart them and check their logs and host resources.', link: '/ecc_agent_list.do?sysparm_query=status!%3DUp' },
  { id: 'ops.nodes', category: 'operations', severity: 'high', title: 'Application nodes not online', run: async (c, ctx) => {
    const n = ctx.health?.nodes;
    if (!n?.ok) return { status: 'na', detail: n?.error };
    const down = n.rows.filter((r) => String(r.status).toLowerCase() !== 'online');
    return { status: down.length ? 'fail' : 'pass', value: down.length, unit: 'nodes', detail: `${n.rows.length} nodes` };
  }, recommendation: 'An offline node means less capacity and possible failed jobs. Raise it with ServiceNow support if it doesn\'t recover.', link: '/sys_cluster_state_list.do' },
];

// ---- running and scoring ---------------------------------------------------------------
async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

const VALUE = { pass: 1, warn: 0.5, fail: 0 };
function score(checks) {
  let got = 0, max = 0;
  for (const c of checks) {
    if (!(c.status in VALUE)) continue;
    const w = SEVERITY[c.severity] || 1;
    max += w; got += w * VALUE[c.status];
  }
  return max ? Math.round((got / max) * 100) : null;
}
const grade = (s) => (s == null ? 'unknown' : s >= 85 ? 'good' : s >= 60 ? 'warning' : 'critical');

async function run(c, { onProgress } = {}) {
  const started = Date.now();
  const [health, props] = await Promise.all([
    monitor.snapshot(c, { minutes: 60 }).catch((err) => ({ error: err.message })),
    c.api('/api/now/table/sys_properties', { query: { sysparm_query: `nameIN${[...HARDENING.map((h) => h[0]), 'glide.buildtag', 'glide.war'].join(',')}`, sysparm_fields: 'name,value', sysparm_limit: 50 } })
      .then((rows) => Object.fromEntries(rows.map((r) => [r.name, r.value]))).catch(() => ({})),
  ]);
  const ctx = { health, props };
  let done = 0;
  const results = await pool(CHECKS, 6, async (chk) => {
    let r;
    try { r = await chk.run(c, ctx); } catch (err) { r = { status: 'na', detail: /403|not allowed|ACL|denied/i.test(err.message) ? 'No read access to this table' : err.message.slice(0, 200) }; }
    onProgress?.(++done, CHECKS.length);
    const { run: _run, ...def } = chk;
    return { ...def, ...r };
  });
  const categories = CATEGORIES.map((cat) => {
    const list = results.filter((r) => r.category === cat.id);
    const s = score(list);
    return { ...cat, score: s, grade: grade(s), counts: tally(list) };
  });
  const overall = score(results);
  return {
    at: new Date().toISOString(), ms: Date.now() - started, instance: c.base, user: c.username,
    build: props['glide.buildtag'] || props['glide.war'] || null,
    score: overall, grade: grade(overall), counts: tally(results), categories, checks: results,
  };
}
function tally(list) {
  const t = { pass: 0, warn: 0, fail: 0, info: 0, na: 0 };
  for (const r of list) t[r.status] = (t[r.status] || 0) + 1;
  return t;
}

// Compact form for the assistant and the AI summary.
function brief(s) {
  return {
    instance: s.instance, scanned_at: s.at, build: s.build, score: s.score, grade: s.grade,
    categories: s.categories.map((c) => ({ category: c.label, score: c.score, ...c.counts })),
    findings: s.checks.filter((r) => r.status === 'fail' || r.status === 'warn').sort((a, b) => SEVERITY[b.severity] - SEVERITY[a.severity])
      .map((r) => ({ id: r.id, status: r.status, severity: r.severity, category: r.category, title: r.title, value: r.value, unit: r.unit, detail: r.detail, recommendation: r.recommendation, examples: (r.evidence || []).slice(0, 5).map((e) => `${e.table}:${e.name}`) })),
    not_available: s.checks.filter((r) => r.status === 'na').map((r) => `${r.title}: ${r.detail || ''}`),
  };
}

module.exports = { run, brief, CATEGORIES, SEVERITY, CHECKS };
