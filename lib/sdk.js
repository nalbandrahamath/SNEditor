// ServiceNow SDK (Fluent) projects: open a local folder that holds now.config.json, browse and
// edit its files, and run now-sdk commands (build, install, transform…) with streamed output.
// Every path the window sends is checked to stay inside the project folder.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'target', '.DS_Store', '.now', 'coverage']);
const MAX_FILES = 4000;
const MAX_READ = 4 * 1024 * 1024;

// GUI apps on macOS/Linux start without the login shell's PATH (nvm, Homebrew), so ask the shell once.
let envCache = null;
function baseEnv() {
  if (envCache) return envCache;
  const env = { ...process.env };
  if (process.platform !== 'win32') {
    try {
      const sh = process.env.SHELL || '/bin/zsh';
      const r = spawnSync(sh, ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], { encoding: 'utf8', timeout: 8000 });
      const m = /__PATH__(.*)__PATH__/.exec(r.stdout || '');
      if (m && m[1]) env.PATH = m[1];
    } catch { /* keep the inherited PATH */ }
    env.PATH = [env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':');
  }
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  env.SN_SDK_NO_UPDATE_CHECK = '1';
  envCache = env;
  return env;
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// Project summary from now.config.json and package.json.
function info(dir) {
  const cfg = readJson(path.join(dir, 'now.config.json'));
  if (!cfg) throw new Error(`${dir} has no now.config.json — it is not a ServiceNow SDK project`);
  const pkg = readJson(path.join(dir, 'package.json')) || {};
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  let installed = null;
  const sdkPkg = readJson(path.join(dir, 'node_modules', '@servicenow', 'sdk', 'package.json'));
  if (sdkPkg) installed = sdkPkg.version;
  return {
    dir,
    name: cfg.name || pkg.name || path.basename(dir),
    scope: cfg.scope || '',
    scopeId: cfg.scopeId || '',
    packageName: pkg.name || '',
    version: pkg.version || '',
    sdkVersion: deps['@servicenow/sdk'] || null,
    sdkInstalled: installed,
    depsInstalled: fs.existsSync(path.join(dir, 'node_modules')),
    scripts: pkg.scripts || {},
    hasKeys: fs.existsSync(path.join(dir, 'src', 'fluent', 'generated', 'keys.ts')),
  };
}

// Resolve a project-relative path and refuse anything that escapes the project.
function resolveIn(dir, rel) {
  const root = fs.realpathSync(dir);
  const p = path.resolve(root, String(rel || ''));
  if (p !== root && !p.startsWith(root + path.sep)) throw new Error('Path is outside the project');
  // Existing paths are re-checked through symlinks.
  if (fs.existsSync(p)) {
    const real = fs.realpathSync(p);
    if (real !== root && !real.startsWith(root + path.sep)) throw new Error('Path is outside the project');
  }
  return p;
}

function listFiles(dir) {
  const root = fs.realpathSync(dir);
  const out = [];
  let truncated = false;
  (function walk(abs, rel) {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const e of entries) {
      if (out.length >= MAX_FILES) { truncated = true; return; }
      if (SKIP_DIRS.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.push({ path: r, dir: true }); walk(path.join(abs, e.name), r); }
      else if (e.isFile()) out.push({ path: r });
    }
  })(root, '');
  return { files: out, truncated };
}

function readFile(dir, rel) {
  const p = resolveIn(dir, rel);
  const st = fs.statSync(p);
  if (st.size > MAX_READ) throw new Error(`${rel} is too large to open (${Math.round(st.size / 1024)} KB)`);
  const buf = fs.readFileSync(p);
  if (buf.includes(0)) throw new Error(`${rel} is a binary file`);
  return { path: rel, content: buf.toString('utf8'), mtime: st.mtimeMs };
}

// Writes a text file; refuses to overwrite one that changed on disk since it was read (unless forced).
function writeFile(dir, rel, content, expectedMtime, force) {
  const p = resolveIn(dir, rel);
  if (!force && expectedMtime && fs.existsSync(p) && Math.abs(fs.statSync(p).mtimeMs - expectedMtime) > 1) {
    return { conflict: true, mtime: fs.statSync(p).mtimeMs };
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, String(content));
  return { ok: true, mtime: fs.statSync(p).mtimeMs };
}

// The SDK binary: the project's own copy if dependencies are installed, else npx.
function sdkCommand(dir) {
  const local = path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'now-sdk.cmd' : 'now-sdk');
  if (dir && fs.existsSync(local)) return { cmd: local, pre: [] };
  return { cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx', pre: ['--yes', '@servicenow/sdk'] };
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

// Runs a process with streamed output. stdin is closed so a prompt fails instead of hanging.
// credentials: { instance, username, password } runs the SDK in its non-interactive mode against
// that instance (passed only in the child's environment, never written to disk).
const running = new Map();
let runSeq = 0;
function run({ dir, args, npm = false, credentials, onData, timeoutMs = 30 * 60 * 1000 }) {
  const id = ++runSeq;
  const env = { ...baseEnv() };
  if (credentials) {
    Object.assign(env, {
      SN_SDK_NODE_ENV: 'SN_SDK_CI_INSTALL',
      SN_SDK_AUTH_TYPE: 'basic',
      SN_SDK_INSTANCE_URL: credentials.instance,
      SN_SDK_USER: credentials.username,
      SN_SDK_USER_PWD: credentials.password,
    });
  }
  const { cmd, pre } = npm ? { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', pre: [] } : sdkCommand(dir);
  const fullArgs = [...pre, ...args];
  const started = Date.now();
  const promise = new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd, fullArgs, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
    } catch (err) {
      resolve({ id, code: -1, output: String(err.message), ms: 0 });
      return;
    }
    running.set(id, child);
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const take = (b) => {
      const s = b.toString('utf8').replace(ANSI, '').replace(/\r(?!\n)/g, '\n');
      out += s;
      if (out.length > 2_000_000) out = out.slice(-1_000_000);
      onData?.(s);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (err) => { take(Buffer.from(`\n${err.code === 'ENOENT' ? `${cmd} was not found. Install Node.js 20+ (it includes npm and npx).` : err.message}\n`)); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      running.delete(id);
      resolve({ id, code: code ?? -1, signal, output: out, ms: Date.now() - started });
    });
  });
  return { id, command: [path.basename(cmd), ...fullArgs].join(' '), promise };
}

function stop(id) {
  const c = running.get(id);
  if (!c) return false;
  c.kill('SIGTERM');
  setTimeout(() => { if (running.has(id)) c.kill('SIGKILL'); }, 3000);
  return true;
}
function stopAll() { for (const id of [...running.keys()]) stop(id); }

// Allowed SDK subcommands and how risky they are. The window and the assistant can only run these.
const COMMANDS = {
  build: { writesInstance: false, label: 'Build' },
  install: { writesInstance: true, label: 'Deploy (install)' },
  transform: { writesInstance: false, rewritesSource: true, label: 'Transform from instance' },
  dependencies: { writesInstance: false, label: 'Download dependencies & types' },
  pack: { writesInstance: false, label: 'Pack' },
  clean: { writesInstance: false, label: 'Clean' },
  explain: { writesInstance: false, label: 'Docs' },
  query: { writesInstance: false, label: 'Query' },
  auth: { writesInstance: false, label: 'Auth' },
};

// Flags the window and the assistant may pass, per subcommand. Values are passed as separate argv
// entries (no shell), so they can't inject other commands.
const FLAGS = {
  build: ['--frozenKeys', '--errorOnConflict', '--skipClean', '--sourceMap'],
  install: ['--reinstall', '--info', '--demoData', '--no-demoData', '--skip-flow-activation', '--auth', '--open-browser'],
  transform: ['--table', '--id', '--from', '--force', '--auth'],
  dependencies: ['--auth'],
  pack: ['--skip-package-inventory'],
  clean: [],
  explain: ['--list', '--peek', '--range', '--format'],
  query: ['-q', '--query', '-o', '--fields', '--limit', '--auth'],
  auth: ['--list'],
};
function checkArgs(command, args = []) {
  if (!COMMANDS[command]) throw new Error(`Unsupported SDK command: ${command}`);
  const allowed = FLAGS[command];
  const out = [command];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a.startsWith('-')) {
      const name = a.split('=')[0];
      if (!allowed.includes(name)) throw new Error(`Flag ${name} is not allowed for ${command}`);
    } else if (a.length > 2000 || /[\n\r]/.test(a)) throw new Error('Argument too long or contains a line break');
    out.push(a);
  }
  return out;
}

module.exports = { info, listFiles, readFile, writeFile, run, stop, stopAll, checkArgs, COMMANDS, resolveIn, baseEnv };
