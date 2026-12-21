import { t, i18nTable } from './i18n.mjs';
// 管理后台「服务重启」：两个独立入口，各自确认；受理后按操作编号/请求编号读回进度，断连有界退避重连。
// 浏览器只发固定目标与请求编号，不持有密钥、不接触系统服务；文本一律 textContent。
const RESCUE = target => t('终端救援：在控制台安装目录执行 node scripts/service-restart.mjs restart --target {0}（需 AGENT_AUTOLOOP_HOME）；执行日志在系统临时目录，文件名 autoloop-restart-<操作编号>.log。', target);
export const RESTART_COPY = i18nTable({
  console: { title: '确认重启控制台？', body: '网页和本机会话将短暂断连。Hub 和 worker 不会因此重启。有进行中的工作或安全状态无法确认时，将阻止重启。', confirm: '确认重启控制台', name: '控制台' },
  hub: { title: '确认重启 Hub 中台？', body: '中台连接将短暂中断，控制台不会重启；与 Hub 同进程的 worker 会一起重启。有进行中的工作，或 Hub 下还有无法确认的进程时，将阻止重启。', confirm: '确认重启 Hub', name: 'Hub 中台' },
});
const PHASES = i18nTable({ handoff: '正在交接给独立执行者', accepted: '已受理，正在复查空闲', restarting: '正在重启', verifying: '正在验证新进程与健康状态' });
const STAGES = i18nTable({ handoff: '交接', checking: '停止前复查', verifying: '验证', executor: '执行' });
const PENDING_KEY = 'service-restart-pending';
const TIMEOUT_MS = 3 * 60 * 1000;

const panel = typeof document === 'undefined' ? null : document.getElementById('service-restart-panel');
if (panel) {
  const status = document.getElementById('restart-status');
  const buttons = [...panel.querySelectorAll('[data-restart-target]')];
  const dialog = document.getElementById('restart-dialog');
  let polling = false;
  let supported = true;

  const show = (title, lines = [], tone = '') => {
    const box = document.createElement('div');
    box.className = `list-row${tone ? ` ${tone}` : ''}`;
    const text = document.createElement('div');
    const head = document.createElement('div');
    head.className = 'row-title';
    head.textContent = title;
    text.append(head);
    for (const line of lines.filter(Boolean)) {
      const meta = document.createElement('div');
      meta.className = 'row-meta';
      meta.textContent = line;
      text.append(meta);
    }
    box.append(text);
    status.replaceChildren(box);
    status.classList.add('show'); // .update-result 默认隐藏
  };
  const lock = busy => { for (const button of buttons) button.disabled = busy || !supported; };
  const remember = value => { try { value ? localStorage.setItem(PENDING_KEY, JSON.stringify(value)) : localStorage.removeItem(PENDING_KEY); } catch { /* 隐私模式 */ } };
  const recall = () => { try { return JSON.parse(localStorage.getItem(PENDING_KEY) || 'null'); } catch { return null; } };

  const finish = (record, target) => {
    remember(null);
    polling = false;
    lock(false);
    const name = RESTART_COPY[record?.target || target]?.name || t('服务');
    const id = record?.operationId ? t('操作编号：{0}', record.operationId) : '';
    if (record?.phase === 'succeeded') return show(t('{0}重启完成', name), [t('已确认目标新进程与健康状态。'), record.detail, id], 'good');
    if (record?.blocked || record?.phase === 'blocked') return show(t('暂不能重启'), [record.reason, t('服务未停止。')], 'warn');
    show(t('未能确认重启成功'), [record?.stage ? t('失败阶段：{0}', STAGES[record.stage] || record.stage) : '', record?.reason, id, RESCUE(record?.target || target)], 'bad');
  };

  async function follow({ requestId, operationId, target }) {
    if (polling) return;
    polling = true;
    lock(true);
    const query = operationId ? `operationId=${encodeURIComponent(operationId)}` : `requestId=${encodeURIComponent(requestId)}`;
    const deadline = Date.now() + TIMEOUT_MS;
    let delay = 1000;
    let missing = 0;
    while (Date.now() < deadline) {
      let record = null;
      try {
        const response = await fetch(`/api/admin/service-restart?${query}`, { cache: 'no-store' });
        if (response.status === 404 && ++missing > 5) return finish({ phase: 'failed', reason: t('控制台没有收到这次重启请求，服务未停止。'), target }, target);
        record = response.ok ? await response.json() : null;
      } catch { /* 控制台重启期间断连属预期，继续退避重连 */ }
      if (record && ['succeeded', 'failed'].includes(record.phase)) return finish(record, target);
      const name = RESTART_COPY[record?.target || target]?.name || t('服务');
      show(t('{0}重启进行中', name), [record ? PHASES[record.phase] || record.phase : t('网页暂时断开，正在自动重连…'), record?.operationId ? t('操作编号：{0}', record.operationId) : '', t('另一项重启暂不可操作，刷新页面后仍可查看结果。')]);
      delay = record ? 1000 : Math.min(delay * 1.5, 5000);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    finish({ phase: 'failed', reason: t('等待超时：未能在 3 分钟内确认结果。'), target }, target);
  }

  // 被空闲门禁阻止时给强制重启逃生口（2026-12-07 主人授权）：列出将被中断的工作，确认后带 force 重发。
  function offerForce(target, record) {
    const name = RESTART_COPY[target].name;
    const items = Array.isArray(record.blockers) && record.blockers.length ? record.blockers : [record.reason || t('安全状态无法确认')];
    document.getElementById('restart-dialog-title').textContent = t('强制重启{0}？', name);
    document.getElementById('restart-dialog-body').textContent = t('将跳过空闲检查立即重启，以下工作会被中断且不会自动恢复：{0}。', items.join(t('；')));
    document.getElementById('restart-dialog-confirm').textContent = t('强制重启');
    dialog.dataset.target = target;
    dialog.dataset.force = '1';
    dialog.returnValue = '';
    dialog.showModal();
  }

  async function submit(target, force = false) {
    const requestId = crypto.randomUUID();
    remember({ requestId, target });
    lock(true);
    show(t('{0}重启进行中', RESTART_COPY[target].name), [t('正在提交…')]);
    let response;
    try {
      response = await fetch('/api/admin/service-restart', { method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1' }, body: JSON.stringify({ target, requestId, ...(force ? { force: true } : {}) }) });
    } catch {
      return follow({ requestId, target }); // 控制台可能在返回前就已重启：按请求编号读回
    }
    const data = await response.json().catch(() => ({}));
    if (response.status === 202) return follow({ requestId, operationId: data.operationId, target });
    if (response.status === 409 && data.operationId && data.phase !== 'blocked') { remember(null); return follow({ operationId: data.operationId, target }); }
    if (response.status === 409 && !force) { remember(null); lock(false); status.classList.remove('show'); return offerForce(target, data); }
    finish(response.status === 409 ? { ...data, blocked: true, reason: data.reason || data.error } : { phase: 'failed', reason: data.error || t('请求失败（{0}）', response.status), target }, target);
  }

  for (const button of buttons) button.addEventListener('click', () => {
    const target = button.dataset.restartTarget;
    const copy = RESTART_COPY[target];
    document.getElementById('restart-dialog-title').textContent = copy.title;
    document.getElementById('restart-dialog-body').textContent = copy.body;
    document.getElementById('restart-dialog-confirm').textContent = copy.confirm;
    dialog.dataset.target = target;
    dialog.returnValue = '';
    dialog.showModal();
  });
  dialog.addEventListener('close', () => {
    const force = dialog.dataset.force === '1';
    delete dialog.dataset.force;
    if (dialog.returnValue === 'confirm' && RESTART_COPY[dialog.dataset.target]) void submit(dialog.dataset.target, force);
  });

  (async () => {
    try {
      const data = await fetch('/api/admin/service-restart', { cache: 'no-store' }).then(r => r.json());
      supported = data.supported !== false;
      if (!supported) show(t('当前平台不支持安全重启'), [t('仅支持 macOS launchd 与 Linux 用户 systemd 的受管安装。')]);
      if (data.active) return follow({ operationId: data.active.operationId, target: data.active.target });
    } catch { /* 读不到时保持可操作，提交时由服务端判定 */ }
    lock(false);
    const pending = recall();
    if (pending?.requestId) void follow(pending);
  })();
}
