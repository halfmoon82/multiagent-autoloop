# QR Encoder

- Package: `qrcode-generator@2.0.4`, by Kazuhiko Arase.
- Source: https://registry.npmjs.org/qrcode-generator/-/qrcode-generator-2.0.4.tgz
- Upstream: https://github.com/kazuhikoarase/qrcode-generator
- License: MIT (upstream module header; full terms in `qrcode-generator.LICENSE`).
- npm integrity (verified before import): `sha512-mZSiP6RnbHl4xL2Ap5HfkjLnmxfKcPWpWe/c+5XxCuetEenqmNFf1FH/ftXPCtFG5/TDobjsjz6sSNL0Sr8Z9g==`.
- `qrcode-generator.mjs` is the unmodified `package/dist/qrcode.mjs` ESM entry.
  Loaded locally through an explicit static allowlist; no CDN or runtime download.
- Binding URLs are ASCII; the upstream default byte encoder is used. Automatic
  version selection and error correction level L preserve the matrix API in
  `../qr.mjs`. Independent decoding uses the existing jsQR test dependency.
