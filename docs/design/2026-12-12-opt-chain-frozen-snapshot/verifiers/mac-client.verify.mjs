// 设计稿状态模型实跑与实现源码标记检查；.capture 是静态文本证据，不冒充运行时截图。
// macOS 通知实际投递、Finder 与下载状态流转仍由节点测试和真机验收负责。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

const IMPLEMENTATION = {
  'mac-download-panel': {
    files: ['desktop/src/shell.html', 'desktop/src/shell.mjs', 'desktop/src/downloads.mjs'],
    groups: [['下载'], ['取消'], ['重试'], ['Finder'], ['打开下载文件夹'], ['清除列表'], ['文件已删除']],
  },
  'mac-notify-permission': {
    files: ['desktop/src/shell.html', 'desktop/src/shell.mjs', 'desktop/src/main.mjs', 'desktop/src/notifications.mjs'],
    groups: [['未授权', '已关闭'], ['已授权', 'granted'], ['无法确认'], ['系统通知设置', '系统设置'], ['发送测试通知']],
  },
  'dag-node-fallback': {
    files: ['public/dag-views.mjs'],
    groups: [['agent'], ['model'], ['usageText'], ['未上报']],
  },
  'card-answer-feedback': {
    files: ['public/app.mjs', 'mobile/app/www/app.mjs', 'src/server.mjs'],
    groups: [['已提交，等会话接手'], ['已回答：'], ['这张卡已经回答过了'], ['project']],
  },
  'session-timer-progress': {
    files: ['public/views.mjs', 'mobile/app/www/pages/sessions.mjs', 'src/scheduling-session.mjs'],
    groups: [['定时复查'], ['无新变化', '无变化'], ['pendingEvents', 'reconciledRunIds']],
  },
};

// 在 verifier 子进程内实跑已冻结的原型模型，单次有界；DOM 点击由 browser 回归单独验收。
export function prototypeTransitions(document, surfaceId) {
  const script = document.match(/<script id="prototype-state">([\s\S]*?)<\/script>/)?.[1];
  if (!script) return [{ id: 'model-present', ok: false }];
  const scenarios = {
    'mac-download-panel': `
      d('toggle-download-list'); check('list-closed', !s.popup); d('toggle-download-list'); check('list-open', s.popup);
      d('complete-download'); check('completed', s.downloads[0].status === 'completed');
      d('open-file', 'report'); check('open-file', s.toast.includes('模拟打开'));
      d('reveal-in-finder', 'report'); check('finder', s.toast.includes('Finder'));
      d('delete-file'); check('file-deleted', s.downloads[1].status === 'file-deleted');
      d('retry-download', 'assets'); check('retry', s.downloads[2].status === 'downloading');
      d('cancel-download', 'assets'); check('cancelled', s.downloads[2].status === 'cancelled');
      d('clear-list'); check('empty', s.downloads.length === 0);
      d('reset-downloads'); d('fail-download'); check('failed', s.downloads[0].status === 'failed');
      d('reset-downloads'); d('clear-list'); check('keep-active', s.downloads.length === 1 && s.downloads[0].status === 'downloading');
    `,
    'mac-notify-permission': `
      for (const p of ['granted', 'denied', 'unknown']) { d('permission', p); check(p, s.permission === p); }
      d('open-system-notification-settings'); check('settings-banner', s.banner.title.includes('系统通知设置'));
      d('send-test-notification'); check('sound-banner', s.banner.body.includes('声音'));
    `,
    'dag-node-fallback': `
      for (const p of ['reported', 'partial', 'missing']) { d('executor', p); check(p, s.executor === p); }
    `,
    'card-answer-feedback': `
      for (const client of ['web', 'mobile', 'mac']) { d('client', client); check(client, s.client === client); }
      d('answer-card', '先完成验收'); check('submitting', s.card.status === 'submitting');
      d('answer-card', '现在发布'); check('duplicate-inflight', s.toast === '这张卡已经回答过了' && s.card.answer === '先完成验收');
      d('settle-card'); check('answered', s.card.status === 'answered' && s.card.answer === '先完成验收');
      d('answer-card', '现在发布'); check('duplicate', s.toast === '这张卡已经回答过了');
      d('takeover-card'); check('closed', s.card.status === 'closed');
      d('reset-card'); d('request-failure', true); d('answer-card', '现在发布'); d('settle-card');
      check('request-failed', s.card.status === 'pending' && s.card.error.includes('连接中断') && !s.card.answer);
      check('real-project', s.card.project === 'FDE');
      d('successful-refresh'); check('refreshed', !s.staleError);
      d('reset-card'); d('dismiss-error'); check('dismissed', !s.staleError);
    `,
    'session-timer-progress': `
      d('send-burst-messages');
      check('ordered-replies', s.stream.burstSent && s.stream.messages.map(m => m.id).join(',') === 'u0,a0,u1,a1,u2,a2');
      d('toggle-timer-fold'); check('timer-expanded', s.stream.timerExpanded === true);
      d('toggle-timer-fold'); check('timer-collapsed', s.stream.timerExpanded === false);
      d('append-timer-progress'); check('timer-progress', s.stream.timerSummaries.length === 2);
      d('append-idle-timer'); check('idle-merged', s.stream.idleMergedCount === 3);
      d('reset-session-stream'); check('stream-reset', !s.stream.burstSent && s.stream.idleMergedCount === 2);
    `,
  };
  if (!scenarios[surfaceId]) return [{ id: 'scenario-present', ok: false }];
  try {
    return runInNewContext(`${script}\nconst results = []; const check = (id, ok) => results.push({ id, ok }); const { state: s, dispatch: d } = prototypeModel; ${scenarios[surfaceId]} results;`, Object.create(null), { timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } });
  } catch (error) { return [{ id: 'model-execution', ok: false, detail: error.message }]; }
}

function selected(payload) {
  const contract = payload.contract || {};
  const pick = (key, surface) => contract[key] === undefined ? surface[key] : contract[key].filter(id => surface[key].includes(id));
  return (contract.surfaceIds || []).map(id => {
    const surface = payload.designBaseline.manifest.surfaces.find(item => item.id === id);
    if (!surface) throw new Error(`未知设计面：${id}`);
    return { ...surface, viewports: pick('viewports', surface), states: pick('states', surface), interactions: pick('interactions', surface) };
  });
}

function reference(payload, surface) {
  const sample = (payload.approvedSamples || []).find(item => item.surfaceId === surface.id && item.path.endsWith('.html'));
  const file = sample?.path || path.join(payload.worktree, surface.referencePaths.find(item => item.endsWith('.html')));
  const html = readFileSync(file, 'utf8');
  // 本设计稿 section 不嵌套；仅在所属 surface 内检查维度，避免其他面偶然命中。
  return { document: html, section: html.match(new RegExp(`<section[^>]*data-surface-id="${surface.id}"[^>]*>([\\s\\S]*?)<\\/section>`))?.[1] || '' };
}

async function collect(payload, implementation) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const checks = [], captures = [];
  for (const surface of selected(payload)) {
    const { section: html, document } = reference(payload, surface);
    const add = (kind, id, ok, detail) => checks.push({ surfaceId: surface.id, kind, id, ok, detail });
    add('surface', 'reference-present', Boolean(html), '设计稿所属 section 可读');
    add('prototype-transition', 'ui-driver-present', document.includes('<script id="prototype-ui">'), '离线 DOM 驱动存在；真实点击见设计 browser 回归');
    for (const check of prototypeTransitions(document, surface.id)) add('prototype-transition', check.id, check.ok, check.detail || '已执行原型状态转换；不是产品运行时验收');
    for (const viewport of surface.viewports) add('viewport', viewport, html.includes(`data-viewport="${viewport}"`), '设计稿视口声明');
    for (const state of surface.states) add('state', state, html.includes(`data-state="${state}"`), '设计稿状态标注');
    let source = '';
    if (implementation) {
      const spec = IMPLEMENTATION[surface.id];
      if (!spec) throw new Error(`缺少实现检查：${surface.id}`);
      source = spec.files.map(file => {
        try { return readFileSync(path.join(payload.worktree, file), 'utf8'); } catch { return ''; }
      }).join('\n');
      for (const [index, alternatives] of spec.groups.entries()) {
        add('implementation-source', `marker-${index}`, alternatives.some(token => source.includes(token)), `仅检查实现源码标记：${alternatives.join(' / ')}；不代表运行时交互通过`);
      }
    }
    for (const id of surface.interactions) {
      add('interaction', id, html.includes(`data-interaction="${id}"`), '仅检查参考稿交互契约存在；运行时效果须由节点验收');
    }
    for (const viewport of surface.viewports) for (const state of surface.states) {
      const target = path.join(payload.evidenceDir, `${surface.id}__${viewport}__${state}.capture`);
      writeFileSync(target, JSON.stringify({ renderer: 'static-contract', surfaceId: surface.id, viewport, state, reference: html, ...(implementation ? { source } : {}) }, null, 2) + '\n');
      captures.push({ path: target, surfaceId: surface.id, viewport, state });
    }
  }
  return { ok: checks.length > 0 && checks.every(check => check.ok), checks, captures, renderer: { name: 'static-contract', version: '1' } };
}

export async function smoke(payload) { return collect(payload, false); }
export async function verify(payload) { return collect(payload, true); }
