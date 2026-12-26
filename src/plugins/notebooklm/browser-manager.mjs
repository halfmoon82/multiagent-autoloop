// 专用 Chrome 生命周期：独立 0700 profile、动态回环调试端口、空闲自动关闭、只清理自己拉起的进程。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { CdpSession, cdpHttp, closeTarget, createTarget, listTargets } from './cdp-client.mjs';
import { ensurePrivateDir } from './policy.mjs';

const HOME = homedir();
const CANDIDATES = [
  process.env.NOTEBOOKLM_CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  path.join(HOME, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/google/chrome/chrome',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : null,
  process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe') : null,
].filter(Boolean);

const PATH_NAMES = process.platform === 'win32' ? ['chrome.exe'] : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];

export function findChromeExecutable() {
  for (const candidate of CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of PATH_NAMES) {
      const full = path.join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

export class NotebookBrowserManager {
  constructor(dataDir, { idleMs = 10 * 60 * 1000, chromePath = null, headlessTasks = true, isBusy = null, extraArgs = [], attachUrl = process.env.NOTEBOOKLM_ATTACH_URL || null } = {}) {
    this.dataDir = ensurePrivateDir(dataDir);
    this.profileDir = ensurePrivateDir(path.join(dataDir, 'profile'));
    this.portFile = path.join(dataDir, 'browser.port.json');
    this.idleMs = idleMs;
    this.chromePath = chromePath || findChromeExecutable();
    this.headlessTasks = headlessTasks !== false;
    this.isBusy = isBusy;
    this.extraArgs = Array.isArray(extraArgs) ? [...extraArgs] : [];
    // 附着模式：连接本机已运行并已登录的浏览器调试端点，绝不启动、关闭或清理外部浏览器及其 profile。
    this.attachUrl = attachUrl ? String(attachUrl).replace(/\/+$/, '') : null;
    this.proc = null;
    this.port = null;
    this.visible = false;
    this.idleTimer = null;
    this.activeTasks = 0;
  }

  ensureProfileDir() {
    ensurePrivateDir(this.profileDir);
    const keep = path.join(this.profileDir, '.reaper-keep');
    if (!existsSync(keep)) writeFileSync(keep, 'notebooklm-plugin-private-profile\n', { mode: 0o600 });
    return this.profileDir;
  }

  touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.activeTasks > 0 || this.isBusy?.()) { this.touchIdle(); return; }
      this.stop().catch(() => {});
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  async probePort(port) {
    try { return await cdpHttp(port, '/json/version', 'GET', 1200); } catch { return null; }
  }

  async #acquireSpawnLock() {
    const lockDir = path.join(this.dataDir, '.browser-spawn.lock');
    for (let i = 0; i < 40; i++) {
      try {
        mkdirSync(lockDir, { mode: 0o700 });
        writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
        this.spawnLockDir = lockDir;
        return true;
      } catch (error) {
        if (error?.code !== 'EEXIST') return false;
        try {
          const owner = JSON.parse(readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
          let alive = false;
          try { process.kill(owner.pid, 0); alive = true; } catch { alive = false; }
          if (!alive) { rmSync(lockDir, { recursive: true, force: true }); continue; }
        } catch { /* 无 owner 时按目录年龄兜底 */ }
        try {
          if (Date.now() - statSync(lockDir).mtimeMs > 60_000) { rmSync(lockDir, { recursive: true, force: true }); continue; }
        } catch { continue; }
        await new Promise(r => setTimeout(r, 100));
      }
    }
    return false;
  }

  #releaseSpawnLock() {
    if (!this.spawnLockDir) return;
    try {
      const owner = JSON.parse(readFileSync(path.join(this.spawnLockDir, 'owner.json'), 'utf8'));
      if (owner.pid === process.pid) rmSync(this.spawnLockDir, { recursive: true, force: true });
    } catch {}
    this.spawnLockDir = null;
  }

  async #probeAttachVersion() {
    try {
      const res = await fetch(`${this.attachUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; }
  }

  async ensureRunning({ visible = false } = {}) {
    if (this.attachUrl) {
      const ver = await this.#probeAttachVersion();
      if (!ver?.webSocketDebuggerUrl) {
        const err = new Error(`附着的本机浏览器调试端口不可达：${this.attachUrl}。请确认该 Chrome 仍在运行。`);
        err.code = 'ATTACH_BROWSER_UNAVAILABLE';
        throw err;
      }
      this.port = Number(new URL(ver.webSocketDebuggerUrl || this.attachUrl).port) || Number(new URL(this.attachUrl).port);
      this.visible = true;
      this.touchIdle();
      return { port: this.port, attached: true, reused: true, pid: null };
    }
    if (this.proc && this.proc.exitCode === null) {
      if (visible && this.visible) { this.touchIdle(); return { port: this.port, pid: this.proc.pid, reused: true }; }
      if (!visible) { this.touchIdle(); return { port: this.port, pid: this.proc.pid, reused: true }; }
      await this.stop();
    }
    // 跨进程启动互斥：模型 MCP 子进程与宿主面板 MCP 子进程共享同一插件 profile，绝不允许同时拉起两台 Chrome。
    await this.#acquireSpawnLock();
    try {
      if (this.proc && this.proc.exitCode === null && !(visible && !this.visible)) {
        this.touchIdle();
        return { port: this.port, pid: this.proc.pid, reused: true };
      }
      if (!this.proc && existsSync(this.portFile)) {
        try {
          const saved = JSON.parse(readFileSync(this.portFile, 'utf8'));
          if (saved.port && await this.probePort(saved.port)) {
            if (!visible || saved.visible) {
              this.port = saved.port;
              this.visible = Boolean(saved.visible);
              this.touchIdle();
              return { port: this.port, pid: saved.pid, reused: true };
            }
            // 同一插件 profile 的无头实例需要切到可见窗口供用户登录：用 CDP Browser.close 正常退出后重启。
            try {
              const ver = await this.probePort(saved.port);
              if (ver?.webSocketDebuggerUrl) {
                const browser = await CdpSession.connect(ver.webSocketDebuggerUrl, { timeoutMs: 1500 });
                const closed = browser.send('Browser.close').catch(() => {});
                await Promise.race([closed, new Promise(r => setTimeout(r, 1000))]);
                browser.close();
              }
            } catch { /* 尝试直接继续 */ }
            await new Promise(r => setTimeout(r, 400));
          }
        } catch { /* 端口文件无效则重新启动 */ }
        try { unlinkSync(this.portFile); } catch {}
      }

      if (!this.chromePath || !existsSync(this.chromePath)) {
        const err = new Error('未找到本机 Chrome/Chromium 浏览器，请安装 Google Chrome 或设置 NOTEBOOKLM_CHROME_PATH。');
        err.code = 'CHROME_NOT_FOUND';
        throw err;
      }
      this.ensureProfileDir();
      const port = await getFreePort();
      const args = [
        `--user-data-dir=${this.profileDir}`,
        `--remote-debugging-port=${port}`,
        '--remote-debugging-address=127.0.0.1',
        '--remote-allow-origins=*',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--window-size=1280,900',
      ];
      if (!visible && this.headlessTasks) args.push('--headless=new');
      if (this.extraArgs.length) args.push(...this.extraArgs);
      args.push('about:blank');
      const child = spawn(this.chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr?.on('data', () => {});
      this.proc = child;
      this.port = port;
      this.visible = visible;
      child.on('exit', () => {
        if (this.proc === child) {
          this.proc = null;
          this.port = null;
          try { unlinkSync(this.portFile); } catch {}
        }
      });
      writeFileSync(this.portFile, JSON.stringify({ port, pid: child.pid, visible }), { mode: 0o600 });
      this.touchIdle();

      if (visible) {
        // 可见登录窗口给 2.2 秒内就绪机会（仍在 3 秒工具预算内），超时则后台继续启动。
        await this.#waitReady(port, 2200).catch(() => {});
        return { port, pid: child.pid, reused: false, starting: true };
      }

      await this.#waitReady(port, 10_000);
      return { port, pid: child.pid, reused: false };
    } finally {
      this.#releaseSpawnLock();
    }
  }

  async #waitReady(port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.probePort(port)) return;
      await new Promise(r => setTimeout(r, 150));
    }
    throw new Error('专用 Chrome 调试端口启动超时');
  }

  async openPage(url = 'about:blank', { background = true } = {}) {
    await this.ensureRunning({ visible: false });
    this.activeTasks++;
    this.touchIdle();
    const target = await createTarget(this.port, url, { background });
    let info = target;
    if (!info.webSocketDebuggerUrl) {
      const targets = await listTargets(this.port);
      info = targets.find(t => t.id === target.id) || target;
    }
    if (!info.webSocketDebuggerUrl) throw new Error('未能取得新标签页的调试连接地址');
    const cdp = await CdpSession.connect(info.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    let closed = false;
    return {
      cdp,
      targetId: info.id,
      port: this.port,
      close: async () => {
        if (closed) return;
        closed = true;
        cdp.close();
        await closeTarget(this.port, info.id);
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        this.touchIdle();
      },
    };
  }

  async openLoginWindow() {
    if (this.attachUrl) {
      // 附着模式下不弹任何新窗口，只确认现成浏览器可达；用户无需重复登录。
      return this.ensureRunning({ visible: true });
    }
    this.ensureProfileDir();
    const info = await this.ensureRunning({ visible: true });
    if (info.port) {
      await Promise.race([
        createTarget(info.port, 'https://notebook.google.com/', { background: false }).catch(() => null),
        new Promise(r => setTimeout(r, 600)),
      ]);
    }
    return info;
  }

  async stop() {
    if (this.attachUrl) {
      if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
      this.activeTasks = 0;
      return;
    }
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    try { unlinkSync(this.portFile); } catch {}
    const child = this.proc;
    this.proc = null;
    if (!child || child.exitCode !== null) return;
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        setTimeout(finish, 200).unref?.();
      }, 5000);
      child.once('exit', finish);
      try { child.kill('SIGTERM'); } catch { finish(); }
    });
  }

  // 宿主关闭 stdio 子进程时只给约 500ms 优雅退出窗口，必须同步杀掉自己拉起的 Chrome 主进程再退出。
  killSync() {
    if (this.attachUrl) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = null;
      return;
    }
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const pids = new Set();
    if (this.proc?.pid) pids.add(this.proc.pid);
    try { const saved = JSON.parse(readFileSync(this.portFile, 'utf8')); if (saved.pid) pids.add(saved.pid); } catch {}
    for (const pid of pids) {
      try {
        const out = spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 150 }).stdout || '';
        if (out.includes(this.profileDir)) process.kill(pid, 'SIGKILL');
      } catch {}
    }
    this.proc = null;
    try { unlinkSync(this.portFile); } catch {}
  }

  async clearLocalLogin() {
    if (this.attachUrl) {
      const err = new Error('当前连接的是本机已运行的现成浏览器，插件不会删除它的浏览器数据或关闭它的进程；如需切换登录账号请在该浏览器自身页面处理。');
      err.code = 'ATTACH_MODE_CLEAR_FORBIDDEN';
      throw err;
    }
    await this.stop();
    // 浏览器主进程退出后其 profile 锁与缓存目录释放；短暂重试避免残留文件竞争。
    for (let i = 0; i < 5; i++) {
      try { rmSync(this.profileDir, { recursive: true, force: true }); break; }
      catch { await new Promise(r => setTimeout(r, 200)); }
    }
    ensurePrivateDir(this.profileDir);
    return true;
  }
}

export function closeAllTargetsForDebug(port) {
  return listTargets(port).then(list => Promise.all(list.filter(t => t.type === 'page').map(t => closeTarget(port, t.id))));
}
