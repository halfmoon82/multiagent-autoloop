// 持久化任务存储与单并发队列：跨进程共享 jobs 目录，宿主与面板进程只做秒级读写。
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { CAPABILITIES, PolicyError, atomicWriteFile, ensurePrivateDir } from './policy.mjs';

const TERMINAL = new Set(['succeeded', 'failed', 'waiting_login', 'cancelled']);
const JOB_ID_RE = /^job_[a-z0-9]+_[0-9a-f]{8}$/;
const MAX_SUMMARY_CHARS = 3500;
const CLAIM_STALE_MS = 60_000;
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function makeSummary(text, max = MAX_SUMMARY_CHARS) {
  const clean = String(text ?? '').replace(/\u0000/g, '').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}\n\n…（摘要已截断，完整正文见本地 Markdown 报告文件）`;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function redactErrorText(text) {
  return String(text || '未知错误').replace(/(cookie|authorization|token)\s*[:=]\s*\S+/gi, '$1=[REDACTED]').slice(0, 600);
}

export class JobStore {
  constructor(dataDir, { maxQueue = 20, now = () => Date.now() } = {}) {
    this.dataDir = ensurePrivateDir(dataDir);
    this.dir = ensurePrivateDir(path.join(dataDir, 'jobs'));
    this.maxQueue = maxQueue;
    this.now = now;
  }

  nowIso() { return new Date(this.now()).toISOString(); }

  fileFor(jobId) {
    if (!JOB_ID_RE.test(String(jobId || ''))) throw new PolicyError('INVALID_JOB_ID', '任务编号格式不正确。');
    return path.join(this.dir, `${jobId}.json`);
  }

  withLock(file, fn) {
    const lock = `${file}.lock`;
    let acquired = false;
    for (let i = 0; i < 40; i++) {
      try { mkdirSync(lock, { mode: 0o700 }); acquired = true; break; }
      catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try { if (Date.now() - statSync(lock).mtimeMs > 30_000) { rmdirSync(lock); continue; } } catch { /* 下次重试 */ }
        sleepSync(10);
      }
    }
    if (!acquired) throw new PolicyError('STORE_BUSY', '任务存储正忙，请稍后重试。');
    try { return fn(); } finally { try { rmdirSync(lock); } catch { /* 忽略 */ } }
  }

  writeRecord(file, record) {
    atomicWriteFile(file, JSON.stringify(record, null, 2) + '\n', 0o600);
    return record;
  }

  list({ limit = 50 } = {}) {
    let files;
    try { files = readdirSync(this.dir).filter(name => name.endsWith('.json')); }
    catch { return []; }
    const items = [];
    for (const name of files) {
      try { items.push(JSON.parse(readFileSync(path.join(this.dir, name), 'utf8'))); } catch { /* 忽略损坏文件 */ }
    }
    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || String(b.jobId).localeCompare(String(a.jobId)));
    return limit === null ? items : items.slice(0, limit);
  }

  get(jobId) {
    const file = this.fileFor(jobId);
    if (!existsSync(file)) return null;
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  }

  update(jobId, patch) {
    const file = this.fileFor(jobId);
    if (!existsSync(file)) return null;
    return this.withLock(file, () => {
      let current;
      try { current = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
      const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
      return this.writeRecord(file, next);
    });
  }

  queueStats() {
    this.recoverInterrupted();
    const all = this.list({ limit: null });
    const stats = { queued: 0, running: 0, waitingLogin: 0, total: all.length };
    for (const job of all) {
      if (job.status === 'queued') stats.queued++;
      else if (job.status === 'running') stats.running++;
      else if (job.status === 'waiting_login') stats.waitingLogin++;
    }
    return stats;
  }

  enqueue({ capability, originSessionId, title, params = {} }) {
    this.recoverInterrupted();
    if (!CAPABILITIES.includes(capability)) throw new PolicyError('INVALID_CAPABILITY', '未知的研究能力。');
    const origin = String(originSessionId || '').trim();
    if (!origin || origin.length > 200) throw new PolicyError('ORIGIN_SESSION_REQUIRED', '缺少发起会话 originSessionId，无法保证结果只回传到原会话。');
    const stats = this.queueStats();
    if (stats.queued + stats.running >= this.maxQueue) {
      throw new PolicyError('QUEUE_FULL', `后台研究队列已满（最多 ${this.maxQueue} 条），请等现有任务完成后再试。`);
    }
    const ts = this.now();
    const jobId = `job_${ts.toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const record = {
      jobId,
      kind: capability,
      capability,
      title: String(title || '').slice(0, 160),
      originSessionId: origin,
      params,
      status: 'queued',
      deliver: params.deliver !== false,
      createdAt: new Date(ts).toISOString(),
      startedAt: null,
      finishedAt: null,
      deliveredAt: null,
      deliveryState: params.deliver === false ? 'not_required' : 'pending',
      deliveryClaimId: null,
      deliveryClaimedAt: null,
      deliveryAttempts: 0,
      cancelRequested: false,
      errorCode: null,
      errorMessage: null,
      summaryText: null,
      reportPath: null,
      notebookUrl: typeof params.notebookUrl === 'string' ? params.notebookUrl : null,
      ownerPid: null,
      heartbeatAt: null,
    };
    const file = this.fileFor(jobId);
    return this.withLock(file, () => this.writeRecord(file, record));
  }

  cancelByPolicy(capability = null, reason = '因开关关闭已取消') {
    const all = this.list({ limit: null });
    let cancelled = 0;
    for (const job of all) {
      if (capability && job.capability !== capability) continue;
      if (job.status === 'queued') {
        this.update(job.jobId, {
          status: 'cancelled',
          errorCode: 'cancelled_by_policy',
          errorMessage: reason,
          cancelRequested: true,
          finishedAt: this.nowIso(),
        });
        cancelled++;
      } else if (job.status === 'running') {
        this.update(job.jobId, { cancelRequested: true });
      }
    }
    return cancelled;
  }

  recoverInterrupted() {
    const all = this.list({ limit: null });
    let recovered = 0;
    for (const job of all) {
      if (job.status === 'running' && Number.isInteger(job.ownerPid) && job.ownerPid > 0 && !isPidAlive(job.ownerPid)) {
        this.update(job.jobId, {
          status: 'failed',
          errorCode: 'INTERRUPTED_BY_RESTART',
          errorMessage: '插件进程重启导致任务中断，未自动重跑以避免重复写入笔记本；请确认后重新发起。',
          finishedAt: this.nowIso(),
          ownerPid: null,
        });
        recovered++;
      }
    }
    return recovered;
  }

  nextQueued() {
    const queued = this.list({ limit: null })
      .filter(job => job.status === 'queued')
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return queued[0] || null;
  }

  completeSuccess(jobId, { markdown, summaryText, notebookUrl }) {
    const mdFile = path.join(this.dir, `${jobId}.md`);
    const body = String(markdown || summaryText || '').trim() || '（本次任务未返回正文）';
    atomicWriteFile(mdFile, body.endsWith('\n') ? body : `${body}\n`, 0o600);
    chmodSync(mdFile, 0o600);
    return this.update(jobId, current => {
      if (current.cancelRequested || current.status === 'cancelled') {
        return { status: 'cancelled', errorCode: current.errorCode || 'cancelled_by_policy', finishedAt: this.nowIso(), ownerPid: null };
      }
      return {
        status: 'succeeded',
        finishedAt: this.nowIso(),
        summaryText: makeSummary(summaryText || body),
        reportPath: mdFile,
        notebookUrl: notebookUrl || current.notebookUrl || null,
        deliveryState: current.deliver === false ? 'not_required' : 'pending',
        errorCode: null,
        errorMessage: null,
        ownerPid: null,
      };
    });
  }

  claimDeliverables({ limit = 5 } = {}) {
    this.recoverInterrupted();
    const nowMs = this.now();
    // 终态中除用户主动取消（cancelled）外都需回传：succeeded / failed / waiting_login。
    const deliverable = status => TERMINAL.has(status) && status !== 'cancelled';
    const candidates = this.list({ limit: null })
      .filter(job => deliverable(job.status) && job.deliver !== false && !job.deliveredAt
        && job.deliveryState !== 'session_unavailable'
        && (job.deliveryState !== 'claimed' || nowMs - Date.parse(job.deliveryClaimedAt || 0) > CLAIM_STALE_MS))
      .sort((a, b) => String(a.finishedAt).localeCompare(String(b.finishedAt)))
      .slice(0, Math.max(1, Math.min(20, Number(limit) || 5)));
    const claimed = [];
    for (const job of candidates) {
      const claimId = randomUUID();
      const updated = this.update(job.jobId, current => {
        if (!deliverable(current.status) || current.deliveredAt || current.deliveryState === 'session_unavailable') return current;
        if (current.deliveryState === 'claimed' && nowMs - Date.parse(current.deliveryClaimedAt || 0) <= CLAIM_STALE_MS) return current;
        return {
          deliveryState: 'claimed',
          deliveryClaimId: claimId,
          deliveryClaimedAt: new Date(nowMs).toISOString(),
          deliveryAttempts: Number(current.deliveryAttempts || 0) + 1,
        };
      });
      if (updated?.deliveryState === 'claimed' && updated.deliveryClaimId === claimId) claimed.push(updated);
    }
    return claimed;
  }

  confirmDelivery({ jobId, claimId, outcome }) {
    const job = this.get(jobId);
    if (!job) return null;
    if (job.deliveryState !== 'claimed' || !claimId || job.deliveryClaimId !== claimId) return job;
    if (outcome === 'delivered') {
      return this.update(jobId, { deliveryState: 'delivered', deliveredAt: this.nowIso(), deliveryClaimId: null, deliveryClaimedAt: null });
    }
    if (outcome === 'session_unavailable') {
      return this.update(jobId, { deliveryState: 'session_unavailable', deliveryClaimId: null, deliveryClaimedAt: null });
    }
    return this.update(jobId, { deliveryState: 'pending', deliveryClaimId: null, deliveryClaimedAt: null });
  }

  reportMarkdownPath(jobId) {
    this.fileFor(jobId);
    return path.join(this.dir, `${jobId}.md`);
  }
}

export class JobWorker {
  constructor(store, { runJob, checkAllowed, onLoginRequired, pollMs = 2000, now = () => Date.now() }) {
    this.store = store;
    this.runJob = runJob;
    this.checkAllowed = checkAllowed;
    this.onLoginRequired = onLoginRequired;
    this.pollMs = pollMs;
    this.now = now;
    this.running = false;
    this.retryTimer = null;
    this.stopping = false;
    this.currentAbort = null;
    this.currentJobId = null;
    this.lockDir = path.join(store.dataDir, '.job-worker.lock');
  }

  wake({ delayMs = 0 } = {}) {
    if (this.stopping || this.running || this.retryTimer) return;
    const start = () => {
      this.retryTimer = null;
      if (this.stopping || this.running) return;
      this.running = true;
      this.currentPromise = new Promise(resolve => setImmediate(resolve)).then(() => this.#loop()).catch(() => {}).finally(() => {
        this.running = false;
        this.#releaseLock();
        if (this.stopping) return;
        let next = null;
        try { next = this.store.nextQueued(); } catch { next = null; }
        if (next && !this.stopping && !this.#loginPaused()) this.wake({ delayMs: 1500 });
      });
    };
    if (delayMs > 0) {
      this.retryTimer = setTimeout(start, delayMs);
      this.retryTimer.unref?.();
    } else start();
  }

  async stop() {
    this.stopping = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.currentAbort?.abort();
    this.#releaseLock();
    try { await this.currentPromise; } catch { /* loop 内部已收敛 */ }
  }

  // 进程退出前同步收敛本实例正在执行的任务，避免 shutdown 窗口内异步 stop() 来不及落盘。
  stopSync() {
    this.stopping = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const jobId = this.currentJobId;
    this.currentJobId = null;
    if (jobId) {
      try {
        this.store.update(jobId, current => (current?.status === 'running' && current.ownerPid === process.pid)
          ? {
              status: 'failed',
              errorCode: 'INTERRUPTED_BY_RESTART',
              errorMessage: '插件进程退出导致任务中断，未自动重跑以避免重复写入笔记本；请确认后重新发起。',
              finishedAt: new Date(this.now()).toISOString(),
              ownerPid: null,
            }
          : current);
      } catch { /* 退出前尽力落盘 */ }
    }
    this.#releaseLock();
  }

  #loginPaused() {
    return this.checkLoginPaused ? this.checkLoginPaused() : false;
  }

  setLoginPausedCheck(fn) { this.checkLoginPaused = fn; }

  #acquireLock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        mkdirSync(this.lockDir, { mode: 0o700 });
        writeFileSync(path.join(this.lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
        return true;
      } catch (error) {
        if (error?.code !== 'EEXIST') return false;
        try {
          const owner = JSON.parse(readFileSync(path.join(this.lockDir, 'owner.json'), 'utf8'));
          if (owner.pid !== process.pid && isPidAlive(owner.pid)) return false;
        } catch { /* 锁目录残留无 owner 时按年龄回收 */ }
        try {
          if (Date.now() - statSync(this.lockDir).mtimeMs < 30_000 && attempt === 0) return false;
        } catch { return false; }
        try { rmSync(this.lockDir, { recursive: true, force: true }); } catch { return false; }
      }
    }
    return false;
  }

  #releaseLock() {
    try {
      const owner = JSON.parse(readFileSync(path.join(this.lockDir, 'owner.json'), 'utf8'));
      if (owner.pid === process.pid) rmSync(this.lockDir, { recursive: true, force: true });
    } catch { /* 已释放 */ }
  }

  async #loop() {
    while (!this.stopping && !this.#loginPaused()) {
      try { this.store.recoverInterrupted(); } catch { /* 下轮重试 */ }
      let next = null;
      try { next = this.store.nextQueued(); } catch { return; }
      if (!next) return;
      if (!this.#acquireLock()) return;
      try {
        const claimed = this.store.update(next.jobId, current => current.status === 'queued'
          ? { status: 'running', startedAt: new Date(this.now()).toISOString(), ownerPid: process.pid, heartbeatAt: Date.now() }
          : current);
        if (claimed?.status !== 'running') continue;
        this.currentJobId = next.jobId;

        const policyCheck = this.checkAllowed ? this.checkAllowed(next) : null;
        if (policyCheck !== true) {
          this.store.update(next.jobId, {
            status: 'cancelled',
            errorCode: policyCheck?.code === 'CAPABILITY_DISABLED' || !policyCheck ? 'cancelled_by_policy' : policyCheck.code,
            errorMessage: policyCheck?.message || '能力已关闭，任务已取消。',
            cancelRequested: true,
            finishedAt: new Date(this.now()).toISOString(),
            ownerPid: null,
          });
          continue;
        }

        const abort = new AbortController();
        this.currentAbort = abort;
        const timer = setInterval(() => {
          const fresh = this.store.get(next.jobId);
          if (!fresh || fresh.cancelRequested || fresh.status === 'cancelled') { abort.abort(); return; }
          if (this.checkAllowed && this.checkAllowed(next) !== true) { abort.abort(); return; }
          this.store.update(next.jobId, { heartbeatAt: Date.now() });
          try {
            const ownerFile = path.join(this.lockDir, 'owner.json');
            if (existsSync(ownerFile)) writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
          } catch { /* 忽略心跳写锁失败 */ }
        }, this.pollMs);
        timer.unref?.();

        try {
          const result = await this.runJob(claimed, { signal: abort.signal });
          if (this.currentJobId === next.jobId) this.store.completeSuccess(next.jobId, result || {});
        } catch (error) {
          if (this.currentJobId !== next.jobId) return;
          const code = error?.code || 'JOB_FAILED';
          const fresh = this.store.get(next.jobId);
          if (code === 'LOGIN_REQUIRED') {
            this.store.update(next.jobId, {
              status: 'waiting_login',
              errorCode: 'LOGIN_REQUIRED',
              errorMessage: '本机 Google 登录已失效或遇到人机验证，请在插件面板点「打开本机登录窗口」亲自完成登录后，再点「重新检测登录」。',
              finishedAt: new Date(this.now()).toISOString(),
              ownerPid: null,
            });
            this.onLoginRequired?.();
          } else if (code === 'CANCELLED' || abort.signal.aborted || fresh?.cancelRequested) {
            this.store.update(next.jobId, {
              status: 'cancelled',
              errorCode: fresh?.errorCode || 'cancelled_by_policy',
              errorMessage: fresh?.errorMessage || '因开关关闭已取消',
              finishedAt: new Date(this.now()).toISOString(),
              ownerPid: null,
            });
          } else {
            this.store.update(next.jobId, {
              status: 'failed',
              errorCode: code,
              errorMessage: redactErrorText(error?.message),
              finishedAt: new Date(this.now()).toISOString(),
              ownerPid: null,
            });
          }
        } finally {
          clearInterval(timer);
          this.currentAbort = null;
        }
      } finally {
        this.currentJobId = null;
        // 任何 continue/异常路径都必须释放本任务持有的跨进程执行锁，防止后续任务永久卡死。
        this.#releaseLock();
      }
    }
  }
}

export function toPanelJob(job) {
  if (!job) return null;
  return {
    id: job.jobId,
    jobId: job.jobId,
    kind: job.kind,
    capability: job.capability,
    title: job.title || '',
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    deliveredAt: job.deliveredAt || null,
    deliveryState: job.deliveryState || null,
    summaryPreview: job.summaryText ? String(job.summaryText).slice(0, 200) : null,
    summaryText: job.summaryText || null,
    reportPath: job.reportPath || null,
    notebookUrl: job.notebookUrl || null,
    errorCode: job.errorCode || null,
    errorMessage: job.errorMessage || null,
  };
}

export function toJobStatus(job) {
  if (!job) return null;
  return {
    ...toPanelJob(job),
    originSessionId: job.originSessionId,
    delivered: Boolean(job.deliveredAt),
  };
}
