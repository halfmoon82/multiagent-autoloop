// 管理后台 · 平台与模型：平台自动发现、每平台三档模型、工作分配、派发预览与保存。
// 只经 /api/admin/platform-models 读写；所有上游文本走 textContent（el()），不拼 HTML。
import { el } from './views.mjs';
import { formatModel } from './format.mjs';
import { assignmentReason, modelChoiceOptions, runtimeValidationSummary } from '../mobile/src/core/admin.mjs';
export { assignmentReason };

const TIERS = [['light', '便宜档'], ['standard', '中档'], ['heavy', '高档']];
const TIER_LABEL = Object.fromEntries(TIERS);
const ROLE_ROWS = [
  { key: 'dev', title: '开发', hint: 'DAG 节点开发', auto: '按节点自动' },
  { key: 'review', title: '审阅', hint: 'DAG 节点独立审阅', auto: '按节点自动 · 最低中档' },
  { key: 'coord', title: '调度会话', hint: '诊断、协调、派发' },
  { key: 'design', title: '设计会话', hint: 'PRD / Spec / DAG 规划', session: true },
  { key: 'normal', title: '普通会话', hint: '问答、分析、普通开发', session: true },
];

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
  return { enabled: data.enabled === true, platforms, roles: clone(data.roles), sessions, fullAccessByPlatform };
}

function select(options, value, { label, disabledValues = new Set(), onChange }) {
  const node = el('select'); node.setAttribute('aria-label', label);
  for (const [optionValue, text] of options) {
    const option = el('option', '', text); option.value = optionValue; option.title = text;
    if (disabledValues.has(optionValue)) option.disabled = true;
    if (optionValue === value) option.selected = true;
    node.append(option);
  }
  if (!options.some(([optionValue]) => optionValue === value)) { const missing = el('option', '', value ? `${value}（不可用）` : '请选择'); missing.value = value || ''; missing.selected = true; missing.disabled = true; node.prepend(missing); }
  node.title = node.selectedOptions[0]?.textContent || '';
  node.addEventListener('change', () => onChange(node.value));
  return node;
}

function heading(title, subtitle) {
  const head = el('div', 'panel-heading'); head.append(el('h2', '', title));
  if (subtitle) head.append(el('span', 'subtle', subtitle));
  return head;
}

export function previewLines(data, draft) {
  const name = id => data.platforms.find(p => p.id === id)?.name || id || '未选择';
  const model = (id, tier) => formatModel(draft.platforms[id]?.[tier] || '平台默认');
  const pick = (id, tier) => `${name(id)} · ${model(id, tier)}`;
  if (!draft.enabled) return ['分档已关闭：所有工作沿用各平台默认模型。'];
  const { dev, review, coord } = draft.roles;
  return [
    `小节点开发 → ${pick(dev.primary, 'light')}　|　${name(dev.primary)} 被频限时 → ${pick(dev.fallback, 'light')}`,
    `普通审阅 → ${pick(review.primary, 'standard')}　|　资金/数据/安全节点审阅 → ${pick(review.primary, 'heavy')}`,
    `调度会话 → ${pick(coord.primary, draft.sessions.coord.tier)}　|　新建设计会话 → ${pick(draft.sessions.design.platform, draft.sessions.design.tier)}　|　新建普通会话 → ${pick(draft.sessions.normal.platform, draft.sessions.normal.tier)}`,
  ];
}

export function initAdmin({ api, toast }) {
  const root = document.getElementById('admin-platform-models');
  let data = null; let draft = null; let error = ''; let saving = false;
  // 最大会话数：与平台配置分开读写（/api/session-limit 同时是当前值、默认值与上下限的唯一来源）。
  let limit = null; let limitDraft = ''; let limitError = ''; let limitSaving = false;

  const rerender = () => { if (data) root.replaceChildren(...render()); };
  const change = mutate => { mutate(draft); error = ''; rerender(); };

  function switchPanel() {
    const panel = el('section', 'panel');
    const row = el('div', 'tier-switch');
    const text = el('div');
    const title = el('strong', '', '按档位选模型'); text.append(title, document.createTextNode(' '), el('span', `pill ${draft.enabled ? 'on' : 'off'}`, draft.enabled ? '已开启' : '已关闭'));
    text.append(el('p', 'subtle', '关闭后立即恢复：每个平台用自己的默认模型，无需重启。'));
    const toggle = el('button', `toggle${draft.enabled ? ' on' : ''}`); toggle.type = 'button';
    toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(draft.enabled)); toggle.setAttribute('aria-label', '按档位选模型');
    toggle.addEventListener('click', () => change(d => { d.enabled = !d.enabled; }));
    row.append(text, toggle); panel.append(row); return panel;
  }

  function sessionLimitPanel() {
    const panel = el('section', 'panel');
    panel.append(heading('最大会话数', '同时可开启的调度会话上限，保存后立即对新建会话生效'));
    if (!limit) { panel.append(el('p', 'subtle admin-foot', '上限读取中…')); return panel; }
    const row = el('div', 'tier-switch');
    const text = el('div');
    const title = el('strong', '', `当前上限 ${limit.maxSessions} 个`); text.append(title, document.createTextNode(' '), el('span', 'pill', `允许 ${limit.min}–${limit.max}`));
    text.append(el('p', 'subtle', `默认 ${limit.default} 个 · 当前值以运行目录 config.json 为准`));
    const controls = el('div', 'admin-actions');
    const input = el('input'); input.type = 'number'; input.min = String(limit.min); input.max = String(limit.max); input.step = '1';
    input.value = limitDraft; input.id = 'admin-max-sessions'; input.setAttribute('aria-label', '最大会话数');
    // 输入时不整页重绘，避免打断编辑；错误在提交时给出。
    input.addEventListener('input', () => { limitDraft = input.value; limitError = ''; });
    const save = el('button', 'button primary', limitSaving ? '正在保存…' : '保存上限');
    save.type = 'button'; save.id = 'admin-max-sessions-save'; save.disabled = limitSaving;
    save.addEventListener('click', () => { void submitLimit(); });
    controls.append(input, save);
    row.append(text, controls); panel.append(row);
    if (limit.warning) panel.append(el('p', 'subtle admin-foot', `配置回退原因：${limit.warning}`));
    if (limitError) { const box = el('div', 'dialog-error', limitError); box.setAttribute('role', 'alert'); box.id = 'admin-max-sessions-error'; panel.append(box); }
    panel.append(el('p', 'subtle admin-foot', '只影响之后新建的会话，已打开的会话不受影响；保存会在状态锁内原子改写 config.json，不会留下半截文件。'));
    return panel;
  }

  async function submitLimit() {
    const raw = String(limitDraft ?? '').trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < limit.min || value > limit.max) {
      limitError = `请输入 ${limit.min}–${limit.max} 之间的整数`; rerender(); return;
    }
    limitSaving = true; limitError = ''; rerender();
    try {
      const result = await api('/api/session-limit', { method: 'PUT', body: JSON.stringify({ maxSessions: value }) });
      limit = result; limitDraft = String(result.maxSessions); limitSaving = false;
      toast(`最大会话数已保存为 ${result.maxSessions}`);
      rerender();
    } catch (failure) { limitSaving = false; limitError = failure.message; rerender(); }
  }

  function platformPanel() {
    const panel = el('section', 'panel');
    panel.append(heading('平台分档模型', '平台列表来自运行环境中已登记的 AI 执行者，新平台自动出现'));
    const table = el('table', 'admin-grid'); const head = el('tr');
    for (const text of ['平台', ...TIERS.map(([, label]) => label), '完全访问']) head.append(el('th', '', text));
    table.append(el('thead')); table.tHead.append(head);
    const body = el('tbody');
    for (const platform of data.platforms) {
      const tr = el('tr'); tr.dataset.platform = platform.id;
      const nameCell = el('td'); const name = el('div', 'admin-name', platform.name);
      const availability = { available: '可用', unavailable: '未安装', unauthenticated: '未登录', unsupported: '不支持', unknown: '状态未知' }[platform.availability] || '状态未知';
      const auth = { authenticated: '已登录', unauthenticated: '未登录', unsupported: '不支持核验', unknown: '无法核实' }[platform.authStatus] || '无法核实';
      const isNew = Boolean(data.lastSaved) && !platform.tiers;
      if (isNew) name.append(document.createTextNode(' '), el('span', 'pill on', '新发现'));
      name.append(el('small', '', `平台状态：${availability} · 登录：${auth} · 默认：${formatModel(platform.defaultModel || '未配置')}${platform.models ? ` · ${platform.models.length} 个模型 ID` : ' · 清单暂不可用'}`));
      if (platform.unavailableReason) name.append(el('small', 'dim', platform.unavailableReason));
      // #501：判定依据透出——告诉人「依据哪条证据得出该结论」，不再笼统「未登录」。
      if (platform.evidence?.length) {
        const marks = { positive: '✓', negative: '✗', neutral: '–' };
        name.append(el('small', 'dim', `判定依据：${platform.evidence.map(item => `${marks[item.outcome] || '–'} ${item.detail}`).join('；')}`));
      }
      if (platform.runtimeValidation) name.append(el('small', 'runtime-validation', `默认模型 · ${runtimeValidationSummary(platform.runtimeValidation.models[platform.defaultModel])}`));
      nameCell.append(name); tr.append(nameCell);
      for (const [tier, label] of TIERS) {
        const td = el('td'); const value = draft.platforms[platform.id]?.[tier] || '';
        const setValue = next => change(d => { d.platforms[platform.id] = { ...(d.platforms[platform.id] || {}), [tier]: next }; });
        if (platform.models && platform.modelStatus !== 'catalog-unavailable') td.append(select([['', '未配置'], ...modelChoiceOptions(platform)], value, { label: `${platform.name} ${label}`, onChange: setValue }));
        else {
          const input = el('input'); input.value = value; input.placeholder = '未配置 = 平台默认'; input.setAttribute('aria-label', `${platform.name} ${label}`);
          input.addEventListener('change', () => setValue(input.value.trim())); td.append(input);
        }
        if (platform.runtimeValidation) td.append(el('small', 'runtime-validation', runtimeValidationSummary(platform.runtimeValidation.models[value] || { requestedModel: value })));
        tr.append(td);
      }
      const accessCell = el('td');
      if (platform.fullAccess?.supported) {
        const row = el('div', 'tier-switch');
        const label = el('span', '', draft.fullAccessByPlatform[platform.id] ? '开启' : '关闭');
        const toggle = el('button', `toggle${draft.fullAccessByPlatform[platform.id] ? ' on' : ''}`);
        toggle.type = 'button'; toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', String(draft.fullAccessByPlatform[platform.id]));
        toggle.setAttribute('aria-label', `${platform.name}完全访问`);
        toggle.addEventListener('click', () => change(d => { d.fullAccessByPlatform[platform.id] = !d.fullAccessByPlatform[platform.id]; }));
        row.append(label, toggle); accessCell.append(row);
        if (platform.fullAccess.guardedNative) accessCell.append(el('small', 'dim', '原生完全访问；执行前由控制台许可桥裁定，跨区仍需允许。'));
      } else {
        accessCell.append(el('small', 'dim', platform.sessionCapable ? '当前平台不支持可验证的完全访问模式' : '不适用于会话'));
      }
      tr.append(accessCell);
      body.append(tr);
    }
    table.append(body); labelColumns(table); panel.append(table);
    panel.append(el('p', 'subtle admin-foot', '完全访问默认开启，可按平台关闭；仅影响之后新建的普通会话和计划获批后的设计会话。工具权限仍由控制台权限矩阵检查并记录。'));
    return panel;
  }

  // 可选项文案：被禁用时给出原因；可选的 unknown 平台带警示徽标与原因（#501：unknown 不拦切换，但要说明）。
  const roleOptionLabel = (platform, role) => {
    const reason = assignmentReason(platform, role, draft);
    if (reason) return `${platform.name}（${reason}）`;
    if (['design', 'normal'].includes(role) && platform.availability === 'unknown') {
      return `${platform.name}（⚠ 状态未知${platform.unavailableReason ? `：${platform.unavailableReason}` : ''}，可试运行）`;
    }
    return platform.name;
  };

  function rolesPanel() {
    const panel = el('section', 'panel');
    panel.append(heading('工作分配', '主平台被频限拦住时自动切备用平台，档位不变'));
    const table = el('table', 'admin-grid'); const head = el('tr');
    for (const text of ['工作类型', '主平台', '备用平台', '档位']) head.append(el('th', '', text));
    table.append(el('thead')); table.tHead.append(head);
    const body = el('tbody');
    for (const row of ROLE_ROWS) {
      const tr = el('tr'); tr.dataset.role = row.key;
      const nameCell = el('td'); const name = el('div', 'admin-name', row.title); name.append(el('small', '', row.hint));
      if (!row.session) {
        const executors = data.roleExecutors?.[row.key];
        const assigned = executors ? ['primary', 'fallback'].map(side => executors[side]?.id || '未登记执行者').join(' / ') : '执行者状态未知';
        name.append(el('small', 'dim', `实际执行者：${assigned}`));
      }
      nameCell.append(name); tr.append(nameCell);
      if (row.session) {
        const sessionOptions = data.platforms.map(p => [p.id, roleOptionLabel(p, row.key)]);
        const disabled = new Set(data.platforms.filter(p => assignmentReason(p, row.key, draft)).map(p => p.id));
        const cell = el('td'); cell.append(select(sessionOptions, draft.sessions[row.key].platform, { label: `${row.title}平台`, disabledValues: disabled, onChange: v => change(d => { d.sessions[row.key].platform = v; }) }));
        tr.append(cell, el('td', 'dim', '不适用：会话中途不换平台'));
      } else {
        for (const side of ['primary', 'fallback']) {
          const roleOptions = data.platforms.map(p => { const reason = assignmentReason(p, row.key, draft); return [p.id, reason ? `${p.name}（${reason}）` : p.name]; });
          const disabledValues = new Set(data.platforms.filter(p => assignmentReason(p, row.key, draft)).map(p => p.id));
          const cell = el('td'); cell.append(select(roleOptions, draft.roles[row.key][side], { label: `${row.title}${side === 'primary' ? '主平台' : '备用平台'}`, disabledValues, onChange: v => change(d => { d.roles[row.key][side] = v; }) }));
          tr.append(cell);
        }
      }
      const tierCell = el('td');
      if (row.auto) tierCell.append(el('span', 'pill auto', row.auto));
      else {
        const target = row.key === 'coord' ? draft.sessions.coord : draft.sessions[row.key];
        tierCell.append(select(TIERS, target.tier, { label: `${row.title}档位`, onChange: v => change(d => { (row.key === 'coord' ? d.sessions.coord : d.sessions[row.key]).tier = v; }) }));
      }
      tr.append(tierCell); body.append(tr);
    }
    table.append(body); labelColumns(table); panel.append(table);
    panel.append(el('p', 'subtle admin-foot', '会话类改动只影响之后新建的会话，已打开的会话保持原平台和模型。新建会话时也可以临时改选平台。Codex 带只读/工作区写沙箱；Claude Code、WorkBuddy 没有沙箱，靠控制台权限矩阵把越权操作转成会话内决策卡，由您决定。'));
    return panel;
  }

  function floorsPanel() {
    const panel = el('section', 'panel');
    const head = heading('不会降档的情况'); head.append(el('span', 'lock', '主人 11-14 定')); panel.append(head);
    const list = el('ul', 'admin-floors');
    for (const text of ['审阅至少中档；资金、数据、安全类节点开发至少中档、审阅高档；整合审阅固定高档。', '同一节点失败 3 次自动升一档；计划里可为单个节点指定档位（底线仍生效）。']) list.append(el('li', '', text));
    panel.append(list); return panel;
  }

  function previewPanel() {
    const panel = el('section', 'panel'); panel.append(heading('派发预览', '保存前核对'));
    const box = el('div', 'admin-preview'); box.id = 'admin-preview';
    for (const line of previewLines(data, draft)) box.append(el('div', '', line));
    panel.append(box); return panel;
  }

  function actions() {
    const wrap = el('div', 'admin-actions');
    wrap.append(el('span', 'subtle', data.lastSaved ? `最近保存：${new Date(data.lastSaved.at).toLocaleString('zh-CN', { hour12: false })} · 备份 ${data.lastSaved.backup || '无'}` : '尚未保存过：表中为建议值'));
    const restore = el('button', 'button secondary', '恢复建议值'); restore.type = 'button';
    restore.addEventListener('click', () => change(d => { for (const p of data.platforms) d.platforms[p.id] = { ...(data.suggested.platforms[p.id] || { light: '', standard: '', heavy: '' }) }; d.sessions = clone(data.suggested.sessions); }));
    const save = el('button', 'button primary', saving ? '正在保存…' : '保存'); save.type = 'button'; save.id = 'admin-save'; save.disabled = saving;
    save.addEventListener('click', submit);
    wrap.append(restore, save); return wrap;
  }

  function render() {
    const nodes = [switchPanel(), sessionLimitPanel(), platformPanel(), rolesPanel(), floorsPanel(), previewPanel(), el('div', 'note', '保存会改动真实调度配置：先自动备份，再更新执行者与分档规则；原有规则保留作兜底。正在运行的节点和已打开的会话不受影响。')];
    if (error) { const box = el('div', 'dialog-error', error); box.setAttribute('role', 'alert'); box.id = 'admin-error'; nodes.push(box); }
    nodes.push(actions());
    return nodes;
  }

  async function submit() {
    saving = true; error = ''; rerender();
    const platforms = Object.fromEntries(Object.entries(draft.platforms).filter(([, tiers]) => TIERS.some(([tier]) => String(tiers?.[tier] || '').trim())));
    try {
      const result = await api('/api/admin/platform-models', { method: 'PUT', body: JSON.stringify({ ...draft, platforms, fullAccessByPlatform: draft.fullAccessByPlatform }) });
      saving = false;
      const detourNotes = [
        ...(result.detours?.closed || []).map(item => `绕行 ${item.id} 已关闭（${item.reason}）`),
        ...(result.detours?.kept || []).map(id => `绕行 ${id} 继续生效`),
      ];
      toast(`已保存，备份 ${result.backup}${detourNotes.length ? `；${detourNotes.join('；')}` : ''}`);
      await load();
    } catch (failure) { saving = false; error = failure.message; rerender(); }
  }

  async function load() {
    try {
      const [next, limitData] = await Promise.all([api('/api/admin/platform-models'), api('/api/session-limit').catch(() => null)]);
      data = next; limit = limitData; limitDraft = limitData ? String(limitData.maxSessions) : '';
      draft = initialDraft(data); error = ''; limitError = limitData ? '' : '上限读取失败，请刷新重试'; rerender();
    }
    catch (failure) { root.replaceChildren(el('div', 'dialog-error', `读取失败：${failure.message}`)); }
  }

  return { load, loaded: () => Boolean(data) };
}

function labelColumns(table) {
  const labels = [...table.tHead.rows[0].cells].map(cell => cell.textContent);
  for (const row of table.tBodies[0].rows) for (const [index, cell] of [...row.cells].entries()) cell.dataset.label = labels[index];
}
