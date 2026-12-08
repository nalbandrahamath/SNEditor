// electron-builder afterPack hook (macOS only).
// Without a Developer ID certificate, electron-builder leaves the app with a broken signature,
// and Apple Silicon Macs refuse to open it ("damaged"). Ad-hoc sign the whole bundle so it runs.
// When a real certificate is configured (CSC_LINK / CSC_NAME), electron-builder signs over this.
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function adhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  console.log(`  • ad-hoc signed  ${path.basename(app)}`);
};
