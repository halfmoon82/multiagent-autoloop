#!/usr/bin/env node
// 发布包组装 CLI：把控制台源码、docs/install/、examples/、README、LICENSE 组装成确定性发布目录与可选 tarball。
// 用法：
//   node scripts/release.mjs [--source <仓库根>] [--out <发布目录>] [--tarball] [--apk <apk路径>] [--json]
//   默认 --source=本仓库根，--out=<source>/dist/release/<name>-<version>；--tarball 另写 <out>.tar.gz。
// 排除：上游内核（根 app/）、node_modules、运行状态（config.json/rules.json/数据库/日志）。
// 守门（命中即构建失败并列出文件，不静默跳过）：内核路径、密钥文件、私钥/token 内容、本机绝对路径。
// 产物先写同级临时目录，成功后原子就位；失败不留半成品。APK 只作为 manifest 附件清单项，不入包。
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { validateReleaseNotes } from './lib/oss-release-mirror.mjs';

export class ReleaseError extends Error {
  constructor(message, hits = []) {
    super(message);
    this.name = 'ReleaseError';
    this.hits = hits;
  }
}

const ROOT_FILES = ['README.md', 'LICENSE', 'package.json', 'package-lock.json'];
// mobile/src 是服务端运行时依赖（会话/通知/同步模块），mobile/app/www 是 App 网页资源（/mobile/* 静态服务）：
// 少了它们，装出来的控制台起不来（v1.6.0 发布包即因此不可全新安装）。android 工程与构建产物不入包。
const ROOT_DIRS = ['src', 'public', 'scripts', 'examples', 'docs/install', 'mobile/src', 'mobile/app/www'];
const REQUIRED = ['README.md', 'LICENSE', 'package.json', 'docs/install', 'src', 'public', 'examples', 'mobile/src', 'mobile/app/www', 'docs/install/portable-agent-contract.md'];

// 运行状态与依赖：在包含目录内遇到即排除（不是错误）
const EXCLUDED_SEGMENTS = new Set(['node_modules', '.git', '.worktrees', 'state', 'work']);
const EXCLUDED_NAMES = new Set(['config.json', 'rules.json', '.DS_Store']);
const EXCLUDED_SUFFIX = /\.(db|db-shm|db-wal|sqlite|sqlite3|log|pid)$/i;
// 密钥文件：遇到即守门失败
const SECRET_FILE = /(^|\/)(\.env(\..+)?|master\.key|[^/]+\.(pem|key|p12|pfx))$/i;
const SECRET_FILE_OK = /(^|\/)\.env\.example$/i;
// 上游内核：包含目录内任何 app/ 路径段；唯一例外是 App 网页资源 mobile/app/www（服务端要按 /mobile/* 提供）
const KERNEL_PATH = /(^|\/)app\//;
const MOBILE_WEB_PATH = /^mobile\/app\/www\//;

// 规则用字符类书写，保证本文件自身不含会触发规则的字面量
const CONTENT_RULES = [
  { name: '私钥', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: 'API key', re: /\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})/ },
  { name: '本机路径', re: /\/Users\/[^\s/]+|\/home\/[A-Za-z_][\w-]*\/|[A-Za-z]:\\Users\\/ }
];
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
export const MAX_RELEASE_ASSET_BYTES = 300 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

const BUILT_IN_RELEASE_NOTES = Object.freeze({
  '2.4.2': [
    '# NoMoTo 控制台 v2.4.2',
    '',
    '相对控制台 v2.4.1 的正式变更说明：',
    '',
    '## 新增',
    '',
    '- 新增服务端官方跨网中转地址固定约束，拒绝篡改官方中转地址并保持既有已绑定设备平滑兼容。',
    '- 优化会话决策卡后台去重与归属分流：普通会话与设计会话选项卡仅留在所属会话内，计划实施中的决策事项进入「待我处理」，完整保留各选项收益代价、其他想法、退回调度与结案操作。',
    '- 移动端网页与跨网通道支持在点对点直连及官方中转模式下下载会话产物，网页端品牌图标同步更新为定稿闭合 O 环标志。',
    '',
    '## 修复',
    '',
    '- 修复本机服务环境下创建设计会话时的认证环境接线与客户端跨网创建异常反馈，避免非幂等创建请求重复触发。',
    '- 修复本地库待办决策卡选项为字符串格式时解析异常、导致网页前端刷新中断的问题。',
    '- 修复网页会话语音录音期间遇会话列表刷新重建后无法停止录音及回填转写文字的问题。',
    '- 修复触屏与折叠外屏网页控制台会话列表刷新冻结、轮询刷新反复弹出软键盘，以及管理后台「平台与模型」修改选项跳回顶部的问题。',
    '- 修复 Antigravity 频限绕行恢复探测误走命令行通道被地区误报卡住的问题，改走 ACP 握手探测后可正常自动回切。',
    '- 修复独立代码审阅结论在长叙述或粘连格式下无法识别导致被静默丢弃的问题，并加固后台测试沙箱隔离与移动端断线重连回归基线。',
  ].join('\n'),
});

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function scanSensitiveText(text, label = '文本') {
  const hits = [];
  const content = String(text ?? '');
  for (const rule of CONTENT_RULES) {
    if (rule.re.test(content)) hits.push(`${label}：${rule.name}`);
  }
  return hits;
}

export function streamFileSha256Sync(filePath, maxBytes = MAX_RELEASE_ASSET_BYTES) {
  const fd = openSync(filePath, 'r');
  try {
    const st = fstatSync(fd);
    if (st.size > maxBytes) {
      throw new ReleaseError(`发布附件超过 300MB 上限：${basename(filePath)}（${st.size} > ${maxBytes}）`, [basename(filePath)]);
    }
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) {
        throw new ReleaseError(`发布附件超过 300MB 上限：${basename(filePath)}（${total} > ${maxBytes}）`, [basename(filePath)]);
      }
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
    return { sha256: hash.digest('hex'), size: total };
  } finally {
    closeSync(fd);
  }
}

export function formatSha256Sums(items) {
  return `${items.map(({ name, sha256: digest }) => `${digest}  ${name}`).join('\n')}\n`;
}

function isText(buffer) {
  return !buffer.subarray(0, 8000).includes(0);
}

function walk(absDir, relDir, out) {
  for (const name of readdirSync(absDir).sort()) {
    const rel = `${relDir}/${name}`;
    const abs = join(absDir, name);
    if (EXCLUDED_SEGMENTS.has(name) || EXCLUDED_NAMES.has(name) || EXCLUDED_SUFFIX.test(name)) continue;
    const st = lstatSync(abs);
    if (st.isDirectory()) walk(abs, rel, out);
    else out.push({ rel, abs, st });
  }
}

export function collectFiles(sourceRoot) {
  const missing = REQUIRED.filter((p) => !existsSync(join(sourceRoot, p)));
  if (missing.length) throw new ReleaseError(`发布源缺少必需内容：${missing.join('、')}`, missing);
  const files = [];
  for (const name of ROOT_FILES) {
    const abs = join(sourceRoot, name);
    if (existsSync(abs)) files.push({ rel: name, abs, st: lstatSync(abs) });
  }
  for (const dir of ROOT_DIRS) {
    const abs = join(sourceRoot, dir);
    if (existsSync(abs)) walk(abs, dir, files);
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return files;
}

export function scanFiles(files) {
  const hits = [];
  for (const file of files) {
    if (file.st.isSymbolicLink()) { hits.push(`${file.rel}：符号链接`); continue; }
    // 先在 App 网页资源目录内剥掉前缀再判：www 里再出现 app/ 段（如 mobile/app/www/app/x.mjs）仍按内核拦。
    if (KERNEL_PATH.test(file.rel.replace(MOBILE_WEB_PATH, ''))) hits.push(`${file.rel}：上游内核文件`);
    if (SECRET_FILE.test(file.rel) && !SECRET_FILE_OK.test(file.rel)) hits.push(`${file.rel}：密钥文件`);
    if (!file.st.isFile() || file.st.size > MAX_SCAN_BYTES) continue;
    const buffer = readFileSync(file.abs);
    if (!isText(buffer)) continue;
    const text = buffer.toString('utf8');
    hits.push(...scanSensitiveText(text, file.rel));
  }
  return hits;
}

function tarHeader(name, size, mode) {
  const header = Buffer.alloc(512);
  let prefix = '';
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const idx = name.slice(0, 156).lastIndexOf('/');
    if (idx < 0 || Buffer.byteLength(name.slice(idx + 1)) > 100) throw new ReleaseError(`路径过长无法打包：${name}`);
    prefix = name.slice(0, idx);
    base = name.slice(idx + 1);
  }
  header.write(base, 0, 100);
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136); // mtime 固定为 0，保证确定性
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  header.write(prefix, 345, 155);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

export function buildTarball(entries, rootName) {
  const chunks = [];
  for (const { rel, data, mode } of entries) {
    chunks.push(tarHeader(`${rootName}/${rel}`, data.length, mode), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function binaryAttachment(kind, filePath, defaultName) {
  if (filePath == null) {
    return { kind, name: defaultName, status: 'pending', sha256: null, size: null };
  }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new ReleaseError(`发布附件路径无效：${kind}`);
  }
  const abs = resolve(filePath);
  if (!existsSync(abs) || lstatSync(abs).isSymbolicLink() || !statSync(abs).isFile() || statSync(abs).size <= 0) {
    throw new ReleaseError(`显式指定的 ${kind} 发布附件不存在、为空或为符号链接：${basename(abs)}`, [basename(abs)]);
  }
  const { sha256: digest, size } = streamFileSha256Sync(abs);
  return { kind, name: basename(abs), status: 'present', sha256: digest, size };
}

function resolveValidatedReleaseNotes({ version, notes = null, notesFile = null, releaseNotes = false, previousTag = null }) {
  if (notes == null && notesFile == null && !releaseNotes) return null;
  let raw = '';
  if (notesFile != null) {
    if (typeof notesFile !== 'string' || !notesFile.trim() || !existsSync(resolve(notesFile))) {
      throw new ReleaseError(`发行说明文件不存在：${String(notesFile)}`);
    }
    raw = readFileSync(resolve(notesFile), 'utf8');
  } else if (notes != null) {
    raw = String(notes);
  } else if (BUILT_IN_RELEASE_NOTES[version]) {
    raw = BUILT_IN_RELEASE_NOTES[version];
  } else {
    throw new ReleaseError(`版本 ${version} 未内置默认发行说明，请通过 --notes 或 --notes-file 提供`);
  }
  try {
    return validateReleaseNotes(raw, { tag: `v${version}`, previousTag });
  } catch (error) {
    throw new ReleaseError(`发行说明校验未通过：${error.message || error}`);
  }
}

export function buildRelease({
  sourceRoot,
  outDir,
  tarball = false,
  apk = null,
  dmg = null,
  sha256sums = false,
  notes = null,
  notesFile = null,
  releaseNotes = false,
  previousTag = null,
} = {}) {
  const root = resolve(sourceRoot);
  const files = collectFiles(root);
  const hits = scanFiles(files);
  if (hits.length) throw new ReleaseError(`发布守门命中 ${hits.length} 处：\n${hits.map((h) => `  - ${h}`).join('\n')}`, hits);

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const name = String(pkg.name || 'release');
  const version = String(pkg.version || '0.0.0');
  const target = resolve(outDir || join(root, 'dist', 'release', `${name}-${version}`));
  if (target === root || root.startsWith(target + sep)) throw new ReleaseError('输出目录不能是发布源或其上级');

  const validatedNotes = resolveValidatedReleaseNotes({ version, notes, notesFile, releaseNotes, previousTag });
  const attachments = [binaryAttachment('apk', apk, 'NoMoTo.apk')];
  if (dmg != null) attachments.push(binaryAttachment('dmg', dmg, 'NoMoTo-macOS-arm64.dmg'));

  const entries = files.map((file) => {
    const data = readFileSync(file.abs);
    const mode = file.st.mode & 0o111 ? 0o755 : 0o644;
    return { rel: file.rel, data, mode, sha256: sha256(data), size: data.length };
  });
  const manifest = {
    name,
    version,
    files: entries.map(({ rel, sha256: digest, size }) => ({ path: rel, sha256: digest, size })),
    attachments
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;

  mkdirSync(dirname(target), { recursive: true });
  const stage = mkdtempSync(join(dirname(target), `.release-stage-${process.pid}-`));
  const backup = `${stage}.old`;
  const tarPath = `${target}.tar.gz`;
  const sumsPath = join(dirname(target), `SHA256SUMS-${version}`);
  const notesPath = validatedNotes ? join(dirname(target), `release-notes-${version}.md`) : null;
  const manifestDigest = sha256(Buffer.from(manifestText));
  try {
    for (const entry of entries) {
      const dest = join(stage, entry.rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.data);
      chmodSync(dest, entry.mode);
    }
    writeFileSync(join(stage, 'manifest.json'), manifestText);
    let tarStage = null;
    let sumsStage = null;
    let notesStage = null;
    if (tarball) {
      const all = [...entries, { rel: 'manifest.json', data: Buffer.from(manifestText), mode: 0o644 }]
        .sort((a, b) => (a.rel < b.rel ? -1 : 1));
      tarStage = `${stage}.tar.gz`;
      writeFileSync(tarStage, buildTarball(all, `${name}-${version}`));
    }
    if (sha256sums) {
      const sumItems = [];
      if (tarStage) {
        sumItems.push({ name: basename(tarPath), sha256: streamFileSha256Sync(tarStage).sha256 });
      }
      sumItems.push({ name: 'manifest.json', sha256: manifestDigest });
      sumsStage = `${stage}.sha256sums`;
      writeFileSync(sumsStage, formatSha256Sums(sumItems));
    }
    if (validatedNotes) {
      notesStage = `${stage}.notes.md`;
      writeFileSync(notesStage, `${validatedNotes.normalized}\n`);
    }
    if (existsSync(target)) renameSync(target, backup);
    renameSync(stage, target);
    if (tarStage) renameSync(tarStage, tarPath);
    if (sumsStage) renameSync(sumsStage, sumsPath);
    if (notesStage && notesPath) renameSync(notesStage, notesPath);
    rmSync(backup, { recursive: true, force: true });
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    rmSync(`${stage}.tar.gz`, { force: true });
    rmSync(`${stage}.sha256sums`, { force: true });
    rmSync(`${stage}.notes.md`, { force: true });
    if (existsSync(backup) && !existsSync(target)) renameSync(backup, target);
    throw error;
  }
  return {
    outDir: target,
    tarball: tarball ? tarPath : null,
    ...(sha256sums ? { sha256sums: sumsPath } : {}),
    ...(notesPath && validatedNotes ? { releaseNotes: notesPath, notesSha256: validatedNotes.sha256 } : {}),
    manifest,
    manifestSha256: manifestDigest,
    fileCount: entries.length
  };
}

const VALUED_FLAGS = new Set(['source', 'out', 'apk', 'dmg', 'notes', 'notes-file', 'previous-tag']);
function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    if (VALUED_FLAGS.has(key)) {
      options[key] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    } else {
      options[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    for (const flag of VALUED_FLAGS) {
      if (options[flag] === true) throw new ReleaseError(`命令行参数 --${flag} 缺少对应值`);
    }
    const result = buildRelease({
      sourceRoot: options.source || resolve(here, '..'),
      outDir: options.out || undefined,
      tarball: Boolean(options.tarball),
      apk: options.apk !== undefined ? options.apk : null,
      dmg: options.dmg !== undefined ? options.dmg : null,
      sha256sums: Boolean(options.sha256sums),
      notes: options.notes !== undefined ? options.notes : null,
      notesFile: options['notes-file'] !== undefined ? options['notes-file'] : null,
      releaseNotes: Boolean(options['release-notes']),
      previousTag: options['previous-tag'] !== undefined ? options['previous-tag'] : null,
    });
    if (options.json) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    else console.log(`发布包已生成：${result.outDir}（${result.fileCount} 个文件，manifest sha256=${result.manifestSha256.slice(0, 12)}）${result.tarball ? `\ntarball：${result.tarball}` : ''}`);
  } catch (error) {
    if (error instanceof ReleaseError) {
      console.error(`发布构建失败：${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
