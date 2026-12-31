import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ConsoleWorkerRequests } from '../src/console-acp-worker.mjs';

const event = { id: 'receipt-one', type: 'sched.command', subject: 'fixture-plan', detail: JSON.stringify({ action: 'dag.create', project: '/fixture/project', planId: 'fixture-plan', planDigest: 'a'.repeat(64), confirmedActionIds: ['worktree'] }) };
const fence = '```agent-autoloop\n' + JSON.stringify({ events: [event] }) + '\n```';

async function workerReply(t, reply, scheduling = true) {
  mkdirSync('test-results', { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/receipt-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const command = [process.execPath, '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { fixture: { use: 'console-acp', access: 'edit', command } } }));
  let launch;
  const requests = new ConsoleWorkerRequests({
    start: async options => { launch = options; return { id: 'child', sessionId: 'native-child' }; },
    list: () => [{ id: 'child', status: 'idle', stopReason: 'end_turn', messages: [{ role: 'agent', text: reply }] }],
  });
  const id = randomUUID();
  await requests.start({ root, rulesFile, projectRoots: [project] }, { requestId: id, command, cwd: project, scheduling, prompt: 'Read approved fixture only' });
  return { text: requests.finish(id).text, launch };
}

test('worker preserves receipt line boundary after ACP concatenates commentary and final', async t => {
  const { text } = await workerReply(t, 'Read the plan.' + fence);
  assert.equal(text, 'Read the plan.\n' + fence);
});

test('receipt boundary repair preserves split payload and does not rewrite existing lines or ordinary prose', async t => {
  for (const reply of ['Ready\n' + fence, 'Ready\r\n' + fence, 'ordinary response without a receipt', 'inline ```json\n{}\n```']) {
    assert.equal((await workerReply(t, reply, false)).text, reply);
  }
});

test('scheduling worker gets exact upstream receipt transport instructions', async t => {
  const { launch } = await workerReply(t, 'done');
  assert.match(launch.prompt, /detail.*JSON\.stringify/);
  assert.match(launch.prompt, /agent-autoloop.*独立.*行/);
  assert.match(launch.prompt, /进度.*正文.*不要.*notice/);
  assert.match(launch.prompt, /Read approved fixture only/);
  assert.equal((await workerReply(t, 'done', false)).launch.prompt, 'Read approved fixture only');
});

test('installed upstream accepts repaired bridge receipt without a repair turn', { skip: !process.env.AUTOLOOP_TEST_UPSTREAM_APP }, async t => {
  const { text } = await workerReply(t, 'Read the plan.' + fence);
  const contract = pathToFileURL(path.resolve(process.env.AUTOLOOP_TEST_UPSTREAM_APP, 'worker/contract.ts')).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const { readMessage, resultFrom } = await import(${JSON.stringify(contract)});
    const parsed = resultFrom(readMessage(${JSON.stringify(text)}), {});
    assert.equal(parsed.problem, undefined);
    assert.deepEqual(parsed.result.events, ${JSON.stringify([{ ...event, summary: '', link: '', hops: 0 }])});
  `], { cwd: process.cwd(), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr + result.stdout);
});
