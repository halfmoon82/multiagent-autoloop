// 真实执行模型采集与统一显示（2026-11-30 主人定）：
// 真值来自执行证据（claude stream-json / codex rollout 会话文件），不维护静态别名映射；
// 终态永久缓存；解析不到 = null（界面按配置显示）；formatModel 机械格式化不编造版本。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveCodexThreadModel, resolveRunModel, attachActualModels } from '../src/run-model.mjs';
import { formatModel, modelDisplay } from '../public/format.mjs';
import { formatModel as mobileFormatModel, modelDisplay as mobileModelDisplay } from '../mobile/src/core/contract.mjs';

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'run-model-'));
  const home = mkdtempSync(path.join(tmpdir(), 'run-model-home-'));
  // claude 轮次：stdout stream-json 带真实 model（opus 别名实际跑出 claude-opus-5-5）
  const claudeDir = path.join(root, 'worker', 'runs', '101-1');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(path.join(claudeDir, 'stdout-1.log'),
    '{"type":"system","model":"claude-opus-5-5"}\n{"type":"assistant","message":{"model":"claude-opus-5-5"}}\n');
  // codex 轮次：stdout 只有 thread_id，真值在 ~/.codex/sessions 的 rollout 文件
  const codexDir = path.join(root, 'worker', 'runs', '102-1');
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(path.join(codexDir, 'stdout-1.log'), '{"type":"thread.started","thread_id":"aaaa1111-2222-3333-4444-555566667777"}\n');
  const sessionDir = path.join(home, '.codex', 'sessions', '2026', '11', '30');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(path.join(sessionDir, 'rollout-2026-11-30T10-00-00-aaaa1111-2222-3333-4444-555566667777.jsonl'),
    '{"type":"session_meta","model":"k3.1-pro"}\n');
  // workbuddy 轮次：ACP stdout 无 model → null
  const wbDir = path.join(root, 'worker', 'runs', '103-1');
  mkdirSync(wbDir, { recursive: true });
  writeFileSync(path.join(wbDir, 'stdout-1.log'), '{"session":"x","finished":true}\n');
  return { root, home };
}

test('resolveRunModel：claude 取 stdout 实报模型；codex 经 thread_id 找 rollout；未知平台为 null', t => {
  const { root, home } = fixture();
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  assert.equal(resolveRunModel({ root, homeDir: home, runId: 101 }), 'claude-opus-5-5', '别名 opus 的真身按执行证据采集');
  assert.equal(resolveRunModel({ root, homeDir: home, runId: 102 }), 'k3.1-pro', 'codex 经 rollout 会话文件采集');
  assert.equal(resolveRunModel({ root, homeDir: home, runId: 103 }), null, 'ACP 无 model 如实未采集');
  assert.equal(resolveRunModel({ root, homeDir: home, runId: 999 }), null, '无 worker 目录为 null');
});

test('attachActualModels：终态轮次附 actualModel，未采集不加字段', t => {
  const { root, home } = fixture();
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const runs = attachActualModels({ root, homeDir: home, runs: [
    { id: 101, state: 'done', finishedAt: '2026-11-30T10:00:00Z' },
    { id: 103, state: 'done', finishedAt: '2026-11-30T10:01:00Z' },
  ] });
  assert.equal(runs[0].actualModel, 'claude-opus-5-5');
  assert.ok(!('actualModel' in runs[1]), '未采集不编造字段');
});

test('formatModel：机械格式化名称+版本，不编造；状态文案透传；两端同口径', () => {
  const cases = [
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ['claude-opus-5-5', 'Claude Opus 5.5'],
    ['opus', 'Opus'],
    ['k3.1-pro', 'K3.1 Pro'],
    ['glm-5.3-flash', 'GLM 5.3 Flash'],
    ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'],
    ['kimi-for-coding', 'Kimi for Coding'],
    ['未配置', '未配置'],
    ['模型待选择', '模型待选择'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(formatModel(input), expected, `web: ${input}`);
    assert.equal(mobileFormatModel(input), expected, `mobile: ${input}`);
  }
  assert.equal(modelDisplay({ actual: 'claude-opus-5-5', configured: 'opus' }), 'Claude Opus 5.5（实采）');
  assert.equal(modelDisplay({ configured: 'opus' }), 'Opus', '无实采按配置格式化显示，不加实采标');
  assert.equal(mobileModelDisplay({ actual: 'claude-opus-5-5', configured: 'opus' }), 'Claude Opus 5.5（实采）');
});

test('在途（queued/claimed）轮次不写入终态缓存：跑完后再解析能拿到实采模型', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'run-model-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'worker', 'runs', '201-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'stdout-1.log'), '{"type":"system"}\n');
  assert.equal(resolveRunModel({ root, runId: 201, terminal: false }), null, '在途暂无实采');
  writeFileSync(path.join(dir, 'stdout-1.log'), '{"type":"system","model":"claude-opus-5-5"}\n');
  assert.equal(resolveRunModel({ root, runId: 201, terminal: true }), 'claude-opus-5-5', 'queued 不永久缓存 null（P2 回归）');
});

test('R6 · #862：Codex 执行器会话明细仅在临时 root/codex-home/model-*/sessions 下时也能按 thread_id 采到实采模型', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'run-model-codex-home-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'run-model-empty-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });

  const threadId = '99991111-2222-3333-4444-555566667777';
  const runDir = path.join(root, 'worker', 'runs', '301-1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'stdout-1.log'), JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n');

  const isolatedSessions = path.join(root, 'codex-home', 'model-deadbeef0123', 'sessions', '2026', '12', '15');
  mkdirSync(isolatedSessions, { recursive: true });
  writeFileSync(
    path.join(isolatedSessions, `rollout-2026-12-15T12-00-00-${threadId}.jsonl`),
    '{"type":"session_meta","payload":{"model":"gpt-6.2-sol"}}\n',
  );

  assert.equal(resolveCodexThreadModel(emptyHome, threadId, { root }), 'gpt-6.2-sol');
  assert.equal(resolveRunModel({ root, homeDir: emptyHome, runId: 301 }), 'gpt-6.2-sol');
});
