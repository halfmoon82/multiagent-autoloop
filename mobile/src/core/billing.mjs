// Shared by the APK, browser and API. Counts describe attempts, not invoices.
const states = ['subscription', 'priced', 'unavailable', 'unknown'];

export function addBilling(target, counts) {
  for (const state of states) {
    if (counts?.[state] > 0) {
      target.billing ||= {};
      target.billing[state] = (target.billing[state] || 0) + counts[state];
    }
  }
}

// Old servers have no billing field: their original labels stay with the caller.
export function billingLabel(usage, raw = usage?.cost) {
  const counts = usage?.billing;
  if (!counts) return '';
  const estimate = usage.officialCost;
  const amount = estimate?.amount ?? estimate;
  const parts = Number.isFinite(raw) ? [`实报 $${raw.toFixed(2)}`] : [];
  if (counts.priced && Number.isFinite(amount)) {
    const basis = estimate?.sources?.map(row => [row.source, row.priceDate].filter(Boolean).join(' ')).join('、');
    parts.push('官价估算 $' + amount.toFixed(2) + (basis ? '（' + basis + '）' : ''));
  }
  if (counts.subscription) parts.push('套餐用量 · 费用不按量上报');
  if (counts.unavailable) parts.push('按量 · 无法计算');
  if (counts.unknown) parts.push('计费方式未确定');
  return parts.join(' · ');
}
