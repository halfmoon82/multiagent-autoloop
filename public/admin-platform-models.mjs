// 管理后台 · 平台与模型：平台自动发现、每平台三档模型 + 选填专家档（xhigh）、工作分配、派发预览与保存。
// 只经 /api/admin/platform-models 读写；所有上游文本走 textContent（el()），不拼 HTML。
import { t, i18nTable, onLangChange, locale } from './i18n.mjs';
import { el } from './views.mjs';
import { formatModel } from './format.mjs';
import { assignmentReason, modelChoiceOptions, runtimeValidationSummary } from '../mobile/src/core/admin.mjs';
import { createPlanQuotaController, placePlanQuota, renderPlanQuota } from '../mobile/src/core/plan-quota.mjs';
export { assignmentReason };

// 执行三档（自动开发/审阅执行者与规则只用这三档）；xhigh 是三档之外按平台独立保存的选填第四档：
// 留空合法，填了须先配齐三档（服务端校验）；绝不生成 xhigh 执行者/规则，仅供设计/普通会话手动选用。
const TIERS = [['light', '便宜档'], ['standard', '中档'], ['heavy', '高档']]; // i18n-key
const OPTIONAL_TIER = ['xhigh', '专家档（选填）']; // i18n-key
const ALL_TIERS = [...TIERS, OPTIONAL_TIER];
const TIER_LABEL = Object.fromEntries(ALL_TIERS);
// 会话默认档位下拉：设计/普通会话可选 xhigh；调度会话（coord）只认三档，默认 light。
const SESSION_TIER_OPTIONS = [...TIERS, ['xhigh', '专家档（xhigh）']]; // i18n-key
const ROLE_ROWS = i18nTable([
  { key: 'dev', title: '开发', hint: 'DAG 节点开发', auto: '按节点自动 · 默认低档' },
  { key: 'review', title: '审阅', hint: 'DAG 节点独立审阅', auto: '按节点自动 · 默认低档' },
  { key: 'coord', title: '调度会话', hint: '诊断、协调、派发' },
  { key: 'design', title: '设计会话', hint: 'PRD / Spec / DAG 规划', session: true },
  { key: 'normal', title: '普通会话', hint: '问答、分析、普通开发', session: true },
]);

const clone = value => JSON.parse(JSON.stringify(value));

export function initialDraft(data) {
  const saved = Boolean(data.lastSaved);
  const platforms = {};
  const platformIds = new Set(data.platforms.map(platform => platform.id));
  const fullAccessByPlatform = Object.fromEntries(Object.entries(data.fullAccessByPlatform || {}).filter(([id]) => platformIds.has(id)));
  for (const platform of data.platforms) {
    platforms[platform.id] = platform.tiers ? { ...platform.tiers } : saved ? { light: '', standard: '', heavy: '' } : { ...(data.suggested.platforms[platform.id] || { light: '', standard: '', heavy: '' }) };
    if (platform.fullAccess?.supported) fullAccessByPlatform[platform.id] = platform.fullAccess.enabled === true;
  }
  const sessions = clone(data.sessions);
  for (const kind of ['design', 'normal']) if (!sessions[kind]?.platform) sessions[kind] = { ...data.suggested.sessions[kind] };
  // 保留已保存的开关偏好；未验证能力的平台仍由服务端关闭实际模式。
  const billingByPlatform = Object.fromEntries(data.platforms.map(platform => [platform.id, platform.billingMode || 'unknown']));
  return { enabled: data.enabled === true, platforms, roles: clone(data.roles), sessions, fullAccessByPlatform, billingByPlatform };
}

function select(options, value, { label, disabledValues = new Set(), onChange }) {
  const node = el('select'); node.setAttribute('aria-label', label);
  for (const [optionValue, text] of options) {
    const option = el('option', '', text); option.value = optionValue; option.title = text;
    if (disabledValues.has(optionValue)) option.disabled = true;
    if (optionValue === value) option.selected = true;
    node.append(option);
  }
  if (!options.some(([optionValue]) => optionValue === value)) { const missing = el('option', '', value ? t('{0}（不可用）', value) : t('请选择')); missing.value = value || ''; missing.selected = true; missing.disabled = true; node.prepend(missing); }
  node.title = node.selectedOptions[0]?.textContent || '';
  node.addEventListener('change', () => onChange(node.value));
  return node;
}

function heading(title, subtitle) {
  const head = el('div', 'panel-heading'); head.append(el('h2', '', title));
  if (subtitle) head.append(el('span', 'subtle', subtitle));
  return head;
}

// 会话默认档位有效值：若设为 xhigh 但所选平台未配专家档，读/启动侧回退 heavy（与服务端 resolveSessionTiers 同口径）。
export function effectiveDesignTier(draft, kind = 'design') {
  const item = draft.sessions?.[kind];
  if (!item) return { tier: kind === 'design' ? 'heavy' : 'standard', fellBack: false };
  const hasXhigh = Boolean(String(draft.platforms?.[item.platform]?.xhigh || '').trim());
  return item.tier === 'xhigh' && !hasXhigh ? { tier: 'heavy', fellBack: true } : { tier: item.tier, fellBack: false };
}

export function previewLines(data, draft) {
  const name = id => data.platforms.find(p => p.id === id)?.name || id || t('未选择');
  const model = (id, tier) => formatModel(draft.platforms[id]?.[tier] || t('平台默认'));
  const pick = (id, tier) => `${name(id)} · ${model(id, tier)}`;
  if (!draft.enabled) return [t('分档已关闭：所有工作沿用各平台默认模型。')];
  const { dev, review, coord } = draft.roles;
  const design = draft.sessions.design;
  const normal = draft.sessions.normal;
  const { tier: designTier, fellBack: designFellBack } = effectiveDesignTier(draft, 'design');
  const { tier: normalTier, fellBack: normalFellBack } = effectiveDesignTier(draft, 'normal');
  const designNote = `${designFellBack ? t('（未配专家档，回退高档）') : ''}${design.fallback ? t('（限额时 → {0}）', name(design.fallback)) : ''}`;
  const normalNote = `${normalFellBack ? t('（未配专家档，回退高档）') : ''}${normal.fallback ? t('（限额时 → {0}）', name(normal.fallback)) : ''}`;
  return [
    t('小节点开发 → {0}　|　{1} 被频限时 → {2}', pick(dev.primary, 'light'), name(dev.primary), pick(dev.fallback, 'light')),
    t('普通首轮审阅 → {0}　|　资金/数据/安全节点审阅 → {1}', pick(review.primary, 'light'), pick(review.primary, 'heavy')),
    t('调度会话 → {0}　|　新建设计会话 → {1}{2}　|　新建普通会话 → {3}{4}', pick(coord.primary, draft.sessions.coord.tier), pick(design.platform, designTier), designNote, pick(normal.platform, normalTier), normalNote),
  ];
}

export function initAdmin({ api, toast }) {
  const root = document.getElementById('admin-platform-models');
  let data = null; let draft = null; let error = ''; let saving = false;
  // 最大会话数：与平台配置分开读写（/api/session-limit 同时是当前值、默认值与上下限的唯一来源）。
  let limit = null; let limitDraft = ''; let limitError = ''; let limitSaving = false;
  // 一键配置（设计稿 ①–④）：status idle|probing|ready|applied；applied 时 marks 记下被建议改动的格子与理由，before 用于撤回。
  let oneClick = { status: 'idle', result: null, error: '', marks: {}, before: null, run: 0, started: 0 };

  // 套餐余量：独立请求与局部替换，失败不影响平台配置的读取与保存。
  const quota = createPlanQuotaController({
    fetchQuota: force => api(`/api/plan-quota${force ? '?refresh=1' : ''}`, { headers: { 'x-console-request': '1' }, timeoutMs: 45_000 }),
    onChange: () => { if (data) { placePlanQuota(root, quotaPanel()); renderedSignature = ''; } },
    isActive: () => root.getClientRects().length > 0 && document.visibilityState !== 'hidden',
  });
  const quotaPanel = () => renderPlanQuota(quota.payload(), {
    toolNames: Object.fromEntries(data.platforms.map(platform => [platform.id, platform.name])), busy: quota.busy(), onRefresh: () => { void quota.refresh(true); },
  });

  let renderedSignature = '';
  const rerender = () => {
    if (!data) return;
    const nodes = render();
    const signature = JSON.stringify(nodes.map(node => [node.outerHTML,
      [...node.querySelectorAll('input,textarea,select')].map(field => [field.value, field.checked])]));
    if (signature === renderedSignature) return;
    const active = root.contains(document.activeElement) ? document.activeElement : null;
    const label = active?.getAttribute('aria-label');
    const scrolls = [];
    for (let parent = root; parent; parent = parent.parentElement) scrolls.push([parent, parent.scrollTop, parent.scrollLeft]);
    const pageX = window.scrollX; const pageY = window.scrollY;
    root.replaceChildren(...nodes);
    renderedSignature = signature;
    const replacement = active?.id ? document.getElementById(active.id)
      : label ? root.querySelector(`[aria-label="${CSS.escape(label)}"]`) : null;
    if (replacement && !replacement.disabled) {
      replacement.focus({ preventScroll: true });
      if (typeof active.selectionStart === 'number' && typeof replacement.setSelectionRange === 'function') {
        replacement.setSelectionRange(active.selectionStart, active.selectionEnd);
      }
    }
    for (const [node, top, left] of scrolls) { node.scrollTop = top; node.scrollLeft = left; }
    window.scrollTo(pageX, pageY);
  };
  const change = mutate => { mutate(draft); error = ''; rerender(); };

  function switchPanel() {
    const panel = el('section', 'panel');
    const row = el('div', 'tier-switch');
    const text = el('div');
    const title = el('strong', '', t('按档位选模型')); text.append(title, document.createTextNode(' '), el('span', `pill ${draft.enabled ? 'on' : 'off'}`, draft.enabled ? t('已开启') : t('已关闭')));
    text.append(el('p', 'subtle', t('关闭后立即恢复：每个平台用自己的默认模型，无需重启。')));
    const toggle = el('button', `toggle${draft.enabled ? ' on' : ''}`); toggle.type = 'button';
    toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(draft.enabled)); toggle.setAttribute('aria-label', t('按档位选模型'));
    toggle.addEventListener('click', () => change(d => { d.enabled = !d.enabled; }));
    row.append(text, toggle); panel.append(row); return panel;
  }

  function sessionLimitPanel() {
    const panel = el('section', 'panel');
    panel.append(heading(t('最大会话数'), t('同时可开启的调度会话上限，保存后立即对新建会话生效')));
    if (!limit) { panel.append(el('p', 'subtle admin-foot', t('上限读取中…'))); return panel; }
    const row = el('div', 'tier-switch');
    const text = el('div');
    const title = el('strong', '', t('当前上限 {0} 个', limit.maxSessions)); text.append(title, document.createTextNode(' '), el('span', 'pill', t('允许 {0}–{1}', limit.min, limit.max)));
    text.append(el('p', 'subtle', t('默认 {0} 个 · 当前值以运行目录 config.json 为准', limit.default)));
    const controls = el('div', 'admin-actions');
    const input = el('input'); input.type = 'number'; input.min = String(limit.min); input.max = String(limit.max); input.step = '1';
    input.value = limitDraft; input.id = 'admin-max-sessions'; input.setAttribute('aria-label', t('最大会话数'));
    // 输入时不整页重绘，避免打断编辑；错误在提交时给出。
    input.addEventListener('input', () => { limitDraft = input.value; limitError = ''; });
    const save = el('button', 'button primary', limitSaving ? t('正在保存…') : t('保存上限'));
    save.type = 'button'; save.id = 'admin-max-sessions-save'; save.disabled = limitSaving;
    save.addEventListener('click', () => { void submitLimit(); });
    controls.append(input, save);
    row.append(text, controls); panel.append(row);
    if (limit.warning) panel.append(el('p', 'subtle admin-foot', t('配置回退原因：{0}', limit.warning)));
    if (limitError) { const box = el('div', 'dialog-error', limitError); box.setAttribute('role', 'alert'); box.id = 'admin-max-sessions-error'; panel.append(box); }
    panel.append(el('p', 'subtle admin-foot', t('只影响之后新建的会话，已打开的会话不受影响；保存会在状态锁内原子改写 config.json，不会留下半截文件。')));
    return panel;
  }

  async function submitLimit() {
    const raw = String(limitDraft ?? '').trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < limit.min || value > limit.max) {
      limitError = t('请输入 {0}–{1} 之间的整数', limit.min, limit.max); rerender(); return;
    }
    limitSaving = true; limitError = ''; rerender();
    try {
      const result = await api('/api/session-limit', { method: 'PUT', body: JSON.stringify({ maxSessions: value }) });
      limit = result; limitDraft = String(result.maxSessions); limitSaving = false;
      toast(t('最大会话数已保存为 {0}', result.maxSessions));
      rerender();
    } catch (failure) { limitSaving = false; limitError = failure.message; rerender(); }
  }

  function platformPanel() {
    const panel = el('section', 'panel');
    panel.append(heading(t('平台分档模型'), t('平台列表来自运行环境中已登记的 AI 执行者，新平台自动出现；专家档为选填第四档')));
    // tier-matrix：宽屏（min-width:601px）6 列定宽分栏 + 表头 nowrap；窄屏/鸿蒙外屏走 data-label 堆叠卡。
    const table = el('table', 'admin-grid tier-matrix'); const head = el('tr');
    for (const text of [t('平台'), ...ALL_TIERS.map(([, label]) => t(label)), t('完全访问')]) head.append(el('th', '', text));
    table.append(el('thead')); table.tHead.append(head);
    const body = el('tbody');
    for (const platform of data.platforms) {
      const tr = el('tr'); tr.dataset.platform = platform.id;
      const nameCell = el('td'); const name = el('div', 'admin-name', platform.name);
      const availability = { available: t('可用'), unavailable: t('未安装'), unauthenticated: t('未登录'), unsupported: t('不支持'), unknown: t('状态未知') }[platform.availability] || t('状态未知');
      const auth = { authenticated: t('已登录'), unauthenticated: t('未登录'), unsupported: t('不支持核验'), unknown: t('无法核实') }[platform.authStatus] || t('无法核实');
      const isNew = Boolean(data.lastSaved) && !platform.tiers;
      if (isNew) name.append(document.createTextNode(' '), el('span', 'pill on', t('新发现')));
      name.append(el('small', '', t('平台状态：{0} · 登录：{1} · 默认：{2}{3}', availability, auth, formatModel(platform.defaultModel || t('未配置')), platform.models ? t(' · {0} 个模型 ID', platform.models.length) : t(' · 清单暂不可用'))));
      if (platform.unavailableReason) name.append(el('small', 'dim', platform.unavailableReason));
      // #501：判定依据透出——告诉人「依据哪条证据得出该结论」，不再笼统「未登录」。
      if (platform.evidence?.length) {
        const marks = { positive: '✓', negative: '✗', neutral: '–' };
        name.append(el('small', 'dim', t('判定依据：{0}', platform.evidence.map(item => `${marks[item.outcome] || '–'} ${item.detail}`).join(t('；')))));
      }
      if (platform.runtimeValidation) name.append(el('small', 'runtime-validation', t('默认模型 · {0}', runtimeValidationSummary(platform.runtimeValidation.models[platform.defaultModel]))));
      nameCell.append(name); tr.append(nameCell);
      for (const [tier, label] of ALL_TIERS) {
        const optional = tier === 'xhigh'; // 选填专家档：留空合法，不参与自动执行者/规则生成
        const td = el('td', optional ? 'tier-optional' : ''); const value = draft.platforms[platform.id]?.[tier] || '';
        const setValue = next => change(d => { d.platforms[platform.id] = { ...(d.platforms[platform.id] || {}), [tier]: next }; });
        if (platform.models && platform.modelStatus !== 'catalog-unavailable') td.append(select([['', optional ? t('未配置（选填）') : t('未配置')], ...modelChoiceOptions(platform)], value, { label: `${platform.name} ${t(label)}`, onChange: setValue }));
        else {
          const input = el('input'); input.value = value; input.placeholder = optional ? t('未配置 = 不启用专家档') : t('未配置 = 平台默认'); input.setAttribute('aria-label', `${platform.name} ${t(label)}`);
          input.addEventListener('change', () => setValue(input.value.trim())); td.append(input);
        }
        if (platform.runtimeValidation) td.append(el('small', 'runtime-validation', runtimeValidationSummary(platform.runtimeValidation.models[value] || { requestedModel: value })));
        markCell(td, `platforms.${platform.id}.${tier}`);
        tr.append(td);
      }
      const accessCell = el('td');
      if (platform.fullAccess?.supported) {
        const row = el('div', 'tier-switch');
        const label = el('span', '', draft.fullAccessByPlatform[platform.id] ? t('开启') : t('关闭'));
        const toggle = el('button', `toggle${draft.fullAccessByPlatform[platform.id] ? ' on' : ''}`);
        toggle.type = 'button'; toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', String(draft.fullAccessByPlatform[platform.id]));
        toggle.setAttribute('aria-label', t('{0}完全访问', platform.name));
        toggle.addEventListener('click', () => change(d => { d.fullAccessByPlatform[platform.id] = !d.fullAccessByPlatform[platform.id]; }));
        row.append(label, toggle); accessCell.append(row);
        if (platform.fullAccess.guardedNative) accessCell.append(el('small', 'dim', t('原生完全访问；执行前由控制台许可桥裁定，跨区仍需允许。')));
      } else {
        accessCell.append(el('small', 'dim', platform.sessionCapable ? t('当前平台不支持可验证的完全访问模式') : t('不适用于会话')));
      }
      tr.append(accessCell);
      body.append(tr);
    }
    table.append(body); labelColumns(table); panel.append(table);
    panel.append(el('p', 'subtle admin-foot', t('专家档（选填）是独立于三档的可选第四档：留空不影响保存，也绝不生成专家档的自动开发/审阅执行者与规则；填了须先配齐三档（保存时校验）。配置后仅供设计/普通会话手动选用，未配专家档平台的设计会话自动回退高档。')));
    panel.append(el('p', 'subtle admin-foot', t('完全访问默认开启，可按平台关闭；仅影响之后新建的普通会话和计划获批后的设计会话。工具权限仍由控制台权限矩阵检查并记录。')));
    return panel;
  }

  function billingPanel() {
    const panel = el('section', 'panel');
    panel.append(heading(t('平台计费方式'), t('按当前机器使用的账号选择')));
    const list = el('div', 'list');
    for (const platform of data.platforms) {
      const row = el('div', 'list-row');
      row.append(el('div', 'row-title', platform.name));
      row.append(select([['unknown', t('尚未设置')], ['subscription', t('套餐')], ['pay-as-you-go', t('按量计费')]], draft.billingByPlatform[platform.id], {
        label: t('{0} 计费方式', platform.name), onChange: value => change(d => { d.billingByPlatform[platform.id] = value; }),
      }));
      list.append(row);
    }
    panel.append(list);
    return panel;
  }

  // 可选项文案：被禁用时给出原因；可选的 unknown 平台带警示徽标与原因（#501：unknown 不拦切换，但要说明）。
  const roleOptionLabel = (platform, role) => {
    const reason = assignmentReason(platform, role, draft);
    if (reason) return t('{0}（{1}）', platform.name, reason);
    if (['design', 'normal'].includes(role) && platform.availability === 'unknown') {
      return t('{0}（⚠ 状态未知{1}，可试运行）', platform.name, platform.unavailableReason ? t('：{0}', platform.unavailableReason) : '');
    }
    return platform.name;
  };

  function rolesPanel() {
    const panel = el('section', 'panel');
    panel.append(heading(t('工作分配'), t('主平台被频限拦住时自动切备用平台，档位不变')));
    const table = el('table', 'admin-grid'); const head = el('tr');
    for (const text of [t('工作类型'), t('主平台'), t('备用平台'), t('档位')]) head.append(el('th', '', text));
    table.append(el('thead')); table.tHead.append(head);
    const body = el('tbody');
    for (const row of ROLE_ROWS) {
      const tr = el('tr'); tr.dataset.role = row.key;
      const nameCell = el('td'); const name = el('div', 'admin-name', row.title); name.append(el('small', '', row.hint));
      if (!row.session) {
        const executors = data.roleExecutors?.[row.key];
        const assigned = executors ? ['primary', 'fallback'].map(side => executors[side]?.id || t('未登记执行者')).join(' / ') : t('执行者状态未知');
        name.append(el('small', 'dim', t('实际执行者：{0}', assigned)));
      }
      nameCell.append(name); tr.append(nameCell);
      if (row.session) {
        const sessionOptions = data.platforms.map(p => [p.id, roleOptionLabel(p, row.key)]);
        const disabled = new Set(data.platforms.filter(p => assignmentReason(p, row.key, draft)).map(p => p.id));
        const cell = el('td'); cell.append(select(sessionOptions, draft.sessions[row.key].platform, { label: t('{0}平台', row.title), disabledValues: disabled, onChange: v => change(d => { d.sessions[row.key].platform = v; }) }));
        markCell(cell, `sessions.${row.key}.platform`, platformName);
        // 备用平台（2026-12-06 主人定）：主平台有在途频限绕行时新建会话自动落备用并标注；在途会话不迁移。
        const fallbackOptions = [['', t('不设备用')], ...sessionOptions];
        const fallbackDisabled = new Set([draft.sessions[row.key].platform, ...disabled]);
        const fallbackCell = el('td');
        fallbackCell.append(select(fallbackOptions, draft.sessions[row.key].fallback || '', { label: t('{0}备用平台', row.title), disabledValues: fallbackDisabled, onChange: v => change(d => { if (v) d.sessions[row.key].fallback = v; else delete d.sessions[row.key].fallback; }) }));
        fallbackCell.append(el('small', 'dim', t('限额时新建会话自动切，在途会话不换')));
        markCell(fallbackCell, `sessions.${row.key}.fallback`, platformName);
        tr.append(cell, fallbackCell);
      } else {
        for (const side of ['primary', 'fallback']) {
          const roleOptions = data.platforms.map(p => { const reason = assignmentReason(p, row.key, draft); return [p.id, reason ? t('{0}（{1}）', p.name, reason) : p.name]; });
          const disabledValues = new Set(data.platforms.filter(p => assignmentReason(p, row.key, draft)).map(p => p.id));
          const cell = el('td'); cell.append(select(roleOptions, draft.roles[row.key][side], { label: `${row.title}${side === 'primary' ? t('主平台') : t('备用平台')}`, disabledValues, onChange: v => change(d => { d.roles[row.key][side] = v; }) }));
          markCell(cell, `roles.${row.key}.${side}`, platformName);
          tr.append(cell);
        }
      }
      const tierCell = el('td');
      if (row.auto) tierCell.append(el('span', 'pill auto', row.auto));
      else {
        const target = row.key === 'coord' ? draft.sessions.coord : draft.sessions[row.key];
        // 调度会话只认三档（受控调度执行者仅建 light/standard/heavy）；设计/普通会话可选专家档 xhigh。
        const tierOptions = row.key === 'coord' ? TIERS : SESSION_TIER_OPTIONS;
        tierCell.append(select(tierOptions.map(([value, label]) => [value, t(label)]), target.tier, { label: t('{0}档位', row.title), onChange: v => change(d => { (row.key === 'coord' ? d.sessions.coord : d.sessions[row.key]).tier = v; }) }));
        // 设计/普通会话选 xhigh 但所选平台未配专家档：明示回退高档，不静默。
        if ((row.key === 'design' || row.key === 'normal') && effectiveDesignTier(draft, row.key).fellBack) {
          tierCell.append(el('small', 'tier-fallback-hint', t('所选平台未配置专家档：新建{0}将回退高档（heavy）。', row.title)));
        }
        markCell(tierCell, `sessions.${row.key}.tier`, tier => TIER_LABEL[tier] ? t(TIER_LABEL[tier]) : tier);
      }
      tr.append(tierCell); body.append(tr);
    }
    table.append(body); labelColumns(table); panel.append(table);
    panel.append(el('p', 'subtle admin-foot', t('新建会话默认档位：设计会话为专家档 xhigh（所选平台未配专家档时回退高档）、普通会话为中档、调度会话为低档且只认三档。会话类改动只影响之后新建的会话，已打开的会话保持原平台和模型；主平台有在途频限绕行登记时，新建会话自动落到备用平台并在会话卡片标注（在途会话不迁移）。新建会话时也可以临时改选平台或单次改选模型档位。Codex 带只读/工作区写沙箱；Claude Code、WorkBuddy、Easy Code 没有沙箱，靠控制台权限矩阵把越权操作转成会话内决策卡，由您决定。')));
    return panel;
  }

  function floorsPanel() {
    const panel = el('section', 'panel');
    const head = heading(t('不会降档的情况')); head.append(el('span', 'lock', t('主人 11-14 定'))); panel.append(head);
    const list = el('ul', 'admin-floors');
    // 2026-12-27 分档重定口径：敏感底线不变、取消按文件数推档、整合审阅按全链事实定档、高档理由门禁、失败升档绝不进 xhigh。
    for (const text of i18nTable([
      '资金、数据、安全类敏感底线不变：此类节点开发至少中档、审阅高档。',
      '取消按文件数推档：普通改动开发与审阅默认低档，按节点自动定档。',
      '整合审阅按全链真实风险与跨端交互复杂度定档，不再固定高档；高档节点缺合法理由会被新版计划门禁拦截。',
      '同一节点失败 3 次按失败证据升一档（仅能力缺口类）；计划里可为单个节点指定档位（底线仍生效），任何失败绝不自动进入专家档（xhigh）。',
    ])) list.append(el('li', '', text));
    panel.append(list); return panel;
  }

  function routingPanel() {
    const list = Array.isArray(data.routing) ? data.routing : [];
    const panel = el('section', 'panel');
    panel.append(heading(t('当前实际派发'), t('配置是意图；这里按规则现值显示，绕行会标出来')));
    if (!list.length) { panel.append(el('p', 'subtle', t('还没有项目接入 DAG。'))); return panel; }
    const table = el('table', 'admin-grid');
    const head = el('tr');
    for (const text of i18nTable(['项目', '工作', '档位', '实际执行者', '状态'])) head.append(el('th', '', text));
    table.append(el('thead')); table.tHead.append(head);
    const body = el('tbody');
    for (const entry of list) {
      for (const route of entry.routes || []) {
        const tr = el('tr'); tr.dataset.project = entry.name; tr.dataset.role = route.role;
        tr.append(el('td', 'admin-name', entry.name));
        tr.append(el('td', '', route.role === 'review' ? t('审阅') : t('开发')));
        tr.append(el('td', '', route.tier ? (TIER_LABEL[route.tier] ? t(TIER_LABEL[route.tier]) : route.tier) : t('不分档')));
        tr.append(el('td', '', route.to || t('未设置')));
        const state = el('td');
        state.append(el('span', `status ${route.detoured ? 'warn' : 'good'}`, route.detoured ? t('绕行中') : t('按配置')));
        if (route.detoured && route.detourId) state.append(el('small', 'dim', ` ${route.detourId}`));
        tr.append(state);
        body.append(tr);
      }
    }
    table.append(body);
    panel.append(table);
    panel.append(el('div', 'note', t('绕行是频限时的临时改派：被拦平台恢复后由探针自动回归；破例改到政策以外的平台会要求登记人与理由。')));
    return panel;
  }

  function previewPanel() {
    const panel = el('section', 'panel'); panel.append(heading(t('派发预览'), t('保存前核对 · 含专家档回退口径')));
    const box = el('div', 'admin-preview'); box.id = 'admin-preview';
    for (const line of previewLines(data, draft)) box.append(el('div', '', line));
    panel.append(box); return panel;
  }

  function actions() {
    const wrap = el('div', 'admin-actions');
    wrap.append(el('span', 'subtle', data.lastSaved ? t('最近保存：{0} · 备份 {1}', new Date(data.lastSaved.at).toLocaleString(locale(), { hour12: false }), data.lastSaved.backup || t('无')) : t('尚未保存过：表中为建议值')));
    const restore = el('button', 'button secondary', t('恢复建议值')); restore.type = 'button';
    restore.addEventListener('click', () => change(d => { for (const p of data.platforms) d.platforms[p.id] = { ...(data.suggested.platforms[p.id] || { light: '', standard: '', heavy: '' }) }; d.sessions = clone(data.suggested.sessions); }));
    const save = el('button', 'button primary', saving ? t('正在保存…') : t('保存')); save.type = 'button'; save.id = 'admin-save'; save.disabled = saving;
    save.addEventListener('click', submit);
    wrap.append(restore, save); return wrap;
  }

  // ---- 一键配置 ----
  const platformName = id => data.platforms.find(p => p.id === id)?.name || id || t('未选择');
  // 被建议改动的格子标黄，附原值（划掉）与一行理由；保留未改的格子只在有理由时显示理由。
  function markCell(cell, key, label = value => formatModel(value || t('未配置'))) {
    const mark = oneClick.marks[key];
    if (!mark) return;
    if (mark.changed) { cell.classList.add('oneclick-changed'); cell.append(el('small', 'oneclick-was', t('原：{0}', label(mark.was)))); }
    if (mark.why) cell.append(el('small', 'oneclick-why', mark.why));
  }

  async function startProbe() {
    const run = oneClick.run + 1;
    oneClick = { ...oneClick, status: 'probing', error: '', run, started: Date.now() }; rerender();
    try {
      // POST 立即开工回 202，结果轮询取：整轮可能超 2 分钟，远程入口对长连接有总时长限制，挂起等待会被掐断。
      await api('/api/admin/platform-models/probe', { method: 'POST', body: '{}' });
      if (oneClick.run !== run) return; // 已取消：停止轮询，服务端那轮继续跑完
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        if (oneClick.run !== run) return;
        const poll = await api('/api/admin/platform-models/probe', { method: 'GET' });
        if (poll.status === 'failed') throw new Error(poll.error || t('探测未完成'));
        if (poll.status === 'done' && poll.result) {
          oneClick = { ...oneClick, status: 'ready', result: poll.result }; rerender(); return;
        }
      }
    } catch (failure) {
      if (oneClick.run !== run) return;
      oneClick = { ...oneClick, status: oneClick.result ? 'ready' : 'idle', error: t('探测失败：{0}', failure.message) }; rerender();
    }
  }

  function applySuggestion() {
    const { settings, reasons } = oneClick.result.suggestion;
    if (JSON.stringify(draft) !== JSON.stringify(initialDraft(data)) && !confirm(t('你有未保存的修改，填入建议会覆盖它们。继续？'))) return;
    const before = clone(draft);
    const marks = suggestionChanges(draft, settings, reasons);
    change(d => {
      for (const [id, tiers] of Object.entries(settings.platforms)) if (d.platforms[id]) d.platforms[id] = { ...tiers };
      for (const [role, pair] of Object.entries(settings.roles)) if (pair?.primary) d.roles[role] = { ...pair };
      for (const [kind, value] of Object.entries(settings.sessions)) if (kind === 'coord' ? value?.tier : value?.platform) d.sessions[kind] = { ...d.sessions[kind], ...value };
    });
    oneClick = { ...oneClick, status: 'applied', marks, before }; rerender();
  }

  function oneClickPanel() {
    const panel = el('section', 'panel'); panel.id = 'admin-oneclick';
    panel.append(heading(t('一键配置'), t('探测每个平台每类模型的最新版是否真的能用，再按任务需要生成全套建议')));
    const body = el('div', 'oneclick-body');
    const { status, result } = oneClick;
    if (status === 'probing') {
      body.append(el('p', '', t('探测中…已用 {0} 秒（各模型并发，单个最多 40 秒）', Math.round((Date.now() - oneClick.started) / 1000))));
      const cancel = el('button', 'button secondary', t('取消')); cancel.type = 'button';
      cancel.addEventListener('click', () => { oneClick = { ...oneClick, status: oneClick.result ? 'ready' : 'idle', run: oneClick.run + 1 }; rerender(); });
      body.append(cancel);
      setTimeout(() => { if (oneClick.status === 'probing') rerender(); }, 1000);
    } else {
      body.append(el('p', 'subtle', t('会给每个平台的每类模型（只探最新版）发一条最短请求，会消耗少量额度。结果只填进下面的草稿，点「保存」才生效。')));
      const row = el('div', 'admin-actions');
      const probe = el('button', `button ${result ? 'secondary' : 'primary'}`, result ? t('重新探测') : t('探测并生成建议')); probe.type = 'button'; probe.id = 'admin-oneclick-probe';
      probe.addEventListener('click', () => { void startProbe(); });
      row.append(probe);
      if (result) row.append(el('span', 'subtle', t('上次探测：{0} · {1} 可用 / {2} 不可用 · 评分数据日期 {3}{4}', new Date(result.probedAt).toLocaleString(locale(), { hour12: false }), result.probes.filter(p => p.status === 'ok').length, result.probes.filter(p => p.status !== 'ok').length, String(result.scores.fetchedAt || '').slice(0, 10), result.scores.source === 'snapshot' ? t('（内置快照）') : '')));
      body.append(row);
    }
    if (oneClick.error) { const box = el('div', 'dialog-error', oneClick.error); box.setAttribute('role', 'alert'); body.append(box); }
    if (result && status !== 'probing') {
      const details = el('details', 'oneclick-results'); details.open = status === 'ready';
      details.append(el('summary', '', t('探测结果')));
      const table = el('table', 'admin-grid'); const head = el('tr');
      for (const text of [t('平台'), t('类别'), t('探测的版本（最新）'), t('结果'), t('耗时')]) head.append(el('th', '', text));
      table.append(el('thead')); table.tHead.append(head);
      const tbody = el('tbody');
      for (const item of result.probes) {
        const tr = el('tr');
        const verdict = item.status === 'ok' ? el('span', 'oneclick-ok', t('可用')) : el('span', item.status === 'timeout' ? 'oneclick-warn' : 'oneclick-bad', `${item.status === 'timeout' ? '' : t('不可用 · ')}${item.reason}`);
        tr.append(el('td', '', platformName(item.platformId)), el('td', '', item.family), el('td', '', item.model || '—'));
        const cell = el('td'); cell.append(verdict); tr.append(cell, el('td', '', item.ms ? `${(item.ms / 1000).toFixed(1)}s` : '—'));
        tbody.append(tr);
      }
      table.append(tbody); labelColumns(table); details.append(table); body.append(details);
      if (!result.probes.some(item => item.status === 'ok')) body.append(el('div', 'dialog-error', t('没有探测到可用的模型，建议不生成，当前配置保持不变。请先按结果表的原因处理（例如登录），再重新探测。')));
      else if (status === 'ready') {
        const changes = Object.values(suggestionChanges(draft, result.suggestion.settings, result.suggestion.reasons)).filter(mark => mark.changed).length;
        body.append(el('p', 'oneclick-ready', changes ? t('已生成建议：改动 {0} 项，其余与当前草稿一致。', changes) : t('已生成建议：与当前草稿一致，无需改动。')));
        const fill = el('button', 'button primary', t('填入建议')); fill.type = 'button'; fill.id = 'admin-oneclick-apply'; fill.disabled = !changes;
        fill.addEventListener('click', applySuggestion);
        body.append(fill);
      } else if (status === 'applied') {
        body.append(el('p', 'oneclick-ready', t('草稿已按建议修改（标黄的格子），尚未保存。')));
        const undo = el('button', 'button secondary', t('撤回建议（恢复填入前）')); undo.type = 'button'; undo.id = 'admin-oneclick-undo';
        undo.addEventListener('click', () => { draft = oneClick.before; oneClick = { ...oneClick, status: 'ready', marks: {}, before: null }; error = ''; rerender(); });
        body.append(undo);
      }
      const credit = el('p', 'subtle admin-foot');
      const link = el('a', '', result.scores.attribution.text); link.href = result.scores.attribution.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      credit.append(link); body.append(credit);
    }
    panel.append(body); return panel;
  }

  function render() {
    const nodes = [quotaPanel(), switchPanel(), sessionLimitPanel(), oneClickPanel(), platformPanel(), billingPanel(), rolesPanel(), routingPanel(), floorsPanel(), previewPanel(), el('div', 'note', t('保存会改动真实调度配置：先自动备份，再更新执行者与分档规则；原有规则保留作兜底。正在运行的节点和已打开的会话不受影响。'))].filter(Boolean);
    if (error) { const box = el('div', 'dialog-error', error); box.setAttribute('role', 'alert'); box.id = 'admin-error'; nodes.push(box); }
    nodes.push(actions());
    return nodes;
  }

  async function submit() {
    saving = true; error = ''; rerender();
    // 含选填 xhigh 在内的任一格有值即提交；「填了 xhigh 须先配齐三档」由服务端校验并给出明确错误。
    const platforms = Object.fromEntries(Object.entries(draft.platforms).filter(([, tiers]) => ALL_TIERS.some(([tier]) => String(tiers?.[tier] || '').trim())));
    try {
      const result = await api('/api/admin/platform-models', { method: 'PUT', body: JSON.stringify({ ...draft, platforms, fullAccessByPlatform: draft.fullAccessByPlatform }) });
      saving = false;
      const detourNotes = [
        ...(result.detours?.closed || []).map(item => t('绕行 {0} 已关闭（{1}）', item.id, item.reason)),
        ...(result.detours?.kept || []).map(id => t('绕行 {0} 继续生效', id)),
      ];
      toast(t('已保存，备份 {0}{1}', result.backup, detourNotes.length ? t('；{0}', detourNotes.join(t('；'))) : ''));
      await load();
    } catch (failure) { saving = false; error = failure.message; rerender(); }
  }

  async function load() {
    try {
      const [next, limitData] = await Promise.all([api('/api/admin/platform-models'), api('/api/session-limit').catch(() => null)]);
      data = next; limit = limitData; limitDraft = limitData ? String(limitData.maxSessions) : '';
      draft = initialDraft(data); oneClick = { ...oneClick, status: oneClick.result ? 'ready' : 'idle', marks: {}, before: null }; error = ''; limitError = limitData ? '' : t('上限读取失败，请刷新重试'); rerender();
      void quota.start();
    }
    catch (failure) { renderedSignature = ''; root.replaceChildren(el('div', 'dialog-error', t('读取失败：{0}', failure.message))); }
  }

  onLangChange(() => { if (data) rerender(); });
  return { load, loaded: () => Boolean(data) };
}

// 建议与当前草稿逐格对比：返回 { 'platforms.<id>.<tier>' | 'roles.<role>.<side>' | 'sessions.<kind>.<field>': { changed, was, why } }。
export function suggestionChanges(draft, settings, reasons = {}) {
  const marks = {};
  const add = (key, was, next, why) => { if (next === undefined || next === null || next === '') return; marks[key] = { changed: (was || '') !== next, was: was || '', why: why || '' }; };
  for (const [id, tiers] of Object.entries(settings.platforms || {})) {
    if (!draft.platforms[id]) continue;
    for (const [tier] of ALL_TIERS) add(`platforms.${id}.${tier}`, draft.platforms[id][tier], tiers[tier], reasons[`platforms.${id}.${tier}`] || reasons[`platforms.${id}`]);
  }
  for (const [role, pair] of Object.entries(settings.roles || {})) for (const side of ['primary', 'fallback']) add(`roles.${role}.${side}`, draft.roles[role]?.[side], pair?.[side], reasons[`roles.${role}.${side}`]);
  for (const [kind, value] of Object.entries(settings.sessions || {})) for (const field of ['platform', 'tier']) add(`sessions.${kind}.${field}`, draft.sessions[kind]?.[field], value?.[field], reasons[`sessions.${kind}.${field}`]);
  return marks;
}

function labelColumns(table) {
  const labels = [...table.tHead.rows[0].cells].map(cell => cell.textContent);
  for (const row of table.tBodies[0].rows) for (const [index, cell] of [...row.cells].entries()) cell.dataset.label = labels[index];
}
