// Folder sync: pull scripts into a local folder (one file per script field, Git-friendly) and push edits back.
// A manifest (.sn-editor.json) remembers which record and field each file belongs to, and the
// version it came from, so pushes refuse to overwrite changes made on the instance meanwhile.
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { TABLES, languageFor } = require('./tables');

const MANIFEST = '.sn-editor.json';
const EXT = { javascript: 'js', xml: 'xml', html: 'html', scss: 'scss' };
const norm = (s) => String(s ?? '').replace(/\r\n/g, '\n'); // Git on Windows may check files out with CRLF
const hash = (s) => crypto.createHash('sha1').update(norm(s)).digest('hex');
const safeName = (s) => String(s || 'unnamed').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[.\s]+/, '').trim().slice(0, 100) || 'unnamed';

async function readManifest(dir) {
  try {
    const m = JSON.parse(await fs.readFile(path.join(dir, MANIFEST), 'utf8'));
    return { files: {}, ...m };
  } catch { return { files: {} }; }
}
async function writeManifest(dir, m) {
  await fs.writeFile(path.join(dir, MANIFEST), JSON.stringify(m, null, 2) + '\n');
}
// Manifest paths always use forward slashes; resolve them safely inside the folder.
function resolveIn(dir, rel) {
  const p = path.resolve(dir, ...String(rel).split('/'));
  if (!p.startsWith(path.resolve(dir) + path.sep)) throw new Error(`Bad path in manifest: ${rel}`);
  return p;
}

async function status(dir) {
  const m = await readManifest(dir);
  const changes = [];
  for (const [rel, e] of Object.entries(m.files)) {
    let text;
    try { text = await fs.readFile(resolveIn(dir, rel), 'utf8'); } catch { changes.push({ rel, ...e, state: 'deleted' }); continue; }
    if (hash(text) !== e.hash) changes.push({ rel, ...e, state: 'modified' });
  }
  return { instance: m.instance || null, scope: m.scope ?? null, pulledAt: m.pulledAt || null, files: Object.keys(m.files).length, changes };
}

async function pull(client, dir, { scope = '', tables } = {}) {
  const m = await readManifest(dir);
  if (m.instance && m.instance !== client.base) throw new Error(`This folder is linked to ${m.instance}. Choose another folder for ${client.base}.`);
  const { changes } = await status(dir);
  const modified = new Set(changes.filter((c) => c.state === 'modified').map((c) => c.rel));
  const deleted = new Set(changes.filter((c) => c.state === 'deleted').map((c) => c.rel)); // pulled again
  const byKey = new Map(Object.entries(m.files).map(([rel, e]) => [`${e.table}:${e.sys_id}:${e.field}`, rel]));
  const taken = new Set(Object.keys(m.files));
  const result = { written: 0, unchanged: 0, keptLocal: [], truncated: [], errors: [] };

  for (const t of TABLES.filter((x) => !tables?.length || tables.includes(x.table))) {
    let rows;
    try {
      rows = await client.api(`/api/now/table/${t.table}`, {
        query: { sysparm_query: (scope ? `sys_scope=${scope}^` : '') + 'ORDERBYname', sysparm_fields: ['sys_id', 'name', 'sys_updated_on', ...t.fields].join(','), sysparm_limit: 1000 },
      });
    } catch (err) { result.errors.push(`${t.label}: ${err.message}`); continue; }
    if (rows.length >= 1000) result.truncated.push(t.label);
    for (const r of rows) {
      for (const f of t.fields) {
        const key = `${t.table}:${r.sys_id}:${f}`;
        let rel = byKey.get(key);
        if (!rel) {
          const base = `${t.table}/${safeName(r.name)}${t.fields.length > 1 ? `.${f}` : ''}`;
          const ext = EXT[languageFor(f)] || 'txt';
          rel = `${base}.${ext}`;
          if (taken.has(rel)) rel = `${base}.${r.sys_id.slice(0, 8)}.${ext}`; // two records with the same name
          taken.add(rel); byKey.set(key, rel);
        }
        if (modified.has(rel)) { result.keptLocal.push(rel); continue; } // never overwrite local edits
        const content = norm(r[f]);
        const file = resolveIn(dir, rel);
        const prev = m.files[rel];
        if (prev && prev.hash === hash(content) && !deleted.has(rel)) { result.unchanged++; m.files[rel] = { ...prev, updated: r.sys_updated_on, name: r.name }; continue; }
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
        m.files[rel] = { table: t.table, sys_id: r.sys_id, field: f, name: r.name, updated: r.sys_updated_on, hash: hash(content) };
        result.written++;
      }
    }
  }
  Object.assign(m, { instance: client.base, scope, pulledAt: new Date().toISOString() });
  await writeManifest(dir, m);
  return result;
}

// Pushes modified files. Files whose record changed on the instance since the last pull are
// reported as conflicts and skipped, unless their path is in `force`.
async function push(client, dir, { force = [] } = {}) {
  const m = await readManifest(dir);
  if (m.instance && m.instance !== client.base) throw new Error(`This folder is linked to ${m.instance}, not ${client.base}.`);
  const { changes } = await status(dir);
  const result = { pushed: [], conflicts: [], errors: [] };
  for (const c of changes.filter((x) => x.state === 'modified')) {
    const content = norm(await fs.readFile(resolveIn(dir, c.rel), 'utf8'));
    try {
      const r = await client.saveField(c.table, c.sys_id, c.field, content, c.updated, force.includes(c.rel));
      if (r.conflict) { result.conflicts.push({ rel: c.rel, by: r.serverUpdatedBy, at: r.serverUpdatedOn }); continue; }
      m.files[c.rel] = { ...m.files[c.rel], updated: r.sys_updated_on, hash: hash(content) };
      result.pushed.push(c.rel);
    } catch (err) { result.errors.push(`${c.rel}: ${err.message}`); }
  }
  await writeManifest(dir, m);
  return result;
}

async function readFile(dir, rel) {
  const m = await readManifest(dir);
  const e = m.files[rel];
  if (!e) throw new Error(`${rel} isn't tracked`);
  let text = null;
  try { text = norm(await fs.readFile(resolveIn(dir, rel), 'utf8')); } catch { /* deleted */ }
  return { ...e, rel, text };
}

module.exports = { pull, push, status, readFile, MANIFEST };
