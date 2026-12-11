// Audit trail: every action that changes an instance or a project is appended as one JSON line,
// with who did it (OS user and instance user), where, and whether the assistant asked for it.
// Files rotate monthly: audit-2026-12.jsonl. The folder can be moved by policy (auditDir).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');
const policy = require('./policy');

const dir = () => policy.load().auditDir || path.join(app.getPath('userData'), 'audit');
const fileFor = (d = new Date()) => path.join(dir(), `audit-${d.toISOString().slice(0, 7)}.jsonl`);

let osUser = 'unknown';
try { osUser = os.userInfo().username; } catch { /* sandboxed */ }

function log(entry) {
  const rec = {
    ts: new Date().toISOString(),
    osUser,
    host: os.hostname(),
    app: app.getVersion(),
    ...entry,
  };
  try {
    fs.mkdirSync(dir(), { recursive: true });
    fs.appendFileSync(fileFor(), JSON.stringify(rec) + '\n', { mode: 0o600 });
  } catch (err) { console.error('audit write failed', err.message); }
  return rec;
}

// Newest first, across the current and previous month.
function recent(limit = 500) {
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15);
  const out = [];
  for (const f of [fileFor(now), fileFor(prev)]) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const lines = text.trim().split('\n').filter(Boolean).reverse();
    for (const l of lines) { try { out.push(JSON.parse(l)); } catch { /* skip a torn line */ } if (out.length >= limit) return out; }
  }
  return out;
}

module.exports = { log, recent, dir, file: fileFor };
