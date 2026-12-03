import jsQR from '../mobile/app/www/vendor/jsqr.mjs';

// Independent decoder, including a four-module quiet zone around the rendered matrix.
export function decodeQrMatrix(modules) {
  const scale = 6;
  const dim = (modules.length + 8) * scale;
  const pixels = new Uint8ClampedArray(dim * dim * 4).fill(255);
  modules.forEach((row, y) => row.forEach((dark, x) => {
    if (!dark) return;
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const at = (((y + 4) * scale + dy) * dim + (x + 4) * scale + dx) * 4;
      pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
    }
  }));
  return jsQR(pixels, dim, dim)?.data ?? null;
}
