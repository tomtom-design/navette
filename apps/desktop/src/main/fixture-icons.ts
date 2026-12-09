/*
 * Generated site icons for the synthetic demo / screenshot sites (T58): simple shapes drawn here and
 * encoded as PNG, ICO (embedded PNGs) or SVG. Never copied from a real site or brand. Node only (zlib),
 * no Electron: screenshot-fixture.ts writes them before the window loads, and tests read them.
 */
import { deflateSync } from 'node:zlib';

type Rgba = readonly [number, number, number, number];
/** Colour at a point of the unit square (x, y in 0..1, y down). */
type Painter = (x: number, y: number) => Rgba;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const body = Buffer.concat([head.subarray(4), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head.subarray(0, 4), body, crc]);
}

/** An RGBA image (8 bits per channel, no interlace) as a PNG file. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  if (rgba.length !== width * height * 4) throw new Error('encodePng: pixel buffer does not match the size');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA, deflate, no filter method, no interlace
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

/** Paint a `size` × `size` PNG, `samples`² samples per pixel (smooth edges). */
export function renderPng(size: number, paint: Painter, samples = 4): Buffer {
  const rgba = new Uint8Array(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const [cr, cg, cb, ca] = paint((px + (sx + 0.5) / samples) / size, (py + (sy + 0.5) / samples) / size);
          r += cr * ca;
          g += cg * ca;
          b += cb * ca;
          a += ca;
        }
      }
      const i = (py * size + px) * 4;
      const n = samples * samples;
      rgba[i] = a ? Math.round(r / a) : 0;
      rgba[i + 1] = a ? Math.round(g / a) : 0;
      rgba[i + 2] = a ? Math.round(b / a) : 0;
      rgba[i + 3] = Math.round(a / n); // `a` sums 0…255 alphas
    }
  }
  return encodePng(size, size, rgba);
}

/** An ICO file holding these PNG images (the "PNG in ICO" format every current browser reads). */
export function encodeIco(images: Array<{ size: number; png: Buffer }>): Buffer {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // icon
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((img, n) => {
    const e = 6 + 16 * n;
    header[e] = img.size >= 256 ? 0 : img.size;
    header[e + 1] = img.size >= 256 ? 0 : img.size;
    header.writeUInt16LE(1, e + 4); // colour planes
    header.writeUInt16LE(32, e + 6); // bits per pixel
    header.writeUInt32LE(img.png.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += img.png.length;
  });
  return Buffer.concat([header, ...images.map((i) => i.png)]);
}

const rgb = (hex: string, alpha = 255): Rgba => [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16), alpha];
const dist = (x: number, y: number, cx = 0.5, cy = 0.5) => Math.hypot(x - cx, y - cy);

/** Club Sportif Laval: a white medal on blue (full-bleed square, like an apple-touch-icon). */
const medal: Painter = (x, y) => {
  const blue = rgb('#1f4fd1');
  const r = dist(x, y, 0.5, 0.53);
  if (r <= 0.11) return rgb('#ffffff');
  if (r >= 0.2 && r <= 0.3) return rgb('#ffffff');
  // Ribbon: a V of two light bands from the top edge down to the ring.
  const ribbon = y < 0.3 && (Math.abs(x - 0.43 + (0.3 - y) * 0.45) < 0.05 || Math.abs(x - 0.57 - (0.3 - y) * 0.45) < 0.05);
  return ribbon ? rgb('#dbe5ff') : blue;
};

/** Marché Lumière: a white sun with eight rays on amber (full-bleed square). */
const sun: Painter = (x, y) => {
  const amber = rgb('#e8890c');
  const r = dist(x, y);
  if (r <= 0.17) return rgb('#fff8e6');
  if (r >= 0.24 && r <= 0.37) {
    const angle = Math.atan2(y - 0.5, x - 0.5);
    const step = Math.PI / 4;
    const off = Math.abs((((angle % step) + step) % step) - step / 2) - step / 2; // 0 on a ray
    if (Math.abs(off) * r < 0.032) return rgb('#fff8e6');
  }
  return amber;
};

/** apple-touch-icon.png of the showcase site (180 px). */
export function medalAppleTouchIcon(size = 180): Buffer {
  return renderPng(size, medal);
}

/** favicon.ico with a 16 px PNG (too small: ignored) and a 128 px PNG (used). */
export function sunFaviconIco(): Buffer {
  return encodeIco([
    { size: 16, png: renderPng(16, sun) },
    { size: 128, png: renderPng(128, sun) },
  ]);
}

/**
 * favicon.svg of Atelier Nord's theme: mountains and a sun on dark teal. scripts/seed-demo-site.js
 * (the e2e / driver seed, plain JS) writes the same file.
 */
export const ATELIER_FAVICON_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">',
  '<rect width="64" height="64" fill="#0f3d3e"/>',
  '<circle cx="45" cy="19" r="6" fill="#f2b84b"/>',
  '<path d="M6 50 L24 22 L33 36 L40 27 L58 50 Z" fill="#e8f1ee"/>',
  '<path d="M24 22 L29.5 30.5 L26 29 L22 32 L19.5 29 Z" fill="#9cc9bf"/>',
  '</svg>',
  '',
].join('\n');

/**
 * Generic browser icon for the fixture browser list (T64: screenshot mode and background launches never
 * detect real browsers nor show a real app's icon): a white globe on a coloured disc, lighter at the top.
 */
function globe(hex: string): Painter {
  const [r0, g0, b0] = rgb(hex);
  const lift = (c: number, t: number) => Math.round(c + (255 - c) * t);
  const white = rgb('#ffffff');
  const clear: Rgba = [0, 0, 0, 0];
  return (x, y) => {
    const r = dist(x, y);
    if (r > 0.47) return clear;
    const g = 0.3; // globe radius
    const half = 0.03; // half a stroke (legible at 16 px)
    const inside = r <= g + half;
    const ring = Math.abs(r - g) <= half;
    const meridian = inside && Math.abs(Math.hypot((x - 0.5) / (g * 0.42), (y - 0.5) / g) - 1) * g * 0.42 <= half;
    const equator = r < g && Math.abs(y - 0.5) <= half;
    if (ring || meridian || equator) return white;
    const t = Math.max(0, 0.32 - y * 0.4); // soft vertical light
    return [lift(r0, t), lift(g0, t), lift(b0, t), 255];
  };
}

/** A fixture browser icon (64 px PNG) as a data: URL. */
export function fixtureBrowserIcon(hex: string, size = 64): string {
  return `data:image/png;base64,${renderPng(size, globe(hex)).toString('base64')}`;
}
