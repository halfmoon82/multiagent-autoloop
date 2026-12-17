import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');

function listPublicFiles(dir = PUBLIC_DIR, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) listPublicFiles(full, out);
    else if (/\.(mjs|js|html)$/.test(name)) out.push(full);
  }
  return out;
}

const CHROME_MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasBundledChromium = (() => {
  try { return existsSync(chromium.executablePath()); } catch { return false; }
})();
const browserSkip = hasBundledChromium || existsSync(CHROME_MAC)
  ? false
  : '未安装 Playwright Chromium 或 Google Chrome，跳过浏览器回归';

test('静态扫描：public/ 下生产前端代码零 prompt( 与 window.prompt( 调用', () => {
  const hits = [];
  for (const file of listPublicFiles()) {
    const rel = path.relative(REPO_ROOT, file);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (/\b(?:window\.)?prompt\s*\(/.test(line)) {
        hits.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, [], `public/ 仍残留原生 prompt 调用：\n${hits.join('\n')}`);
});

test('openInlinePrompt 与 dom-stable：挂载 [data-inline-prompt]、全 textContent、Enter 提交/Esc 取消且跨轮询保留', async () => {
  const views = await import('../public/views.mjs');
  assert.equal(typeof views.openInlinePrompt, 'function', 'public/views.mjs 必须导出 openInlinePrompt');
  const { hasLiveInteraction, stableReplace } = await import('../public/dom-stable.mjs');

  const makeEl = tag => {
    const node = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      className: '',
      textContent: '',
      value: '',
      type: '',
      placeholder: '',
      id: '',
      htmlFor: '',
      name: '',
      hidden: false,
      disabled: false,
      parentElement: null,
      dataset: {},
      attrs: {},
      style: {},
      children: [],
      listeners: {},
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[camel] = String(v);
        }
      },
      getAttribute(k) { return this.attrs[k] ?? null; },
      append(...items) {
        for (const item of items) {
          const child = typeof item === 'string' ? { nodeType: 3, textContent: item, children: [] } : item;
          if (child && typeof child === 'object') child.parentElement = this;
          this.children.push(child);
        }
      },
      appendChild(child) { this.append(child); return child; },
      replaceChildren(...items) {
        for (const old of this.children) if (old && typeof old === 'object') old.parentElement = null;
        this.children = [];
        this.append(...items);
      },
      remove() {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter(c => c !== this);
        this.parentElement = null;
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelector(selector) {
        const match = el => {
          if (!el || el.nodeType !== 1) return false;
          if (selector === '[data-inline-prompt]') return el.dataset?.inlinePrompt !== undefined || el.attrs?.['data-inline-prompt'] !== undefined;
          const m = /^\[data-inline-prompt="([^"]+)"\]$/.exec(selector);
          if (m) return (el.dataset?.inlinePrompt ?? el.attrs?.['data-inline-prompt']) === m[1];
          if (selector === 'input') return el.tagName === 'INPUT';
          return false;
        };
        const dfs = root => {
          for (const c of root.children || []) {
            if (match(c)) return c;
            const found = dfs(c);
            if (found) return found;
          }
          return null;
        };
        return dfs(this);
      },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      dispatchEvent(ev) {
        const event = { preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, target: this, ...ev };
        for (const fn of this.listeners[event.type] || []) fn(event);
        return !event.defaultPrevented;
      },
      focus() { globalThis.document.activeElement = this; },
      select() {},
    };
    return node;
  };

  const prevDoc = globalThis.document;
  globalThis.document = {
    body: makeEl('body'),
    activeElement: null,
    createElement: makeEl,
    createTextNode: text => ({ nodeType: 3, textContent: String(text), children: [] }),
    getSelection: () => ({ isCollapsed: true }),
    getElementById: () => null,
  };
  globalThis.document.activeElement = globalThis.document.body;

  try {
    const container = makeEl('div');
    const card = makeEl('article');
    container.append(card);

    // 1) Enter 提交 + XSS 纯文本 + 2 秒轮询容器冻结保活
    const p1 = views.openInlinePrompt(card, {
      kind: 'resolve',
      label: '<img onerror=alert(1)>结案说明',
      placeholder: '可留空',
      allowEmpty: true,
      confirmText: '确认结案',
    });
    const sheet1 = card.querySelector('[data-inline-prompt="resolve"]');
    assert.ok(sheet1, '应挂载 [data-inline-prompt="resolve"]');
    // 即使焦点移回 body，只要 [data-inline-prompt] 仍在容器内，hasLiveInteraction 必须为 true，stableReplace 不得替换
    globalThis.document.activeElement = globalThis.document.body;
    assert.equal(hasLiveInteraction(container), true);
    stableReplace(container, [makeEl('div')]);
    assert.equal(container.children[0], card, '展开页内输入条期间 2 秒轮询不得销毁容器');

    const input1 = sheet1.querySelector('input');
    input1.value = '  已在现场重启隧道  ';
    input1.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.equal(await p1, '已在现场重启隧道');
    assert.equal(card.querySelector('[data-inline-prompt]'), null, '提交后应移除输入条');
    assert.equal(hasLiveInteraction(container), false);

    // 2) Esc 取消返回 null；allowEmpty=false 时空串回车不关闭
    const p2 = views.openInlinePrompt(card, {
      kind: 'design-revise',
      label: '修改意见',
      allowEmpty: false,
      confirmText: '发送修改意见',
    });
    const sheet2 = card.querySelector('[data-inline-prompt="design-revise"]');
    const input2 = sheet2.querySelector('input');
    input2.value = '   ';
    input2.dispatchEvent({ type: 'keydown', key: 'Enter' });
    assert.ok(card.querySelector('[data-inline-prompt="design-revise"]'), 'allowEmpty=false 时空白回车不得直接提交关闭');
    input2.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(await p2, null);
    assert.equal(card.querySelector('[data-inline-prompt]'), null);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Mac Electron 禁 prompt 环境下：待办结案、规则暂停、设计稿退回修改、设备重命名页内展开提交与 2 秒轮询保活全通', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'inline-prompt-e2e-'));
  const repo = path.join(root, 'demo-app');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesPayload = {
    sources: { local: { name: '本机' } },
    agents: { worker: { name: 'Worker', worker: 'local', use: 'codex' } },
    rules: [{ name: 'PR 独立审阅巡检', when: { cron: '*/2 * * * *' }, to: 'worker', cwd: repo, prompt: '巡检 PR' }],
  };
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(rulesPayload));

  let pollSeq = 1;
  const hubCalls = { resolves: [], pauses: [] };
  let cards = [{
    id: 501,
    state: 'open',
    rule: 'PR 独立审阅巡检',
    project: repo,
    title: '远端隧道恢复后是否继续部署？',
    text: '恢复后可继续部署，也可直接结案。',
    options: ['继续部署', '停止部署'],
    createdAt: '2026-12-17T01:00:00Z',
  }];
  let lines = [{ name: 'PR 独立审阅巡检', paused: false }];

  const hub = await fakeHub((req, res, body) => {
    if (req.url === '/v1/state') {
      return json(res, {
        seq: pollSeq++,
        totals: {},
        spending: { today: {} },
        cards,
        agents: [{ id: 'worker', name: 'Worker', online: true }],
        channels: [],
        lines,
        runs: [],
        timers: [],
      });
    }
    if (req.method === 'POST' && req.url === '/v1/cards/501/resolve') {
      hubCalls.resolves.push(JSON.parse(body || '{}'));
      cards = [];
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && req.url === `/v1/rules/${encodeURIComponent('PR 独立审阅巡检')}/pause`) {
      hubCalls.pauses.push(JSON.parse(body || '{}'));
      lines = [{ name: 'PR 独立审阅巡检', paused: true, pauseReason: JSON.parse(body || '{}').reason || '' }];
      return json(res, { ok: true });
    }
    return json(res, { ok: true });
  });

  const designRevises = [];
  let sessionTick = 0;
  let designStatus = 'pending';
  const sessions = {
    async list() {
      return [{
        id: 'design-s1',
        sessionId: 'ds-1',
        kind: 'design',
        agent: 'Codex ACP',
        status: 'idle',
        statusText: '待命',
        cwd: repo,
        project: repo,
        prompt: '设计',
        messages: [{ role: 'agent', text: '请确认设计稿', at: '2026-12-17T01:00:00Z' }],
        liveText: '',
        busy: false,
        queue: [],
        queued: [],
        queuedCount: 0,
        createdAt: '2026-12-17T01:00:00Z',
        updatedAt: `2026-12-17T01:00:${String(++sessionTick % 60).padStart(2, '0')}Z`,
        designConfirm: {
          status: designStatus,
          digest: 'dig-123',
          summary: '客户端可靠性与连接改造（4 个设计面）',
        },
      }];
    },
    async listArchived() { return []; },
    async send(id, text) { designRevises.push({ id, text }); return {}; },
    dispose() {},
  };

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-k',
    sourceKey: 'source-k',
    rulesFile: path.join(root, 'rules.json'),
    root,
    projectRoots: [root],
    designConfirm: {
      annotate(list) { return list; },
      confirm() { designStatus = 'confirmed'; return { status: 'confirmed' }; },
      revise(_session, digest, note) {
        designRevises.push({ digest, note });
        designStatus = 'revise';
        return { revision: 1, text: note, designConfirm: { status: 'revise', digest, summary: '客户端可靠性与连接改造（4 个设计面）' } };
      },
      spoken() { return false; },
    },
  }, sessions);

  // 预置一台已绑定授权设备供管理后台重命名测试
  const binding = server.deviceAuth?.createBinding
    ? null
    : null;
  const url = await listen(server);
  const bindCreateRes = await fetch(`${url}/api/devices/bindings`, {
    method: 'POST',
    headers: { 'x-console-request': '1', 'content-type': 'application/json' },
    body: '{}',
  });
  const bindCreate = await bindCreateRes.json();
  const bindRes = await fetch(`${url}/api/devices/bind`, {
    method: 'POST',
    headers: { 'x-console-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ token: bindCreate.token, name: '主人的华为手机', platform: 'Android' }),
  });
  assert.equal(bindRes.status, 201);

  const profile = mkdtempSync(path.join(tmpdir(), 'inline-prompt-profile-'));
  const context = await chromium.launchPersistentContext(profile, {
    ...(hasBundledChromium ? {} : { channel: 'chrome' }),
    headless: true,
    viewport: { width: 1440, height: 900 },
  });
  t.after(async () => {
    await context.close();
    await close(server);
    await close(hub.server);
    rmSync(profile, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.addInitScript(() => {
    const deny = () => { throw new Error('prompt() is not supported'); };
    window.prompt = deny;
    globalThis.prompt = deny;
  });

  await page.goto(url, { waitUntil: 'load' });

  // 1) 待我处理：结案 + 设计稿退回修改，且跨越 2 秒轮询保活
  await page.locator('[data-view="cards"]').click();
  await page.waitForFunction(() => Boolean(document.querySelector('[data-card="501"] [data-action="resolve"]')));
  await page.evaluate(() => {
    document.querySelector('[data-card="501"] [data-action="resolve"]').click();
  });
  await page.waitForFunction(() => Boolean(document.querySelector('[data-card="501"] [data-inline-prompt="resolve"] input')));
  await page.evaluate(() => {
    const input = document.querySelector('[data-card="501"] [data-inline-prompt="resolve"] input');
    input.value = '已在现场手动重启隧道服务';
    // 模拟用户暂时点到空白处失焦，跨越 2.5s 轮询仍须保留展开的输入条与文字
    input.blur();
  });
  await page.waitForTimeout(2600);
  const preservedResolveVal = await page.evaluate(() => document.querySelector('[data-card="501"] [data-inline-prompt="resolve"] input')?.value ?? null);
  assert.equal(preservedResolveVal, '已在现场手动重启隧道服务', '2 秒轮询后页内结案输入条与草稿必须原地保留');
  await page.evaluate(() => {
    document.querySelector('[data-card="501"] [data-inline-prompt="resolve"] [data-inline-action="confirm"]').click();
  });
  await page.waitForFunction(() => !document.querySelector('[data-card="501"]'));
  assert.deepEqual(hubCalls.resolves, [{ reason: '已在现场手动重启隧道服务' }]);

  // 2) 设计稿确认卡：需要修改（空意见拦截 + 填写后提交）
  await page.waitForFunction(() => Boolean(document.querySelector('[data-card="design-design-s1"] [data-action="design-revise"]')));
  await page.evaluate(() => {
    document.querySelector('[data-card="design-design-s1"] [data-action="design-revise"]').click();
  });
  await page.waitForFunction(() => Boolean(document.querySelector('[data-card="design-design-s1"] [data-inline-prompt="design-revise"] input')));
  await page.evaluate(() => {
    const sheet = document.querySelector('[data-card="design-design-s1"] [data-inline-prompt="design-revise"]');
    sheet.querySelector('input').value = '请把配对码字号调大到 24px';
    sheet.querySelector('[data-inline-action="confirm"]').click();
  });
  await page.waitForFunction(() => !document.querySelector('[data-inline-prompt="design-revise"]'));
  assert.ok(designRevises.some(item => item.note === '请把配对码字号调大到 24px'), '设计修改意见应通过页内输入条提交');

  // 3) 调度规则：页内暂停说明（跨越轮询保活 + 提交）
  await page.locator('[data-view="rules"]').click();
  await page.waitForFunction(() => Boolean(document.querySelector('[data-rule="PR 独立审阅巡检"] [data-action="pause"]')));
  await page.evaluate(() => {
    document.querySelector('[data-rule="PR 独立审阅巡检"] [data-action="pause"]').click();
  });
  await page.waitForFunction(() => Boolean(document.querySelector('[data-rule="PR 独立审阅巡检"] [data-inline-prompt="pause"] input')));
  await page.evaluate(() => {
    const input = document.querySelector('[data-rule="PR 独立审阅巡检"] [data-inline-prompt="pause"] input');
    input.value = '维护窗口暂停 30 分钟';
    input.blur();
  });
  await page.waitForTimeout(2500);
  const preservedPauseVal = await page.evaluate(() => document.querySelector('[data-rule="PR 独立审阅巡检"] [data-inline-prompt="pause"] input')?.value ?? null);
  assert.equal(preservedPauseVal, '维护窗口暂停 30 分钟', '2 秒轮询后规则暂停输入条与草稿必须原地保留');
  await page.evaluate(() => {
    document.querySelector('[data-rule="PR 独立审阅巡检"] [data-inline-prompt="pause"] [data-inline-action="confirm"]').click();
  });
  await page.waitForFunction(() => !document.querySelector('[data-inline-prompt="pause"]'));
  assert.deepEqual(hubCalls.pauses, [{ reason: '维护窗口暂停 30 分钟' }]);

  // 4) 管理后台：设备页内重命名
  await page.locator('[data-go="devices"]').click();
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#device-list .list-row')];
    return rows.some(r => r.textContent.includes('主人的华为手机'));
  });
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('#device-list button')].find(b => b.textContent.includes('重命名'));
    btn.click();
  });
  await page.waitForFunction(() => Boolean(document.querySelector('#device-list [data-inline-prompt="device-rename"] input')));
  await page.evaluate(() => {
    const sheet = document.querySelector('#device-list [data-inline-prompt="device-rename"]');
    const input = sheet.querySelector('input');
    input.value = '主人的主力华为 Mate';
    sheet.querySelector('[data-inline-action="confirm"]').click();
  });
  await page.waitForFunction(() => document.querySelector('#device-list')?.textContent.includes('主人的主力华为 Mate'));
  assert.deepEqual(pageErrors, [], `页面不应抛出任何 prompt() 或运行时错误：${pageErrors.join('; ')}`);
});
