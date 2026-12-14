// App 浅色主题配色与 WCAG 对比度静态回归（#981，design: app-light-contrast）。
// 核对：① App 页面 css/mjs 不再残留深色主题硬编码色；② 设计挑战按钮/说明/三棒四态已迁至 CSS 类且文字对比度 ≥ 4.5:1；
// ③ notify.css 通知开关与设计确认控件改用 styles.css 浅色变量且文字对比度 ≥ 4.5:1。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGES_DIR = path.join(ROOT, 'mobile/app/www/pages');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');

const FORBIDDEN_DARK_HEX = [
  '#171a21', '#2a2e39', '#23262e', '#2a2f3a', '#3a404d', '#2b313e',
  '#18362a', '#362a16', '#1d3a2a', '#2f5d40', '#3a1d1d',
  '#9aa3b2', '#8e98a8', '#8b91a0', '#5b6170', '#e6e8ee', '#6fce97', '#e59a9a',
];

function parseRootVars(css) {
  const block = /:root\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  const vars = new Map();
  for (const [, name, value] of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars.set(name.trim(), value.trim());
  }
  return vars;
}

function resolveColor(raw, vars) {
  if (!raw) return null;
  let value = raw.trim();
  for (let i = 0; i < 4; i++) {
    const m = /^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i.exec(value);
    if (!m) break;
    value = (vars.get(m[1]) || m[2] || '').trim();
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (!hex) return null;
  const h = hex[1].length === 3 ? hex[1].split('').map(c => c + c).join('') : hex[1];
  return `#${h.toLowerCase()}`;
}

function relativeLuminance(hex) {
  const [r, g, b] = [0, 2, 4].map(i => {
    const c = parseInt(hex.slice(1 + i, 3 + i), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseRuleProps(css, selector) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const props = new Map();
  for (const [, rawSel, body] of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = rawSel.split(',').map(s => s.trim().replace(/\s+/g, ' '));
    if (!selectors.includes(selector)) continue;
    for (const decl of body.split(';')) {
      const idx = decl.indexOf(':');
      if (idx <= 0) continue;
      const prop = decl.slice(0, idx).trim().toLowerCase();
      const val = decl.slice(idx + 1).trim();
      if (prop && val) props.set(prop, val);
    }
  }
  return props;
}

function assertContrast(label, fgRaw, bgRaw, vars, minRatio = 4.5) {
  const fg = resolveColor(fgRaw, vars);
  const bg = resolveColor(bgRaw, vars);
  assert.ok(fg, `${label}: 缺少可解析的前景色（${fgRaw}）`);
  assert.ok(bg, `${label}: 缺少可解析的背景色（${bgRaw}）`);
  const ratio = contrastRatio(fg, bg);
  assert.ok(
    ratio >= minRatio,
    `${label}: 文字 ${fg} 在背景 ${bg} 上对比度为 ${ratio.toFixed(2)}:1，低于 ${minRatio}:1`,
  );
  return { fg, bg, ratio };
}

test('App 页面 css/mjs 与 styles.css 不再残留深色主题硬编码色', () => {
  const files = [
    'mobile/app/www/styles.css',
    ...readdirSync(PAGES_DIR)
      .filter(name => /\.(css|mjs)$/.test(name))
      .sort()
      .map(name => `mobile/app/www/pages/${name}`),
  ];
  const pattern = new RegExp(`(${FORBIDDEN_DARK_HEX.join('|')})\\b`, 'gi');
  const hits = [];
  for (const rel of files) {
    const matches = [...read(rel).matchAll(pattern)].map(m => m[0].toLowerCase());
    if (matches.length) hits.push(`${rel}: ${[...new Set(matches)].join(', ')}`);
  }
  assert.deepEqual(hits, [], `发现未清理的深色硬编码色：\n${hits.join('\n')}`);
});

test('设计挑战按钮、说明与三棒四态已迁至 sessions.css 类且对比度 ≥ 4.5:1', () => {
  const vars = parseRootVars(read('mobile/app/www/styles.css'));
  const sessionsMjs = read('mobile/app/www/pages/sessions.mjs');
  const sessionsCss = read('mobile/app/www/pages/sessions.css');

  // 不再在 sessions.mjs 内联写深色按钮/说明/三棒样式
  assert.equal(/stepEl\.style\.background\s*=/.test(sessionsMjs), false, 'sessions.mjs 不应内联写 stepEl.style.background');
  assert.equal(/stepEl\.style\.border\s*=/.test(sessionsMjs), false, 'sessions.mjs 不应内联写 stepEl.style.border');
  assert.equal(/reasonBox\.style\.color\s*=/.test(sessionsMjs), false, 'sessions.mjs 不应内联写 reasonBox.style.color');
  assert.equal(/button\.style\.background\s*=/.test(sessionsMjs), false, 'sessions.mjs 不应内联写 button.style.background');

  const green = parseRuleProps(sessionsCss, '.sessions-design-btn.challenge-green');
  assertContrast('challenge-green 按钮', green.get('color'), green.get('background'), vars);

  const grey = parseRuleProps(sessionsCss, '.sessions-design-btn.challenge-grey');
  assertContrast('challenge-grey 运行/禁用按钮', grey.get('color'), grey.get('background'), vars);
  assert.equal(grey.get('opacity'), '1', 'challenge-grey 禁用态需保持 opacity: 1，避免被 button:disabled 冲淡对比度');

  const reason = parseRuleProps(sessionsCss, '.sessions-challenge-reason');
  assertContrast('challenge-reason（--bg 底）', reason.get('color'), 'var(--bg)', vars);
  assertContrast('challenge-reason（--card 底）', reason.get('color'), 'var(--card)', vars);

  for (const state of ['done', 'now', 'pending', 'failed']) {
    const rule = parseRuleProps(sessionsCss, `.sessions-challenge-step.${state}`);
    const { bg } = assertContrast(`三棒进度 .sessions-challenge-step.${state}`, rule.get('color'), rule.get('background'), vars);
    assert.ok(relativeLuminance(bg) > 0.7, `三棒进度 .sessions-challenge-step.${state} 背景 ${bg} 应为浅色底`);
    assert.ok(resolveColor(rule.get('border-color'), vars), `三棒进度 .sessions-challenge-step.${state} 应定义浅色 border-color`);
  }
});

test('notify.css 通知开关与设计确认控件使用浅色变量且对比度 ≥ 4.5:1', () => {
  const vars = parseRootVars(read('mobile/app/www/styles.css'));
  const notifyCss = read('mobile/app/www/pages/notify.css');

  assert.match(notifyCss, /var\(--card\)/, 'notify.css 应使用 var(--card)');
  assert.match(notifyCss, /var\(--line\)/, 'notify.css 应使用 var(--line)');
  assert.match(notifyCss, /var\(--ink\)/, 'notify.css 应使用 var(--ink)');

  const swOff = parseRuleProps(notifyCss, '.notify-sw');
  const swOffBg = resolveColor(swOff.get('background'), vars);
  assert.ok(swOffBg && relativeLuminance(swOffBg) > 0.7, `.notify-sw 关闭态底色 ${swOffBg} 应为浅色`);

  const swOn = parseRuleProps(notifyCss, '.notify-sw[aria-pressed="true"]');
  const swOnThumb = parseRuleProps(notifyCss, '.notify-sw[aria-pressed="true"]::after');
  assertContrast('.notify-sw 开启态滑块/轨道', swOnThumb.get('background'), swOn.get('background'), vars);

  const row = parseRuleProps(notifyCss, '.notify-console-row');
  assertContrast('.notify-console-row', row.get('color') || 'var(--ink)', row.get('background') || 'var(--card)', vars);

  const sub = parseRuleProps(notifyCss, '.notify-console-sub');
  assertContrast('.notify-console-sub（--card 底）', sub.get('color'), 'var(--card)', vars);
  assertContrast('.notify-console-sub（--bg 底）', sub.get('color'), 'var(--bg)', vars);

  for (const [sel, defaultBg] of [
    ['.notify-handled-hint', null],
    ['.design-confirm-card', null],
    ['.design-confirm-banner', null],
    ['.design-confirm-banner.ok', null],
    ['.design-confirm-banner.bad', null],
    ['.design-confirm-revise input', null],
    ['.design-confirm-btn', null],
    ['.design-confirm-btn.primary', null],
    ['.design-confirm-error', 'var(--card)'],
  ]) {
    const rule = parseRuleProps(notifyCss, sel);
    assertContrast(sel, rule.get('color'), rule.get('background') || defaultBg, vars);
  }
});
