// 会话「太监」检测（无模型，纯函数）：会话已空闲，最后一条是 agent 回复，回复以「接下来要做 X」的承诺结尾，
// 却没有任何后续动作，也没有请主人决策、没有登记事件等待。AGENTS.md《回合收尾纪律》要求这种情况必须继续调用工具，
// 但那条靠模型自觉；这里补一道机器核查，只读转录，不碰会话。
//
// 保守原则（宁可漏，不可错催）：下列任一成立就不算太监——
// - 会话还在忙、有待批权限、有排队消息；
// - 空闲不足 STALL_GRACE_MS（与收口巡检同口径：从 agent 最新回复起满 30 分钟主人仍无新输入才催，主人 2026-12-04 确认）；
// - 回复在请主人决策/确认/授权，或带 gate=paused；
// - 回复写明按时间点自动复查（定时、cron、明早、具体日期）：这类等待由调度器兜底，不看空闲时长；
// - 回复写明在等外部事件的通知（审阅者结论、CI、后台任务）且空闲不足 STALL_EVENT_GRACE_MS：
//   通知若真注册了，会在这段时间内唤醒会话；超时仍没动静，说明「等通知」是回合结束的托词（本链路纯文本回复即结束回合）；
// - 回复没有承诺；
// - 这条回复本身就是收口催办的响应（同一条链路只催一次，防止催办与停摆互相触发）；
// - 停得太久（超过 STALL_MAX_AGE_MS）：会话已被主人放弃，上线时也不追溯翻旧账。
import { createHash } from 'node:crypto';

export const STALL_GRACE_MS = 30 * 60 * 1000;
export const STALL_EVENT_GRACE_MS = 30 * 60 * 1000;
export const STALL_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const NUDGE_MARKER = '【会话收口自检】';
const TAIL_CHARS = 350;
const MAX_EVIDENCE_CHARS = 300;

// 回复尾部的沉淀检查行不算正文（不涉及 HTML，线性匹配）。
const SEDIMENT_LINE = /\[沉淀(?:检查|候选)\][^\n]*/g;
const COMMENT_START = '<' + '!--';

// 将来动作的承诺：「我现在/接下来/下一步/这就/先…再」「接下来：做 X」「通过后我会/来/就…」。
// 已完成、否定、无事可做的表述不是承诺：「已完成」「我先跑了…」（过去时）、「我不会…」、「下一步：无」。
const FUTURE_VERB = '(?:做|查|看|读|跑|合并|派|写|改|开|推|修|核对|检查|继续|处理|验证|重启|部署|回收|补|更新|确认)';
const PROMISE = new RegExp(
  `(?:我(?:现在|接下来|下一步|这就|马上|随后|稍后)(?!已|刚|不|没)[^。\\n了]{0,30}${FUTURE_VERB}(?!了|过|完)`
  + `|(?:接下来|下一步|随后|稍后)我(?!已|刚|不|没)[^。\\n了]{0,30}${FUTURE_VERB}(?!了|过|完)`
  + `|(?:接下来|下一步)[：:]\\s*(?!无|没有|暂无|不|待|同上|如上)[^\\s。\\n]`
  + `|(?:接下来|下一步)\\**\\s*\\n\\s*(?:1[.、)]|[-*])\\s*(?:我\\s*)?(?:先|再|去|来|就)?\\s*(?:${FUTURE_VERB}|等\\s*(?:CI|复审|审阅|构建|测试|reviewer|审阅者|通知|结论|结果))(?![^\\n]*(?:了|过|已|待|放行|验收|主人|无需|不用|不必))`
  + `|我先(?!已|刚|不|没)[^。\\n了]{0,30}(?:再|然后)`
  + `|(?:通过|清零|完成|到了|出来|合并)后[^。\\n]{0,30}我(?!已|刚|不|没)[^。\\n了]{0,12}${FUTURE_VERB}(?!了|过|完))`);

// 合法停点之一：把球交给主人。
const WAIT_USER = /(请回复|回复[“"「'‘]|你(?:定|选|决定|确认|同意|授权|点头|批准)|您(?:定|选|决定|确认|同意|授权)|需要你|需要您|等你|等您|待你|待您|告诉我|回我|你回|一会儿见|回见|要我.{0,24}[？?]|是否.{0,24}[？?]|还是.{0,24}[？?]|A\s*[或还]\s*B|你想|你希望|你觉得|你看|如果你要|你要的话|如果需要|需要的话|发了卡|发卡|决策卡|待你一句话|等你一句话|主人(?:放行|批准|授权|确认|决定)|放行后|授权后|批准后|须主人|需主人)/;

// 合法停点之二：按时间点自动复查（调度器兜底，不看空闲时长）。
const WAIT_SCHEDULED = /(定时|cron|自动复查|复查|自动复活|明早|明天|今晚|\d{1,2}月\d{1,2}日|\d{1,2}:\d{2}\s*(?:自动|复查|检查))/;

// 等外部事件的通知：只在宽限内算合法，超时无动静按停摆处理。
const WAIT_EVENT = /(等待|通知|会收到|唤醒|回调|到了再|到了我|结论到|报告到|审阅者.{0,10}(?:回报|报告|结论)|复审.{0,10}(?:回来|结果|结论)|被唤醒|等.{1,12}(?:后|再)|等\s*(?:CI|复审|审阅|构建|测试|reviewer|审阅者|通知|结论|结果)|(?:CI|复审|审阅|构建|检查|测试|部署)[^。\n]{0,12}(?:通过|完成|结束|回来|出来)后)/;

const sha = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
const clip = (text, max) => { const value = String(text ?? ''); return value.length > max ? `…${value.slice(-(max - 1))}` : value; };

/**
 * 去掉元信息后的回复正文。johari 标记（HTML 注释）总在回复末尾：从第一个注释起点起整段截断，
 * 不用正则剥离 HTML（正则剥离既有多字符清理残留，对大量未闭合起点还会二次方回溯）。
 * 代价：正文中间出现游离的注释起点时，其后的内容被丢弃：丢掉承诺会漏催，丢掉其后的「请你确认」之类等待词
 * 则可能错催。johari 标记按提示词总在回复末尾，真实回复里正文中间出现字面注释起点应当少见。
 */
export function replyBody(text) {
  const raw = String(text ?? '');
  const cut = raw.indexOf(COMMENT_START);
  return (cut >= 0 ? raw.slice(0, cut) : raw).replace(SEDIMENT_LINE, '').trim();
}

/**
 * 判定会话是否「太监」。返回 null 或收口事项 { kind:'stall', key, evidence, once:true }。
 * session 是控制台会话视图（含 messages、status、busy、pendingPermissions、queuedCount）；idleSince 是收口跟踪器记下的空闲起点。
 * 事项键只由最后一条回复决定：同一次停顿只催一次，会话继续后再停是新的一次。
 */
export function detectStall(session, { now = Date.now(), idleSince = null, graceMs = STALL_GRACE_MS, eventGraceMs = STALL_EVENT_GRACE_MS, maxAgeMs = STALL_MAX_AGE_MS } = {}) {
  if (!session || session.busy === true || ['running', 'initializing', 'unknown', 'closing', 'closed', 'error', 'interrupted', 'failed'].includes(session.status)) return null;
  if ((session.pendingPermissions || []).length || Number(session.queuedCount) > 0) return null;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const last = messages[messages.length - 1];
  if (last?.role !== 'agent') return null;
  const since = Number.isFinite(idleSince) ? idleSince : Date.parse(last.at);
  if (!Number.isFinite(since) || now - since < graceMs || now - since > maxAgeMs) return null;
  const before = messages.slice(0, -1).reverse().find(message => message?.role === 'user');
  if (String(before?.text ?? '').trimStart().startsWith(NUDGE_MARKER)) return null;
  if (/gate=paused/.test(String(last.text ?? ''))) return null;
  const body = replyBody(last.text);
  if (!body) return null;
  const tail = body.slice(-TAIL_CHARS);
  if (WAIT_USER.test(tail) || WAIT_SCHEDULED.test(tail)) return null;
  if (WAIT_EVENT.test(tail) && now - since < eventGraceMs) return null;
  if (!PROMISE.test(tail)) return null;
  return {
    kind: 'stall',
    key: `${last.at}:${sha(body.slice(-120))}`,
    once: true,
    evidence: clip(`上一条回复承诺了下一步却没有后续动作：「${tail.replace(/\s+/g, ' ').slice(-120)}」`, MAX_EVIDENCE_CHARS),
  };
}
