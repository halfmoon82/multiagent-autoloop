// 扫码绑定的纯逻辑：解码摄像头帧、校验一次性载荷、管好相机生命周期与兜底提示。
// 不碰 DOM 装配（在 app.mjs），不写日志/存储，绝不把一次性二维码内容交给 console。
// 注入相机/解码器/校验器即可在 Node 里做边界测试；生产默认走 getUserMedia + 自带 vendor 解码库。
import { parseBindPayload, MobileShellError } from './shell.mjs';
import { decodeQrImage } from './vendor/qr-decoder.mjs';

export const SCAN_MESSAGES = Object.freeze({
  cameraDenied: '无法访问摄像头，请在浏览器或系统设置里允许相机权限，或改用手工粘贴二维码内容。',
  noCamera: '未检测到可用摄像头，请改用手工粘贴二维码内容。',
  cameraUnavailable: '当前环境不支持调用摄像头，请改用手工粘贴二维码内容。',
  invalidPayload: '这不是有效的 NoMoTo 一次性绑定码，请重新扫描或改用手工粘贴。',
  noQr: '没有识别到二维码，请对准二维码重试或改用手工粘贴。',
  decodeFailed: '二维码识别失败，请重试或改用手工粘贴。',
  noFrames: '摄像头已打开但没有拿到画面，请检查相机是否被其他应用占用后重试，或改用手工粘贴。',
  interrupted: '摄像头被系统中断或关闭，请重新点击扫码绑定，或改用手工粘贴。',
  openTimeout: '打开摄像头超时，请重试或改用手工粘贴二维码内容。',
  searching: '仍在识别，请保持二维码完整入镜、对焦并避免反光…',
  recognized: '已识别二维码，正在绑定…',
  generic: '扫码失败，请改用手工粘贴二维码内容。',
});

// 把 getUserMedia 的异常映射成可读中文提示；不把原始异常文案（可能含设备信息）透给用户。
export function describeCameraError(error) {
  const name = error?.name || '';
  if (['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(name)) return SCAN_MESSAGES.cameraDenied;
  if (['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError'].includes(name)) return SCAN_MESSAGES.noCamera;
  const message = error?.message || '';
  if (/permission|denied|拒绝|权限/i.test(message)) return SCAN_MESSAGES.cameraDenied;
  if (/not found|no camera|找不到|没有摄像头/i.test(message)) return SCAN_MESSAGES.noCamera;
  return SCAN_MESSAGES.generic;
}

// 解一帧：先由纯 JS 解码库读出文本，再用 shell.mjs 的严格格式校验一次性载荷。
// 没扫到码返回 null 等下一帧；扫到但格式不对抛 INVALID_BIND，提示不含二维码原文。
export function scanFrame(frame, { decode = decodeQrImage, validate = parseBindPayload } = {}) {
  if (!frame || !frame.data || !frame.width || !frame.height) return null;
  const text = decode(frame.data, frame.width, frame.height);
  if (typeof text !== 'string' || !text) return null;
  const token = validate(text); // 非 NoMoTo 载荷在此抛 MobileShellError('INVALID_BIND')
  return { text, token };
}

// 生产相机桥：优先后置摄像头；关闭时逐条 track.stop，不留下常亮的摄像头。
// video / mediaDevices / doc 都可注入，便于单测用假相机验证。
export function createUserMediaCamera({
  video,
  mediaDevices = globalThis.navigator?.mediaDevices,
  doc = globalThis.document,
} = {}) {
  let generation = 0; // 每次 open/abort 自增，让过期的 open 在拿到流后自行释放
  let pending = null; // 已取得但还没交付给会话的流（play/画布阶段），abort 时必须能停掉
  const released = new WeakSet(); // 同一条流只释放一次：abort、play 失败清理、close 可能先后撞上同一条流
  // 幂等释放：停轨道一次；只有 <video> 仍显示「这条流」时才清空 srcObject。
  // 旧启动晚归时 <video> 可能已被新相机接管，此时绝不能清掉新预览。
  const release = stream => {
    if (!stream || typeof stream !== 'object') return;
    if (!released.has(stream)) {
      released.add(stream);
      try { for (const track of stream.getTracks?.() || []) track.stop(); } catch { /* 停轨失败不阻断清理 */ }
    }
    if (video.srcObject === stream) video.srcObject = null;
  };
  const aborted = () => Object.assign(new Error('摄像头启动已取消'), { name: 'AbortError' });
  return {
    // 会话超时/取消时调用：停掉尚未交付的流，并让仍在等待的 open 在返回前自行释放。
    abort() {
      generation++;
      if (pending) { release(pending); pending = null; }
    },
    async open() {
      if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
        const error = new Error('当前环境不支持调用摄像头');
        error.name = 'NotFoundError';
        throw error;
      }
      const mine = ++generation;
      const stream = await mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      if (mine !== generation) { release(stream); throw aborted(); }
      pending = stream;
      let canvas; let context;
      try {
        video.srcObject = stream;
        if (typeof video.play === 'function') await video.play();
        if (mine !== generation) throw aborted();
        canvas = doc.createElement('canvas');
        context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('画布不可用');
      } catch (error) {
        // play / 画布任一步失败：已取得的轨道必须停掉，不能留下常亮摄像头。
        release(stream); // 幂等且只在 video 仍属于这条流时清空 srcObject
        if (pending === stream) pending = null;
        throw error;
      }
      pending = null;
      let stopped = false;
      return {
        read() {
          if (stopped) return null;
          // 系统收回相机（切后台、被其他应用抢占、权限撤销）时轨道变为 ended：明确报中断，不当成「没扫到码」。
          const tracks = stream.getTracks?.() || [];
          if (tracks.some(track => track.readyState === 'ended')) {
            throw Object.assign(new Error('摄像头轨道已结束'), { name: 'CameraInterruptedError' });
          }
          if (!video.videoWidth || !video.videoHeight) return null;
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          return context.getImageData(0, 0, canvas.width, canvas.height);
        },
        close() {
          if (stopped) return;
          stopped = true;
          release(stream);
        },
      };
    },
  };
}

// 扫码会话：打开相机 → 逐帧解码 → 合法载荷回调后立刻关相机 → 交给调用方提交绑定。
// 相机拒绝/无设备/非法载荷/长时间扫不到码都给中文提示并回到手工粘贴；全程不输出二维码内容。
export function createScanSession({
  openCamera,
  decode = decodeQrImage,
  validate = parseBindPayload,
  onPayload = () => {},
  onError = () => {},
  onProgress = () => {}, // 识别过久时的一次性提示（不结束扫描）
  abortOpen = () => {}, // 打开超时/取消时通知相机桥停掉尚未交付的流
  frameIntervalMs = 120,
  maxFrames = 150, // 实际解码过的帧数上限；到了仍没码才报「没识别到二维码」
  noFrameMs = 6000, // 打开后这么久都没有视频画面：报「没有画面」，与没识别到码区分
  openTimeoutMs = 10000,
  hintAfterMs = 8000,
} = {}) {
  let source = null;
  let timer = null;
  let hintTimer = null;
  let frames = 0; // 解码过的有效帧
  let running = false;
  let generation = 0; // stop/重启都会自增：过期的启动与过期的 tick 一律作废，互不污染
  let lastFrameAt = 0; // 最近一次拿到视频画面的时间（打开时记为起点）

  const closed = new WeakSet(); // 同一个相机源只关一次（迟到关闭与正常关闭可能重叠）
  const closeSource = current => {
    if (current && typeof current === 'object' && typeof current.close === 'function' && !closed.has(current)) {
      closed.add(current);
      try { current.close(); } catch { /* 关相机失败也要继续走兜底 */ }
    }
  };
  const stop = () => {
    generation++;
    running = false;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (hintTimer !== null) { clearTimeout(hintTimer); hintTimer = null; }
    const current = source;
    source = null;
    closeSource(current);
    try { abortOpen(); } catch { /* 取消通知失败不阻断 */ }
  };
  // 终止并报错：先关相机再提示，保证任何错误路径都不留下运行中的相机。
  const fail = message => { stop(); onError(message); };

  const tick = async mine => {
    if (mine !== generation || !running || !source) return;
    try {
      const frame = await source.read();
      if (mine !== generation) return; // 读帧期间被取消/重启
      if (frame) {
        frames++;
        lastFrameAt = Date.now();
        const result = scanFrame(frame, { decode, validate });
        if (result) {
          stop(); // 扫到合法载荷后立刻关摄像头，绑定在相机之外完成
          try { await onPayload(result.text, result.token); }
          catch (error) { onError(error?.message || SCAN_MESSAGES.generic); }
          return;
        }
        if (frames >= maxFrames) { fail(SCAN_MESSAGES.noQr); return; }
      } else if (Date.now() - lastFrameAt >= noFrameMs) {
        // 从打开（或上一帧）起连续 noFrameMs 没有新画面：含出过画面后视频尺寸丢失/流冻结，不会无限轮询。
        fail(SCAN_MESSAGES.noFrames);
        return;
      }
    } catch (error) {
      if (mine !== generation) return;
      if (error?.name === 'CameraInterruptedError') { fail(SCAN_MESSAGES.interrupted); return; }
      const invalid = error instanceof MobileShellError && error.code === 'INVALID_BIND';
      fail(invalid ? SCAN_MESSAGES.invalidPayload : SCAN_MESSAGES.decodeFailed);
      return;
    }
    if (mine === generation && running) timer = setTimeout(() => void tick(mine), frameIntervalMs);
  };

  return {
    get active() { return running; },
    async start() {
      stop(); // 重开前先收掉上一次可能还开着的摄像头，并使旧的挂起启动作废
      const mine = generation;
      frames = 0;
      let opened;
      let openTimer = null;
      let timedOut = false;
      try {
        const opening = new Promise(resolve => resolve(openCamera())); // 同步调用，openCamera 抛错也转成 rejection
        // 迟到的相机（超时/取消/被重启取代之后才返回）必须立刻关掉，不能常亮。
        opening.then(late => { if (mine !== generation || timedOut) closeSource(late); }, () => {});
        opened = await Promise.race([
          opening,
          new Promise((_, reject) => { openTimer = setTimeout(() => { timedOut = true; reject(Object.assign(new Error('open timeout'), { name: 'OpenTimeout' })); }, openTimeoutMs); }),
        ]);
      } catch (error) {
        if (mine !== generation) return false; // 已被取消/重启：静默，由新会话负责反馈
        if (error?.name === 'OpenTimeout') { fail(SCAN_MESSAGES.openTimeout); return false; }
        fail(describeCameraError(error));
        return false;
      } finally {
        if (openTimer !== null) clearTimeout(openTimer);
      }
      if (mine !== generation) { closeSource(opened); return false; }
      if (!opened || typeof opened.read !== 'function') {
        closeSource(opened);
        fail(SCAN_MESSAGES.cameraUnavailable);
        return false;
      }
      source = opened;
      running = true;
      lastFrameAt = Date.now();
      hintTimer = setTimeout(() => {
        hintTimer = null;
        if (mine === generation && running && frames > 0) { try { onProgress(SCAN_MESSAGES.searching); } catch { /* 提示失败不影响扫描 */ } }
      }, hintAfterMs);
      await tick(mine);
      return true;
    },
    stop,
  };
}
