/*
 * Site icons (T58): main's image codec, Electron's nativeImage (no extra dependency). Decodes a PNG or
 * JPEG, scales it down to fit the cache size and encodes it as PNG.
 */
import { nativeImage } from 'electron';
import type { IconImageAdapter } from './service/site-icon.js';

export const nativeIconImage: IconImageAdapter = {
  toPng(bytes, maxPx) {
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return undefined;
    const { width, height } = image.getSize();
    if (width <= 0 || height <= 0) return undefined;
    const scale = Math.min(1, maxPx / Math.max(width, height));
    const out = scale < 1 ? image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'best' }) : image;
    const size = out.getSize();
    return { png: out.toPNG(), width: size.width, height: size.height };
  },
};
