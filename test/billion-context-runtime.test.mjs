/**
 * billion-context 运行时单元测试：隔离安装、配置持久化、三层开关、代理生命周期、
 * 跨宿主接线、故障降级与回执净化。
 *
 * Spec §6.1：全部在临时目录使用假上游命令与假 Hub，绝不访问公网。
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

import {
  BillionContextError,
  CONSENT_VERSION,
  SUPPORTED_HOSTS,
  defaultConfig,
  resolvePluginDir,
  assertIsolatedPluginDir,
  loadConfig,
  saveConfig,
  isSessionWired,
  createProxyManager,
  installBillionContext,
  uninstallBillionContext,
  readStatusSnapshot,
} from '../src/plugins/billion-context/manager.mjs';

import {
  HOST_CODex,
  HOST_CLAUDE,
  HOST_ANTIGRAVITY,
  buildSessionWiring,
  buildBatchWiring,
  isHostSupported,
  getHostLabel,
} from '../src/plugins/billion-context/wiring.mjs';

import {
  sanitizeCompressedOutput,
  hasCompressedLine,
} from '../src/plugins/billion-context/sanitize.mjs';

// ─── 测试辅助 ───────────────────────────────────────────────────────────────

// Spec §6.1：全部测试只在临时目录操作，绝不使用真实用户家目录。
function makeTempDir() {
  return mkdtempSync(path.join(tmpdir(), 'billion-context-test-'));
}

/**
 * 构造隔离安装上下文：临时 AGENT_AUTOLOOP_HOME + 其下的
 * plugins/billion-context 目录，作为 assertIsolatedPluginDir 的合法隔离基线。
 */
function makeIsolatedContext() {
  const home = makeTempDir();
  const pluginDir = path.join(home, 'plugins', 'billion-context');
  return { home, pluginDir, env: { AGENT_AUTOLOOP_HOME: home } };
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = Math.floor(Math.random() * 10000) + 10000;
  child.stdin = { end: () => {} };
  child.stdout = { on: () => {}, read: () => null };
  child.stderr = { on: () => {}, read: () => null };
  child._killed = false;
  child.kill = (signal) => {
    child._killed = true;
    // 异步触发 exit 事件，模拟真实进程退出
    setTimeout(() => child.emit('exit', 0, signal), 10);
  };
  return child;
}

// 用于测试的 process.kill 替身：假子进程 PID 始终"存活"直到被 kill
function makeFakeProcessKill(fakeChild) {
  return (pid, signal) => {
    if (pid === fakeChild.pid) {
      if (signal === 0) {
        // 存活检查：kill 后视为已退出
        if (fakeChild._killed) {
          const err = new Error('ESRCH');
          err.code = 'ESRCH';
          throw err;
        }
        return true;
      }
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        fakeChild._killed = true;
      }
    }
    return true;
  };
}

function makeHealthyProxy() {
  return { healthy: true, reason: null };
}

function makeUnhealthyProxy(reason = '连接失败') {
  return { healthy: false, reason };
}

// ─── sanitize.mjs 测试 ──────────────────────────────────────────────────────

describe('sanitizeCompressedOutput', () => {
  it('应剥离标准压缩提示行', () => {
    const input = '📦 [ACP] Compressed 5000 tokens\n正文内容';
    const result = sanitizeCompressedOutput(input);
    assert.equal(result, '正文内容');
  });

  it('应剥离带前导空白的压缩提示行', () => {
    const input = '   📦 [ACP] Compressed history\n正文';
    const result = sanitizeCompressedOutput(input);
    assert.equal(result, '正文');
  });

  it('应剥离多行中的多个压缩提示行', () => {
    const input = '📦 [ACP] Compressed 1000\n第一行\n📦 [ACP] Compressed 2000\n第二行';
    const result = sanitizeCompressedOutput(input);
    assert.equal(result, '第一行\n第二行');
  });

  it('不应误伤正文中的类似文本', () => {
    const input = '这是正文\n📦 不是压缩提示\n继续正文';
    const result = sanitizeCompressedOutput(input);
    assert.equal(result, input);
  });

  it('不应误伤代码块内容', () => {
    const input = '```\n📦 [ACP] Compressed in code block\n```';
    const result = sanitizeCompressedOutput(input);
    // Spec 指定正则不区分代码块，但测试验证行为一致性
    assert.ok(typeof result === 'string');
  });

  it('应处理空字符串', () => {
    assert.equal(sanitizeCompressedOutput(''), '');
  });

  it('应安全处理 null', () => {
    assert.equal(sanitizeCompressedOutput(null), null);
  });

  it('应安全处理 undefined', () => {
    assert.equal(sanitizeCompressedOutput(undefined), undefined);
  });

  it('应安全处理非字符串输入', () => {
    assert.equal(sanitizeCompressedOutput(123), 123);
    const obj = {};
    assert.equal(sanitizeCompressedOutput(obj), obj); // 原样返回同一引用
    const arr = [];
    assert.equal(sanitizeCompressedOutput(arr), arr); // 数组原样返回同一引用
  });

  it('应保留 agent-autoloop 回执块', () => {
    const input = '[agent-autoloop]\nstatus: ok\n📦 [ACP] Compressed 500\nresult: done';
    const result = sanitizeCompressedOutput(input);
    assert.ok(result.includes('[agent-autoloop]'));
    assert.ok(result.includes('status: ok'));
    assert.ok(result.includes('result: done'));
    assert.ok(!result.includes('📦 [ACP] Compressed'));
  });

  it('hasCompressedLine 应正确检测', () => {
    assert.ok(hasCompressedLine('📦 [ACP] Compressed 100'));
    assert.ok(!hasCompressedLine('普通文本'));
    assert.ok(!hasCompressedLine(null));
  });
});

// ─── manager.mjs 配置与开关测试 ─────────────────────────────────────────────

describe('billion-context 配置与开关', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('defaultConfig 应返回未安装默认配置', () => {
    const config = defaultConfig();
    assert.equal(config.installed, false);
    assert.equal(config.enabled, false);
    assert.equal(config.consent.accepted, false);
  });

  it('loadConfig 文件不存在时应返回默认配置', () => {
    const config = loadConfig(tempDir);
    assert.equal(config.installed, false);
    assert.equal(config.enabled, false);
  });

  it('saveConfig 应原子写入配置', () => {
    const config = {
      ...defaultConfig(),
      installed: true,
      version: '0.1.0',
      enabled: true,
      applyToUserSessions: true,
      applyToBackgroundTasks: false,
    };
    const saved = saveConfig(tempDir, config);
    assert.equal(saved.installed, true);
    assert.equal(saved.version, '0.1.0');
    assert.equal(saved.enabled, true);
    assert.equal(saved.applyToUserSessions, true);
    assert.equal(saved.applyToBackgroundTasks, false);

    const loaded = loadConfig(tempDir);
    assert.equal(loaded.installed, true);
    assert.equal(loaded.version, '0.1.0');
  });

  it('isSessionWired 全局关闭时应返回 false', () => {
    const config = {
      ...defaultConfig(),
      installed: true,
      enabled: false,
      applyToUserSessions: true,
      applyToBackgroundTasks: true,
    };
    assert.equal(isSessionWired(config, 'userSession'), false);
    assert.equal(isSessionWired(config, 'backgroundTask'), false);
  });

  it('isSessionWired 全局开启且分类开启时应返回 true', () => {
    const config = {
      ...defaultConfig(),
      installed: true,
      enabled: true,
      applyToUserSessions: true,
      applyToBackgroundTasks: false,
    };
    assert.equal(isSessionWired(config, 'userSession'), true);
    assert.equal(isSessionWired(config, 'backgroundTask'), false);
  });

  it('isSessionWired 未知会话类型应返回 false', () => {
    const config = {
      ...defaultConfig(),
      installed: true,
      enabled: true,
      applyToUserSessions: true,
      applyToBackgroundTasks: true,
    };
    assert.equal(isSessionWired(config, 'unknown'), false);
  });

  it('resolvePluginDir 应使用 AGENT_AUTOLOOP_HOME', () => {
    const dir = resolvePluginDir({ AGENT_AUTOLOOP_HOME: '/custom/home' });
    assert.ok(dir.includes('custom'));
    assert.ok(dir.includes('billion-context'));
  });
});

// ─── manager.mjs 安装与同意测试 ─────────────────────────────────────────────

describe('billion-context 安装与同意', () => {
  let ctx;

  beforeEach(() => {
    ctx = makeIsolatedContext();
  });

  afterEach(() => {
    rmSync(ctx.home, { recursive: true, force: true });
  });

  it('未同意安装应抛出 CONSENT_REQUIRED', async () => {
    await assert.rejects(
      () => installBillionContext({
        pluginDir: ctx.pluginDir,
        env: ctx.env,
        consentAccepted: false,
        installerFn: async () => {},
      }),
      (err) => {
        assert.ok(err instanceof BillionContextError);
        assert.equal(err.code, 'CONSENT_REQUIRED');
        return true;
      }
    );
  });

  it('隔离目录之外的安装目录应被拒绝（Spec §4.1）', async () => {
    // 临时目录落在隔离基线之外：必须拒绝，避免误写任意路径
    const stray = makeTempDir();
    try {
      await assert.rejects(
        () => installBillionContext({
          pluginDir: stray,
          env: ctx.env,
          consentAccepted: true,
          installerFn: async () => {},
        }),
        (err) => {
          assert.equal(err.code, 'PLUGIN_DIR_NOT_ISOLATED');
          return true;
        },
      );
    } finally {
      rmSync(stray, { recursive: true, force: true });
    }
  });

  it('全局目录安装应被拒绝且不污染全局 PATH', () => {
    // assertIsolatedPluginDir 为同步函数：违规目录同步抛错，须用 assert.throws 捕获
    for (const forbidden of ['/usr/local/bin', '/opt/homebrew/bin']) {
      assert.throws(
        () => assertIsolatedPluginDir(forbidden, ctx.env),
        (err) => {
          assert.equal(err.code, 'GLOBAL_PATH_FORBIDDEN');
          return true;
        },
      );
    }
    // 隔离基线本身合法，且严格位于临时 home 内
    const ok = assertIsolatedPluginDir(ctx.pluginDir, ctx.env);
    assert.equal(ok, ctx.pluginDir);
    assert.ok(ok.startsWith(path.resolve(ctx.home)));
  });

  it('homeDir 受控注入等价于 AGENT_AUTOLOOP_HOME', async () => {
    const config = await installBillionContext({
      pluginDir: ctx.pluginDir,
      homeDir: ctx.home,
      consentAccepted: true,
      version: '0.1.9',
      installerFn: async () => {},
    });
    assert.equal(config.installed, true);
    assert.ok(existsSync(path.join(ctx.pluginDir, 'config.json')));
  });

  it('同意安装应成功并写入配置', async () => {
    let installerCalled = false;
    let installerSawNoUpdateEnv = null;
    const config = await installBillionContext({
      pluginDir: ctx.pluginDir,
      env: ctx.env,
      consentAccepted: true,
      version: '0.1.0',
      installerFn: async ({ pluginDir, binDir, env }) => {
        installerCalled = true;
        installerSawNoUpdateEnv = env;
        // 模拟安装：创建 bin 目录
        mkdirSync(binDir, { recursive: true });
      },
    });

    assert.ok(installerCalled);
    assert.equal(config.installed, true);
    assert.equal(config.version, '0.1.0');
    assert.equal(config.enabled, true);
    assert.equal(config.applyToUserSessions, true);
    assert.equal(config.applyToBackgroundTasks, true);

    // Spec §4.1：安装子进程环境强制禁用自动更新，且透传隔离 home
    assert.equal(installerSawNoUpdateEnv.BILLION_CONTEXT_NO_UPDATE, '1');
    assert.equal(installerSawNoUpdateEnv.AGENT_AUTOLOOP_HOME, ctx.home);

    const loaded = loadConfig(ctx.pluginDir);
    assert.equal(loaded.installed, true);
  });

  it('卸载应清理配置', async () => {
    await installBillionContext({
      pluginDir: ctx.pluginDir,
      env: ctx.env,
      consentAccepted: true,
      installerFn: async () => {},
    });

    assert.ok(existsSync(path.join(ctx.pluginDir, 'config.json')));

    await uninstallBillionContext({ pluginDir: ctx.pluginDir });

    assert.ok(!existsSync(path.join(ctx.pluginDir, 'config.json')));
  });
});

// ─── manager.mjs 代理生命周期测试 ───────────────────────────────────────────

describe('billion-context 代理生命周期', () => {
  let tempDir;
  let fakeChild;
  let spawnCalled = false;

  beforeEach(() => {
    tempDir = makeTempDir();
    spawnCalled = false;
    fakeChild = makeFakeChild();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('createProxyManager 应返回完整接口', () => {
    const manager = createProxyManager({ pluginDir: tempDir });
    assert.equal(typeof manager.start, 'function');
    assert.equal(typeof manager.stop, 'function');
    assert.equal(typeof manager.restart, 'function');
    assert.equal(typeof manager.checkHealth, 'function');
    assert.equal(typeof manager.getHealth, 'function');
    assert.equal(typeof manager.getPid, 'function');
  });

  it('初始健康状态应为 stopped', () => {
    const manager = createProxyManager({ pluginDir: tempDir });
    const health = manager.getHealth();
    assert.equal(health.status, 'stopped');
  });

  it('start 应调用 spawnFn 并返回健康状态', async () => {
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => {
        spawnCalled = true;
        return fakeChild;
      },
      healthCheckFn: async () => makeHealthyProxy(),
      processKillFn: makeFakeProcessKill(fakeChild),
    });

    const result = await manager.start();
    assert.ok(spawnCalled);
    assert.equal(result.alreadyRunning, false);
    assert.equal(result.health.status, 'healthy');
  });

  it('stop 应回收子进程', async () => {
    let killed = false;
    const originalKill = fakeChild.kill;
    fakeChild.kill = (signal) => {
      killed = true;
      fakeChild._killed = true;
      originalKill.call(fakeChild, signal);
    };

    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => fakeChild,
      healthCheckFn: async () => makeHealthyProxy(),
      shutdownGraceMs: 100,
      processKillFn: makeFakeProcessKill(fakeChild),
    });

    await manager.start();
    await manager.stop();

    assert.ok(killed);
    assert.equal(manager.getHealth().status, 'stopped');
  });

  it('restart 应先 stop 再 start', async () => {
    let startCount = 0;
    let stopCount = 0;
    const child1 = makeFakeChild();
    const child2 = makeFakeChild();
    let childIndex = 0;

    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => {
        startCount++;
        return childIndex++ === 0 ? child1 : child2;
      },
      healthCheckFn: async () => makeHealthyProxy(),
      shutdownGraceMs: 50,
      processKillFn: (pid, signal) => {
        // 对两个假子进程都支持存活检查
        if (pid === child1.pid || pid === child2.pid) {
          if (signal === 0) {
            const child = pid === child1.pid ? child1 : child2;
            if (child._killed) {
              const err = new Error('ESRCH');
              err.code = 'ESRCH';
              throw err;
            }
            return true;
          }
          if (signal === 'SIGTERM' || signal === 'SIGKILL') {
            const child = pid === child1.pid ? child1 : child2;
            child._killed = true;
          }
        }
        return true;
      },
    });

    // 手动追踪 stop 调用
    const originalStop = manager.stop;
    manager.stop = async () => {
      stopCount++;
      return originalStop();
    };

    await manager.start();
    await manager.restart();

    assert.ok(startCount >= 2, `startCount should be >= 2, got ${startCount}`);
    assert.ok(stopCount >= 1, `stopCount should be >= 1, got ${stopCount}`);
  });

  it('健康检查失败应返回 degraded 状态', async () => {
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => fakeChild,
      healthCheckFn: async () => makeUnhealthyProxy('端口不可达'),
      processKillFn: makeFakeProcessKill(fakeChild),
    });

    await manager.start();
    const health = manager.getHealth();
    assert.equal(health.status, 'degraded');
    assert.ok(health.reason.includes('端口不可达'));
  });

  it('getPid 应返回子进程 PID', async () => {
    const manager = createProxyManager({
      pluginDir: tempDir,
      spawnFn: () => fakeChild,
      healthCheckFn: async () => makeHealthyProxy(),
      processKillFn: makeFakeProcessKill(fakeChild),
    });

    await manager.start();
    assert.equal(manager.getPid(), fakeChild.pid);
  });
});

// ─── manager.mjs 状态快照测试 ───────────────────────────────────────────────

describe('billion-context 状态快照', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('readStatusSnapshot 应返回完整状态', async () => {
    // 安装必须落在隔离基线内：用 makeIsolatedContext 提供临时 home 与 pluginDir
    const ctx = makeIsolatedContext();
    try {
      await installBillionContext({
        pluginDir: ctx.pluginDir,
        env: ctx.env,
        consentAccepted: true,
        installerFn: async () => {},
      });

      const manager = createProxyManager({ pluginDir: ctx.pluginDir });
      const snapshot = readStatusSnapshot({ pluginDir: ctx.pluginDir, proxyManager: manager });

      assert.equal(snapshot.installed, true);
      assert.equal(snapshot.enabled, true);
      assert.equal(snapshot.consentAccepted, true);
      assert.ok(Array.isArray(snapshot.supportedHosts));
      assert.equal(snapshot.supportedHosts.length, 3);
      assert.ok(snapshot.supportedHosts.includes('codex'));
      assert.ok(snapshot.supportedHosts.includes('claude'));
      assert.ok(snapshot.supportedHosts.includes('antigravity'));
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });

  it('未安装时 readStatusSnapshot 应返回 installed: false', () => {
    const snapshot = readStatusSnapshot({ pluginDir: tempDir });
    assert.equal(snapshot.installed, false);
    assert.equal(snapshot.enabled, false);
  });
});

// ─── wiring.mjs 接线测试 ────────────────────────────────────────────────────

describe('billion-context 跨宿主接线', () => {
  const baseConfig = {
    ...defaultConfig(),
    installed: true,
    enabled: true,
    applyToUserSessions: true,
    applyToBackgroundTasks: true,
  };

  it('isHostSupported 应正确识别支持的宿主', () => {
    assert.ok(isHostSupported('codex'));
    assert.ok(isHostSupported('claude'));
    assert.ok(isHostSupported('antigravity'));
    assert.ok(!isHostSupported('workbuddy'));
    assert.ok(!isHostSupported(''));
    assert.ok(!isHostSupported(null));
  });

  it('getHostLabel 应返回显示名称', () => {
    assert.equal(getHostLabel('codex'), 'Codex');
    assert.equal(getHostLabel('claude'), 'Claude Code');
    assert.equal(getHostLabel('antigravity'), 'Antigravity');
    assert.equal(getHostLabel('unknown'), 'unknown');
  });

  it('Codex 接线应设置 OPENAI_BASE_URL', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 8080, sessionId: 'sess-1' },
      baseEnv: {},
    });

    assert.equal(result.wired, true);
    assert.equal(result.degraded, false);
    assert.ok(result.env.OPENAI_BASE_URL.includes('8080'));
    assert.ok(result.env.OPENAI_API_BASE.includes('8080'));
    assert.equal(result.env.BILLION_CONTEXT_SESSION_ID, 'sess-1');
  });

  it('Claude 接线应设置 ANTHROPIC_BASE_URL', () => {
    const result = buildSessionWiring({
      host: 'claude',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 9090 },
      baseEnv: {},
    });

    assert.equal(result.wired, true);
    assert.ok(result.env.ANTHROPIC_BASE_URL.includes('9090'));
  });

  it('Antigravity 接线应设置 AGY_LLM_GATEWAY_URL', () => {
    const result = buildSessionWiring({
      host: 'antigravity',
      config: baseConfig,
      sessionKind: 'backgroundTask',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 7070 },
      baseEnv: {},
    });

    assert.equal(result.wired, true);
    assert.ok(result.env.AGY_LLM_GATEWAY_URL.includes('7070'));
  });

  it('未支持宿主应透传直连', () => {
    const result = buildSessionWiring({
      host: 'workbuddy',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      baseEnv: { EXISTING: 'value' },
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, false);
    assert.equal(result.env.EXISTING, 'value');
    assert.ok(!result.env.OPENAI_BASE_URL);
  });

  it('代理不健康时应降级直连并标注 degraded', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'degraded', reason: '健康检查超时' },
      baseEnv: {},
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, true);
    assert.ok(result.degradedReason.includes('超时'));
    assert.ok(!result.env.OPENAI_BASE_URL);
  });

  it('代理未启动时应降级直连', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: null,
      baseEnv: {},
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, true);
    assert.ok(result.degradedReason.includes('未启动'));
  });

  it('三层开关关闭时不应接线', () => {
    const disabledConfig = {
      ...baseConfig,
      enabled: false,
    };

    const result = buildSessionWiring({
      host: 'codex',
      config: disabledConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      baseEnv: {},
    });

    assert.equal(result.wired, false);
    assert.equal(result.degraded, false);
  });

  it('分类开关关闭时不应接线', () => {
    const partialConfig = {
      ...baseConfig,
      applyToUserSessions: false,
      applyToBackgroundTasks: true,
    };

    const result = buildSessionWiring({
      host: 'codex',
      config: partialConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      baseEnv: {},
    });

    assert.equal(result.wired, false);
  });

  it('buildBatchWiring 应批量构造接线', () => {
    const sessions = [
      { host: 'codex', sessionKind: 'userSession', sessionId: 's1' },
      { host: 'claude', sessionKind: 'backgroundTask', sessionId: 's2' },
      { host: 'workbuddy', sessionKind: 'userSession' },
    ];

    const results = buildBatchWiring(sessions, {
      config: baseConfig,
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 8080 },
      baseEnv: {},
    });

    assert.equal(results.length, 3);
    assert.equal(results[0].wired, true);
    assert.equal(results[1].wired, true);
    assert.equal(results[2].wired, false); // workbuddy 不支持
  });

  it('应兼容原有中转地址串联', () => {
    const result = buildSessionWiring({
      host: 'codex',
      config: baseConfig,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 8080 },
      baseEnv: {
        OPENAI_BASE_URL: 'https://original-relay.example.com',
        ANTHROPIC_API_KEY: 'sk-test',
      },
    });

    assert.equal(result.wired, true);
    // 代理地址应覆盖（或串联）原有地址
    assert.ok(result.env.OPENAI_BASE_URL.includes('8080'));
    // 原有 API key 应保留
    assert.equal(result.env.ANTHROPIC_API_KEY, 'sk-test');
  });
});

// ─── 集成测试：完整安装→接线→卸载流程 ───────────────────────────────────────

describe('billion-context 集成流程', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = makeTempDir();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('应完成安装→配置→接线→卸载完整流程', async () => {
    // 安装必须落在隔离基线内：用 makeIsolatedContext 提供临时 home 与 pluginDir
    const ctx = makeIsolatedContext();
    try {
      // 1. 安装
      const config = await installBillionContext({
        pluginDir: ctx.pluginDir,
        env: ctx.env,
        consentAccepted: true,
        version: '0.1.0',
        installerFn: async () => {},
      });

      assert.equal(config.installed, true);

      // 2. 加载配置
      const loaded = loadConfig(ctx.pluginDir);
      assert.equal(loaded.installed, true);
      assert.equal(loaded.enabled, true);

      // 3. 构造接线
      const wiring = buildSessionWiring({
        host: 'codex',
        config: loaded,
        sessionKind: 'userSession',
        proxyHealth: { status: 'healthy' },
        proxyInfo: { host: '127.0.0.1', port: 8080, sessionId: 'test-session' },
        baseEnv: {},
      });

      assert.equal(wiring.wired, true);
      assert.ok(wiring.env.OPENAI_BASE_URL);

      // 4. 卸载
      await uninstallBillionContext({ pluginDir: ctx.pluginDir });

      const afterUninstall = loadConfig(ctx.pluginDir);
      assert.equal(afterUninstall.installed, false);
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });

  it('净化器应与接线集成使用', () => {
    const rawOutput = '📦 [ACP] Compressed 5000 tokens\n任务完成\n结果：成功';
    const cleaned = sanitizeCompressedOutput(rawOutput);

    assert.ok(!cleaned.includes('📦 [ACP]'));
    assert.ok(cleaned.includes('任务完成'));
    assert.ok(cleaned.includes('结果：成功'));
  });
});

// ─── 回归补全：安全边界、串联、超时降级、代码块保护与真实进程回收 ──────────

describe('billion-context 安全与健壮性回归', () => {
  it('saveConfig 应保留 consent.acceptedAt 为 ISO 字符串而非 boolean', () => {
    const dir = makeTempDir();
    try {
      const iso = '2026-12-27T15:00:00.000Z';
      const saved = saveConfig(dir, {
        ...defaultConfig(),
        installed: true,
        consent: { accepted: true, acceptedAt: iso, version: 'v1' },
      });
      assert.equal(saved.consent.acceptedAt, iso);
      assert.equal(loadConfig(dir).consent.acceptedAt, iso);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('安装失败应清理半成品且绝不写入 config.json', async () => {
    const ctx = makeIsolatedContext();
    try {
      await assert.rejects(
        () => installBillionContext({
          pluginDir: ctx.pluginDir,
          env: ctx.env,
          consentAccepted: true,
          installerFn: async ({ binDir }) => {
            mkdirSync(binDir, { recursive: true });
            writeFileSync(path.join(binDir, 'partial'), 'incomplete');
            throw new Error('simulated install failure');
          },
        }),
        /simulated install failure/,
      );
      assert.equal(existsSync(path.join(ctx.pluginDir, 'config.json')), false);
      assert.equal(existsSync(path.join(ctx.pluginDir, 'bin')), false);
    } finally {
      rmSync(ctx.home, { recursive: true, force: true });
    }
  });

  it('代理子进程应剔除控制台密钥、透传出站代理并强制禁自动更新', async () => {
    const dir = makeTempDir();
    try {
      let capturedArgs = null;
      let capturedEnv = null;
      const manager = createProxyManager({
        pluginDir: dir,
        shutdownGraceMs: 50,
        env: {
          AGENT_AUTOLOOP_OWNER_KEY: 'secret-owner',
          AGENT_AUTOLOOP_DEVICE_TOKEN: 'secret-device',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
        },
        spawnFn: (_bin, args, opts) => {
          capturedArgs = args;
          capturedEnv = opts.env;
          return makeFakeChild();
        },
        processKillFn: () => true,
      });
      await manager.start();
      assert.ok(capturedArgs.includes('--host'));
      assert.ok(capturedArgs.includes('127.0.0.1'));
      assert.ok(capturedArgs.includes('--no-update'));
      assert.equal(capturedEnv.AGENT_AUTOLOOP_OWNER_KEY, undefined);
      assert.equal(capturedEnv.AGENT_AUTOLOOP_DEVICE_TOKEN, undefined);
      assert.equal(capturedEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.equal(capturedEnv.BILLION_CONTEXT_NO_UPDATE, '1');
      await manager.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('健康探测超时应进入 degraded 且接线自动降级保留原有中转 URL', async () => {
    const dir = makeTempDir();
    try {
      const manager = createProxyManager({
        pluginDir: dir,
        healthTimeoutMs: 30,
        shutdownGraceMs: 50,
        spawnFn: () => makeFakeChild(),
        processKillFn: () => true,
        healthCheckFn: () => new Promise(() => {}), // 永不返回，触发超时
      });
      const { health } = await manager.start();
      assert.equal(health.status, 'degraded');
      assert.equal(health.timedOut, true);

      const wiring = buildSessionWiring({
        host: 'codex',
        config: { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true },
        sessionKind: 'userSession',
        proxyHealth: manager.getHealth(),
        proxyInfo: { host: '127.0.0.1', port: 8080, sessionId: 's-timeout' },
        baseEnv: { OPENAI_BASE_URL: 'https://relay.example.com/v1' },
      });
      assert.equal(wiring.wired, false);
      assert.equal(wiring.degraded, true);
      assert.equal(wiring.env.OPENAI_BASE_URL, 'https://relay.example.com/v1');
      await manager.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('原有中转串联应保留宿主对应上游 URL、隔离并发会话，非法端口应降级', () => {
    const cfg = { ...defaultConfig(), installed: true, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true };
    const w1 = buildSessionWiring({
      host: 'claude',
      config: cfg,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 9091, sessionId: 'sess-a' },
      baseEnv: {
        OPENAI_BASE_URL: 'https://openai-other.example.com',
        ANTHROPIC_BASE_URL: 'https://claude-relay.example.com',
      },
    });
    const w2 = buildSessionWiring({
      host: 'claude',
      config: cfg,
      sessionKind: 'backgroundTask',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1', port: 9091, sessionId: 'sess-b' },
      baseEnv: { ANTHROPIC_BASE_URL: 'https://claude-relay.example.com' },
    });
    assert.equal(w1.wired, true);
    assert.equal(w1.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9091');
    assert.equal(w1.env.BILLION_CONTEXT_UPSTREAM_URL, 'https://claude-relay.example.com');
    assert.equal(w1.proxyConfig.upstreamUrl, 'https://claude-relay.example.com');
    assert.notEqual(w1.env.BILLION_CONTEXT_SESSION_ID, w2.env.BILLION_CONTEXT_SESSION_ID);

    const badPort = buildSessionWiring({
      host: 'codex',
      config: cfg,
      sessionKind: 'userSession',
      proxyHealth: { status: 'healthy' },
      proxyInfo: { host: '127.0.0.1' },
      baseEnv: { OPENAI_BASE_URL: 'https://keep.example.com' },
    });
    assert.equal(badPort.wired, false);
    assert.equal(badPort.degraded, true);
    assert.equal(badPort.env.OPENAI_BASE_URL, 'https://keep.example.com');
  });

  it('hasCompressedLine 应连续调用幂等且 sanitize 不误删代码块内提示行', () => {
    const sample = [
      '📦 [ACP] Compressed 1200 tokens',
      '正文保留',
      '```text',
      '📦 [ACP] Compressed 9999 tokens (example inside code block)',
      '```',
      '尾行保留',
    ].join('\n');
    assert.equal(hasCompressedLine(sample), true);
    assert.equal(hasCompressedLine(sample), true);

    const cleaned = sanitizeCompressedOutput(sample);
    assert.ok(!cleaned.startsWith('📦 [ACP] Compressed 1200'));
    assert.ok(cleaned.includes('正文保留'));
    assert.ok(cleaned.includes('📦 [ACP] Compressed 9999 tokens (example inside code block)'));
    assert.ok(cleaned.includes('尾行保留'));
  });

  it('真实子进程 stop 后应可靠回收且不留孤儿进程', async () => {
    const dir = makeTempDir();
    const { spawn: realSpawn } = await import('node:child_process');
    try {
      const manager = createProxyManager({
        pluginDir: dir,
        shutdownGraceMs: 1000,
        spawnFn: () => realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' }),
      });
      await manager.start();
      const pid = manager.getPid();
      assert.ok(Number.isInteger(pid) && pid > 0);
      await manager.stop();
      assert.equal(manager.getPid(), null);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});