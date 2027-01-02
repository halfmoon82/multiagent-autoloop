import { t, i18nTable, onLangChange, locale } from './i18n.mjs';
// 网页设备授权管理后台：一次性二维码、设备列表、解除授权与审计。
// 所有文本走 textContent，不拼接不可信 HTML；令牌只在生成时展示一次，不写入页面持久化结构。
// 绑定只由设备端提交：网页生成真实二维码并等待设备扫码，绝不代替设备点击绑定而丢弃设备凭证。
import { el, openInlinePrompt } from './views.mjs';
import { hasLiveInteraction } from './dom-stable.mjs';
import { encodeQr } from './qr.mjs';

const ACTION_LABEL = i18nTable({
  'qr.create': '生成二维码', bind: '绑定设备', rename: '重命名设备', revoke: '解除授权',
  'pair.denied': '6 位对位码连错作废',
  'sync.submit': '同步提交结论', 'sync.denied': '越权访问同步（已拒绝）', 'card.answer': '手机回答卡片', 'card.authorize': '手机授权卡片', 'rule.action': '手机操作规则',
});
const RESULT_LABEL = i18nTable({ ok: ['good', '成功'], denied: ['bad', '已拒绝'], failed: ['bad', '失败'] });
const fmtTime = value => (value ? new Date(value).toLocaleString(locale(), { hour12: false }) : t('从未'));
const fmtPairPin = code => (typeof code === 'string' && code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : String(code || ''));

export function formatAuditOriginLabel(item) {
  if (!item || typeof item !== 'object' || !item.channel) return '';
  const channel = String(item.channel) === 'admin-api'
    ? t('管理后台接口')
    : String(item.channel) === 'self-revoke-api'
      ? (item.clientTag ? t('客户端自解绑（{0}）', String(item.clientTag)) : t('客户端自解绑'))
      : String(item.channel);
  return item.remoteAddress ? `${channel} · ${String(item.remoteAddress)}` : channel;
}

export function initDevices({ api, notify, showView }) {
  const $ = id => document.getElementById(id);
  const s = { devices: [], audit: [], qr: null, mode: 'wifi', vpn: null, failed: '', busy: false };

  function banner() {
    const box = $('device-state');
    if (!box) return;
    box.textContent = s.failed ? t('加载失败：{0}。可点击“刷新”重试，已显示的数据保留。', s.failed) : '';
    box.hidden = !box.textContent;
    box.className = `state-banner${s.failed ? ' error' : ''}`;
  }

  function renderVpn() {
    const statusBadge = $('device-vpn-status');
    const toggleBtn = $('device-vpn-toggle');
    const bodyHost = $('device-vpn-body');
    if (!statusBadge || !toggleBtn || !bodyHost) return;
    if (hasLiveInteraction(bodyHost)) return;

    const vpn = s.vpn || { enabled: false, running: false };
    const isOnline = Boolean(vpn.enabled && vpn.running);
    const tone = isOnline ? (vpn.relayConnected || !vpn.relayOrigin ? 'good' : 'warn') : '';
    statusBadge.className = `status${tone ? ` ${tone}` : ''}`;
    statusBadge.textContent = isOnline
      ? (vpn.relayConnected ? t('运行中 · 官方通道在线') : t('运行中 · 同 Wi-Fi 直连就绪'))
      : t('未启用');
    toggleBtn.textContent = vpn.enabled ? t('暂停连接通道') : t('开启连接通道');

    bodyHost.replaceChildren();
    const row = el('div', 'list-row');
    const info = el('div');
    const peerSummary = vpn.peerId ? t('主机标识 {0}', vpn.peerId) : t('开启后可绑定新设备');
    const routeSummary = vpn.enabled
      ? t('远程通道：官方中转')
      : t('开启连接通道后可远端绑定');
    info.append(el('div', 'row-title', peerSummary), el('div', 'row-meta', routeSummary));

    const controls = el('div', 'device-row-actions');

    row.append(info, controls);
    bodyHost.append(row);
  }

  function renderQr() {
    const host = $('device-qr');
    if (!host) return;
    host.replaceChildren();
    host.hidden = !s.qr || (s.mode === 'wifi') !== Boolean(s.qr.pairCode);
    if (host.hidden) return;
    if (s.qr.pairCode) {
      const title = el('strong', '', t('同一 Wi-Fi 对位码'));
      const code = el('div', 'device-pair-code', fmtPairPin(s.qr.pairCode));
      code.id = 'device-pair-code';
      code.dataset.pairCode = s.qr.pairCode;
      host.append(title, code, el('p', 'subtle', t('在新设备点击“自动发现”，选择控制台后输入此码。连续输错 3 次或绑定成功后失效。')), el('p', 'subtle', t('失效时间：{0}', fmtTime(s.qr.expiresAt))));
      return;
    }
    const backupPayload = s.qr.qrPayload;
    const { modules, size } = encodeQr(s.qr.qrPayload);
    const grid = el('div', 'qr-grid');
    grid.setAttribute('data-size', String(size));
    grid.setAttribute('role', 'img');
    grid.setAttribute('aria-label', t('一次性绑定二维码'));
    grid.style.setProperty('--qr-size', String(size));
    for (const row of modules) for (const dark of row) grid.append(el('span', dark ? 'on' : ''));

    const token = el('input', 'qr-token');
    token.type = 'text'; token.readOnly = true; token.id = 'device-qr-token';
    // 复制内容必须与二维码编码的字节一致。
    token.value = backupPayload;
    token.setAttribute('aria-label', t('绑定码（复制后在手机粘贴即可）'));
    const copy = el('button', 'button text-button', t('一键复制'));
    copy.type = 'button';
    copy.dataset.action = 'copy-bind';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(backupPayload);
        notify(t('绑定码已复制，去手机粘贴即可'));
      } catch {
        notify(t('复制失败，请长按选中上面的绑定码手动复制'));
      }
    });
    const label = el('label', 'qr-token-label');
    label.dataset.backupBindCopy = '1';
    label.append(document.createTextNode(t('备用绑定码（无相机或手机无法扫码时一键复制粘贴）')), token, copy);
    host.append(
      el('p', 'subtle', t('用新设备扫描二维码，或复制后在手机粘贴即可。绑定码一次性有效，过期请重新生成。')),
      grid,
      label,
      el('p', 'subtle', t('失效时间：{0}', fmtTime(s.qr.expiresAt))),
      el('p', 'subtle', t('等待设备绑定：任一方式绑定成功后该凭证自动失效，设备会出现在下方「已绑定设备」列表。')),
    );
  }

  function renderDevices() {
    const host = $('device-list');
    if (hasLiveInteraction(host)) return;
    host.replaceChildren();
    $('device-count-label').textContent = t('共 {0} 台', s.devices.length);
    const badge = $('device-count');
    const active = s.devices.filter(device => device.status === 'authorized').length;
    badge.textContent = String(active);
    badge.hidden = active === 0;
    if (!s.devices.length) {
      host.append(el('div', 'empty', t('还没有已绑定设备。')));
      return;
    }
    for (const device of s.devices) {
      const row = el('div', 'list-row');
      const main = el('div');
      const meta = t('{0} · 绑定 {1} · 最近活跃 {2}', device.platform || t('未标注系统'), fmtTime(device.boundAt), fmtTime(device.lastActiveAt));
      main.append(el('div', 'row-title', device.name), el('div', 'row-meta', meta));
      const side = el('div', 'device-row-actions');
      const authorized = device.status === 'authorized';
      side.append(el('span', `status ${authorized ? 'good' : 'bad'}`, authorized ? t('已授权') : t('已解除')));
      if (authorized) {
        const rename = el('button', 'text-button', t('重命名'));
        rename.type = 'button';
        rename.addEventListener('click', () => onRename(device, row));
        const revoke = el('button', 'button danger', t('解除授权'));
        revoke.type = 'button';
        revoke.addEventListener('click', () => onRevoke(device));
        side.append(rename, revoke);
      }
      row.append(main, side);
      host.append(row);
    }
  }

  function renderAudit() {
    const host = $('device-audit');
    host.replaceChildren();
    if (!s.audit.length) { host.append(el('div', 'empty', t('暂无审计记录。'))); return; }
    for (const item of s.audit) {
      const row = el('div', 'list-row');
      const main = el('div');
      const byName = item.byDevice ? (s.devices.find(device => device.id === item.byDevice)?.name || item.byDevice) : '';
      const target = item.ruleName ? (item.ruleAction ? t('{0}（{1}）', item.ruleName, item.ruleAction) : item.ruleName) : (item.cardId ? t('卡片 {0}', item.cardId) : '');
      const detail = [item.deviceName, item.platform, target, byName ? t('来源设备 {0}', byName) : '', formatAuditOriginLabel(item)].filter(Boolean).join(' · ');
      main.append(el('div', 'row-title', ACTION_LABEL[item.action] || item.action), el('div', 'row-meta', `${detail || '—'} · ${fmtTime(item.at)}`));
      const side = el('div', 'device-row-actions');
      const [tone, label] = RESULT_LABEL[item.result] || ['bad', t('失败')];
      side.append(el('span', `status ${tone}`, label), el('span', 'subtle', item.source || '—'));
      row.append(main, side);
      host.append(row);
    }
  }

  function render() { banner(); renderVpn(); renderQr(); renderDevices(); renderAudit(); }

  async function load() {
    try {
      const data = await api('/api/devices');
      s.devices = data.devices || [];
      s.audit = data.audit || [];
      if (data.vpn) s.vpn = data.vpn;
      // 设备端完成绑定或 6 位码连错作废后，审计里出现同一 bindingId 的记录，当前绑定凭证自动收起。
      if (s.qr && s.audit.some(item => (item.action === 'bind' || item.action === 'pair.denied') && item.bindingId === s.qr.bindingId)) s.qr = null;
      s.failed = '';
    } catch (error) { s.failed = error.message; }
    render();
  }

  async function act(task, success) {
    if (s.busy) return;
    s.busy = true;
    try { await task(); if (success) notify(success); await load(); }
    catch (error) { notify(t('操作失败：{0}', error.message)); }
    finally { s.busy = false; }
  }

  async function onRename(device, rowEl) {
    const name = await openInlinePrompt(rowEl || $('device-list'), {
      kind: 'device-rename',
      label: t('输入新的设备名称'),
      defaultValue: device.name || '',
      allowEmpty: false,
      confirmText: t('保存名称'),
    });
    if (!name) return;
    await act(() => api(`/api/devices/${encodeURIComponent(device.id)}/rename`, { method: 'POST', body: JSON.stringify({ name }) }), t('设备已重命名。'));
  }

  async function onRevoke(device) {
    if (!window.confirm(t('解除 {0} 的授权？该设备会立即失去访问与通知资格。', device.name))) return;
    await act(() => api(`/api/devices/${encodeURIComponent(device.id)}/revoke`, { method: 'POST', body: '{}' }), t('已解除授权。'));
  }

  function selectMode(mode) {
    s.mode = mode;
    for (const name of ['wifi', 'remote']) $(`device-mode-${name}`)?.setAttribute('aria-selected', String(name === mode));
    if ($('device-pair-create')) $('device-pair-create').hidden = mode !== 'wifi';
    if ($('device-qr-create')) $('device-qr-create').hidden = mode !== 'remote';
    renderQr();
  }
  $('device-mode-wifi')?.addEventListener('click', () => selectMode('wifi'));
  $('device-mode-remote')?.addEventListener('click', () => selectMode('remote'));

  $('device-vpn-toggle')?.addEventListener('click', () => act(async () => {
    const nextEnabled = !s.vpn?.enabled;
    const res = await api('/api/devices/vpn', {
      method: 'POST',
      body: JSON.stringify({
        enabled: nextEnabled,
      }),
    });
    if (res?.vpn) s.vpn = res.vpn;
    if (!nextEnabled) s.qr = null;
  }, s.vpn?.enabled ? t('已暂停连接通道。') : t('连接通道已开启。')));

  $('device-qr-create').addEventListener('click', () => act(async () => {
    selectMode('remote');
    s.qr = null;
    renderQr();
    s.qr = await api('/api/devices/bindings', { method: 'POST', body: JSON.stringify({ mode: 'remote' }) });
    notify(t('远端绑定二维码已生成。'));
  }));

  $('device-pair-create')?.addEventListener('click', () => act(async () => {
    selectMode('wifi');
    s.qr = null;
    renderQr();
    s.qr = await api('/api/devices/bindings', { method: 'POST', body: JSON.stringify({ mode: 'wifi' }) });
    notify(t('同 Wi-Fi 对位码已生成。'));
  }));

  $('device-refresh').addEventListener('click', load);

  onLangChange(() => render());
  return { onShow: load, showView };
}
