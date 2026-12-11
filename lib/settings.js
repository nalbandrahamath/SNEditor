// App settings. The Anthropic API key is encrypted with the OS keychain (safeStorage).
const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');

const file = () => path.join(app.getPath('userData'), 'settings.json');
const read = () => { try { return JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { return {}; } };
const write = (s) => { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), JSON.stringify(s, null, 2), { mode: 0o600 }); };

module.exports = {
  get: (k) => read()[k],
  set(k, v) { const s = read(); s[k] = v; write(s); },
  hasApiKey: () => !!read().anthropicKeyEnc,
  apiKey() {
    const enc = read().anthropicKeyEnc;
    return enc ? safeStorage.decryptString(Buffer.from(enc, 'base64')) : null;
  },
  setApiKey(key) {
    const s = read();
    if (key) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is not available; cannot store the key safely.');
      s.anthropicKeyEnc = safeStorage.encryptString(key.trim()).toString('base64');
    } else delete s.anthropicKeyEnc;
    write(s);
  },
};
