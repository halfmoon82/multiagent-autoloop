import { pathToFileURL } from 'node:url';

export async function readClaudeModels(query, executable) {
  let release;
  const input = new Promise(resolve => { release = resolve; });
  let q;
  try {
    q = query({
      // Keep stdin open for metadata initialization without sending an inference prompt.
      prompt: (async function* () { await input; })(),
      options: { pathToClaudeCodeExecutable: executable, permissionMode: 'plan', allowedTools: [], persistSession: false },
    });
    return await q.supportedModels();
  } finally {
    try { q?.close(); } finally { release(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const sdkModels = await readClaudeModels(query, process.argv[2]);
    process.stdout.write(JSON.stringify({ sdkModels }) + '\n');
  } catch { process.exitCode = 1; }
}
