/* ServiceNow best-practice rules. Pure functions: no DOM, no Monaco.
   analyzeScript(text, ctx) -> [{ rule, severity, title, advice, start, end, fix? }]
   ctx: { kind: 'server' | 'client', table, field }
   Offsets are character positions in text; fix = { start, end, text } replaces that range. */
'use strict';

// Replace comments and string contents with spaces (newlines kept) so rules only see code.
function maskCode(src) {
  const out = src.split('');
  let i = 0;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? src.length : e; blank(i, end); i = end; }
    else if (c === '/' && n === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? src.length : e + 2; blank(i, end); i = end; }
    else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; else if (src[j] === '\n' && c !== '`') break; j++; }
      blank(i + 1, j); i = j + 1;
    } else i++;
  }
  return out.join('');
}

function matchBrace(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) return i;
  }
  return code.length;
}

const lineStartOf = (text, off) => text.lastIndexOf('\n', off - 1) + 1;
const indentAt = (text, off) => /^[ \t]*/.exec(text.slice(lineStartOf(text, off)))[0];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const RULES = [
  // ---------------- server side ----------------
  {
    id: 'gs-log', kind: 'server', severity: 'low',
    title: 'Use gs.info / gs.warn / gs.error instead of gs.log',
    advice: 'gs.log() is not available in scoped applications and writes without a log level. gs.info(), gs.warn() and gs.error() work everywhere and make logs filterable by level.',
    find: ({ code }) => [...code.matchAll(/\bgs\.log\s*\(/g)].map((m) => ({ start: m.index, end: m.index + 6, fix: { start: m.index, end: m.index + 6, text: 'gs.info' } })),
  },
  {
    id: 'console-server', kind: 'server', severity: 'medium',
    title: 'console is not available on the server',
    advice: 'Server-side scripts have no console object; the line will throw. Log with gs.info() instead.',
    find: ({ code }) => [...code.matchAll(/\bconsole\.(log|info|warn|error|debug)\s*\(/g)].map((m) => ({ start: m.index, end: m.index + 7 + m[1].length + 1, fix: { start: m.index, end: m.index + 8 + m[1].length, text: m[1] === 'error' || m[1] === 'warn' ? `gs.${m[1]}` : 'gs.info' } })),
  },
  {
    id: 'current-update', kind: 'server', tables: ['sys_script'], severity: 'high',
    title: 'Avoid current.update() in business rules',
    advice: 'current.update() saves the record again, which re-runs every business rule on it and can loop. In a before rule, just set the fields — the platform saves them. In an after rule, change other records with their own GlideRecord, or move the field change into a before rule.',
    find: ({ code }) => [...code.matchAll(/\bcurrent\.update\s*\(/g)].map((m) => ({ start: m.index, end: m.index + 14 })),
  },
  {
    id: 'query-in-loop', kind: 'server', severity: 'high',
    title: 'Database query inside a loop',
    advice: 'Querying once per row of another query (the N+1 pattern) multiplies database calls. Collect the values first and query once with addQuery(field, "IN", list), use a dot-walked field, or use GlideAggregate.',
    find: ({ code }) => {
      const out = [];
      for (const loop of code.matchAll(/\b(while\s*\(\s*\w+\.next\s*\(\s*\)\s*\)|for\s*\([^)]*\))\s*\{/g)) {
        const open = loop.index + loop[0].length - 1;
        const body = code.slice(open, matchBrace(code, open));
        for (const q of body.matchAll(/new\s+Glide(Record|RecordSecure|Aggregate)\s*\(/g)) out.push({ start: open + q.index, end: open + q.index + q[0].length - 1 });
      }
      return out;
    },
  },
  {
    id: 'get-row-count', kind: 'server', severity: 'medium',
    title: 'Count with GlideAggregate, not getRowCount()',
    advice: 'getRowCount() makes the database return every matching row just to count them. GlideAggregate with addAggregate("COUNT") lets the database count, which is far faster on large tables.',
    find: ({ code }) => [...code.matchAll(/\.getRowCount\s*\(/g)].map((m) => ({ start: m.index + 1, end: m.index + 12 })),
  },
  {
    id: 'exists-without-limit', kind: 'server', severity: 'low',
    title: 'Add setLimit(1) when you only check that a record exists',
    advice: 'When the code only needs to know whether any record matches, setLimit(1) lets the database stop at the first match instead of reading them all.',
    find: ({ code, text, grs }) => {
      const out = [];
      for (const name of grs) {
        const n = esc(name);
        if (new RegExp(`\\b${n}\\.(setLimit|chooseWindow)\\s*\\(`).test(code)) continue;
        if (new RegExp(`while\\s*\\(\\s*${n}\\.next\\s*\\(`).test(code)) continue;
        const ifm = new RegExp(`\\bif\\s*\\(\\s*!?\\s*${n}\\.(next|hasNext)\\s*\\(`).exec(code);
        const qm = new RegExp(`\\b${n}\\.query\\s*\\(`).exec(code);
        if (!ifm || !qm) continue;
        out.push({ start: qm.index, end: qm.index + name.length + 6, fix: { start: lineStartOf(text, qm.index), end: lineStartOf(text, qm.index), text: `${indentAt(text, qm.index)}${name}.setLimit(1);\n` } });
      }
      return out;
    },
  },
  {
    id: 'unchecked-get', kind: 'server', severity: 'medium',
    title: 'Check the result of get()',
    advice: 'get() returns false when no record matches, and the GlideRecord is then empty — later reads return blanks and updates can insert or fail silently. Use it in a condition: if (gr.get(id)) { … }.',
    find: ({ code, grs }) => grs.flatMap((name) => [...code.matchAll(new RegExp(`^[ \\t]*(${esc(name)}\\.get\\s*\\()`, 'gm'))].map((m) => {
      const s = m.index + m[0].length - m[1].length; return { start: s, end: s + name.length + 4 };
    })),
  },
  {
    id: 'unfiltered-multiple', kind: 'server', severity: 'high',
    title: 'deleteMultiple / updateMultiple with no filter',
    advice: 'With no addQuery or addEncodedQuery, deleteMultiple() and updateMultiple() act on every record in the table. Add a filter, and try it first with a count.',
    find: ({ code, grs }) => grs.flatMap((name) => {
      const n = esc(name);
      if (new RegExp(`\\b${n}\\.(addQuery|addEncodedQuery|addActiveQuery|addNullQuery|addNotNullQuery|addJoinQuery)\\s*\\(`).test(code)) return [];
      return [...code.matchAll(new RegExp(`\\b${n}\\.(deleteMultiple|updateMultiple)\\s*\\(`, 'g'))].map((m) => ({ start: m.index, end: m.index + m[0].length - 1 }));
    }),
  },
  {
    id: 'set-workflow-false', kind: 'server', severity: 'low',
    title: 'setWorkflow(false) skips business rules',
    advice: 'setWorkflow(false) turns off business rules, notifications, workflows and auditing for this update. Use it only when that is intended, and say why in a comment.',
    find: ({ code }) => [...code.matchAll(/\.setWorkflow\s*\(\s*false\s*\)/g)].map((m) => ({ start: m.index + 1, end: m.index + m[0].length })),
  },
  {
    id: 'gs-sleep', kind: 'server', severity: 'medium',
    title: 'Avoid gs.sleep()',
    advice: 'gs.sleep() holds a worker thread while doing nothing and can stall transactions. Schedule the follow-up work instead (a scheduled job, event or flow with a timer).',
    find: ({ code }) => [...code.matchAll(/\bgs\.sleep\s*\(/g)].map((m) => ({ start: m.index, end: m.index + 8 })),
  },
  {
    id: 'encoded-query-concat', kind: 'server', severity: 'low',
    title: 'Encoded query built from variables',
    advice: 'If a concatenated value can contain ^ or other operators, it changes the query (query injection). For values that come from users or other records, prefer addQuery(field, value).',
    find: ({ code }) => [...code.matchAll(/addEncodedQuery\s*\(([^;\n]*\+[^;\n]*)\)/g)].map((m) => ({ start: m.index, end: m.index + 15 })),
  },
  {
    id: 'br-not-wrapped', kind: 'server', tables: ['sys_script'], severity: 'low',
    title: 'Wrap business rule code in a function',
    advice: 'Code outside a function shares the global scope with every other business rule in the transaction, so variables can collide. Use (function executeRule(current, previous) { … })(current, previous).',
    find: ({ code }) => (code.trim() && !/\(\s*function\b/.test(code) && /^\s*(var|let|const|if|current\.)\b/m.test(code)) ? [{ start: code.search(/\S/), end: code.search(/\S/) + 3 }] : [],
  },

  // ---------------- client side ----------------
  {
    id: 'client-gliderecord', kind: 'client', severity: 'high',
    title: 'No GlideRecord in client scripts',
    advice: 'Client-side GlideRecord makes synchronous calls that freeze the form, returns every field, and is unavailable in Service Portal and Workspace. Call a client-callable Script Include with GlideAjax and return only what you need.',
    find: ({ code }) => [...code.matchAll(/new\s+GlideRecord\s*\(/g)].map((m) => ({ start: m.index, end: m.index + m[0].length - 1 })),
  },
  {
    id: 'sync-ajax', kind: 'client', severity: 'high',
    title: 'Synchronous GlideAjax (getXMLWait)',
    advice: 'getXMLWait() blocks the browser until the server answers and is not supported in Service Portal. Use getXMLAnswer(callback) or getXML(callback).',
    find: ({ code }) => [...code.matchAll(/\.getXMLWait\s*\(/g)].map((m) => ({ start: m.index + 1, end: m.index + 11 })),
  },
  {
    id: 'sync-get-reference', kind: 'client', severity: 'medium',
    title: 'getReference() without a callback',
    advice: 'Without a callback, g_form.getReference() is synchronous and loads the whole referenced record. Pass a callback — g_form.getReference(field, function (ref) { … }) — or fetch just the needed fields with GlideAjax.',
    find: ({ code }) => [...code.matchAll(/g_form\.getReference\s*\(\s*[^,()]*\)/g)].map((m) => ({ start: m.index, end: m.index + 19 })),
  },
  {
    id: 'dom-access', kind: 'client', notWidget: true, severity: 'medium',
    title: 'Direct DOM manipulation',
    advice: 'Reaching into the page with document, gel(), $() or jQuery breaks when ServiceNow changes its UI and does not work in Workspace or Service Portal. Use g_form methods (setDisplay, setReadOnly, showFieldMsg …).',
    find: ({ code }) => [...code.matchAll(/\b(document\.(getElement|querySelector)\w*|gel\s*\(|\$\$?\s*\(|\$j\s*\(|jQuery\s*\()/g)].map((m) => ({ start: m.index, end: m.index + m[0].replace(/\s*\($/, '').length })),
  },
  {
    id: 'client-alert', kind: 'client', notWidget: true, severity: 'low',
    title: 'Use form messages instead of alert()',
    advice: 'alert() blocks the page and is suppressed in some interfaces. Show messages with g_form.addInfoMessage(), addErrorMessage() or showFieldMsg().',
    find: ({ code }) => [...code.matchAll(/(^|[^.\w])(alert)\s*\(/gm)].map((m) => { const s = m.index + m[1].length; return { start: s, end: s + 5, fix: { start: s, end: s + 5, text: 'g_form.addInfoMessage' } }; }),
  },
  {
    id: 'console-client', kind: 'client', severity: 'low',
    title: 'Remove console logging before release',
    advice: 'console.log output is left behind in every user\'s browser. Remove it, or guard it behind a debug flag.',
    find: ({ code }) => [...code.matchAll(/\bconsole\.log\s*\(/g)].map((m) => ({ start: m.index, end: m.index + 11 })),
  },
  {
    id: 'onchange-isloading', kind: 'client', tables: ['sys_script_client'], severity: 'medium',
    title: 'onChange script runs on form load',
    advice: 'onChange client scripts also fire while the form loads. Start with if (isLoading || newValue === \'\') { return; } so the logic only runs on real changes.',
    find: ({ code, text }) => {
      const m = /function\s+onChange\s*\([^)]*\)\s*\{/.exec(code);
      if (!m) return [];
      const brace = m.index + m[0].length;
      if (/\bisLoading\b/.test(code.slice(brace, matchBrace(code, brace - 1)))) return [];
      const ind = indentAt(text, m.index) + '\t';
      return [{ start: m.index, end: m.index + 16, fix: { start: brace, end: brace, text: `\n${ind}if (isLoading || newValue === '') {\n${ind}\treturn;\n${ind}}` } }];
    },
  },

  // ---------------- anywhere ----------------
  {
    id: 'hardcoded-sys-id', kind: 'any', severity: 'medium',
    title: 'Hard-coded sys_id',
    advice: 'sys_ids differ between instances when records are created separately, so this breaks after cloning or promotion. Read it from a system property (gs.getProperty / a scratchpad value) or look the record up by a stable field.',
    find: ({ text }) => [...text.matchAll(/(['"])([0-9a-f]{32})\1/g)].map((m) => ({ start: m.index, end: m.index + m[0].length })),
  },
  {
    id: 'hardcoded-instance-url', kind: 'any', severity: 'medium',
    title: 'Hard-coded instance URL',
    advice: 'The URL is wrong on every other instance (dev, test, prod). Build it from gs.getProperty("glide.servlet.uri") on the server, or use relative links.',
    find: ({ text }) => [...text.matchAll(/https?:\/\/[\w-]+\.service-now\.com[\w/.?=&%-]*/g)].map((m) => ({ start: m.index, end: m.index + m[0].length })),
  },
  {
    id: 'eval', kind: 'any', severity: 'high',
    title: 'Avoid eval()',
    advice: 'eval() runs any text as code, which is a script-injection risk and hard to debug. Use a lookup table, JSON.parse, or GlideScopedEvaluator for vetted scripts.',
    find: ({ code }) => [...code.matchAll(/(^|[^.\w])eval\s*\(/gm)].map((m) => { const s = m.index + m[1].length; return { start: s, end: s + 4 }; }),
  },
  {
    id: 'empty-catch', kind: 'any', severity: 'medium',
    title: 'Empty catch block',
    advice: 'Swallowing the error hides failures. At least log it (gs.error on the server) or rethrow.',
    find: ({ code }) => [...code.matchAll(/catch\s*\(\s*\w+\s*\)\s*\{\s*\}/g)].map((m) => ({ start: m.index, end: m.index + 5 })),
  },
];

function analyzeScript(text, ctx) {
  if (!text || !ctx || ctx.kind === 'none') return [];
  const code = maskCode(text);
  const grs = [...new Set([...code.matchAll(/(\w+)\s*=\s*new\s+GlideRecord(?:Secure)?\s*\(/g)].map((m) => m[1]))];
  const env = { text, code, grs, ...ctx };
  const findings = [];
  for (const r of RULES) {
    if (r.kind !== 'any' && r.kind !== ctx.kind) continue;
    if (r.tables && !r.tables.includes(ctx.table)) continue;
    if (r.notWidget && ctx.table === 'sp_widget') continue;
    let hits = [];
    try { hits = r.find(env); } catch { /* a broken rule must never break editing */ }
    for (const h of hits) findings.push({ rule: r.id, severity: r.severity, title: r.title, advice: r.advice, ...h });
  }
  return findings.sort((a, b) => a.start - b.start);
}

// Which side a script runs on.
function scriptKind(table, field, language) {
  if (language && language !== 'javascript') return 'none';
  if (!table || table === 'background') return 'server';
  if (['sys_script_client', 'sys_ui_policy', 'sys_ui_script'].includes(table)) return 'client';
  if (table === 'sp_widget') return ['client_script', 'link'].includes(field) ? 'client' : 'server';
  if (table === 'sys_ui_page') return field === 'client_script' ? 'client' : 'server';
  return 'server';
}

if (typeof module !== 'undefined') module.exports = { analyzeScript, scriptKind, maskCode, RULES };
