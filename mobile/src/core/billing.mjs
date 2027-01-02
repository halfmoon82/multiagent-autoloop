// Shared by the APK, browser and API. Counts describe attempts, not invoices.
const states = ['subscription', 'priced', 'unavailable', 'unknown'];

export const DEFAULT_UNPRICED_REASON = '缺用量记录';

export function formatUnpricedReason(reason, model = null) {
  if (reason && typeof reason === 'object') {
    return formatUnpricedReason(reason.reason ?? reason.unpricedReason, reason.model ?? reason.unpricedModel);
  }
  if (reason == null) return '';
  const code = String(reason).trim();
  if (!code) return '';
  if (code === 'alias-unpriced') {
    const alias = typeof model === 'string' ? model.trim().replace(/\s+/g, ' ') : '';
    return alias ? `模型别名 ${alias} 无官价` : '模型别名无官价';
  }
  if (code === 'model-missing') return '缺少模型证据';
  if (
    code === DEFAULT_UNPRICED_REASON
    || code === '缺少模型证据'
    || code === '模型别名无官价'
    || code === '原因未知'
    || /^模型别名 .+ 无官价$/.test(code)
  ) {
    return code;
  }
  return '原因未知';
}

export function collectUnpricedReasons(usage, counts = usage?.billing) {
  const reasons = new Set();
  const push = (reason, model = null) => {
    const text = formatUnpricedReason(reason, model);
    if (text) reasons.add(text);
  };
  for (const source of [counts, usage]) {
    if (!source || typeof source !== 'object') continue;
    if (Array.isArray(source.unpricedReasons)) {
      for (const item of source.unpricedReasons) push(item);
    }
    if (source.unpricedReason != null && source.unpricedReason !== '') {
      push(source.unpricedReason, source.unpricedModel);
    }
  }
  return [...reasons];
}

// Keep single-run billing enumerable keys strictly numeric for existing callers/tests,
// while still propagating unpricedReasons across JSON serialization and addBilling.
export function attachUnpricedReasons(billing, reasons) {
  if (!billing || typeof billing !== 'object' || !Array.isArray(reasons) || !reasons.length) return billing;
  const list = [...new Set(reasons.map(item => formatUnpricedReason(item)).filter(Boolean))];
  if (!list.length) return billing;
  Object.defineProperty(billing, 'unpricedReasons', {
    value: list,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(billing, 'toJSON', {
    value() {
      const out = {};
      for (const state of states) {
        if (this[state] > 0) out[state] = this[state];
      }
      if (out.unavailable && Array.isArray(this.unpricedReasons) && this.unpricedReasons.length) {
        out.unpricedReasons = [...this.unpricedReasons];
      }
      return out;
    },
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return billing;
}

export function addBilling(target, counts, meta = null) {
  const prevUnavailable = target?.billing?.unavailable > 0 ? target.billing.unavailable : 0;
  const prevReasons = Array.isArray(target?.billing?.unpricedReasons)
    ? target.billing.unpricedReasons.map(item => formatUnpricedReason(item)).filter(Boolean)
    : [];
  for (const state of states) {
    if (counts?.[state] > 0) {
      target.billing ||= {};
      target.billing[state] = (target.billing[state] || 0) + counts[state];
    }
  }
  if (!target?.billing) return;
  if (!(target.billing.unavailable > 0)) {
    if ('unpricedReasons' in target.billing) delete target.billing.unpricedReasons;
    return;
  }
  if (!(counts?.unavailable > 0)) return;
  const incomingReasons = collectUnpricedReasons(meta, counts);
  if (!prevReasons.length && !incomingReasons.length) return;
  const merged = new Set();
  if (prevReasons.length) {
    for (const item of prevReasons) merged.add(item);
  } else if (prevUnavailable > 0) {
    merged.add(DEFAULT_UNPRICED_REASON);
  }
  if (incomingReasons.length) {
    for (const item of incomingReasons) merged.add(item);
  } else {
    merged.add(DEFAULT_UNPRICED_REASON);
  }
  Object.defineProperty(target.billing, 'unpricedReasons', {
    value: [...merged],
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// Old servers have no billing field: their original labels stay with the caller.
const originalText = (key, ...args) => key.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));

export function formatDagUsage(usage, translate = originalText) {
  const number = new Intl.NumberFormat('zh-CN');
  const tokenReported = usage.input > 0 || usage.output > 0 || usage.tokens > 0;
  if (!usage.billing && usage.unreportable && usage.cost === null && !tokenReported) return translate('该执行者不上报用量');
  if (!usage.billing && usage.noModel && usage.cost === null && !tokenReported) return translate('不需要模型');
  const costText = billingLabel(usage, undefined, translate) || [
    typeof usage.cost === 'number' && Number.isFinite(usage.cost) ? translate('费用 ${0}', usage.cost.toFixed(2)) : null,
    typeof usage.officialCost === 'number' && Number.isFinite(usage.officialCost) ? translate('官价估算 ${0}', usage.officialCost.toFixed(2)) : null,
  ].filter(Boolean).join(' · ') || translate('费用未上报');
  const tokenText = tokenReported ? translate('Token {0}（入 {1} / 出 {2}）', number.format(usage.tokens), number.format(usage.input), number.format(usage.output)) : translate('Token 未上报');
  return `${costText} · ${tokenText}`;
}

export function billingLabel(usage, raw = usage?.cost, translate = originalText) {
  const counts = usage?.billing;
  if (!counts) return '';
  const estimate = usage.officialCost;
  const amount = estimate?.amount ?? estimate;
  const hasRaw = Number.isFinite(raw);
  const hasEstimate = Boolean(counts.priced && Number.isFinite(amount));
  const parts = hasRaw ? [translate('实报 ${0}', raw.toFixed(2))] : [];
  if (hasEstimate) {
    const basis = estimate?.sources?.map(row => [row.source, row.priceDate].filter(Boolean).join(' ')).join(translate('、'));
    parts.push(translate('官价估算 ${0}', amount.toFixed(2)) + (basis ? translate('（{0}）', basis) : ''));
  }
  if (counts.subscription) parts.push(translate('套餐用量 · 费用不按量上报'));
  if (counts.unavailable > 0) {
    const reasons = collectUnpricedReasons(usage, counts);
    const reasonText = (reasons.length ? reasons : [DEFAULT_UNPRICED_REASON]).map(reason => {
      const alias = /^模型别名 (.+) 无官价$/.exec(reason);
      return alias ? translate('模型别名 {0} 无官价', alias[1]) : translate(reason);
    }).join(translate('、'));
    const suffix = (hasRaw || hasEstimate) ? translate('，实际更高') : '';
    parts.push(translate('{0} 轮无法估算（{1}）{2}', counts.unavailable, reasonText, suffix));
  }
  if (counts.unknown) parts.push(translate('计费方式未确定'));
  return parts.join(' · ');
}
