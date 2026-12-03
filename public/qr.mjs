// Offline qrcode-generator 2.0.4 (MIT); source and integrity: vendor/THIRD_PARTY.md.
import qrcode from './vendor/qrcode-generator.mjs';

export function encodeQr(text) {
  const payload = String(text);
  const qr = qrcode(0, 'L');
  qr.addData(payload, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  const modules = Array.from({ length: size }, (_, y) =>
    Array.from({ length: size }, (_, x) => qr.isDark(y, x)));
  return { size, modules, version: (size - 17) / 4, payload };
}
