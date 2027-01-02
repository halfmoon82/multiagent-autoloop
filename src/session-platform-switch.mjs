// 会话内中途切换平台的纯判定与提示词拼装：不碰进程、不写文件，便于独立测试。
const LABELS = Object.freeze({
  'codex-full': 'Codex', codex: 'Codex', claude: 'Claude Code',
  antigravity: 'Antigravity', agy: 'Antigravity', workbuddy: 'WorkBuddy', 'WorkBuddy AI': 'WorkBuddy', easycode: 'Easy Code', 'Easy Code': 'Easy Code',
});

export function platformLabelFor(id) {
  const key = String(id || '');
  return LABELS[key] || (/^easycode(?:-tier-(?:light|standard|heavy))?$/i.test(key) ? 'Easy Code' : key);
}

// 只认短的、明确的额度耗尽提示：长技术讨论里提到“额度上限”不误弹切换卡。
export function isQuotaNotice(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 300) return false;
  const startsLikeNotice = /^[\s⚠️!！]*(?:individual quota|quota|usage limit|error|额度)/i.test(value);
  const explicitQuota = /individual quota reached|quota (?:exceeded|limit reached|exhausted)|usage limit (?:reached|exceeded)|额度(?:已)?(?:耗尽|用完|不足)|额度已达上限|额度达到上限|已达(?:到)?额度上限/i.test(value);
  return explicitQuota && (startsLikeNotice || /resets in|upgrade your subscription/i.test(value));
}

// 纯切换指令（整句短消息）才拦截；长文中顺带提到模型名一律按普通聊天发给当前会话。
export function parseSwitchPlatformCommand(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 24 || /[\r\n]/.test(value)) return null;
  const match = /^(?:请|帮我)?\s*(?:切到|切换到|切换为|换成|换到|改用|绕行到)\s*(codex(?:-full)?|claude(?:\s*code)?|antigravity|agy|workbuddy|easy(?:\s|-)?code|备用平台|备用)\s*(?:继续|接着干|干活)?\s*[。！!~～]*$/i.exec(value);
  if (!match) return null;
  const key = match[1].toLowerCase().replace(/\s+/g, '');
  if (key === '备用平台' || key === '备用') return 'fallback';
  if (key === 'agy' || key === 'antigravity') return 'antigravity';
  if (key === 'claude' || key === 'claudecode') return 'claude';
  if (key === 'codex' || key === 'codex-full') return 'codex';
  if (key === 'workbuddy') return 'workbuddy';
  if (key === 'easycode' || key === 'easy-code') return 'easycode';
  return null;
}

export function resolveCommandTarget(token, { fallbackId = null } = {}) {
  if (!token) return null;
  if (token === 'fallback') return fallbackId || null;
  if (token === 'codex') return 'codex-full';
  return token;
}

// 交接提示词：保留任务说明与最近对话，总量控制在上限内，优先保留最近几轮。
export function buildSwitchPrompt({ oldLabel, newLabel, taskBrief = '', turns = [], quotaBlocked = false, maxChars = 36000 } = {}) {
  const cleanBrief = String(taskBrief || '').trim().slice(0, 6000);
  const lines = (Array.isArray(turns) ? turns : [])
    .filter(message => message && message.text && !message.switchDivider)
    .slice(-10)
    .map(message => `【${message.role === 'user' ? '主人' : message.role === 'closeout' ? '收口汇报' : '助手'}】${String(message.text).slice(0, 4000)}`);
  const head = [
    `【平台已切换：${oldLabel} → ${newLabel}】`,
    `此前会话跑在 ${oldLabel} 上${quotaBlocked ? '（刚遇到额度限制）' : ''}，现已中途切换到 ${newLabel} 继续，原会话已自动归档保留。`,
    '请先用 2-3 句话简要确认你已接续的进度，然后直接接着上次未完成的步骤推进；不要重复询问已经确认过的产品决策。',
  ].join('\n');
  while (lines.length > 1 && `${head}\n\n【此前任务说明】\n${cleanBrief}\n\n【切换前最近对话转录】\n${lines.join('\n')}`.length > maxChars) lines.shift();
  let body = `${head}\n\n【此前任务说明】\n${cleanBrief}`;
  if (lines.length) {
    let transcript = lines.join('\n');
    const budget = maxChars - body.length - 40;
    if (transcript.length > budget) transcript = transcript.slice(-Math.max(500, budget));
    body += `\n\n【切换前最近对话转录】\n${transcript}`;
  }
  return body.slice(0, maxChars);
}
