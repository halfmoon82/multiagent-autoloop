import jsQR from './vendor/jsqr.mjs';
import { parseBindPayload } from './shell.mjs';

function decodeRegion({ data, width, height }, seen) {
  const pixels = new Uint8ClampedArray(data); let selected; let found = false;
  // Mask each detected symbol and ask the library for the next, rejecting ambiguity.
  for (let i = 0; i < 8; i++) {
    const code = jsQR(pixels, width, height, { inversionAttempts: 'attemptBoth' });
    if (!code) return selected ? { text: selected } : { error: found ? 'INVALID_BIND' : 'NO_QR' };
    found = true;
    try {
      parseBindPayload(code.data);
      if (selected && selected !== code.data) return { error: 'AMBIGUOUS' };
      selected = code.data;
      seen.add(code.data.trim());
      if (seen.size > 1) return { error: 'AMBIGUOUS' };
    } catch { /* Ignore unrelated symbols while looking for a binding code. */ }
    const corners = Object.values(code.location);
    const left = Math.max(0, Math.floor(Math.min(...corners.map(p => p.x))) - 2);
    const right = Math.min(width, Math.ceil(Math.max(...corners.map(p => p.x))) + 2);
    const top = Math.max(0, Math.floor(Math.min(...corners.map(p => p.y))) - 2);
    const bottom = Math.min(height, Math.ceil(Math.max(...corners.map(p => p.y))) + 2);
    for (let y = top; y < bottom; y++) pixels.fill(255, (y * width + left) * 4, (y * width + right) * 4);
  }
  return { error: 'AMBIGUOUS' };
}

export function decodeAlbumFrame(frame) {
  const seen = new Set();
  let result = decodeRegion(frame, seen);
  if (result.error === 'AMBIGUOUS') return result;
  // jsQR can choose finder patterns from different symbols in a multi-code image.
  // Independent half-image reads cover ordinary screenshots with adjacent codes.
  const { width, height, data } = frame;
  const regions = [
    [0, 0, Math.floor(width / 2), height], [Math.floor(width / 2), 0, width - Math.floor(width / 2), height],
    [0, 0, width, Math.floor(height / 2)], [0, Math.floor(height / 2), width, height - Math.floor(height / 2)],
  ];
  for (const [left, top, w, h] of regions) {
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) pixels.set(data.subarray(((top + y) * width + left) * 4, ((top + y) * width + left + w) * 4), y * w * 4);
    const next = decodeRegion({ data: pixels, width: w, height: h }, seen);
    if (next.error === 'AMBIGUOUS') return next;
    if (next.text || (result.error === 'NO_QR' && next.error === 'INVALID_BIND')) result = next;
  }
  return result;
}

// Browser-only picker. Native APKs always use the system picker through the plugin.
export function pickBrowserImage({ doc = document, decode = decodeAlbumFrame, signal } = {}) {
  return new Promise(resolve => {
    const input = doc.createElement('input'); input.type = 'file'; input.accept = 'image/*'; input.hidden = true;
    doc.body.append(input);
    let settled = false;
    const cancel = () => finish({ cancelled: true });
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', cancel); input.remove(); resolve(value); };
    const timer = setTimeout(() => finish({ error: 'timeout' }), 120000);
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
    input.addEventListener('cancel', () => finish({ cancelled: true }), { once: true });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) { finish({ cancelled: true }); return; }
      let bitmap;
      try {
        if (file.size > 24 * 1024 * 1024) throw new Error('size');
        bitmap = await createImageBitmap(file, { resizeWidth: 2048, resizeQuality: 'high', imageOrientation: 'from-image' });
        const canvas = doc.createElement('canvas');
        const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const frame = context.getImageData(0, 0, canvas.width, canvas.height);
        if (!settled) finish(decode(frame));
      } catch { finish({ error: 'IMAGE_ERROR' }); }
      finally { bitmap?.close(); }
    }, { once: true });
    try { input.click(); } catch { finish({ error: 'IMAGE_ERROR' }); }
  });
}
