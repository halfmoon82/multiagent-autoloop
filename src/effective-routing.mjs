// 管理后台「实际派发」投影：配置里的工作分配是意图，rules.json 才是真正会派发的目标。
// 频限绕行会在保存后改写规则目标，所以这里按规则现值如实列出，并标注是否正处于绕行。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const DAG_TYPE = /^dag\.([^.]+)\.(dev|review)(?:\.(light|standard|heavy))?$/;

export function buildEffectiveRouting({ rulesFile, detours = [] } = {}) {
  let raw = null;
  try { raw = JSON.parse(readFileSync(rulesFile, 'utf8')); } catch { return []; }
  const rules = Array.isArray(raw?.rules) ? raw.rules : [];
  const active = (Array.isArray(detours) ? detours : []).filter(item => item?.status === 'detoured');
  const projects = new Map();
  for (const rule of rules) {
    const types = Array.isArray(rule?.when?.types) ? rule.when.types : [];
    if (types.length !== 1) continue;
    const match = DAG_TYPE.exec(String(types[0]));
    if (!match) continue;
    const [, slug, role, tier] = match;
    const project = String(rule.cwd || '').trim();
    if (!project) continue;
    if (!projects.has(project)) projects.set(project, { project, name: path.basename(project), slug, routes: [] });
    const detour = active.find(item => (item.rules || []).some(entry => entry.name === rule.name) && item.fallbackAgent === rule.to);
    projects.get(project).routes.push({
      rule: String(rule.name || ''), role, tier: tier || null, to: String(rule.to || ''),
      detoured: Boolean(detour), detourId: detour?.id || null,
    });
  }
  const out = [];
  for (const entry of projects.values()) {
    // 开了分档的项目以分档规则为准，基础规则只是兜底，不重复占屏。
    const rolesWithTier = new Set(entry.routes.filter(route => route.tier).map(route => route.role));
    const routes = entry.routes.filter(route => route.tier || !rolesWithTier.has(route.role));
    routes.sort((a, b) => a.role.localeCompare(b.role) || String(a.tier || '').localeCompare(String(b.tier || '')));
    out.push({ project: entry.project, name: entry.name, slug: entry.slug, routes });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 60);
}
