// Connection profiles, saved in the app's user-data folder.
// Passwords are encrypted with the OS keychain (Electron safeStorage) and never leave the main process.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');
const { normalizeInstance } = require('./servicenow');

const file = () => path.join(app.getPath('userData'), 'profiles.json');

function readAll() {
  try { return JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { return []; }
}
function writeAll(list) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(list, null, 2), { mode: 0o600 });
}

function encrypt(pw) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is not available; cannot store the password safely.');
  return safeStorage.encryptString(pw).toString('base64');
}

const publicView = ({ passwordEnc, ...p }) => ({ ...p, hasPassword: !!passwordEnc });

module.exports = {
  list: () => readAll().map(publicView),

  save({ id, name, instance, username, password, env }) {
    const list = readAll();
    const base = normalizeInstance(instance);
    let p = id && list.find((x) => x.id === id);
    if (!p) { p = { id: crypto.randomUUID() }; list.push(p); }
    Object.assign(p, { name: name || new URL(base).hostname.split('.')[0], instance: base, username: String(username || "").trim(), env: ['dev', 'test', 'prod'].includes(env) ? env : '' });
    if (password) p.passwordEnc = encrypt(password);
    if (!p.passwordEnc) throw new Error('Password is required');
    writeAll(list);
    return publicView(p);
  },

  remove(id) { writeAll(readAll().filter((p) => p.id !== id)); },

  credentials(id) {
    const p = readAll().find((x) => x.id === id);
    if (!p) throw new Error('Profile not found');
    return { instance: p.instance, username: p.username, env: p.env || '', password: safeStorage.decryptString(Buffer.from(p.passwordEnc, 'base64')) };
  },
};
