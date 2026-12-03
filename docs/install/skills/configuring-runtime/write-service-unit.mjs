// 示例脚本（随技能分发，非产品功能）：生成控制台登录自启单元文件（macOS LaunchAgent plist / Linux systemd 用户服务），只写到 --out，不加载、不重启任何服务。
// 用法：node write-service-unit.mjs --kind launchd|systemd --out <单元文件路径> --node <绝对 node> --app <控制台主 checkout 绝对路径>
//        --home <AGENT_AUTOLOOP_HOME 绝对路径> --port <控制台端口> --log <日志文件绝对路径> [--env-path <私有 env 文件绝对路径>] [--label com.agent-autoloop.console]
// plist 值全部经 XML 转义；env 文件只写引用路径（0600，由用户自己写入 provider 变量），本脚本不读取其内容。
import { mkdirSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const args = { label: 'com.agent-autoloop.console' };
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i]?.replace(/^--/, '');
  if (!key || process.argv[i + 1] === undefined) { console.error('invalid arguments'); process.exit(1); }
  args[key] = process.argv[i + 1];
}
for (const name of ['kind', 'out', 'node', 'app', 'home', 'port', 'log']) if (!args[name]) { console.error(`--${name} is required`); process.exit(1); }
for (const name of ['out', 'node', 'app', 'home', 'log', 'env-path']) {
  if (!args[name]) continue;
  if (!path.isAbsolute(args[name])) { console.error(`--${name} must be an absolute path`); process.exit(1); }
  args[name] = path.resolve(args[name]);
}
if (!/^\d{2,5}$/.test(args.port)) { console.error('--port must be numeric'); process.exit(1); }
if (!/^[\w.-]+$/.test(args.label)) { console.error('--label may contain only letters, digits, dot, underscore, dash'); process.exit(1); }
if (/[/\\]\.worktrees[/\\]/.test(`${args.app}/`)) { console.error('--app must be the stable main checkout, not a .worktrees workspace'); process.exit(1); }
if (!existsSync(path.join(args.app, 'scripts/start.mjs'))) { console.error('--app has no scripts/start.mjs'); process.exit(1); }

const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const argv = [args.node, ...(args['env-path'] ? [`--env-file-if-exists=${args['env-path']}`] : []), path.join(args.app, 'scripts/start.mjs')];

let text;
if (args.kind === 'launchd') {
  text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(args.label)}</string>
  <key>ProgramArguments</key><array>${argv.map(item => `<string>${xml(item)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(args.app)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>AGENT_AUTOLOOP_HOME</key><string>${xml(args.home)}</string>
    <key>AUTOLOOP_CONSOLE_PORT</key><string>${xml(args.port)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(args.log)}</string>
  <key>StandardErrorPath</key><string>${xml(args.log)}</string>
</dict></plist>
`;
} else if (args.kind === 'systemd') {
  const bad = [args.node, args.app, args.home, args.log, args['env-path'] || ''].find(item => /[\s"'%$\\]/.test(item));
  if (bad) { console.error('systemd values must not contain whitespace, quotes, %, $ or backslash'); process.exit(1); }
  text = `[Unit]
Description=agent-autoloop console
After=network-online.target

[Service]
WorkingDirectory=${args.app}
Environment=AGENT_AUTOLOOP_HOME=${args.home}
Environment=AUTOLOOP_CONSOLE_PORT=${args.port}
ExecStart=${argv.join(' ')}
Restart=always
RestartSec=5
StandardOutput=append:${args.log}
StandardError=append:${args.log}

[Install]
WantedBy=default.target
`;
} else { console.error('--kind must be launchd or systemd'); process.exit(1); }

mkdirSync(path.dirname(args.out), { recursive: true });
mkdirSync(path.dirname(args.log), { recursive: true });
const draft = `${args.out}.draft-${process.pid}`;
writeFileSync(draft, text, { mode: 0o600 });
renameSync(draft, args.out);
console.log(JSON.stringify({ wrote: args.out, kind: args.kind }));
