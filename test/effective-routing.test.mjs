// 管理后台「当前实际派发」：按规则现值投影，分档优先于基础规则，绕行按进行中的记录标注。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildEffectiveRouting } from '../src/effective-routing.mjs';

test('实际派发投影：分档规则优先、绕行标注、按项目分组', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'effective-routing-'));
  const rulesFile = path.join(dir, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    rules: [
      { name: 'DAG·demo·dev', when: { types: ['dag.demo.dev'] }, to: 'coord-acp-workbuddy', cwd: '/tmp/demo' },
      { name: 'DAG·demo·dev·standard', when: { types: ['dag.demo.dev.standard'] }, to: 'coord-acp-codex-full-tier-standard', cwd: '/tmp/demo' },
      { name: 'DAG·demo·dev·heavy', when: { types: ['dag.demo.dev.heavy'] }, to: 'coord-acp-claude-tier-heavy', cwd: '/tmp/demo' },
      { name: 'DAG·demo·review·heavy', when: { types: ['dag.demo.review.heavy'] }, to: 'coord-acp-antigravity-tier-heavy', cwd: '/tmp/demo' },
      { name: '无关规则', when: { cron: '0 9 * * *' }, to: 'x', cwd: '/tmp/demo' },
    ],
  }));
  const detours = [
    { id: 'legacy-heavy', status: 'detoured', fallbackAgent: 'coord-acp-claude-tier-heavy', rules: [{ name: 'DAG·demo·dev·heavy', originalTo: 'coord-acp-workbuddy-tier-heavy' }] },
    { id: 'reverted', status: 'reverted', fallbackAgent: 'x', rules: [{ name: 'DAG·demo·dev·standard' }] },
  ];
  try {
    const out = buildEffectiveRouting({ rulesFile, detours });
    assert.equal(out.length, 1);
    assert.equal(out[0].name, 'demo');
    const routes = out[0].routes;
    assert.ok(routes.some(route => route.rule === 'DAG·demo·dev·standard' && !route.detoured), '分档规则优先于基础规则');
    assert.ok(!routes.some(route => route.rule === 'DAG·demo·dev'), '有分档时不重复展示基础规则');
    const heavy = routes.find(route => route.rule === 'DAG·demo·dev·heavy');
    assert.equal(heavy.detoured, true);
    assert.equal(heavy.detourId, 'legacy-heavy');
    assert.ok(!routes.some(route => route.detourId === 'reverted'), '已回归的绕行不再标记');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
