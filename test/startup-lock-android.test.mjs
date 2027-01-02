import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootScreen, normalizeAndroidStartupLock, decideStartupLockEnable } from '../mobile/app/www/shell.mjs';

test('Android 首屏路由：偏好未读不闪锁屏；未开启未提示先进引导；开启后纯解锁不进引导；同版本跳过直进', () => {
  assert.equal(bootScreen({ hub: true, phase: 'locked', startup: { ready: false, enabled: false, promptNeeded: true } }), 'startup-loading');
  assert.equal(bootScreen({ hub: true, phase: 'locked', consoles: 2, bound: true, startup: { ready: true, enabled: false, promptNeeded: true } }), 'startup-guide');
  assert.equal(bootScreen({ hub: true, phase: 'locked', consoles: 2, bound: true, startup: { ready: true, enabled: false, promptNeeded: false } }), 'picker');
  assert.equal(bootScreen({ hub: true, phase: 'locked', consoles: 0, bound: false, startup: { ready: true, enabled: false, promptNeeded: false } }), 'bind');
  // 开启启动锁后即使提示版本过旧也只走纯解锁页
  assert.equal(bootScreen({ hub: true, phase: 'locked', consoles: 2, bound: true, startup: { ready: true, enabled: true, promptNeeded: false } }), 'unlock');
});

test('Android 开启启动锁判据：无锁屏密码/生物识别拒绝并提示先设密码，验证取消提示未完成验证', () => {
  assert.deepEqual(decideStartupLockEnable({ hasCredential: false, verified: false }), { ok: false, message: '请先为设备设置锁屏密码' });
  assert.deepEqual(decideStartupLockEnable({ hasCredential: true, verified: false }), { ok: false, message: '未完成验证，启动锁未开启' });
  assert.deepEqual(decideStartupLockEnable({ hasCredential: true, verified: true }), { ok: true, message: '' });
  const s = normalizeAndroidStartupLock({ enabled: true, promptedVersion: '2.4.2', version: '2.4.3', hasCredential: true });
  assert.equal(s.enabled, true);
  assert.equal(s.promptedVersion, '2.4.2');
});

test('Android HTML 与原生桥包含启动锁引导卡、设置开关与原生持久化桥', () => {
  const html = readFileSync(new URL('../mobile/app/www/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="startup-guide-card"/);
  assert.match(html, /id="startup-guide-enable"/);
  assert.match(html, /id="startup-guide-skip"/);
  assert.match(html, /暂不开启，直接进入主界面/);
  assert.match(html, /id="settings-startup-lock"/);
  assert.match(html, /id="chk-startup-lock"/);
  // 安卓保留系统字体跟随设置，不新增手动五档下拉框
  const settingsBlock = html.slice(html.indexOf('id="page-settings"'), html.indexOf('id="page-settings"') + 2500);
  assert.ok(!settingsBlock.includes('sel-font-scale'));
  assert.ok(settingsBlock.includes('font-touch-root'));
  const bridge = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/auth/AutoLoopBridge.java', import.meta.url), 'utf8');
  assert.match(bridge, /getStartupLock:function/);
  assert.match(bridge, /setStartupLock:function/);
});
