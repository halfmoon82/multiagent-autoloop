// 官方应用级 VPN 令牌桶双维度限流（peerId / deviceInstallId 相互隔离）与大文件流式中转限速。
export const DEFAULT_LARGE_STREAM_THRESHOLD_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_RELAY_RATE_BYTES_PER_SEC = 512 * 1024; // 512 KB/s
const DEFAULT_CHUNK_BYTES = 32 * 1024;

export function createTokenBucketLimiter({
  capacity = 60,
  refillPerSec = 30,
  now = () => Date.now(),
  maxBuckets = 10_000,
} = {}) {
  const cap = Math.max(1, Number(capacity) || 60);
  const rate = Math.max(0.001, Number(refillPerSec) || 30);
  // shortcut: 单进程内存 Map 上限 10000 键 FIFO 淘汰，多实例横向扩展时可换共享存储
  const buckets = new Map();

  function getRefilled(key, ts) {
    let entry = buckets.get(key);
    if (!entry) {
      if (buckets.size >= maxBuckets) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
      entry = { tokens: cap, updatedAt: ts };
      buckets.set(key, entry);
      return entry;
    }
    const elapsedSec = Math.max(0, (ts - entry.updatedAt) / 1000);
    if (elapsedSec > 0) {
      entry.tokens = Math.min(cap, entry.tokens + elapsedSec * rate);
      entry.updatedAt = ts;
    }
    return entry;
  }

  function evaluate(entry, cost) {
    if (entry.tokens >= cost) {
      return { allowed: true, remaining: Math.floor(entry.tokens - cost), retryAfterMs: 0 };
    }
    const deficit = cost - entry.tokens;
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(1, Math.ceil((deficit / rate) * 1000)),
    };
  }

  return {
    peek(key, cost = 1) {
      if (!key) return { allowed: false, remaining: 0, retryAfterMs: 1000 };
      const entry = getRefilled(String(key), now());
      return evaluate(entry, cost);
    },
    consume(key, cost = 1) {
      if (!key) return { allowed: false, remaining: 0, retryAfterMs: 1000 };
      const entry = getRefilled(String(key), now());
      const verdict = evaluate(entry, cost);
      if (verdict.allowed) entry.tokens -= cost;
      return verdict;
    },
    size: () => buckets.size,
  };
}

export function createDualRateLimiter({
  peer = { capacity: 120, refillPerSec: 60 },
  install = { capacity: 60, refillPerSec: 30 },
  now = () => Date.now(),
} = {}) {
  const peerLimiter = createTokenBucketLimiter({ ...peer, now });
  const installLimiter = createTokenBucketLimiter({ ...install, now });

  return {
    // 先校验 deviceInstallId 再扣减 peerId，防止单一异常客户端耗尽整台控制台主机的令牌桶。
    check({ peerId, deviceInstallId, cost = 1 } = {}) {
      const installVerdict = installLimiter.peek(deviceInstallId, cost);
      if (!installVerdict.allowed) {
        return {
          allowed: false,
          scope: 'deviceInstallId',
          retryAfterMs: installVerdict.retryAfterMs,
          peerRemaining: null,
          installRemaining: 0,
        };
      }
      const peerVerdict = peerLimiter.peek(peerId, cost);
      if (!peerVerdict.allowed) {
        return {
          allowed: false,
          scope: 'peerId',
          retryAfterMs: peerVerdict.retryAfterMs,
          peerRemaining: 0,
          installRemaining: installVerdict.remaining,
        };
      }
      const iConsumed = installLimiter.consume(deviceInstallId, cost);
      const pConsumed = peerLimiter.consume(peerId, cost);
      return {
        allowed: true,
        scope: null,
        retryAfterMs: 0,
        peerRemaining: pConsumed.remaining,
        installRemaining: iConsumed.remaining,
      };
    },
  };
}

export function isThrottledPath(pathname) {
  if (typeof pathname !== 'string') return false;
  const clean = pathname.split('?')[0].toLowerCase();
  return clean.includes('/download');
}

function abortableSleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createStreamPacer({
  pathname = '',
  thresholdBytes = DEFAULT_LARGE_STREAM_THRESHOLD_BYTES,
  maxBytesPerSec = DEFAULT_RELAY_RATE_BYTES_PER_SEC,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  now = () => Date.now(),
  state = null,
} = {}) {
  const rate = Math.max(1024, Number(maxBytesPerSec) || DEFAULT_RELAY_RATE_BYTES_PER_SEC);
  const step = Math.max(1024, Number(chunkBytes) || DEFAULT_CHUNK_BYTES);
  const downloadRoute = isThrottledPath(pathname);
  const meter = state || { nextAvailableAt: 0, tail: Promise.resolve() };
  const freeWindow = downloadRoute ? step : Math.max(0, Number(thresholdBytes) ?? DEFAULT_LARGE_STREAM_THRESHOLD_BYTES);

  let totalBytes = 0;
  let throttledBytes = 0;
  let totalWaitMs = 0;

  return {
    async deliver(buffer, writeChunk, signal) {
      const src = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      for (let offset = 0; offset < src.length; offset += step) {
        if (signal?.aborted) return;
        const slice = src.subarray(offset, Math.min(src.length, offset + step));
        const reservation = meter.tail.then(() => {
          if (signal?.aborted) return null;
          const nowMs = now();
          const prevTotal = totalBytes;
          totalBytes += slice.length;
          const newlyThrottled = Math.max(0, totalBytes - Math.max(prevTotal, freeWindow));
          throttledBytes += newlyThrottled;
          const freeBytes = slice.length - newlyThrottled;
          const startAt = Math.max(nowMs, meter.nextAvailableAt || nowMs);
          const dueAt = startAt + (newlyThrottled / rate) * 1000;
          if (newlyThrottled > 0) meter.nextAvailableAt = dueAt;
          return { freeBytes, newlyThrottled, dueAt };
        });
        meter.tail = reservation.then(() => {}, () => {});
        const plan = await reservation;
        if (!plan) return;
        let waitMs = Math.ceil(plan.dueAt - now());
        if (waitMs > 0) {
          totalWaitMs += waitMs;
          await abortableSleep(waitMs, signal);
        }
        if (signal?.aborted) return;

        const writeTask = (meter.writeTail || Promise.resolve()).then(async () => {
          if (signal?.aborted) return;
          waitMs = Math.ceil(plan.dueAt - now());
          if (waitMs > 0) {
            totalWaitMs += waitMs;
            await abortableSleep(waitMs, signal);
          }
          if (signal?.aborted) return;
          if (plan.freeBytes > 0) await writeChunk(slice.subarray(0, plan.freeBytes));
          if (plan.newlyThrottled > 0) await writeChunk(slice.subarray(plan.freeBytes));
        });
        meter.writeTail = writeTask.then(() => {}, () => {});
        await writeTask;
      }
    },
    stats() {
      return { totalBytes, throttledBytes, throttled: throttledBytes > 0, totalWaitMs };
    },
  };
}
