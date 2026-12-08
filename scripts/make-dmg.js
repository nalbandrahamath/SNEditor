// Builds the macOS .dmg installers from the packaged apps in dist/ (run after `electron-builder --mac`).
// electron-builder's own DMG step calls `hdiutil create`, which fails with "Resource busy" on
// recent macOS releases; `diskutil image create from` works. CI (macos-latest) can use either.
//   node scripts/make-dmg.js
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

if (process.platform !== 'darwin') { console.error('make-dmg only runs on macOS'); process.exit(1); }
const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const product = pkg.build?.productName || pkg.productName;
const dist = path.join(root, pkg.build?.directories?.output || 'dist');
const ARCH = { mac: 'x64', 'mac-arm64': 'arm64', 'mac-universal': 'universal' };

let made = 0;
for (const [dir, arch] of Object.entries(ARCH)) {
  const app = path.join(dist, dir, `${product}.app`);
  if (!fs.existsSync(app)) continue;
  const out = path.join(dist, `${product.replace(/\s+/g, '-')}-${pkg.version}-mac-${arch}.dmg`);
  const stage = fs.mkdtempSync(path.join(require('os').tmpdir(), 'dmg-'));
  try {
    // ditto keeps the code signature, symlinks and extended attributes intact.
    execFileSync('ditto', [app, path.join(stage, `${product}.app`)]);
    fs.symlinkSync('/Applications', path.join(stage, 'Applications')); // drag-to-install target
    fs.rmSync(out, { force: true });
    console.log(`  • building dmg  arch=${arch} file=${path.relative(root, out)}`);
    execFileSync('diskutil', ['image', 'create', 'from', '--format', 'UDZO', '--volumeName', `${product} ${pkg.version}`, stage, out], { stdio: 'pipe' });
    made++;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
if (!made) { console.error(`No packaged app found in ${dist}. Run electron-builder --mac first.`); process.exit(1); }
