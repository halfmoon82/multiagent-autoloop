// 网页设备授权管理后台：一次性二维码、设备列表、解除授权与审计。
// 所有文本走 textContent，不拼接不可信 HTML；令牌只在生成时展示一次，不写入页面持久化结构。
// 绑定只由设备端提交：网页生成真实二维码并等待设备扫码，绝不代替设备点击绑定而丢弃设备凭证。
import { el, openInlinePrompt } from './views.mjs';
import { hasLiveInteraction } from './dom-stable.mjs';
import { encodeQr } from './qr.mjs';

const ACTION_LABEL = {
  'qr.create': '生成二维码', bind: '绑定设备', rename: '重命名设备', revoke: '解除授权',
  'pair.denied': '6 位对位码连错作废',
  'sync.submit': '同步提交结论', 'sync.denied': '越权访问同步（已拒绝）', 'card.answer': '手机回答卡片', 'card.authorize': '手机授权卡片', 'rule.action': '手机操作规则',
};
const RESULT_LABEL = { ok: ['good', '成功'], denied: ['bad', '已拒绝'], failed: ['bad', '失败'] };
const fmtTime = value => (value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '从未');
const fmtPairPin = code => (typeof code === 'string' && code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : String(code || ''));

export function initDevices({ api, notify, showView }) {
  const $ = id => document.getElementById(id);
  const s = { devices: [], audit: [], qr: null, vpn: null, failed: '', busy: false };

  function banner() {
    const box = $('device-state');
    if (!box) return;
    box.textContent = s.failed ? `加载失败：${s.failed}。可点击“刷新”重试，已显示的数据保留。` : '';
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
      ? (vpn.relayConnected ? '运行中 · 官方通道在线' : '运行中 · 同 Wi-Fi 直连就绪')
      : '未启用 · 自有域名或本机模式';
    toggleBtn.textContent = vpn.enabled ? '暂停本机远程通道' : '开启官方免域名通道';

    bodyHost.replaceChildren();
    const row = el('div', 'list-row');
    const info = el('div');
    const peerSummary = vpn.peerId ? `主机标识 ${vpn.peerId}` : '启用后自动生成本机 0600 身份密钥（本机仍仅监听 127.0.0.1 回环，严格隔离 /api/mobile/*）';
    const routeSummary = vpn.relayOrigin
      ? `官方中转寻址：${vpn.relayOrigin}（autoloop://bind 自带完整寻址）`
      : '兼容自有域名 HTTPS 入口；填轻量云 vpn-service 地址即可跨网免域名直连';
    info.append(el('div', 'row-title', peerSummary), el('div', 'row-meta', routeSummary));

    const controls = el('div', 'device-row-actions');
    const relayInput = el('input', 'qr-token');
    relayInput.type = 'url';
    relayInput.id = 'device-vpn-relay';
    relayInput.placeholder = 'https://vpn.example.com（轻量云 vpn-service 地址，可选）';
    relayInput.value = vpn.relayOrigin || '';
    relayInput.setAttribute('aria-label', '官方应用级 VPN 轻量云地址');
    controls.append(relayInput);

    row.append(info, controls);
    bodyHost.append(row);
  }

  function renderQr() {
    const host = $('device-qr');
    if (!host) return;
    host.replaceChildren();
    host.hidden = !s.qr;
    if (!s.qr) return;
    const backupPayload = s.qr.backupCode || s.qr.qrPayload;
    const { modules, size } = encodeQr(s.qr.qrPayload);
    const grid = el('div', 'qr-grid');
    grid.setAttribute('data-size', String(size));
    grid.setAttribute('role', 'img');
    grid.setAttribute('aria-label', '一次性绑定二维码');
    grid.style.setProperty('--qr-size', String(size));
    for (const row of modules) for (const dark of row) grid.append(el('span', dark ? 'on' : ''));

    let pairCard = null;
    if (s.qr.pairCode) {
      pairCard = el('div', 'inline-prompt-sheet');
      pairCard.dataset.wifi6digitHost = '1';
      const pinTitle = el('strong', '', '同 Wi-Fi 6 位一次性对位码（免扫码 · 免复制）');
      const pinCode = el('div', 'row-title', fmtPairPin(s.qr.pairCode));
      pinCode.id = 'device-pair-code';
      pinCode.dataset.pairCode = s.qr.pairCode;
      const pinHint = el('p', 'subtle', '仅 10 分钟配对窗口内在同局域网加密响应发现；连续输错 3 次立即作废；一次配对同时写好局域网与外网应用级 VPN 凭证。');
      pairCard.append(pinTitle, pinCode, pinHint);
    }

    const token = el('input', 'qr-token');
    token.type = 'text'; token.readOnly = true; token.id = 'device-qr-token';
    // 手输码必须和二维码内容一致：显示完整 qrPayload（如 autoloop://bind?... 或自有域名网址），用户复制到手机/Mac 直接粘贴即可。
    token.value = backupPayload;
    token.setAttribute('aria-label', '绑定码（复制后在手机粘贴即可）');
    const copy = el('button', 'button text-button', '一键复制');
    copy.type = 'button';
    copy.dataset.action = 'copy-bind';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(backupPayload);
        notify('绑定码已复制，去手机粘贴即可');
      } catch {
        notify('复制失败，请长按选中上面的绑定码手动复制');
      }
    });
    const label = el('label', 'qr-token-label');
    label.dataset.backupBindCopy = '1';
    label.append(document.createTextNode('备用绑定码（无相机或手机无法扫码时一键复制粘贴）'), token, copy);
    host.append(
      el('p', 'subtle', '用手机 App 或 Mac 客户端扫描上方二维码，或同 Wi-Fi 输入 6 位对位码；复制后在手机粘贴即可，一次性有效（单次消费），过期请重新生成。'),
      grid,
      ...(pairCard ? [pairCard] : []),
      label,
      el('p', 'subtle', `失效时间：${fmtTime(s.qr.expiresAt)}`),
      el('p', 'subtle', '等待设备绑定：任一方式绑定成功后该凭证自动失效，设备会出现在下方「已绑定设备」列表。'),
    );
  }

  function renderDevices() {
    const host = $('device-list');
    if (hasLiveInteraction(host)) return;
    host.replaceChildren();
    $('device-count-label').textContent = `共 ${s.devices.length} 台`;
    const badge = $('device-count');
    const active = s.devices.filter(device => device.status === 'authorized').length;
    badge.textContent = String(active);
    badge.hidden = active === 0;
    if (!s.devices.length) {
      host.append(el('div', 'empty', '还没有已绑定设备。先生成一次性二维码，再用手机扫码完成绑定。'));
      return;
    }
    for (const device of s.devices) {
      const row = el('div', 'list-row');
      const main = el('div');
      const meta = `${device.platform || '未标注系统'} · 绑定 ${fmtTime(device.boundAt)} · 最近活跃 ${fmtTime(device.lastActiveAt)}`;
      main.append(el('div', 'row-title', device.name), el('div', 'row-meta', meta));
      const side = el('div', 'device-row-actions');
      const authorized = device.status === 'authorized';
      side.append(el('span', `status ${authorized ? 'good' : 'bad'}`, authorized ? '已授权' : '已解除'));
      if (authorized) {
        const rename = el('button', 'text-button', '重命名');
        rename.type = 'button';
        rename.addEventListener('click', () => onRename(device, row));
        const revoke = el('button', 'button danger', '解除授权');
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
    if (!s.audit.length) { host.append(el('div', 'empty', '暂无审计记录。')); return; }
    for (const item of s.audit) {
      const row = el('div', 'list-row');
      const main = el('div');
      const byName = item.byDevice ? (s.devices.find(device => device.id === item.byDevice)?.name || item.byDevice) : '';
      const target = item.ruleName ? `${item.ruleName}${item.ruleAction ? `（${item.ruleAction}）` : ''}` : (item.cardId ? `卡片 ${item.cardId}` : '');
      const detail = [item.deviceName, item.platform, target, byName ? `来源设备 ${byName}` : ''].filter(Boolean).join(' · ');
      main.append(el('div', 'row-title', ACTION_LABEL[item.action] || item.action), el('div', 'row-meta', `${detail || '—'} · ${fmtTime(item.at)}`));
      const side = el('div', 'device-row-actions');
      const [tone, label] = RESULT_LABEL[item.result] || ['bad', '失败'];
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
    catch (error) { notify(`操作失败：${error.message}`); }
    finally { s.busy = false; }
  }

  async function onRename(device, rowEl) {
    const name = await openInlinePrompt(rowEl || $('device-list'), {
      kind: 'device-rename',
      label: '输入新的设备名称',
      defaultValue: device.name || '',
      allowEmpty: false,
      confirmText: '保存名称',
    });
    if (!name) return;
    await act(() => api(`/api/devices/${encodeURIComponent(device.id)}/rename`, { method: 'POST', body: JSON.stringify({ name }) }), '设备已重命名。');
  }

  async function onRevoke(device) {
    if (!window.confirm(`解除 ${device.name} 的授权？该设备会立即失去访问与通知资格。`)) return;
    await act(() => api(`/api/devices/${encodeURIComponent(device.id)}/revoke`, { method: 'POST', body: '{}' }), '已解除授权。');
  }

  $('device-vpn-toggle')?.addEventListener('click', () => act(async () => {
    const nextEnabled = !s.vpn?.enabled;
    const relayVal = $('device-vpn-relay')?.value?.trim() || '';
    const res = await api('/api/devices/vpn', {
      method: 'POST',
      body: JSON.stringify({
        enabled: nextEnabled,
        ...(relayVal ? { relayOrigin: relayVal } : {}),
      }),
    });
    if (res?.vpn) s.vpn = res.vpn;
    if (!nextEnabled) s.qr = null;
  }, s.vpn?.enabled ? '已暂停本机官方免域名远程通道。' : '官方免域名远程通道已开启。'));

  $('device-qr-create').addEventListener('click', () => act(async () => {
    s.qr = await api('/api/devices/bindings', { method: 'POST', body: '{}' });
    notify('三合一绑定凭证已生成（10 分钟内单次有效），支持扫码、同 Wi-Fi 6 位对位码或一键复制粘贴。');
  }));

  $('device-refresh').addEventListener('click', load);

  return { onShow: load, showView };
}
