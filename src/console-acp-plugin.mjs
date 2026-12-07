import path from 'node:path';

export function localConsoleUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('console URL must be http://127.0.0.1:<port>');
  return url.origin;
}

export function workerPluginSource({ node, script, consoleUrl }) {
  return `// Console ACP worker: permission policy and owner callbacks stay in the console.\nexport default {\n  command: turn => [${JSON.stringify(node)}, ${JSON.stringify(script)}, ${JSON.stringify(localConsoleUrl(consoleUrl))}, JSON.stringify(turn)],\n  read(stdout, code, stderr) {\n    let result = {};\n    for (const line of stdout.trim().split('\\n')) { try { Object.assign(result, JSON.parse(line)); } catch {} }\n    if (code !== null && (code !== 0 || !result.finished || result.error)) return { session: result.session, started: result.started, error: result.error || stderr.slice(-300) || 'Console ACP worker failed' };\n    return result;\n  }\n};\n`;
}

export const consoleAcpPluginPath = root => path.join(root, 'plugins/console-acp/agent.ts');

export function hubWorkerPluginSource({ node, script, root }) {
  if (![node, script, root].every(value => typeof value === 'string' && path.isAbsolute(value))) throw new Error('hub worker paths must be absolute');
  return `// Hub-owned ACP worker; no control-console session is created.\nexport default {\n  command: turn => [${JSON.stringify(node)}, ${JSON.stringify(script)}, ${JSON.stringify(root)}, JSON.stringify(turn)],\n  read(stdout, code, stderr) {\n    let result = {};\n    for (const line of stdout.trim().split('\\n')) { try { Object.assign(result, JSON.parse(line)); } catch {} }\n    if (code !== null && (code !== 0 || !result.finished || result.error)) return { session: result.session, started: result.started, error: result.error || stderr.slice(-300) || 'Hub ACP worker failed' };\n    return result;\n  }\n};\n`;
}

export const hubAcpPluginPath = root => path.join(root, 'plugins/hub-acp/agent.ts');
