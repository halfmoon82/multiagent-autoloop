import http from 'node:http';
import { defaultCatalog, defaultModelOf } from '../src/platform-models.mjs';
export async function listen(server) {
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  return `http://127.0.0.1:${server.address().port}`;
}
export async function close(server) {
  // 定期清扫空闲 keep-alive 连接，否则 server.close 会等 keepAliveTimeout 才结束，
  // 挂住 node:test 事件循环（超时根因）。
  const sweep = setInterval(() => server.closeIdleConnections?.(), 25);
  sweep.unref?.();
  try {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeIdleConnections?.();
    });
  } finally { clearInterval(sweep); }
}
export async function fakeHub(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  return { server, url: await listen(server), requests };
}
export const json = (res, value, status = 200) => {
  // connection:close 防止 undici keep-alive 池挂住 node:test 事件循环
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  res.end(JSON.stringify(value));
};

// doctor 单测用的假平台探测：状态来自测试夹具（临时 HOME 下的配置/模型清单），不启动任何子进程。
// 假探测的口径：可执行/认证/适配器由参数固定；模型清单与已配置模型仍走生产解析
// （defaultCatalog.codex / defaultModelOf），所以模型覆盖、argv 覆盖、配置不匹配的真实回归照样会红。
// 真实探测路径（execFile、ACP 握手）只在专门的 probe 测试里用临时 PATH + 假脚本覆盖——
// 这样 doctor 单测不会因本机已装 CLI、机器负载或权限沙箱而时红时绿（2026-12-02 基线常红根因）。
export function fixtureProbe(state = {}) {
  return (id, { agent } = {}) => ({
    executable: state.executable ?? true,
    authStatus: state.authStatus ?? 'authenticated',
    adapter: state.adapter ?? 'native',
    models: 'models' in state ? state.models : (agent?.use === 'codex' ? defaultCatalog.codex(agent) : null),
    modelCatalogComplete: 'modelCatalogComplete' in state ? state.modelCatalogComplete : agent?.use === 'codex',
    configuredModel: 'configuredModel' in state ? state.configuredModel : defaultModelOf(agent || {}),
  });
}

// 会打开管理后台、又沿用本机真实 HOME 的浏览器回归用：不读本机套餐账号，也不向真实服务商查询余量。
export const noPlanQuota = { snapshot: async () => ({ generatedAt: new Date().toISOString(), accounts: [] }) };
