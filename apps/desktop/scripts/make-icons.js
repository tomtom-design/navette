#!/usr/bin/env node
// Generates the app's icons without any image dependency: shapes are rasterized with supersampling
// and written with a tiny PNG encoder.
//   resources/trayTemplate.png (+ @2x)  menu bar template image (black + alpha)
//   resources/icon.png                    1024 px app icon (Dock icon in dev)
//   resources/icon.icns                   app icon, 16–1024 px, built with macOS `iconutil`
// Run: node scripts/make-icons.js   (NAVETTE_ICON_PREVIEW=<dir> also keeps the .iconset PNGs there)
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const out = path.join(import.meta.dirname, '..', 'resources');

// --- PNG encoder ------------------------------------------------------------------------------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- geometry ---------------------------------------------------------------------------------
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function inTriangle(px, py, [ax, ay], [bx, by], [cx, cy]) {
  const s = (x1, y1, x2, y2, x3, y3) => (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3);
  const d1 = s(px, py, ax, ay, bx, by);
  const d2 = s(px, py, bx, by, cx, cy);
  const d3 = s(px, py, cx, cy, ax, ay);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}
const smoothstep = (e0, e1, x) => {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

// --- tray template (16x16 design grid) --------------------------------------------------------
/** Two opposed arrows (pull ↓ / push ↑): the "shuttle". */
function trayInside(x, y) {
  const w = 0.85; // half stroke width
  if (segDist(x, y, 5.2, 5.0, 5.2, 13.6) <= w) return true;
  if (inTriangle(x, y, [5.2, 1.6], [1.9, 5.6], [8.5, 5.6])) return true;
  if (segDist(x, y, 10.8, 2.4, 10.8, 11.0) <= w) return true;
  if (inTriangle(x, y, [10.8, 14.4], [7.5, 10.4], [14.1, 10.4])) return true;
  return false;
}

function renderTray(size) {
  const ss = 8;
  const buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let hits = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = ((px + (sx + 0.5) / ss) / size) * 16;
          const y = ((py + (sy + 0.5) / ss) / size) * 16;
          if (trayInside(x, y)) hits++;
        }
      }
      const i = (py * size + px) * 4;
      buf[i + 3] = Math.round((hits / (ss * ss)) * 255); // black, alpha = coverage (template image)
    }
  }
  return png(size, size, buf);
}

// --- app icon (1024 design grid, macOS Big Sur+ template) -------------------------------------
// Rounded-square body 824 px centred with a 100 px margin and a soft drop shadow; the menu bar
// icon's two opposed arrows on a deep ink-blue gradient: push (up) in white, pull (down) in blue.
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const PALETTE = {
  top: hex('#30479A'),
  bottom: hex('#162259'),
  deep: hex('#0B1138'),
  push: [hex('#FFFFFF'), hex('#E8EEFF')],
  pull: [hex('#8CC6FF'), hex('#3F8CFF')],
  glyphShadow: hex('#0A1150'),
};

/**
 * ≈ signed distance to the body: a square with continuous-curvature corners (superellipse quarter
 * corners meeting straight sides, close to Apple's shape). Exact on the flat sides; close enough in
 * the corners for antialiasing and the shadow blur.
 */
function bodyDist(x, y) {
  const half = 412;
  const c = 283; // corner extent (≈ 1.53 × the 185 px nominal radius)
  const m = 3.25; // corner exponent: matches a 185 px rounded square on the diagonal
  const qx = Math.abs(x - 512) - (half - c);
  const qy = Math.abs(y - 512) - (half - c);
  if (qx > 0 && qy > 0) return c * Math.pow(Math.pow(qx / c, m) + Math.pow(qy / c, m), 1 / m) - c;
  return Math.max(qx, qy) - c;
}

/**
 * Arrow geometry per point size (optical sizing): small sizes get heavier strokes, a wider gap
 * and shafts on whole pixels so they stay crisp at 16 px.
 */
const GLYPH = {
  16: { w: 64, g: 128, h: 520, stagger: 64, head: 104 },
  32: { w: 48, g: 112, h: 480, stagger: 40, head: 100 },
  large: { w: 32, g: 96, h: 440, stagger: 28, head: 100 },
};

/** Distance functions for the push (up, left) and pull (down, right) arrows: shafts + chevron heads, round caps. */
function arrows(pt) {
  const { w, g, h, stagger, head } = pt <= 16 ? GLYPH[16] : pt <= 32 ? GLYPH[32] : GLYPH.large;
  const top = 512 - h / 2;
  const bottom = 512 + h / 2;
  const ux = 512 - g;
  const dx = 512 + g;
  const push = (x, y) =>
    Math.min(segDist(x, y, ux, top, ux, bottom - stagger), segDist(x, y, ux, top, ux - head, top + head), segDist(x, y, ux, top, ux + head, top + head)) - w;
  const pull = (x, y) =>
    Math.min(segDist(x, y, dx, top + stagger, dx, bottom), segDist(x, y, dx, bottom, dx - head, bottom - head), segDist(x, y, dx, bottom, dx + head, bottom - head)) - w;
  return { push, pull };
}

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

function renderApp(px, pt) {
  const scale = 1024 / px; // design units per pixel
  const ss = px <= 64 ? 8 : 4;
  const { push, pull } = arrows(pt);
  const shadows = px >= 64;
  const buf = Buffer.alloc(px * px * 4);
  for (let py = 0; py < px; py++) {
    for (let pxi = 0; pxi < px; pxi++) {
      // premultiplied accumulation over the subsamples
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (pxi + (sx + 0.5) / ss) * scale;
          const y = (py + (sy + 0.5) / ss) * scale;
          let cr = 0;
          let cg = 0;
          let cb = 0;
          let ca = 0;
          const over = (col, alpha) => {
            cr = col[0] * alpha + cr * (1 - alpha);
            cg = col[1] * alpha + cg * (1 - alpha);
            cb = col[2] * alpha + cb * (1 - alpha);
            ca = alpha + ca * (1 - alpha);
          };
          // Apple template: soft shadow under the body.
          if (shadows) over([0, 0, 0], 0.3 * (1 - smoothstep(-28, 28, bodyDist(x, y - 12))));
          const body = bodyDist(x, y);
          if (body <= 0) {
            // Diagonal gradient, deepening towards the bottom-right corner, soft light from the top.
            const t = Math.max(0, Math.min(1, ((x - 100) * 0.35 + (y - 100)) / (824 * 1.35)));
            let col = t < 0.72 ? mix(PALETTE.top, PALETTE.bottom, t / 0.72) : mix(PALETTE.bottom, PALETTE.deep, (t - 0.72) / 0.28);
            col = mix(col, [255, 255, 255], 0.06 * (1 - smoothstep(100, 560, y)));
            over(col, 1);
            // Thin light rim along the top edge (a smudge below 64 px).
            if (shadows) over([255, 255, 255], 0.22 * (1 - smoothstep(0, 5 * Math.max(1, scale / 2), -body)) * (1 - smoothstep(120, 700, y)));
            if (shadows) over(PALETTE.glyphShadow, 0.3 * (1 - smoothstep(-22, 22, Math.min(push(x, y - 14), pull(x, y - 14)))));
            const gy = smoothstep(300, 740, y);
            if (push(x, y) <= 0) over(mix(PALETTE.push[0], PALETTE.push[1], gy), 1);
            else if (pull(x, y) <= 0) over(mix(PALETTE.pull[0], PALETTE.pull[1], gy), 1);
          }
          r += cr;
          g += cg;
          b += cb;
          a += ca;
        }
      }
      const n = ss * ss;
      const i = (py * px + pxi) * 4;
      const alpha = a / n;
      buf[i + 3] = Math.round(alpha * 255);
      if (alpha > 0) {
        buf[i] = Math.round(r / n / alpha);
        buf[i + 1] = Math.round(g / n / alpha);
        buf[i + 2] = Math.round(b / n / alpha);
      }
    }
  }
  return png(px, px, buf);
}

// --- write ------------------------------------------------------------------------------------
writeFileSync(path.join(out, 'trayTemplate.png'), renderTray(16));
writeFileSync(path.join(out, 'trayTemplate@2x.png'), renderTray(32));
console.log(`wrote ${out}/trayTemplate.png and trayTemplate@2x.png`);

const icon1024 = renderApp(1024, 512);
writeFileSync(path.join(out, 'icon.png'), icon1024);
console.log(`wrote ${out}/icon.png`);

if (process.platform === 'darwin') {
  const preview = process.env.NAVETTE_ICON_PREVIEW?.trim();
  const work = preview || mkdtempSync(path.join(tmpdir(), 'navette-icon-'));
  const iconset = path.join(work, 'Navette.iconset');
  mkdirSync(iconset, { recursive: true });
  for (const pt of [16, 32, 128, 256, 512]) {
    writeFileSync(path.join(iconset, `icon_${pt}x${pt}.png`), renderApp(pt, pt));
    writeFileSync(path.join(iconset, `icon_${pt}x${pt}@2x.png`), pt === 512 ? icon1024 : renderApp(pt * 2, pt));
  }
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', path.join(out, 'icon.icns')]);
  if (!preview) rmSync(work, { recursive: true, force: true });
  console.log(`wrote ${out}/icon.icns`);
} else {
  console.warn('icon.icns not rebuilt: iconutil is macOS-only');
}
