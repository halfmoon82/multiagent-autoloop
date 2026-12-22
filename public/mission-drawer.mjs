// 主线目标抽屉（四端共用渲染契约的网页/鸿蒙实现）：只追加轻量入口与内联抽屉，不改动顶栏或会话骨架。
// 全部上游文本经 textContent 渲染；状态仅存内存，勾选/编辑保存走既有 PUT /api/scheduling-sessions/:id/mission。
export const MISSION_GATE_PREFIX = '【回合末本地门检】';

const openState = new Map();
const editingState = new Map();
const draftGoals = new Map();
const busySessions = new Set();
const lastSessions = new Map();

const h = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
};

export function missionGateKind(text) {
  const value = String(text ?? '').trimStart();
  if (!value.startsWith(MISSION_GATE_PREFIX) && !value.startsWith('【回合末本地门检')) return '';
  return /(停止自动续推|安全停靠|已停靠|停靠在|等待主人拍板|连续自动推进\s*\d+\s*轮仍停)/.test(value) ? 'warn' : 'info';
}

export function latestGateNotice(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const kind = missionGateKind(list[i]?.text);
    if (kind) return { text: String(list[i].text), kind };
  }
  return null;
}

export function missionCounts(mission) {
  const items = Array.isArray(mission?.items) ? mission.items : [];
  return { items, done: items.filter(item => item?.done === true).length, total: items.length };
}

export function missionTriggerButton(session, { harmony = false } = {}) {
  if (session?.id) lastSessions.set(session.id, session);
  const id = String(session?.id || '');
  const open = openState.get(id) === true;
  const { done, total } = missionCounts(session?.mission);
  const hardStop = latestGateNotice(session?.messages)?.kind === 'warn';
  const cls = `mission-drawer-trigger${open ? ' open' : ''}${hardStop && !open ? ' warn' : ''}${harmony ? ' mission-harmony-trigger' : ''}`;
  const btn = h('button', cls, `主线 (${done}/${total})${hardStop && !open ? ' · 待拍板' : ''}${open ? ' ▴' : ' ▾'}`);
  btn.type = 'button';
  btn.dataset.missionAction = 'toggle-drawer';
  btn.dataset.missionSession = id;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.setAttribute('aria-controls', `mission-panel-${id}`);
  btn.title = '展开/收起本会话主线目标抽屉';
  return btn;
}

function buildGoalSection(session, mission) {
  const id = String(session.id);
  const editing = editingState.get(id) === true || !mission;
  if (!editing) {
    const editBtn = h('button', 'mission-edit-link', '编辑主线');
    editBtn.type = 'button';
    editBtn.dataset.missionAction = 'edit-goal';
    editBtn.dataset.missionSession = id;
    const line = h('div', 'mission-goal-line');
    line.append(h('span', 'mission-goal-text', `主线目标：${mission.goal || '（未填写）'}`), editBtn);
    return line;
  }
  const wrap = h('div', 'mission-goal-editor');
  const input = h('input', 'mission-goal-input');
  input.type = 'text';
  input.maxLength = 500;
  input.placeholder = '一句话说明本次主线目标（保存后每轮置顶注入）';
  input.value = draftGoals.has(id) ? draftGoals.get(id) : (mission?.goal || '');
  input.dataset.missionGoalInput = id;
  input.setAttribute('aria-label', '一句话主线目标');
  const save = h('button', 'mission-goal-save', '保存');
  save.type = 'button';
  save.dataset.missionAction = 'save-goal';
  save.dataset.missionSession = id;
  wrap.append(input, save);
  if (mission) {
    const cancel = h('button', 'mission-goal-cancel', '取消');
    cancel.type = 'button';
    cancel.dataset.missionAction = 'cancel-edit-goal';
    cancel.dataset.missionSession = id;
    wrap.append(cancel);
  }
  return wrap;
}

export function buildMissionDrawerPanel(session) {
  const id = String(session.id);
  const mission = session?.mission && typeof session.mission === 'object' ? session.mission : null;
  const { items } = missionCounts(mission);
  const gate = latestGateNotice(session?.messages);
  const hardStop = gate?.kind === 'warn';
  const panel = h('div', `mission-drawer${hardStop ? ' paused-hard' : ''}`);
  panel.id = `mission-panel-${id}`;
  panel.dataset.missionDrawer = id;
  if (busySessions.has(id)) panel.classList.add('saving');
  panel.append(buildGoalSection(session, mission));

  const checklist = h('div', 'mission-checklist');
  for (const item of items) {
    const itemId = String(item?.id || '');
    const done = item?.done === true;
    const row = h('label', `mission-check-item${done ? ' done' : ''}`);
    row.dataset.missionItem = itemId;
    const box = h('input');
    box.type = 'checkbox';
    box.checked = done;
    box.dataset.missionCheck = itemId;
    box.dataset.missionSession = id;
    row.append(box, h('span', 'mission-check-text', item?.text ?? ''));
    checklist.append(row);
  }
  panel.append(checklist);

  const bounds = h('div', 'mission-bounds');
  const auth = h('div', 'mission-bound mission-bound-auth');
  auth.append(h('div', 'mission-bound-title', '✓ 已获授权可直接推进的范围'), h('div', 'mission-bound-text', mission?.authorizedScope || '未填写'));
  const owner = h('div', 'mission-bound mission-bound-owner');
  owner.append(h('div', 'mission-bound-title', '⚑ 需主人拍板的边界'), h('div', 'mission-bound-text', mission?.ownerBoundary || '未填写'));
  bounds.append(auth, owner);
  panel.append(bounds);

  if (hardStop) {
    panel.append(h('div', 'mission-hard-stop', `已停靠等待主人查看：${gate.text}`));
  } else if (!mission) {
    panel.append(h('div', 'mission-empty-hint', '填写一句话主线并保存即可为本会话建立主线卡。'));
  }
  return panel;
}

export function renderMissionDrawerMount(session) {
  if (session?.id) lastSessions.set(session.id, session);
  const id = String(session?.id || '');
  const mount = h('div', 'mission-drawer-mount');
  mount.dataset.missionMount = id;
  if (openState.get(id) === true) mount.append(buildMissionDrawerPanel(session));
  return mount;
}

// 事件委托一次绑定：卡片随 2s 轮询重建也不会丢监听。PUT 成功后由回调更新本地 sessions 并重绘。
export function initMissionDrawer({ api, getSession, onUpdated, onError } = {}) {
  if (initMissionDrawer.bound || typeof document === 'undefined') return;
  initMissionDrawer.bound = true;

  const savePatch = async (sessionId, patch) => {
    busySessions.add(sessionId);
    try {
      const result = await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/mission`, {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      const session = getSession?.(sessionId) || lastSessions.get(sessionId);
      if (session && result?.mission) lastSessions.set(sessionId, { ...session, mission: result.mission });
      onUpdated?.(sessionId, result?.mission);
      return true;
    } catch (error) {
      onError?.(error?.message || '主线保存失败，请重试');
      return false;
    } finally {
      busySessions.delete(sessionId);
    }
  };

  document.addEventListener('input', event => {
    const target = event.target;
    if (target?.dataset?.missionGoalInput) draftGoals.set(target.dataset.missionGoalInput, target.value);
  });

  document.addEventListener('change', async event => {
    const input = event.target?.closest?.('input[type="checkbox"][data-mission-check]');
    if (!input) return;
    const sessionId = input.dataset.missionSession || '';
    const itemId = input.dataset.missionCheck || '';
    const session = getSession?.(sessionId) || lastSessions.get(sessionId);
    const { items } = missionCounts(session?.mission);
    const nextItems = items.map(item => ({
      id: String(item.id || ''),
      text: String(item.text || ''),
      done: item.id === itemId ? Boolean(input.checked) : item.done === true,
    }));
    if (openState.get(sessionId) !== true) openState.set(sessionId, true);
    const ok = await savePatch(sessionId, { items: nextItems });
    if (!ok) onUpdated?.(sessionId, session?.mission);
  });

  document.addEventListener('click', async event => {
    const btn = event.target?.closest?.('button[data-mission-action]');
    if (!btn) return;
    const action = btn.dataset.missionAction;
    const sessionId = btn.dataset.missionSession || btn.closest('[data-mission-mount]')?.dataset.missionMount || '';
    if (!sessionId) return;
    if (action === 'toggle-drawer') {
      const next = !(openState.get(sessionId) === true);
      openState.set(sessionId, next);
      if (!next) { editingState.set(sessionId, false); draftGoals.delete(sessionId); }
      onUpdated?.(sessionId, (getSession?.(sessionId) || lastSessions.get(sessionId))?.mission);
      return;
    }
    if (action === 'edit-goal') {
      openState.set(sessionId, true);
      editingState.set(sessionId, true);
      draftGoals.delete(sessionId);
      onUpdated?.(sessionId, (getSession?.(sessionId) || lastSessions.get(sessionId))?.mission);
      return;
    }
    if (action === 'cancel-edit-goal') {
      editingState.set(sessionId, false);
      draftGoals.delete(sessionId);
      onUpdated?.(sessionId, (getSession?.(sessionId) || lastSessions.get(sessionId))?.mission);
      return;
    }
    if (action === 'save-goal') {
      const panel = btn.closest('.mission-drawer') || document.querySelector(`[data-mission-mount="${CSS.escape(sessionId)}"] .mission-drawer`);
      const input = panel?.querySelector('.mission-goal-input');
      const goal = String(input?.value || '').trim();
      if (!goal) { onError?.('请填写一句话主线目标'); return; }
      const ok = await savePatch(sessionId, { goal });
      if (ok) {
        editingState.set(sessionId, false);
        draftGoals.delete(sessionId);
        onUpdated?.(sessionId, (getSession?.(sessionId) || lastSessions.get(sessionId))?.mission);
      }
    }
  });
}
