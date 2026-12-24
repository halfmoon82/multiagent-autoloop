// Fresh-install entry point. Run only after the user agrees to the real model probes.
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const route = '/api/admin/platform-models';
const tiers = ['light', 'standard', 'heavy'];

export async function bootstrapPlatformModels(consoleUrl, platformIds, { fetchFn = fetch, wait = delay, attempts = 90 } = {}) {
  const url = new URL(consoleUrl);
  if (url.origin !== url.href.replace(/\/$/, '') || url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    throw new Error('请提供本机控制台地址，例如 http://127.0.0.1:50761');
  }
  const request = async (path, method = 'GET', body) => {
    const response = await fetchFn(new URL(path, url), {
      method, redirect: 'error', signal: AbortSignal.timeout(90000),
      headers: { 'content-type': 'application/json', 'x-console-request': '1' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `控制台请求失败（${response.status}）`);
    return result;
  };
  const before = await request(route);
  const ids = [...new Set(platformIds)];
  if (!ids.length || ids.some(id => !before.platforms.some(platform => platform.id === id))) {
    throw new Error('请传入用户选择且已经登记的平台 ID');
  }
  if (before.lastSaved) return { status: 'existing' };
  await request(route + '/probe', 'POST', { platformIds: ids });
  let result;
  for (let i = 0; i < attempts; i++) {
    const poll = await request(route + '/probe');
    if (poll.status === 'failed') throw new Error(poll.error || '模型探测失败');
    if (poll.status === 'done') { result = poll.result; break; }
    await wait(1000);
  }
  if (!result) throw new Error('模型探测未在等待时间内完成，请先查看本轮探测结果');
  if (!Array.isArray(result.platformIds) || result.platformIds.length !== ids.length || ids.some(id => !result.platformIds.includes(id))) {
    throw new Error('探测结果与本次选择的平台不一致');
  }
  const { probes, suggestion: { settings } } = result;
  const evidence = probes.map(({ platformId, model, status }) => ({ platformId, model, status }));
  const passed = (id, model) => evidence.some(probe => probe.platformId === id && probe.model === model && probe.status === 'ok');
  const eligible = id => tiers.every(tier => passed(id, settings.platforms[id]?.[tier]));
  const rolesReady = ['dev', 'review', 'coord'].every(role =>
    eligible(settings.roles[role]?.primary) && eligible(settings.roles[role]?.fallback || settings.roles[role]?.primary));
  const sessionsReady = ['design', 'normal'].every(kind => {
    const platform = before.platforms.find(item => item.id === settings.sessions[kind]?.platform);
    return platform?.sessionCapable && platform.access !== 'read' && eligible(platform.id);
  });
  if (!rolesReady || !sessionsReady) return { status: 'needs-platform', probes: evidence };
  const platforms = Object.fromEntries(Object.entries(settings.platforms).filter(([id]) => eligible(id)));
  await request(route, 'PUT', { ...settings, platforms, enabled: true, firstInstall: true });
  const saved = await request(route);
  const roleMatch = ['dev', 'review', 'coord'].every(role =>
    saved.roles[role]?.primary === settings.roles[role].primary
      && saved.roles[role]?.fallback === (settings.roles[role].fallback || settings.roles[role].primary));
  const sessionsMatch = ['coord', 'design', 'normal'].every(kind =>
    ['platform', 'tier'].every(key => saved.sessions[kind]?.[key] === settings.sessions[kind]?.[key]));
  const tiersMatch = Object.entries(platforms).every(([id, configured]) =>
    tiers.every(tier => saved.platforms.find(item => item.id === id)?.tiers?.[tier] === configured[tier]));
  if (!saved.lastSaved || !saved.enabled || !roleMatch || !sessionsMatch || !tiersMatch) {
    throw new Error('平台与模型保存后的路由回读不一致');
  }
  return { status: 'configured', platforms, roles: saved.roles, sessions: saved.sessions, probes: evidence };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await bootstrapPlatformModels(process.argv[2] || 'http://127.0.0.1:50761', process.argv.slice(3));
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'needs-platform') process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
