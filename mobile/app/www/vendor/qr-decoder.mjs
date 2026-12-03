// 二维码图像解码入口：只吃 RGBA 像素，输出文本；不碰 DOM、网络、存储。
// 解码内核换成成熟的 jsQR 1.4.0（同目录 jsqr.mjs，Apache-2.0，许可证 jsqr.LICENSE）：
// 带 Reed-Solomon 纠错、版本 1-40、透视（单应）取样与自适应二值化，相机斜拍、反光、轻微模糊都能读。
// 旧的自研内核只有版本 1-5 / ECL-L / 仿射取样、没有纠错，顶边收窄 5% 的透视帧就解不出来。
// 对外接口不变：decodeQrImage(data, width, height) → 文本或 null（异常一律当作没识别到）。
import jsQR from './jsqr.mjs';

export function decodeQrImage(data, width, height) {
  try {
    if (!data || !width || !height || data.length < width * height * 4) return null;
    // 屏幕上的绑定码是深色码点、浅色底；不做反色重试，失败帧不额外多花一倍解码时间。
    const result = jsQR(data, width, height, { inversionAttempts: 'dontInvert' });
    return result && typeof result.data === 'string' && result.data ? result.data : null;
  } catch {
    return null; // 没有二维码 / 图像无效一律返回 null，由上层决定提示文案
  }
}
