// design:newsession-attach：新建会话附件的多选口径（单个 5MB、合计 30MB、读取失败只跳过该文件），
// 与会话内 composer 共用同一 collectAttachmentFiles（与网页同口径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectAttachmentFiles } from '../mobile/app/www/pages/sessions.mjs';

const file = (name, size) => ({ name, size });
const read = async f => ({ name: f.name, type: 'text/plain', size: f.size, dataBase64: 'eA==' });

test('新建会话附件：超限单文件只跳过该文件，其余照常添加', async () => {
  const pending = [];
  const problems = await collectAttachmentFiles({
    files: [file('a.md', 1024), file('big.mp4', 6 * 1024 * 1024), file('b.md', 2048)],
    pending, read,
  });
  assert.deepEqual(pending.map(item => item.name), ['a.md', 'b.md']);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /big\.mp4 超过 5MB/);
});

test('新建会话附件：合计 30MB 上限只拦截越界文件；读取失败不阻塞其余', async () => {
  const pending = [{ name: 'seed.bin', size: 29 * 1024 * 1024 }];
  const problems = await collectAttachmentFiles({
    files: [file('push-2mb.bin', 2 * 1024 * 1024), file('ok.md', 1024), file('broken.md', 100)],
    pending,
    read: async f => { if (f.name === 'broken.md') throw new Error('无法读取附件 broken.md'); return read(f); },
  });
  assert.deepEqual(pending.map(item => item.name), ['seed.bin', 'ok.md']);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /合计超过 30MB/);
  assert.match(problems[1], /无法读取附件 broken\.md/);
});
