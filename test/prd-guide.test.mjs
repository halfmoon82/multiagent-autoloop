// PRD 引导与设计稿门禁提示词契约（提炼自 vibe guide 的 PRD 引导协议 §2/§5）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PRD_GUIDE_PROMPT } from '../src/prd-guide.mjs';
import { buildDesignPrompt, BRANCH_DISCIPLINE_PROMPT } from '../src/scheduling-session.mjs';

test('PRD 引导含五话题、来源标记、needs_confirmation 单问、设计稿门与 decisions 记录', () => {
  for (const clause of ['问题', '目标', '成功标准', '非目标', '用户场景',
    'user_confirmed', 'system_inferred', 'needs_confirmation', 'unverified',
    '一次只问一个', '设计稿', 'decisions']) {
    assert.ok(PRD_GUIDE_PROMPT.includes(clause), `PRD 引导缺少关键条款：${clause}`);
  }
  // 设计稿门：涉及界面时稿件必须可直接打开查看，未确认不得进入拆解与实现。
  assert.match(PRD_GUIDE_PROMPT, /纯文字描述不算/);
  assert.match(PRD_GUIDE_PROMPT, /确认.{0,12}不进入拆解/);
});

test('设计会话提示词内嵌 PRD 引导，并写清什么时候必须写 design 块', () => {
  const prompt = buildDesignPrompt({ project: 'demo' });
  assert.ok(prompt.includes(PRD_GUIDE_PROMPT), '设计会话必须把 PRD 引导全文内嵌');
  // 门禁触发契约：凡界面改动必须带 design 块（manifestPath + approvalPath）；纯逻辑不写。
  assert.match(prompt, /contract\.design/);
  assert.match(prompt, /manifestPath/);
  assert.match(prompt, /approvalPath/);
  assert.match(prompt, /纯后端|纯逻辑/);
  assert.match(prompt, /不写 design 块|不需要 design 块/);
});

test('普通会话分支纪律含 PRD/设计会话及时触发提示', () => {
  for (const clause of ['设计会话', 'PRD', '设计稿']) {
    assert.ok(BRANCH_DISCIPLINE_PROMPT.includes(clause), `普通会话提示缺少：${clause}`);
  }
});

test('产物输出纪律：普通/设计/调度会话提示都带，且点明主 checkout 与产物页', async () => {
  const { ARTIFACT_OUTPUT_PROMPT, buildSchedulingPrompt } = await import('../src/scheduling-session.mjs');
  for (const clause of ['需要主人确认', '下载安装', '主 checkout', '.worktrees/', '.sha256', '交付前自查', '.txt', '可下载文件']) {
    assert.ok(ARTIFACT_OUTPUT_PROMPT.includes(clause), `缺少：${clause}`);
  }
  assert.ok(buildDesignPrompt({ project: 'p' }).includes(ARTIFACT_OUTPUT_PROMPT));
  assert.ok(buildSchedulingPrompt({ project: 'p' }).includes(ARTIFACT_OUTPUT_PROMPT));
});

test('产物输出纪律的发现规则与 artifacts.mjs 实际行为一致：扩展名、深度、条数、跳过目录', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { ARTIFACT_OUTPUT_PROMPT } = await import('../src/scheduling-session.mjs');
  const { listArtifacts, ARTIFACT_EXTENSIONS, DOWNLOAD_EXTENSIONS, EXCLUDED_DIRS, MAX_DEPTH, MAX_FILES } = await import('../src/artifacts.mjs');
  for (const ext of [...ARTIFACT_EXTENSIONS, ...DOWNLOAD_EXTENSIONS]) assert.ok(ARTIFACT_OUTPUT_PROMPT.includes(ext), `提示词缺扩展名 ${ext}`);
  assert.ok(ARTIFACT_OUTPUT_PROMPT.includes(`${MAX_DEPTH} 层`) && ARTIFACT_OUTPUT_PROMPT.includes(`${MAX_FILES} 个`));
  for (const dir of EXCLUDED_DIRS) assert.ok(ARTIFACT_OUTPUT_PROMPT.includes(dir) || dir.startsWith('.'), `提示词缺跳过目录 ${dir}`);
  // 提示词说「第 1、2、3 层可见，第 4 层不可见」「.txt 不可见」「.worktrees 与 node_modules 下不可见」：用真实目录核对。
  const root = mkdtempSync(path.join(tmpdir(), 'artifact-prompt-'));
  const put = (rel) => { const f = path.join(root, rel); mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, 'x'); };
  for (const rel of ['a.md', 'docs/b.md', 'docs/sub/c.html', 'docs/sub/deep/d.md', 'notes.txt', 'data.json', '.worktrees/w/e.md', 'node_modules/p/f.md', 'apk/x.apk']) put(rel);
  const seen = listArtifacts(root, { includeFiles: true }).map((f) => f.path).sort();
  assert.deepEqual(seen, ['a.md', 'apk/x.apk', 'docs/b.md', 'docs/sub/c.html']);
});

test('产物输出纪律不得声称手机产物页看不到下载类文件（手机端 artifactsRoute 带 includeFiles，列出 apk/zip/pdf/图片）', async () => {
  const { ARTIFACT_OUTPUT_PROMPT } = await import('../src/scheduling-session.mjs');
  const { MAX_BYTES, MAX_DOWNLOAD_BYTES } = await import('../src/artifacts.mjs');
  assert.ok(!/手机[^。]*看不到/.test(ARTIFACT_OUTPUT_PROMPT), '提示词不得写手机端看不到');
  assert.ok(!ARTIFACT_OUTPUT_PROMPT.includes('只在桌面端'), '提示词不得写只在桌面端');
  assert.ok(ARTIFACT_OUTPUT_PROMPT.includes(`${MAX_BYTES / 1024}KB`) && ARTIFACT_OUTPUT_PROMPT.includes(`${MAX_DOWNLOAD_BYTES / 1024 / 1024}MB`));
  assert.ok(!ARTIFACT_OUTPUT_PROMPT.includes('新的优先'), '50 个上限按遍历顺序截断，不是按时间取最新');
});

test('产物输出纪律说明手机端图片可直接查看，其余下载类只能下载', async () => {
  const { ARTIFACT_OUTPUT_PROMPT } = await import('../src/scheduling-session.mjs');
  assert.ok(/图片[^。]*手机端可以直接查看/.test(ARTIFACT_OUTPUT_PROMPT));
  assert.ok(ARTIFACT_OUTPUT_PROMPT.includes('只能下载、不预览'));
  assert.ok(!ARTIFACT_OUTPUT_PROMPT.includes('不预览的：'), '图片在手机端会预览，不能整体归入不预览');
});
