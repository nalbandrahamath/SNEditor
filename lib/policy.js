// Organization policy, managed by IT. SN Editor reads the first file that exists:
//   1. $SNE_POLICY
//   2. macOS:   /Library/Application Support/SN Editor/policy.json
//      Windows: %ProgramData%\SN Editor\policy.json
//      Linux:   /etc/sn-editor/policy.json
// Users can't change it from the app. Missing keys fall back to the defaults below.
//
// {
//   "ai": { "enabled": true, "inlineCompletions": true, "backgroundScripts": true },
//   "protectedInstances": ["acmeprod.service-now.com", "*prod*.service-now.com"],
//   "requireUpdateSet": true,          // block saves while "Default" is the current update set
//   "allowProductionUnlock": false,    // production profiles can't be unlocked for writing
//   "auditDir": "/Volumes/shared/sn-editor-audit"
// }
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  ai: { enabled: true, inlineCompletions: true, backgroundScripts: true },
  protectedInstances: [],
  requireUpdateSet: false,
  allowProductionUnlock: true,
  auditDir: null,
};

function candidates() {
  const list = [];
  if (process.env.SNE_POLICY) list.push(process.env.SNE_POLICY);
  if (process.platform === 'darwin') list.push('/Library/Application Support/SN Editor/policy.json');
  else if (process.platform === 'win32') list.push(path.join(process.env.ProgramData || 'C:\\ProgramData', 'SN Editor', 'policy.json'));
  else list.push('/etc/sn-editor/policy.json');
  return list;
}

let cached = null;
function load() {
  if (cached) return cached;
  let raw = null, source = null, error = null;
  for (const f of candidates()) {
    if (!fs.existsSync(f)) continue;
    try { raw = JSON.parse(fs.readFileSync(f, 'utf8')); source = f; } catch (err) { error = `${f}: ${err.message}`; }
    break;
  }
  const p = { ...DEFAULTS, ...(raw || {}), ai: { ...DEFAULTS.ai, ...(raw?.ai || {}) } };
  p.protectedInstances = Array.isArray(p.protectedInstances) ? p.protectedInstances.map(String) : [];
  cached = { ...p, source, error, managed: !!source };
  return cached;
}

// Glob match on the instance host (and optional path): "*" matches any run of characters.
function isProtected(instanceUrl) {
  let host;
  try { host = new URL(instanceUrl).host.toLowerCase(); } catch { return false; }
  return load().protectedInstances.some((pat) => {
    const re = new RegExp('^' + pat.toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return re.test(host);
  });
}

module.exports = { load, isProtected, reset: () => { cached = null; } };
