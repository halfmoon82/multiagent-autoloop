// 控制台未起时的 Claude 精确模型发现（只读，随技能分发）：走仓库内已有的 probeClaudeModels，
// 它在独立进程组里跑 SDK supportedModels()，超时后 SIGTERM → 短等 → SIGKILL 整个进程组；不需要 timeout/pgrep，不加依赖，不发提示词。
// 用法：node probe-claude.mjs <claude 可执行文件绝对路径> [--timeout-ms 5000]（上限 5000）
// 输出一行 JSON：{"sdkModels":[...]}；探不到输出 {"sdkModels":null} 且退出码 1（模型映射写「未知」）。
import path from 'node:path';
import { probeClaudeModels } from '../../../../src/acp-probe.mjs';

const executable = process.argv[2];
const flag = process.argv.indexOf('--timeout-ms');
const timeoutMs = flag > 0 ? Number(process.argv[flag + 1]) || 5000 : 5000;
if (!executable || !path.isAbsolute(executable)) { console.error('usage: probe-claude.mjs <absolute path of claude> [--timeout-ms N]'); process.exit(2); }
const result = await probeClaudeModels(executable, { timeoutMs });
const sdkModels = Array.isArray(result?.session?.sdkModels) ? result.session.sdkModels : null;
console.log(JSON.stringify({ sdkModels }));
process.exit(sdkModels ? 0 : 1);
