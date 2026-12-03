import { parseBindPayload } from './shell.mjs';

export const NATIVE_SCAN_MESSAGES = Object.freeze({
  cancelled: '已取消，可重新扫码或从相册选择。',
  timeout: '识别超时，请重试或手工粘贴。',
  NO_BRIDGE: '原生扫码组件不可用，请更新 App 或手工粘贴。',
  PERMISSION_DENIED: '相机权限被拒绝，请在系统设置中允许，或从相册选择。',
  NO_QR: '图片中没有识别到二维码，请换一张图片重试。',
  AMBIGUOUS: '图片中有多个绑定二维码，请只保留一个后重试。',
  IMAGE_ERROR: '无法读取图片，请换一张图片重试。',
  BUSY: '原生扫码尚未结束，请先关闭系统扫码或选图界面后重试。',
  CAMERA_ERROR: '相机无法打开，请重试或从相册选择。',
  INVALID_BIND: '这不是有效的 NoMoTo 一次性绑定码，请重新选择或手工粘贴。',
  generic: '扫码失败，请重试或手工粘贴。',
});

// The shim also works on local Capacitor assets, where page-load injection may race imports.
export function nativeScanBridge(scope = globalThis) {
  if (scope.AutoloopQrScan) return scope.AutoloopQrScan;
  const plugin = () => scope.Capacitor?.Plugins?.AutoloopQrScan
    || scope.Capacitor?.registerPlugin?.('AutoloopQrScan');
  const call = method => async () => {
    const p = plugin();
    if (!p && typeof scope.Capacitor?.nativePromise === 'function') return scope.Capacitor.nativePromise('AutoloopQrScan', method, {});
    if (typeof p?.[method] !== 'function') throw new Error('NO_BRIDGE');
    return p[method]();
  };
  return { startCamera: call('startCamera'), pickImage: call('pickImage') };
}

export function createNativeScanSession({ run, onPayload = () => {}, onError = () => {}, timeoutMs = 125000 } = {}) {
  let generation = 0; let active = false; let cancelWait = null; let controller;
  const stop = () => { generation++; active = false; controller?.abort(); cancelWait?.(); cancelWait = null; };
  return {
    get active() { return active; },
    stop,
    async start() {
      stop(); const mine = generation; active = true; let timer; controller = new AbortController();
      const signal = controller.signal;
      try {
        const result = await Promise.race([
          Promise.resolve().then(() => run({ signal })),
          new Promise(resolve => { cancelWait = () => resolve(null); }),
          new Promise(resolve => { timer = setTimeout(() => resolve({ error: 'timeout' }), timeoutMs); }),
        ]);
        if (mine !== generation) return false;
        active = false;
        if (result?.cancelled) { onError(NATIVE_SCAN_MESSAGES.cancelled); return false; }
        if (!result || result.error) {
          onError(NATIVE_SCAN_MESSAGES[result?.error] || NATIVE_SCAN_MESSAGES.generic); return false;
        }
        let text = result.text;
        try { parseBindPayload(text); }
        catch { onError(NATIVE_SCAN_MESSAGES.INVALID_BIND); return false; }
        await onPayload(text);
        return true;
      } catch (error) {
        if (mine === generation) onError(NATIVE_SCAN_MESSAGES[error?.code || error?.message] || NATIVE_SCAN_MESSAGES.generic);
        return false;
      } finally {
        clearTimeout(timer);
        if (mine === generation) { active = false; cancelWait = null; }
      }
    },
  };
}
