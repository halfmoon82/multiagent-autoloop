// 发布包链接守门：docs/install/skills/** 随发布包分发（release.mjs 递归收 docs/install），
// 技能文件内部的相对链接与 Playbook 的技能入口链接都必须落在发布包文件集内，否则发布包里是死链。
// 只测真实打包行为（collectFiles 与正式发布同一文件集），不做字符串层面的「可用性」断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectFiles } from '../scripts/release.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = 'docs/install/skills';

test('install 技能：随发布包分发，文件内相对链接在发布包内可达', () => {
  const shipped = new Set(collectFiles(REPO).map(f => f.rel));
  const skillFiles = [...shipped].filter(rel => rel.startsWith(`${SKILL_DIR}/`) && rel.endsWith('.md'));
  assert.ok(skillFiles.includes(`${SKILL_DIR}/configuring-runtime/SKILL.md`), 'configuring-runtime/SKILL.md 未随发布包分发');

  for (const rel of skillFiles) {
    const text = readFileSync(path.join(REPO, rel), 'utf8');
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1];
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target));
      assert.ok(shipped.has(resolved), `${rel} 的链接 ${target} 在发布包内不可达`);
    }
  }
});

test('runbook：控制台技能脚本从 CONSOLE_APP 执行，不从内核 KERNEL_APP 执行；发布包内含这些脚本', () => {
  const shipped = new Set(collectFiles(REPO).map(f => f.rel));
  for (const helper of ['check-idle.mjs', 'write-service-unit.mjs']) {
    assert.ok(shipped.has(`${SKILL_DIR}/configuring-runtime/${helper}`), `${helper} 未随控制台发布包分发`);
  }
  const runbook = readFileSync(path.join(REPO, SKILL_DIR, 'configuring-runtime', 'runtime-lifecycle.md'), 'utf8');
  const executed = [...runbook.matchAll(/node\s+"([^"]*configuring-runtime\/[^"]+\.mjs)"/g)].map(m => m[1]);
  assert.ok(executed.some(p => p.endsWith('/check-idle.mjs')), 'runbook 未执行 check-idle.mjs');
  for (const p of executed) {
    assert.ok(p.startsWith('$CONSOLE_APP/'), `控制台技能脚本必须从 CONSOLE_APP 执行：${p}`);
    assert.doesNotMatch(p, /KERNEL_APP|\/app\//, `不得从内核 checkout 执行：${p}`);
  }
  assert.doesNotMatch(runbook, /\$AGENT_AUTOLOOP_HOME\/app\/docs\//, '内核 app 不含控制台技能');
  assert.doesNotMatch(runbook, /\$APP\b|\bAPP=/, '不得再用单一 APP 同时指代两个产品目录');
  assert.match(runbook, /CONSOLE_APP=/); assert.match(runbook, /KERNEL_APP="\$AGENT_AUTOLOOP_HOME\/app"/);
});

test('install 技能：Playbook 技能入口链接在发布包内可达', () => {
  const shipped = new Set(collectFiles(REPO).map(f => f.rel));
  const playbook = readFileSync(path.join(REPO, 'docs', 'install', 'playbook.md'), 'utf8');
  const entries = [...playbook.matchAll(/\]\((skills\/[^)\s]+)\)/g)].map(m => m[1]);
  assert.ok(entries.length >= 1, 'Playbook 未链接 docs/install/skills 下的技能');
  for (const entry of entries) {
    assert.ok(shipped.has(path.posix.join('docs/install', entry)), `Playbook 技能入口 ${entry} 在发布包内不可达`);
  }
});

test('configuring-runtime：frontmatter 命名与触发式描述', () => {
  const skill = readFileSync(path.join(REPO, SKILL_DIR, 'configuring-runtime', 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\r?\nname: configuring-runtime\r?\ndescription: Use when [^\n]+\r?\n---\r?\n/);
  const close = skill.search(/\r?\n---\r?\n/); // 结束定界符；frontmatter = 开头 --- 到此处
  const frontmatterBytes = Buffer.byteLength(skill.slice(0, close), 'utf8') + 5;
  assert.ok(frontmatterBytes <= 1024, `frontmatter ${frontmatterBytes} 字节，超过 1024`);
});
