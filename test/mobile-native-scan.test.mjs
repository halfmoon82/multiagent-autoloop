import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeQr } from '../public/qr.mjs';

const payload = `autoloop://bind?token=${'a'.repeat(64)}`;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const load = () => import('../mobile/app/www/native-scan.mjs');

test('native scanner: cancel settles visibly, retry works, payload uses strict shared parser', async () => {
  const { createNativeScanSession, NATIVE_SCAN_MESSAGES } = await load();
  const errors = []; const results = []; let calls = 0;
  const session = createNativeScanSession({ run: async () => ++calls === 1 ? { cancelled: true } : { text: payload }, onPayload: t => results.push(t), onError: e => errors.push(e) });
  await session.start();
  assert.deepEqual(results, []); assert.deepEqual(errors, [NATIVE_SCAN_MESSAGES.cancelled]);
  await session.start(); assert.deepEqual(results, [payload]);
});

test('native scanner: navigation discards late results without affecting retry', async () => {
  const { createNativeScanSession } = await load(); const old = deferred(); const results = [];
  let calls = 0;
  const session = createNativeScanSession({ run: () => ++calls === 1 ? old.promise : Promise.resolve({ text: payload }), onPayload: t => results.push(t) });
  const opening = session.start(); session.stop(); await session.start(); old.resolve({ text: payload }); await opening;
  assert.deepEqual(results, [payload]);
});

test('native scanner: invalid, ambiguous, missing bridge and timeout never submit or expose content', async () => {
  const { createNativeScanSession, nativeScanBridge, NATIVE_SCAN_MESSAGES } = await load();
  for (const result of [{ text: 'private-invalid-content' }, { error: 'AMBIGUOUS' }, { error: 'PERMISSION_DENIED' }]) {
    const errors = []; let submitted = false;
    await createNativeScanSession({ run: async () => result, onPayload: () => { submitted = true; }, onError: e => errors.push(e) }).start();
    assert.equal(submitted, false); assert.equal(errors.length, 1); assert.ok(!errors[0].includes('private-invalid-content'));
  }
  const errors = [];
  await createNativeScanSession({ run: () => new Promise(() => {}), timeoutMs: 5, onError: e => errors.push(e) }).start();
  assert.deepEqual(errors, [NATIVE_SCAN_MESSAGES.timeout]);
  await assert.rejects(() => nativeScanBridge({ Capacitor: {} }).startCamera(), /NO_BRIDGE/);
});

test('browser album: real synthetic image, unrelated codes and multiple binding codes', async () => {
  const { decodeAlbumFrame } = await import('../mobile/app/www/album.mjs');
  const image = texts => {
    const width = 350 * texts.length, height = 350;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    texts.forEach((text, i) => {
      const { size, modules } = encodeQr(text); const scale = 6;
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y][x])
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
          const at = ((y * scale + 30 + dy) * width + i * 350 + x * scale + 30 + dx) * 4;
          data[at] = data[at + 1] = data[at + 2] = 0;
        }
    });
    return { data, width, height };
  };
  assert.deepEqual(decodeAlbumFrame(image([payload])), { text: payload });
  assert.deepEqual(decodeAlbumFrame(image(['unrelated', payload])), { text: payload });
  assert.deepEqual(decodeAlbumFrame(image([payload, 'b'.repeat(64)])), { error: 'AMBIGUOUS' });
  assert.deepEqual(decodeAlbumFrame(image(['unrelated'])), { error: 'INVALID_BIND' });
  const newPayload = `https://console.example.com:8443/mobile/#bind=${'a'.repeat(64)}`;
  assert.deepEqual(decodeAlbumFrame(image([newPayload])), { text: newPayload });
  assert.deepEqual(decodeAlbumFrame(image([newPayload, payload])), { error: 'AMBIGUOUS' });
});
