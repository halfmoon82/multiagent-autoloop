import test from 'node:test';
import assert from 'node:assert/strict';
import { updateCommand, handoffPrompt, updateView, pickConsoleProject } from '../public/update-check.mjs';
import { setLang } from '../public/i18n.mjs';

test('invalid update tag error follows the selected language and preserves the tag', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { setItem() {} } });
  try {
    setLang('en');
    assert.throws(() => updateCommand('用户tag'), /Not a valid console tag: 用户tag/);
  } finally {
    setLang('zh');
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});

test('更新命令只接受 v<semver> tag，拒绝注入，且使用分步无串链命令保持 main 常驻', () => {
  assert.equal(
    updateCommand('v1.6.0'),
    'git fetch https://github.com/halfmoon82/multiagent-autoloop.git main --tags\ngit checkout main\ngit merge --ff-only v1.6.0\nnpm install',
  );
  for (const bad of ['v1.6', 'app-v1.6.0', 'v1.6.0; rm -rf /', 'v1.6.0 && curl x', '$(id)', '', null]) assert.throws(() => updateCommand(bad), TypeError, String(bad));
});

test('交给会话处理的预填：含版本、发布说明地址、无串链分步命令、重启前确认', () => {
  const text = handoffPrompt({ tag: 'v1.6.0', releaseUrl: 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/v1.6.0', notes: '修复若干问题' });
  assert.match(text, /更新到 v1\.6\.0 并重启/);
  assert.match(text, /https:\/\/github\.com\/halfmoon82\/multiagent-autoloop\/releases\/tag\/v1\.6\.0/);
  assert.equal(text.includes('&&'), false);
  assert.match(text, /git fetch https:\/\/github\.com\/halfmoon82\/multiagent-autoloop\.git main --tags\ngit checkout main\ngit merge --ff-only v1\.6\.0\nnpm install/);
  assert.match(text, /重启前先向我确认/);
  assert.match(text, /修复若干问题/);
  // 没给 releaseUrl 时回退到按 tag 拼的兼容官方地址（更名前可直达，更名后 GitHub 自动重定向）
  assert.match(handoffPrompt({ tag: 'v1.6.0' }), /github\.com\/halfmoon82\/multiagent-autoloop\/releases\/tag\/v1\.6\.0/);
  assert.throws(() => handoffPrompt({ tag: 'bad' }), TypeError);
});

test('预选项目：仓库路径在项目列表里才选中，否则不猜', () => {
  const projects = [{ path: '/a/other' }, { path: '/Volumes/Storage/auto调度' }];
  assert.equal(pickConsoleProject(projects, '/Volumes/Storage/auto调度'), '/Volumes/Storage/auto调度');
  assert.equal(pickConsoleProject(projects, '/not/listed'), '');
  assert.equal(pickConsoleProject(projects, ''), '');
  assert.equal(pickConsoleProject(undefined, '/a/other'), '');
});

test('视图状态：三态文案与按钮语义', () => {
  assert.equal(updateView({ status: 'up-to-date', current: '1.5.0' }).tone, 'ok');
  assert.match(updateView({ status: 'up-to-date', current: '1.5.0' }).title, /v1\.5\.0 已是最新/);
  const news = updateView({ status: 'update-available', current: '1.5.0', tag: 'v1.6.0', releaseUrl: 'https://github.com/x/y', notes: 'n', repoPath: '/r' });
  assert.deepEqual([news.tone, news.badge], ['new', '有新版本']);
  assert.match(news.command, /merge --ff-only v1\.6\.0/);
  const err = updateView({ status: 'error', message: '无法连接 GitHub' });
  assert.deepEqual([err.tone, err.retry], ['err', true]);
  assert.equal(updateView(null).tone, 'err');
  assert.equal(updateView({ status: 'no-release', current: '1.5.0' }).tone, 'ok');
});
