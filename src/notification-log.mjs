// 通知链路结构化落盘（#520/#465）：每次轮询、每次通知尝试、每条推送投递结果各写一行 JSON。
// 只记诊断字段：类型/编号/标题/角标与当时待办快照，不含 token、凭据或完整命令；写入失败一律静默，不影响通知主流程。
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024; // 超过即轮转一次（保留最近一个 .1 分片），防止无界增长
const MAX_STRING = 160;
const MAX_ITEMS = 10;

export const NOTIFICATION_LOG_RELATIVE = path.join('logs', 'notifications.jsonl');

const trim = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_STRING);

function clean(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return trim(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map(item => clean(item, depth + 1)).filter(item => item !== undefined);
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const cleaned = clean(item, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return undefined;
}

export function createNotificationLog(root, { file = null, now = () => new Date() } = {}) {
  if (!root && !file) return () => {};
  const target = file || path.join(root, NOTIFICATION_LOG_RELATIVE);
  if (!file) { try { mkdirSync(path.dirname(target), { recursive: true }); } catch { /* 目录不可写则整体降级为丢弃 */ } }
  return record => {
    let line;
    try {
      line = JSON.stringify({ at: now().toISOString(), ...clean(record) }) + '\n';
    } catch { return; }
    try {
      try { if (statSync(target).size > MAX_BYTES) renameSync(target, `${target}.1`); } catch { /* 首次写入或无 stat 权限 */ }
      appendFileSync(target, line);
    } catch { /* 日志失败不影响主流程 */ }
  };
}
