// Draws build/icon.png (1024×1024): the SN Editor diamond on a dark rounded tile.
// electron-builder turns it into icon.icns (macOS) and icon.ico (Windows).
//   node scripts/make-icon.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 1024;
const SS = 3; // supersampling per axis, for smooth edges
const px = Buffer.alloc(S * S * 4);

const mix = (a, b, t) => a + (b - a) * t;
const clamp = (v) => Math.max(0, Math.min(1, v));

// Tile: macOS icon grid keeps art inside an 824px rounded square.
const T0 = 100, T1 = 924, R = 185;
function inTile(x, y) {
  const cx = Math.min(Math.max(x, T0 + R), T1 - R), cy = Math.min(Math.max(y, T0 + R), T1 - R);
  return (x - cx) ** 2 + (y - cy) ** 2 <= R * R && x >= T0 && x <= T1 && y >= T0 && y <= T1;
}
// Diamond: a rounded square rotated 45°, centered.
const C = 512, D = 250, DR = 70;
function inDiamond(x, y, size = D, r = DR) {
  const u = Math.abs((x - C + (y - C)) / Math.SQRT2), v = Math.abs((x - C - (y - C)) / Math.SQRT2);
  const qx = Math.max(u - (size - r), 0), qy = Math.max(v - (size - r), 0);
  return qx * qx + qy * qy <= r * r;
}

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
      const fx = x + (sx + 0.5) / SS, fy = y + (sy + 0.5) / SS;
      if (!inTile(fx, fy)) continue;
      // Tile: deep ink with a soft mint glow behind the diamond.
      const dist = Math.hypot(fx - C, fy - C) / 420;
      const glow = clamp(1 - dist) ** 2 * 0.35;
      let cr = mix(15, 127, glow), cg = mix(18, 209, glow), cb = mix(23, 174, glow);
      if (inDiamond(fx, fy)) {
        // Diamond: mint → blue diagonal gradient, with a light top-left sheen.
        const t = clamp((fx + fy - (C * 2 - D * 1.4)) / (D * 2.8));
        cr = mix(140, 79, t); cg = mix(222, 163, t); cb = mix(184, 199, t);
        const sheen = clamp(1 - Math.hypot(fx - (C - 90), fy - (C - 90)) / 220) * 0.35;
        cr = mix(cr, 255, sheen); cg = mix(cg, 255, sheen); cb = mix(cb, 255, sheen);
        if (inDiamond(fx, fy, 92, 26)) { cr = 15; cg = 18; cb = 23; } // inner cut-out
      }
      r += cr; g += cg; b += cb; a += 255;
    }
    const n = SS * SS, i = (y * S + x) * 4, cov = a / n / 255;
    px[i] = cov ? r / (n * cov) : 0; px[i + 1] = cov ? g / (n * cov) : 0; px[i + 2] = cov ? b / (n * cov) : 0; px[i + 3] = a / n;
  }
}

// Minimal PNG encoder.
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) { raw[y * (S * 4 + 1)] = 0; px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4); }
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);

const out = path.join(__dirname, '..', 'build', 'icon.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log(`wrote ${out} (${(png.length / 1024).toFixed(0)} KB)`);
