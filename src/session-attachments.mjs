// 会话附件：大小/数量/文件名安全校验、会话目录落盘与提示词上下文。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SchedulingSessionError } from './scheduling-session.mjs';

// 设计稿 ②：一次多选、数量不设上限，单个 ≤5MB。合计上限只作内存护栏（两端客户端同口径预检，
// 超出时只跳过让合计越界的那个文件）；请求体上限按 base64 膨胀 4/3 再留余量，网页与 App 两条消息路由共用。
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = 30 * 1024 * 1024;
export const MAX_ATTACHMENT_REQUEST_BYTES = 48 * 1024 * 1024;
const TEXT_CHARS = 1200;
// 文本附件内联正文的总预算：附件再多，内联部分也不会无限增长；超出预算的文本附件只给路径。
export const TEXT_TOTAL_CHARS = 6000;
const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.json', '.mjs', '.js', '.ts', '.css', '.html', '.csv', '.yaml', '.yml', '.xml', '.log']);
const fail = message => { throw new SchedulingSessionError(message, { status: 400 }); };
const safeName = value => {
  const name = path.basename(String(value || '')).replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').slice(0, 100);
  return name || 'attachment.bin';
};
const safeType = value => /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(String(value || '')) ? String(value).toLowerCase() : 'application/octet-stream';

export function saveSessionAttachments(root, sessionId, attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  if (!/^[A-Za-z0-9._:-]+$/.test(String(sessionId || ''))) fail('会话标识无效');
  const directory = path.join(root, 'session-attachments', sessionId, randomUUID());
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let total = 0;
  const saved = [];
  for (const item of attachments) {
    const name = safeName(item?.name);
    const type = safeType(item?.type);
    const encoded = String(item?.dataBase64 || '');
    if (!encoded) fail(`附件 ${name} 为空`);
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(encoded)) fail(`附件 ${name} 的内容编码无效`);
    const bytes = Buffer.from(encoded.replace(/\r?\n/g, ''), 'base64');
    if (!bytes.length) fail(`附件 ${name} 为空`);
    if (Number.isInteger(item?.size) && item.size !== bytes.length) fail(`附件 ${name} 的大小校验失败`);
    if (bytes.length > MAX_ATTACHMENT_BYTES) fail(`附件 ${name} 超过 ${MAX_ATTACHMENT_BYTES} 字节`);
    total += bytes.length;
    if (total > MAX_ATTACHMENT_TOTAL_BYTES) fail(`附件合计超过 ${MAX_ATTACHMENT_TOTAL_BYTES / 1024 / 1024}MB（${name} 起超出）`);
    const real = path.join(directory, name);
    writeFileSync(real, bytes, { flag: 'wx', mode: 0o600 });
    saved.push({ name, type, size: bytes.length, path: real });
  }
  return saved;
}

export function attachmentPrompt(saved) {
  if (!Array.isArray(saved) || !saved.length) return '';
  const lines = ['本次消息附带以下文件；需要查看附件时可按绝对路径读取：'];
  let budget = TEXT_TOTAL_CHARS;
  for (const file of saved) {
    lines.push(`- ${file.name}（${file.type}，${file.size} 字节）：${file.path}`);
    if (file.type.startsWith('text/') || TEXT_EXTENSIONS.has(path.extname(file.name).toLowerCase())) {
      const limit = Math.min(TEXT_CHARS, budget);
      if (limit <= 0) { lines.push('  文本附件较多，内容未内联，请按上面的路径读取'); continue; }
      const text = [...readFileSync(file.path, 'utf8')].slice(0, limit).join('');
      budget -= [...text].length;
      lines.push(`  文本附件内容（最多 ${limit} 字）：\n${text}`);
    }
  }
  return lines.join('\n');
}
