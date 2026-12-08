// Instance health snapshot for administrators: response times, queues, nodes, errors, slow spots.
// Every section is fetched independently; one unreadable table doesn't sink the rest.

const since = (minutes) => `sys_created_on>=javascript:gs.minutesAgoStart(${minutes})`;
const WINDOWS = [15, 60, 240, 1440];

// Thresholds for the status badges. Generous on purpose: they flag trouble, not noise.
const LIMITS = {
  avgResponse: [1500, 4000],     // ms, average server response
  p95Response: [5000, 12000],    // ms
  errors: [50, 500],             // syslog errors in the window
  schedulerOverdue: [25, 200],   // ready jobs more than a minute late
  eventsReady: [1000, 10000],
  emailReady: [200, 2000],
  eccReady: [500, 5000],
};
const level = (v, [warn, bad]) => (v == null || isNaN(v) ? 'unknown' : v >= bad ? 'critical' : v >= warn ? 'warning' : 'good');

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
const pathOf = (url) => String(url || '').split('?')[0] || '(unknown)';

async function section(fn) {
  try { return { ok: true, ...(await fn()) }; } catch (err) { return { ok: false, error: err.message }; }
}

async function snapshot(c, { minutes = 60 } = {}) {
  minutes = WINDOWS.includes(Number(minutes)) ? Number(minutes) : 60;
  const q = since(minutes);
  const [info, transactions, txStats, errors, nodes, scheduler, events, email, ecc, active, node, slowQueries] = await Promise.all([
    section(async () => {
      const rows = await c.api('/api/now/table/sys_properties', { query: { sysparm_query: 'nameINglide.buildtag,glide.war,instance_name', sysparm_fields: 'name,value', sysparm_limit: 5 } });
      const p = Object.fromEntries(rows.map((r) => [r.name, r.value]));
      return { build: p['glide.buildtag'] || p['glide.war'] || null, name: p.instance_name || null };
    }),
    // A sample of recent transactions for percentiles, the timeline and the slowest lists.
    section(async () => {
      const rows = await c.api('/api/now/table/syslog_transaction', {
        query: { sysparm_query: `${q}^ORDERBYDESCsys_created_on`, sysparm_fields: 'sys_id,sys_created_on,sys_created_by,url,type,response_time,sql_time,sql_count,business_rule_time', sysparm_limit: 2000 },
      });
      return { rows: rows.map((r) => ({ ...r, response_time: Number(r.response_time) || 0, sql_time: Number(r.sql_time) || 0, business_rule_time: Number(r.business_rule_time) || 0, sql_count: Number(r.sql_count) || 0 })) };
    }),
    section(() => c.aggregate('syslog_transaction', q, { avg: ['response_time'], max: ['response_time'] })),
    section(() => c.aggregate('syslog', `${q}^level=2`)),
    section(async () => ({
      rows: await c.api('/api/now/table/sys_cluster_state', { query: { sysparm_fields: 'system_id,status,node_type,schedulers,most_recent_message,sys_updated_on', sysparm_limit: 50 } }),
    })),
    section(async () => ({
      overdue: (await c.aggregate('sys_trigger', 'state=0^next_action<javascript:gs.minutesAgoStart(1)')).count,
      running: (await c.aggregate('sys_trigger', 'state=1')).count,
    })),
    section(async () => ({ ready: (await c.aggregate('sysevent', 'state=ready')).count })),
    section(async () => ({ ready: (await c.aggregate('sys_email', 'type=send-ready')).count })),
    section(async () => ({ ready: (await c.aggregate('ecc_queue', 'queue=output^state=ready')).count })),
    section(async () => ({
      rows: await c.api('/api/now/table/v_cluster_transaction', { query: { sysparm_limit: 25, sysparm_display_value: 'true', sysparm_exclude_reference_link: 'true' } }),
    })),
    section(async () => ({ stats: await c.xmlStats() })),
    section(async () => ({
      rows: await c.api('/api/now/table/sys_query_pattern', {
        query: { sysparm_query: 'ORDERBYDESCtotal_execution_time', sysparm_fields: 'sys_id,example,count,total_execution_time,average_execution_time,last_sighting', sysparm_limit: 10 },
      }),
    })),
  ]);

  // Derived numbers from the transaction sample.
  let perf = { ok: false, error: transactions.error };
  if (transactions.ok) {
    const rows = transactions.rows;
    const times = rows.map((r) => r.response_time).sort((a, b) => a - b);
    const bucketMs = (minutes * 60000) / 24;
    const now = Date.now(), start = now - minutes * 60000;
    const buckets = Array.from({ length: 24 }, (_, i) => ({ t: new Date(start + i * bucketMs).toISOString(), times: [] }));
    for (const r of rows) {
      const t = Date.parse(String(r.sys_created_on).replace(' ', 'T') + 'Z');
      const i = Math.floor((t - start) / bucketMs);
      if (i >= 0 && i < 24) buckets[i].times.push(r.response_time);
    }
    const byPath = new Map();
    for (const r of rows) {
      const k = pathOf(r.url);
      const e = byPath.get(k) || { path: k, count: 0, total: 0, max: 0 };
      e.count++; e.total += r.response_time; e.max = Math.max(e.max, r.response_time);
      byPath.set(k, e);
    }
    perf = {
      ok: true,
      sampled: rows.length,
      truncated: rows.length >= 2000,
      count: txStats.ok ? txStats.count : rows.length,
      avg: txStats.ok && txStats.avg.response_time ? Math.round(txStats.avg.response_time) : (times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null),
      max: txStats.ok && txStats.max.response_time ? txStats.max.response_time : times[times.length - 1] ?? null,
      p50: percentile(times, 50), p95: percentile(times, 95),
      timeline: buckets.map((b) => {
        const s = b.times.sort((a, z) => a - z);
        return { t: b.t, count: s.length, avg: s.length ? Math.round(s.reduce((a, z) => a + z, 0) / s.length) : null, p95: percentile(s, 95) };
      }),
      slowest: [...rows].sort((a, b) => b.response_time - a.response_time).slice(0, 15),
      slowPaths: [...byPath.values()].map((e) => ({ ...e, avg: Math.round(e.total / e.count) })).filter((e) => e.count >= 2).sort((a, b) => b.avg - a.avg).slice(0, 10),
    };
  }

  const checks = [
    { id: 'avg', label: 'Average response', value: perf.avg, unit: 'ms', status: level(perf.avg, LIMITS.avgResponse), ok: perf.ok },
    { id: 'p95', label: '95th percentile', value: perf.p95, unit: 'ms', status: level(perf.p95, LIMITS.p95Response), ok: perf.ok },
    { id: 'errors', label: 'Errors in log', value: errors.ok ? errors.count : null, status: level(errors.ok ? errors.count : null, LIMITS.errors), ok: errors.ok, error: errors.error },
    { id: 'scheduler', label: 'Late scheduled jobs', value: scheduler.ok ? scheduler.overdue : null, status: level(scheduler.ok ? scheduler.overdue : null, LIMITS.schedulerOverdue), ok: scheduler.ok, error: scheduler.error },
    { id: 'events', label: 'Events waiting', value: events.ok ? events.ready : null, status: level(events.ok ? events.ready : null, LIMITS.eventsReady), ok: events.ok, error: events.error },
    { id: 'email', label: 'Emails waiting', value: email.ok ? email.ready : null, status: level(email.ok ? email.ready : null, LIMITS.emailReady), ok: email.ok, error: email.error },
    { id: 'ecc', label: 'MID server queue', value: ecc.ok ? ecc.ready : null, status: level(ecc.ok ? ecc.ready : null, LIMITS.eccReady), ok: ecc.ok, error: ecc.error },
  ];
  const worst = checks.some((x) => x.status === 'critical') ? 'critical' : checks.some((x) => x.status === 'warning') ? 'warning' : 'good';

  return {
    at: new Date().toISOString(), minutes, instance: c.base, info, overall: worst, checks, perf,
    nodes, scheduler, active, node, slowQueries, limits: LIMITS,
  };
}

// Compact version for the assistant: the numbers and the worst offenders, no raw samples.
function summary(s) {
  const pick = (r) => ({ when: r.sys_created_on, ms: r.response_time, sql_ms: r.sql_time, rules_ms: r.business_rule_time, sql_count: r.sql_count, user: r.sys_created_by, url: String(r.url || '').slice(0, 200) });
  const nodeStats = s.node.ok ? Object.fromEntries(Object.entries(s.node.stats).filter(([k]) => /memory|semaphore|session|thread|transaction|uptime|started|scheduler/i.test(k)).slice(0, 40)) : { error: s.node.error };
  return {
    instance: s.instance, window_minutes: s.minutes, build: s.info.ok ? s.info.build : null, overall: s.overall,
    checks: s.checks.map(({ label, value, unit, status, error }) => ({ label, value, unit, status, ...(error ? { error } : {}) })),
    response_times: s.perf.ok ? { transactions: s.perf.count, avg_ms: s.perf.avg, p50_ms: s.perf.p50, p95_ms: s.perf.p95, max_ms: s.perf.max, sampled: s.perf.sampled } : { error: s.perf.error },
    slowest_transactions: s.perf.ok ? s.perf.slowest.slice(0, 10).map(pick) : [],
    slowest_paths: s.perf.ok ? s.perf.slowPaths : [],
    nodes: s.nodes.ok ? s.nodes.rows : { error: s.nodes.error },
    node_stats: nodeStats,
    active_transactions: s.active.ok ? s.active.rows.slice(0, 15) : { error: s.active.error },
    slow_queries: s.slowQueries.ok ? s.slowQueries.rows.map((r) => ({ ...r, example: String(r.example || '').slice(0, 300) })) : { error: s.slowQueries.error },
  };
}

module.exports = { snapshot, summary, WINDOWS, LIMITS };
