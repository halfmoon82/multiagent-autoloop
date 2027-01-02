#!/usr/bin/env node
// 原生鸿蒙客户端（HarmonyOS NEXT Stage 工程）两级构建与契约核验脚本：
// 1) --unsigned-verify：合成并核验完整 Stage 构建工作区（包名 cool.autoloop.console.hm、零 MICROPHONE / 零 MANAGE_VPN、
//    零硬编码签名凭据、全部 $profile/$string/$color/$media 资源表、pages/Index.ets Web 挂载页、rawfile/console/* 前端静态资源、
//    ArkTS 模块编译、NomotoSchemeHandler 白名单同构及 NativeCapabilities 顶层主框架守卫 + 默认生物识别 fail-closed）；
//    缺少真机签名 Profile 时打印 SIGNING_PROFILE_PENDING_DEVICE_UDID 并以 exit 0 返回。
// 2) 正式打包（不带 --unsigned-verify）：展开 ~/.config/autoloop/harmony-signing.env 中的 $HOME / ~/ 路径；
//    当签名配置缺失、变量未展开或证书/Profile 文件不存在时显式非零报错退出（绝不静默降级）；
//    签名材料齐备时在项目工作区内临时构建目录合成完整 Hvigor Stage 工程并调用 hvigorw 产出
//    hap/nomoto-harmony-<version>-arm64.hap 及同名 .hap.sha256（全程禁写系统 /tmp，不污染受跟踪 build-profile.json5）。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { deflateSync } from 'node:zlib';
import { desktopDevicePath } from '../desktop/src/device-view.mjs';
import { scanSensitiveText } from './release.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export const EXPECTED_BUNDLE_NAME = 'cool.autoloop.console.hm';
export const ALLOWED_PERMISSIONS = [
  'ohos.permission.INTERNET',
  'ohos.permission.GET_NETWORK_INFO',
  'ohos.permission.ACCESS_BIOMETRIC',
  'ohos.permission.VIBRATE',
];
export const FORBIDDEN_PERMISSION_TOKENS = [
  'ohos.permission.MICROPHONE',
  'ohos.permission.MANAGE_VPN',
];
export const PENDING_UDID_STATUS = 'SIGNING_PROFILE_PENDING_DEVICE_UDID';
export const EXPECTED_PUSH_CLIENT_ID = '6917624813723295469';

// 显式调试构建才开启 ArkWeb CDP 调试（NOMOTO_HARMONY_WEB_DEBUG=1，兼容旧 HARMONY_WEB_DEBUG=1），默认 release 关闭
export function isHarmonyWebDebugEnabled(env = process.env) {
  return String(env?.NOMOTO_HARMONY_WEB_DEBUG ?? '') === '1' || String(env?.HARMONY_WEB_DEBUG ?? '') === '1';
}

function verifyPushClientIdMetadata(moduleJson) {
  const metadata = moduleJson?.module?.metadata;
  const entry = Array.isArray(metadata) ? metadata.find(item => item?.name === 'ohos.client_id') : null;
  if (String(entry?.value ?? '') !== EXPECTED_PUSH_CLIENT_ID) {
    throw new Error(`module.json5 缺少 Push Kit 必需的 ohos.client_id 元数据或值不符（期望 ${EXPECTED_PUSH_CLIENT_ID}）`);
  }
  return EXPECTED_PUSH_CLIENT_ID;
}

export const REQUIRED_HARMONY_FILES = [
  'harmony/AppScope/app.json5',
  'harmony/build-profile.json5',
  'harmony/hvigorfile.ts',
  'harmony/entry/src/main/module.json5',
  'harmony/entry/src/main/ets/EntryAbility.ets',
  'harmony/entry/src/main/ets/ConsoleTabPool.ets',
  'harmony/entry/src/main/ets/NomotoSchemeHandler.ets',
  'harmony/entry/src/main/ets/HarmonyTunnelClient.ets',
  'harmony/entry/src/main/ets/NativeCapabilities.ets',
  'harmony/entry/src/main/resources/rawfile/shell.html',
  'harmony/entry/src/main/resources/rawfile/shell.css',
  'harmony/entry/src/main/resources/rawfile/shell.mjs',
];

const SIGNING_PATH_KEYS = new Set([
  'HARMONY_PROFILE_P7B',
  'HARMONY_STORE_FILE',
  'HARMONY_CERT_FILE',
  'HARMONY_HVIGORW',
]);

// 轻量确定性 JSON5 解析：安全跳过字符串字面量，剥离 // 与 /* */ 注释及尾逗号后交给 JSON.parse
export function parseJson5(source) {
  const text = String(source ?? '');
  let out = '';
  let inString = false;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(withoutTrailingCommas);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

// 生成确定性合法 16x16 RGBA PNG（NoMoTo 主色 #157A65），供 Hvigor 资源编译器打包 $media:app_icon，零二进制入库
export function buildDeterministicAppIconPng() {
  const width = 16;
  const height = 16;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = 0x15;
      raw[px + 1] = 0x7a;
      raw[px + 2] = 0x65;
      raw[px + 3] = 0xff;
    }
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// 品牌图标：取 Android/控制台同源的 mobile/app/www/icon.svg 里内嵌的 PNG，避免鸿蒙包用占位色块（用户实测发现 logo 被换掉）
export function loadBrandIconPng(repoRoot = DEFAULT_REPO_ROOT) {
  const harmonyIcon = path.join(repoRoot, 'harmony/AppScope/resources/base/media/app_icon.png');
  if (existsSync(harmonyIcon)) return readFileSync(harmonyIcon);
  const svg = readFileSync(path.join(repoRoot, 'mobile/app/www/icon.svg'), 'utf8');
  const m = /href="data:image\/png;base64,([A-Za-z0-9+/=]+)"/.exec(svg);
  if (!m) throw new Error('mobile/app/www/icon.svg 中未找到内嵌 PNG，无法生成鸿蒙应用图标');
  const png = Buffer.from(m[1], 'base64');
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('icon.svg 内嵌数据不是合法 PNG');
  return png;
}

function parseImportBindings(clause, rhsExpr) {
  const bindings = [];
  const trimmed = String(clause).trim();
  const braceMatch = /\{([^}]*)\}/.exec(trimmed);
  const beforeBrace = (braceMatch ? trimmed.slice(0, braceMatch.index) : trimmed).replace(/,\s*$/, '').trim();
  if (beforeBrace && !beforeBrace.startsWith('*')) {
    bindings.push({ localName: beforeBrace, importedName: 'default' });
  }
  if (braceMatch) {
    for (const rawPart of braceMatch[1].split(',')) {
      const part = rawPart.trim();
      if (!part) continue;
      const aliasParts = part.split(/\s+as\s+/);
      const importedName = aliasParts[0].trim();
      const localName = (aliasParts[1] || aliasParts[0]).trim();
      if (localName) bindings.push({ localName, importedName });
    }
  }
  if (!rhsExpr) {
    return bindings.map(({ localName }) => {
      const isClassLike = /^[A-Z]/.test(localName);
      return `const ${localName} = ${isClassLike ? 'class {}' : '{}'};`;
    }).join(' ');
  }
  return bindings.map(({ localName }) => `const ${localName} = ${rhsExpr};`).join(' ');
}

export function stubHarmonyHostImports(jsSource) {
  return jsSource.replace(
    /^\s*import\s+([\s\S]+?)\s+from\s+['"](?:@kit\.[^'"]+|@ohos\/[^'"]+)['"];?\s*$/gm,
    (_full, clause) => parseImportBindings(clause),
  );
}

function rewriteRelativeArkTsImports(jsSource, filename, repoRoot) {
  const baseDir = path.dirname(path.isAbsolute(filename) ? filename : path.join(repoRoot, filename));
  return jsSource.replace(
    /^\s*import\s+([\s\S]+?)\s+from\s+['"](\.\/[^'"]+)['"];?\s*$/gm,
    (full, clause, relSpec) => {
      const candidate = relSpec.endsWith('.ets')
        ? path.resolve(baseDir, relSpec)
        : path.resolve(baseDir, `${relSpec}.ets`);
      if (!existsSync(candidate)) return full;
      const depRunnable = compileArkTsSource(readFileSync(candidate, 'utf8'), candidate, { repoRoot });
      const depUrl = `data:text/javascript;base64,${Buffer.from(depRunnable, 'utf8').toString('base64')}`;
      return `import ${String(clause).replace(/\s+/g, ' ').trim()} from '${depUrl}';`;
    },
  );
}

function neutralizeArkTsLiteralsAndComments(rawSource) {
  const src = String(rawSource ?? '');
  let out = '';
  let i = 0;
  let expectExpr = true;
  const templateBraceDepthStack = [];

  const updateExpectExprForChar = ch => {
    if (/\s/.test(ch)) return;
    if ('([{,;:?=+-*%&|^~!<>'.includes(ch)) {
      expectExpr = true;
    } else if (')]}'.includes(ch)) {
      expectExpr = false;
    }
  };

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += '""';
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (src[i] === '\n') out += '\n';
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      expectExpr = false;
      continue;
    }
    if (ch === '`') {
      out += '""';
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          out += ' + (';
          templateBraceDepthStack.push(0);
          expectExpr = true;
          i += 2;
          break;
        }
        if (src[i] === '\n') out += '\n';
        if (src[i] === '`') {
          i += 1;
          expectExpr = false;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (templateBraceDepthStack.length > 0 && ch === '{') {
      templateBraceDepthStack[templateBraceDepthStack.length - 1] += 1;
      out += ch;
      updateExpectExprForChar(ch);
      i += 1;
      continue;
    }
    if (templateBraceDepthStack.length > 0 && ch === '}') {
      const topIdx = templateBraceDepthStack.length - 1;
      if (templateBraceDepthStack[topIdx] > 0) {
        templateBraceDepthStack[topIdx] -= 1;
        out += ch;
        updateExpectExprForChar(ch);
        i += 1;
        continue;
      }
      templateBraceDepthStack.pop();
      out += ') + ""';
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          out += ' + (';
          templateBraceDepthStack.push(0);
          expectExpr = true;
          i += 2;
          break;
        }
        if (src[i] === '\n') out += '\n';
        if (src[i] === '`') {
          i += 1;
          expectExpr = false;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && expectExpr && next !== '/' && next !== '*') {
      out += '/rx/';
      i += 1;
      let inCharClass = false;
      while (i < src.length && src[i] !== '\n') {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '[') inCharClass = true;
        else if (src[i] === ']' && inCharClass) inCharClass = false;
        else if (src[i] === '/' && !inCharClass) {
          i += 1;
          while (i < src.length && /[gimsuy]/.test(src[i])) i += 1;
          break;
        }
        i += 1;
      }
      expectExpr = false;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let ident = '';
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) {
        ident += src[i];
        i += 1;
      }
      out += ident;
      expectExpr = ['return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'new', 'await', 'yield'].includes(ident);
      continue;
    }

    out += ch;
    updateExpectExprForChar(ch);
    i += 1;
  }
  return out;
}

const ARKTS_STRICT_FORBIDDEN_RULES = [
  { id: 'arkts-no-any-unknown', pattern: /\b(?:unknown|any)\b/, reason: '禁止使用 any 或 unknown 类型' },
  { id: 'arkts-no-spread', pattern: /\.\.\./, reason: '禁止对象/数组展开与剩余参数 (...)' },
  { id: 'arkts-no-globalthis', pattern: /\bglobalThis\b/, reason: '禁止访问 globalThis' },
  {
    id: 'arkts-no-non-arkts-globals',
    pattern: /\b(?:fetch|Response|RequestInit|RequestInfo|BodyInit|AbortController|AbortSignal|TextEncoder|TextDecoder|URL|URLSearchParams|WeakSet|WeakMap|Buffer|process|Symbol|Reflect|Proxy)\b/,
    reason: '禁止在 Stage ArkTS 中引用非鸿蒙全局浏览器/Node 对象',
  },
  {
    id: 'arkts-no-utility-types',
    pattern: /\b(?:ReturnType|Parameters|Partial|Required|Readonly|Pick|Omit|Exclude|Extract|NonNullable|Awaited|InstanceType|ConstructorParameters)\s*</,
    reason: '禁止使用受限 TypeScript 工具类型（ReturnType/Parameters/Partial 等）',
  },
  {
    id: 'arkts-no-type-query',
    pattern: /(?:(?::\s*|as\s+|<\s*|(?<!\|)\|(?!\|)\s*|(?<!&)&(?!&)\s*|type\s+[A-Za-z0-9_]+\s*=\s*)typeof\s+[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\b(?!\s*(?:\?\.|\.|[!=]==?|\(|\[)))/,
    reason: '禁止在类型位置使用 typeof 类型查询',
  },
  { id: 'arkts-no-as-const', pattern: /\bas\s+const\b/, reason: '禁止使用 as const 断言' },
  { id: 'arkts-no-keyof', pattern: /\bkeyof\b/, reason: '禁止使用 keyof 操作符' },
  { id: 'arkts-no-nested-funcs', pattern: /^[ \t]+(?:async\s+)?function\s+\w+/m, reason: '禁止在函数/方法内部声明嵌套 function（改用 const 箭头函数）' },
  { id: 'arkts-no-var', pattern: /\bvar\b/, reason: '禁止使用 var 声明' },
  {
    id: 'arkts-no-destruct-decls',
    pattern: /\b(?:const|let)\s*[\[{]|\bfor\s*\(\s*(?:const|let)\s*[\[{]|\bfunction(?:\s+[A-Za-z0-9_$]+)?\s*\((?:[^(),]*,)*\s*[\[{]|\((?:[^(),]*,)*\s*[\[{][^()]*\)\s*(?::[^=]+)?=>/,
    reason: '禁止对象或数组解构赋值/解构形参',
  },
  { id: 'arkts-no-ctor-signatures-types', pattern: /\bnew\s*\([^)]*\)\s*=>/, reason: '禁止在类型或接口中使用构造签名 new () => T' },
  {
    id: 'arkts-no-intersection-types',
    pattern: /[A-Za-z0-9_>\]]\s*&\s*(?:[A-Z][A-Za-z0-9_]*|\{)/,
    reason: '禁止交叉类型 A & B',
  },
  {
    id: 'arkts-no-obj-literals-as-types',
    pattern: /<\s*\{|\bas\s+\{|\)\s*:\s*\{|:\s*\{[^{}]*(?:\?:|;)|:\s*\{\s*[A-Za-z0-9_]+\s*\??:\s*(?:string|number|boolean|void|Object|object|Uint8Array|ArrayBuffer|RegExp|Array|Record|Map|Set|Promise)\b/,
    reason: '禁止匿名内联对象字面量类型，必须声明具名 interface 或 class',
  },
  {
    id: 'arkts-no-tuple-types',
    pattern: /Array\s*<\s*\[|(?:type\s+[A-Za-z0-9_]+\s*=|\)\s*:|\b(?:const|let)\s+[A-Za-z0-9_]+\s*:)\s*\[(?:string|number|boolean|Object|object|Uint8Array|ArrayBuffer|RegExp|[A-Z][A-Za-z0-9_]*)\s*,/,
    reason: '禁止元组类型，必须使用具名 interface',
  },
  {
    id: 'arkts-no-in-delete-stdlib',
    pattern: /(?<!\.)\bdelete\b|\bin\b|\bObject\.(?:assign|entries|fromEntries|defineProperty|getOwnPropertyDescriptor|setPrototypeOf)\b|\.(?:call|apply)\s*\(/,
    reason: '禁止 in/delete 操作符与受限 Object/Function 动态方法',
  },
];

export function verifyArkTsStrictSubset(rawSource, filename = 'module.ets') {
  const sanitized = neutralizeArkTsLiteralsAndComments(rawSource);
  for (const rule of ARKTS_STRICT_FORBIDDEN_RULES) {
    const match = rule.pattern.exec(sanitized);
    if (match) {
      const prefix = sanitized.slice(0, match.index);
      const lineNo = prefix.split('\n').length;
      throw new Error(`ArkTS 严格模式禁止 [${rule.id}] (${filename}:${lineNo}): ${rule.reason} -> "${match[0].trim()}"`);
    }
  }
  verifyArkTsNoNamespaceAsObject(rawSource, filename);
  return true;
}

function extractKitNamespaceBindings(rawSource) {
  const names = new Set();
  const importRe = /^\s*import\s+(?!type\b)([\s\S]+?)\s+from\s+['"](?:@kit\.[^'"]+|@ohos\/[^'"]+)['"];?\s*$/gm;
  for (const match of String(rawSource ?? '').matchAll(importRe)) {
    const clause = match[1];
    const openBrace = clause.indexOf('{');
    const closeBrace = clause.lastIndexOf('}');
    if (openBrace < 0 || closeBrace <= openBrace) continue;
    for (const part of clause.slice(openBrace + 1, closeBrace).split(',')) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith('type ')) continue;
      const bits = trimmed.split(/\s+as\s+/);
      const localName = (bits[1] || bits[0]).trim();
      if (/^[a-z_$][A-Za-z0-9_$]*$/.test(localName)) names.add(localName);
    }
  }
  return [...names];
}

// hvigor 真实编译器报 arkts-no-ns-as-obj：@kit.* 导入的命名空间不能作为值赋给变量、参与 ?? 回退或当参数传递，
// 只允许直接做静态成员/类型访问（如 notificationManager.requestEnableNotification(...)）。
export function verifyArkTsNoNamespaceAsObject(rawSource, filename = 'module.ets') {
  const namespaces = extractKitNamespaceBindings(rawSource);
  if (namespaces.length === 0) return true;
  const withoutImports = String(rawSource ?? '')
    .replace(/^\s*import[\s\S]+?from\s+['"][^'"]+['"];?(?=[ \t]*(?:\r?\n|$))/gm, m => m.replace(/[^\n]/g, ' '));
  const sanitized = neutralizeArkTsLiteralsAndComments(withoutImports);
  for (const ns of namespaces) {
    const pattern = new RegExp(`(?<![.\\w$])${ns}(?![\\w$])(?!\\s*[.:])`);
    const match = pattern.exec(sanitized);
    if (match) {
      const lineNo = sanitized.slice(0, match.index).split('\n').length;
      throw new Error(`ArkTS 严格模式禁止 [arkts-no-ns-as-obj] (${filename}:${lineNo}): 禁止把 Kit 命名空间 ${ns} 当对象使用，请直接调用 ${ns}.<method>(...) 或用类实例适配器包装直接调用`);
    }
  }
  return true;
}

function findMatchingBrace(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractTopLevelMemberNames(body) {
  const names = new Set();
  let depth = 0;
  let current = '';
  const flush = () => {
    const stmt = current.trim();
    current = '';
    if (!stmt) return;
    const match = /^(?:(?:public|private|protected|readonly|static|async|abstract|declare|override)\s+)*(?:get\s+|set\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\??\s*(?=[:(=])/.exec(stmt);
    if (match && match[1] !== 'constructor') names.add(match[1]);
  };
  for (const ch of body) {
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    if ((ch === ';' || ch === '\n') && depth === 0) flush();
    else current += ch;
  }
  flush();
  return names;
}

function collectLocalInterfaces(sanitized) {
  const interfaces = new Map();
  const re = /(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+extends\s+[^{]+)?\s*\{/g;
  for (const match of sanitized.matchAll(re)) {
    const openIdx = match.index + match[0].lastIndexOf('{');
    const closeIdx = findMatchingBrace(sanitized, openIdx);
    if (closeIdx > openIdx) interfaces.set(match[1], sanitized.slice(openIdx + 1, closeIdx));
  }
  return interfaces;
}

function collectRelativeImportedInterfaces(filename, repoRoot) {
  const resolvedFile = path.isAbsolute(filename) ? filename : path.join(repoRoot, filename);
  const baseDir = path.dirname(resolvedFile);
  const imported = new Map();
  const rawSource = readFileSync(resolvedFile, 'utf8');
  const importRe = /^\s*import\s+(?!type\b)([\s\S]+?)\s+from\s+['"](\.\/[^'"]+)['"];?\s*$/gm;
  for (const match of rawSource.matchAll(importRe)) {
    const spec = match[2];
    const depPath = spec.endsWith('.ets') ? path.resolve(baseDir, spec) : path.resolve(baseDir, `${spec}.ets`);
    if (!existsSync(depPath)) continue;
    const depSanitized = neutralizeArkTsLiteralsAndComments(readFileSync(depPath, 'utf8'));
    for (const [name, body] of collectLocalInterfaces(depSanitized)) {
      imported.set(name, body);
    }
  }
  return imported;
}

// 轻量类型契约守门：stripTypeScriptTypes + vm.Script 不做类型检查，类 implements 接口漏声明可选字段
// （如 NativeDepsHolder 漏 notificationApi）会在 hvigor 真机编译才暴露，这里提前拦截。
export function verifyArkTsImplementsContract(rawSource, filename = 'module.ets', { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const sanitized = neutralizeArkTsLiteralsAndComments(rawSource);
  const localInterfaces = collectLocalInterfaces(sanitized);
  const classRe = /\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+extends\s+[^{]+?)?\s+implements\s+([^{]+)\{/g;
  let importedInterfaces = null;
  for (const match of sanitized.matchAll(classRe)) {
    const className = match[1];
    const openIdx = match.index + match[0].lastIndexOf('{');
    const closeIdx = findMatchingBrace(sanitized, openIdx);
    if (closeIdx <= openIdx) continue;
    const classMembers = extractTopLevelMemberNames(sanitized.slice(openIdx + 1, closeIdx));
    const ifaceNames = match[2].split(',').map(item => item.trim().split('<')[0].trim()).filter(Boolean);
    for (const ifaceName of ifaceNames) {
      let ifaceBody = localInterfaces.get(ifaceName);
      if (!ifaceBody) {
        if (!importedInterfaces) importedInterfaces = collectRelativeImportedInterfaces(filename, repoRoot);
        ifaceBody = importedInterfaces.get(ifaceName);
      }
      if (!ifaceBody) continue;
      for (const member of extractTopLevelMemberNames(ifaceBody)) {
        if (!classMembers.has(member)) {
          const lineNo = sanitized.slice(0, match.index).split('\n').length;
          throw new Error(`ArkTS implements 契约缺字段 [arkts-implements-missing-member] (${filename}:${lineNo}): class ${className} implements ${ifaceName} 缺少成员 "${member}"`);
        }
      }
    }
  }
  return true;
}

export function compileArkTsSource(rawSource, filename = 'module.ets', { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  if (String(filename).endsWith('.ets')) {
    verifyArkTsStrictSubset(rawSource, filename);
  }
  const stripped = stripTypeScriptTypes(rawSource, { mode: 'strip' });
  const hostStubbed = stubHarmonyHostImports(stripped);
  const resolvedFilename = filename.includes('/') ? filename : path.join('harmony/entry/src/main/ets', filename);
  const runnable = rewriteRelativeArkTsImports(hostStubbed, resolvedFilename, repoRoot);

  // 语法探针：将 ESM import/export 归一化为普通声明语句交给 vm.Script 做严格 JS 语法校验
  const syntaxProbe = runnable
    .replace(/^\s*import\s+([\s\S]+?)\s+from\s+['"][^'"]+['"];?\s*$/gm, (_m, clause) => parseImportBindings(clause, '({})'))
    .replace(/^\s*export\s+default\s+/gm, 'const __default_export__ = ')
    .replace(/^\s*export\s+(async\s+function|function|class|const|let)\s+/gm, '$1 ')
    .replace(/^\s*export\s+\{[^}]*\};?\s*$/gm, '');
  new vm.Script(syntaxProbe, { filename });
  return runnable;
}

async function importCompiledArkTs(rawSource, filename, repoRoot = DEFAULT_REPO_ROOT) {
  const runnable = compileArkTsSource(rawSource, filename, { repoRoot });
  const b64 = Buffer.from(runnable, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${b64}`);
}

export function expandEnvValue(rawVal, key, homeDir) {
  let expanded = String(rawVal ?? '');
  if (expanded === '~') {
    expanded = homeDir;
  } else if (expanded.startsWith('~/')) {
    expanded = path.join(homeDir, expanded.slice(2));
  }
  expanded = expanded
    .replace(/\$HOME(?=\/|$)/g, homeDir)
    .replace(/\$\{HOME\}/g, homeDir);

  if (SIGNING_PATH_KEYS.has(key) && /\$[A-Za-z_{]/.test(expanded)) {
    throw new Error(`harmony-signing.env 包含未展开的变量: ${key}=${rawVal}`);
  }
  return expanded;
}

export function parseEnvFile(filePath, { homeDir = process.env.HOME || homedir() } = {}) {
  if (!filePath || !existsSync(filePath)) return null;
  const env = {};
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const unquoted = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    env[key] = expandEnvValue(unquoted, key, homeDir);
  }
  return env;
}

function copyPublicConsoleAssets(publicDir, targetConsoleDir) {
  const allowedExts = new Set(['.html', '.mjs', '.css', '.svg']);
  mkdirSync(targetConsoleDir, { recursive: true });
  if (!existsSync(publicDir)) return;
  for (const entry of readdirSync(publicDir, { withFileTypes: true })) {
    const srcPath = path.join(publicDir, entry.name);
    const dstPath = path.join(targetConsoleDir, entry.name);
    if (entry.isDirectory()) {
      copyPublicConsoleAssets(srcPath, dstPath);
    } else if (entry.isFile() && allowedExts.has(path.extname(entry.name).toLowerCase())) {
      cpSync(srcPath, dstPath);
    }
  }
}


// 控制台前端的依赖解析：与 src/server.mjs 的静态路由同一套映射——
//   /mobile/src/**   -> 仓库 mobile/src/**
//   /mobile/**       -> 仓库 mobile/app/www/**（含 /mobile/pages/**）
//   其余 /**         -> 仓库 public/**
// 真机实测：app.mjs 从 /mobile/src/core/*.mjs 导入，鸿蒙包没带这些文件 => 导入 404 => 整个脚本不执行 => 页面所有按钮失效。
export function resolveConsoleAssetSource(urlPath, repoRoot = DEFAULT_REPO_ROOT) {
  const clean = urlPath.replace(/[?#].*$/, '');
  if (clean.includes('..')) return null;
  if (clean.startsWith('/mobile/src/')) return path.join(repoRoot, 'mobile', clean.slice('/mobile/'.length));
  if (clean.startsWith('/mobile/')) return path.join(repoRoot, 'mobile', 'app', 'www', clean.slice('/mobile/'.length));
  return path.join(repoRoot, 'public', clean.slice(1));
}

const CONSOLE_ASSET_EXTS = new Set(['.html', '.mjs', '.css', '.svg']);

export function listLocalReferences(source, ext) {
  const refs = new Set();
  const add = spec => {
    if (!spec || /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(spec)) return;
    refs.add(spec);
  };
  if (ext === '.mjs') {
    for (const m of source.matchAll(/(?:^|[;\s}])(?:import|export)\s[^'";]*?from\s*['"]([^'"]+)['"]/g)) add(m[1]);
    for (const m of source.matchAll(/(?:^|[;\s}])import\s*['"]([^'"]+)['"]/g)) add(m[1]);
    for (const m of source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) add(m[1]);
  } else if (ext === '.html') {
    for (const m of source.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/g)) add(m[1]);
  } else if (ext === '.css') {
    for (const m of source.matchAll(/@import\s+(?:url\()?['"]?([^'")\s;]+)/g)) add(m[1]);
  }
  return [...refs].filter(r => r.startsWith('/') || r.startsWith('./') || r.startsWith('../'));
}

// 从 index.html 出发爬取本地依赖并按服务器规则拷进 rawfile/console；解析不到的依赖直接报错，不再静默漏文件。
export function bundleConsoleDependencies({ repoRoot = DEFAULT_REPO_ROOT, consoleDir }) {
  const copied = [];
  const missing = [];
  const queue = ['/index.html'];
  const seen = new Set();
  while (queue.length) {
    const urlPath = queue.shift();
    if (seen.has(urlPath)) continue;
    seen.add(urlPath);
    const ext = path.extname(urlPath).toLowerCase();
    if (!CONSOLE_ASSET_EXTS.has(ext)) continue; // 图片/清单等不在鸿蒙静态白名单内，不属于脚本依赖
    const target = path.join(consoleDir, urlPath.slice(1));
    let file = target;
    if (!existsSync(target)) {
      const src = resolveConsoleAssetSource(urlPath, repoRoot);
      if (!src || !existsSync(src) || !statSync(src).isFile()) { missing.push(urlPath); continue; }
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(src, target);
      copied.push(urlPath);
    }
    for (const ref of listLocalReferences(readFileSync(file, 'utf8'), ext)) {
      const next = ref.startsWith('/') ? ref : path.posix.normalize(path.posix.join(path.posix.dirname(urlPath), ref));
      queue.push(next.replace(/[?#].*$/, ''));
    }
  }
  if (missing.length) throw new Error(`控制台前端依赖在仓库中找不到（会导致页面脚本整体失效）: ${missing.join(', ')}`);
  return { copied, scanned: seen.size };
}

export function buildIndexPageArkTs({ webDebugging = isHarmonyWebDebugEnabled() } = {}) {
  return [
    `// HarmonyOS NEXT Stage 主页面（由 scripts/build-harmony.mjs 在打包工作区合成）：`,
    `// 顶层 Web 承载 rawfile/shell.html 并注册 window.nomotoHarmonyShell，下方 Stack 保活挂载多控制台独立分区 ArkWeb 实例。`,
    `import { CustomContentDialog } from '@kit.ArkUI';`,
    `import { common } from '@kit.AbilityKit';`,
    `import { webview } from '@kit.ArkWeb';`,
    `import { picker } from '@kit.CoreFileKit';`,
    `import { getActiveHarmonyStageRuntime } from '../EntryAbility';`,
    `import { isNativeArkWebController } from '../ConsoleTabPool';`,
    `import { getHarmonyQueryParam } from '../HarmonyTunnelClient';`,
    `import { setHarmonyActiveConsoleProvider } from '../NomotoSchemeHandler';`,
    `import { setHarmonyShareContextProvider } from '../NativeCapabilities';`,
    `import type { ArtifactDownloadProgressEvent, ArtifactOpenResult } from '../NativeCapabilities';`,
    `import type { ConsoleTabState } from '../ConsoleTabPool';`,
    ``,
    `@Entry`,
    `@Component`,
    `struct Index {`,
    `  @State hotTabs: ConsoleTabState[] = [];`,
    `  @State activeConsoleId: string = '';`,
    `  @State failedConsoleId: string = '';`,
    `  @State loadErrorText: string = '';`,
    `  @State shellHeight: number | string = '100%';`,
    `  @State fontScalePercent: number = 100;`,
    `  @State downloadProgress: ArtifactDownloadProgressEvent | null = null;`,
    `  @State downloadOpenHint: string = '';`,
    `  private lastDownloadProgressKey: string = '';`,
    `  @State promptMessage: string = '';`,
    `  @State promptValue: string = '';`,
    `  private fallbackWebController: webview.WebviewController = new webview.WebviewController();`,
    `  private unsubscribeState?: () => void;`,
    `  private promptResult: JsResult | null = null;`,
    `  private promptDialogController: CustomDialogController = new CustomDialogController({`,
    `    builder: CustomContentDialog({`,
    `      primaryTitle: '请输入',`,
    `      contentBuilder: () => { this.buildPromptContent(); },`,
    `      buttons: [`,
    `        { value: '取消', action: () => { this.promptResult?.handleCancel(); this.promptResult = null; this.promptDialogController.close(); } },`,
    `        { value: '确定', action: () => { this.promptResult?.handlePromptConfirm(this.promptValue); this.promptResult = null; this.promptDialogController.close(); } },`,
    `      ],`,
    `    }),`,
    `    onWillDismiss: (action: DismissDialogAction) => {`,
    `      this.promptResult?.handleCancel();`,
    `      this.promptResult = null;`,
    `      action.dismiss();`,
    `    },`,
    `  });`,
    ``,
    `  @Builder`,
    `  private buildPromptContent(): void {`,
    `    Column({ space: 12 }) {`,
    `      Text(this.promptMessage).fontSize(16).width('100%')`,
    `      TextInput({ text: this.promptValue })`,
    `        .onChange((value: string) => { this.promptValue = value; })`,
    `        .defaultFocus(true)`,
    `        .width('100%')`,
    `    }.width('100%')`,
    `  }`,
    ``,
    `  private showConfirm(message: string, result: JsResult, leavePage: boolean = false): void {`,
    `    let completed = false;`,
    `    this.getUIContext().showAlertDialog({`,
    `      message: message || (leavePage ? '离开此页面？' : ''),`,
    `      autoCancel: false,`,
    `      primaryButton: { value: leavePage ? '留下' : '取消', action: () => { if (!completed) { completed = true; result.handleCancel(); } } },`,
    `      secondaryButton: { value: leavePage ? '离开' : '确定', action: () => { if (!completed) { completed = true; result.handleConfirm(); } } },`,
    `      cancel: () => { if (!completed) { completed = true; result.handleCancel(); } },`,
    `    });`,
    `  }`,
    ``,
    `  private showAlert(message: string, result: JsResult): void {`,
    `    let completed = false;`,
    `    this.getUIContext().showAlertDialog({`,
    `      message: message,`,
    `      confirm: { value: '知道了', action: () => { if (!completed) { completed = true; result.handleConfirm(); } } },`,
    `      cancel: () => { if (!completed) { completed = true; result.handleCancel(); } },`,
    `    });`,
    `  }`,
    ``,
    `  private showPrompt(message: string, value: string, result: JsResult): void {`,
    `    if (this.promptResult) {`,
    `      result.handleCancel();`,
    `      return;`,
    `    }`,
    `    this.promptMessage = message;`,
    `    this.promptValue = value;`,
    `    this.promptResult = result;`,
    `    this.promptDialogController.open();`,
    `  }`,
    ``,
    `  private resolveShellController(): webview.WebviewController {`,
    `    const rt = getActiveHarmonyStageRuntime();`,
    `    if (!rt) return this.fallbackWebController;`,
    `    const ctrl = rt.getShellWebController();`,
    `    if (isNativeArkWebController(ctrl)) {`,
    `      return ctrl as webview.WebviewController;`,
    `    }`,
    `    return this.fallbackWebController;`,
    `  }`,
    ``,
    `  private resolveTabController(tab: ConsoleTabState): webview.WebviewController {`,
    `    if (tab.controller && isNativeArkWebController(tab.controller)) {`,
    `      return tab.controller as webview.WebviewController;`,
    `    }`,
    `    return this.fallbackWebController;`,
    `  }`,
    ``,
    `  private formatDownloadBytes(bytes: number): string {`,
    `    const n = Number(bytes);`,
    `    if (!Number.isFinite(n) || n <= 0) return '0 B';`,
    `    if (n < 1024) return \`\${Math.round(n)} B\`;`,
    `    const units: string[] = ['KB', 'MB', 'GB'];`,
    `    let v = n / 1024;`,
    `    let i = 0;`,
    `    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }`,
    `    return \`\${v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\\.0$/, '')} \${units[i]}\`;`,
    `  }`,
    ``,
    `  private formatDownloadTitle(ev: ArtifactDownloadProgressEvent): string {`,
    `    if (ev.phase === 'done') return '已保存到系统「下载」目录';`,
    `    if (ev.phase === 'saving') return '正在写入系统「下载」目录…';`,
    `    if (ev.phase === 'error') {`,
    `      return ev.error === 'SAVE_ARTIFACT_CANCELLED' ? '已取消保存，可点击重试' : '下载失败，请点击重试';`,
    `    }`,
    `    return '正在下载到「下载」目录';`,
    `  }`,
    ``,
    `  private formatDownloadMeta(ev: ArtifactDownloadProgressEvent): string {`,
    `    if (ev.phase === 'error') {`,
    `      if (ev.error === 'SAVE_ARTIFACT_CANCELLED') return '保存权限已取消，点右侧重试即可继续';`,
    `      return ev.error ? String(ev.error) : '下载中断，请重试';`,
    `    }`,
    `    if (ev.phase === 'done') {`,
    `      return ev.totalBytes > 0 ? \`已完成 · \${this.formatDownloadBytes(ev.totalBytes)}\` : '已完成';`,
    `    }`,
    `    const loaded = this.formatDownloadBytes(ev.loadedBytes);`,
    `    const total = ev.totalBytes > 0 ? this.formatDownloadBytes(ev.totalBytes) : '计算中';`,
    `    const pct = Math.max(0, Math.min(100, Math.round(ev.percent || 0)));`,
    `    return \`\${pct}% · \${loaded} / \${total}\`;`,
    `  }`,
    ``,
    `  private startArtifactDownload(consoleId: string, sessionId: string, relPath: string): void {`,
    `    const rt = getActiveHarmonyStageRuntime();`,
    `    if (!rt || !consoleId || !sessionId || !relPath) return;`,
    `    void rt.getShellBridge().downloadArtifact(consoleId, { sessionId: sessionId, path: relPath }).catch(() => {});`,
    `  }`,
    ``,
    `  private syncFromRuntime(): void {`,
    `    const rt = getActiveHarmonyStageRuntime();`,
    `    if (!rt) return;`,
    `    this.hotTabs = rt.getTabPool().listTabs().filter((item: ConsoleTabState) => item.hot);`,
    `    this.activeConsoleId = rt.getTabPool().getActiveConsoleId() ?? '';`,
    `    this.shellHeight = rt.getShellBarHeightVp();`,
    `    this.downloadProgress = rt.getLatestDownloadProgress();`,
    `    const nextProgressKey = this.downloadProgress ? \`\${this.downloadProgress.downloadId}:\${this.downloadProgress.phase}\` : '';`,
    `    if (nextProgressKey !== this.lastDownloadProgressKey) {`,
    `      this.lastDownloadProgressKey = nextProgressKey;`,
    `      this.downloadOpenHint = '';`,
    `    }`,
    `    this.fontScalePercent = Math.round((rt.getNativeBridge().getFontScale() || 1) * 100);`,
    `  }`,
    ``,
    `  aboutToAppear(): void {`,
    ...(webDebugging === true ? [`    webview.WebviewController.setWebDebuggingAccess(true); // 仅显式调试构建（NOMOTO_HARMONY_WEB_DEBUG=1），默认 release 关闭`] : []),
    `    setHarmonyActiveConsoleProvider(() => {`,
    `      const current = getActiveHarmonyStageRuntime();`,
    `      return current ? (current.getTabPool().getActiveConsoleId() ?? '') : '';`,
    `    });`,
    `    setHarmonyShareContextProvider(() => {`,
    `      try {`,
    `        return this.getUIContext().getHostContext() as common.UIAbilityContext;`,
    `      } catch {`,
    `        return undefined;`,
    `      }`,
    `    });`,
    `    this.syncFromRuntime();`,
    `    const rt = getActiveHarmonyStageRuntime();`,
    `    if (rt) {`,
    `      this.unsubscribeState = rt.subscribeState(() => {`,
    `        this.syncFromRuntime();`,
    `      });`,
    `    }`,
    `  }`,
    ``,
    `  aboutToDisappear(): void {`,
    `    setHarmonyActiveConsoleProvider(null);`,
    `    setHarmonyShareContextProvider(null);`,
    `    if (this.unsubscribeState) {`,
    `      this.unsubscribeState();`,
    `      this.unsubscribeState = undefined;`,
    `    }`,
    `  }`,
    ``,
    `  build() {`,
    `    Column() {`,
    `      Web({`,
    `        src: $rawfile('shell.html'),`,
    `        controller: this.resolveShellController(),`,
    `      })`,
    `        .javaScriptAccess(true)`,
    `        .textZoomRatio(this.fontScalePercent)`,
    `        .domStorageAccess(true)`,
    `        .fileAccess(false)`,
    `        .onConfirm((event) => {`,
    `          this.showConfirm(String(event?.message ?? ''), event.result);`,
    `          return true;`,
    `        })`,
    `        .onBeforeUnload((event) => {`,
    `          this.showConfirm(String(event?.message ?? ''), event.result, true);`,
    `          return true;`,
    `        })`,
    `        .onAlert((event) => {`,
    `          this.showAlert(String(event?.message ?? ''), event.result);`,
    `          return true;`,
    `        })`,
    `        .onPrompt((event) => {`,
    `          this.showPrompt(String(event?.message ?? ''), String(event?.value ?? ''), event.result);`,
    `          return true;`,
    `        })`,
    `        .onShowFileSelector((event) => {`,
    `          const context = this.getUIContext().getHostContext() as common.UIAbilityContext;`,
    `          const docPicker = new picker.DocumentViewPicker(context);`,
    `          const options = new picker.DocumentSelectOptions();`,
    `          options.maxSelectNumber = event.fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode ? 100 : 1;`,
    `          docPicker.select(options)`,
    `            .then((uris: Array<string>) => event.result.handleFileList(uris))`,
    `            .catch(() => event.result.handleFileList([]));`,
    `          return true;`,
    `        })`,
    `        .onControllerAttached(() => {`,
    `          const rt = getActiveHarmonyStageRuntime();`,
    `          if (rt) rt.attachShellWebController();`,
    `        })`,
    `        .width('100%')`,
    `        .height(this.shellHeight)`,
    ``,
    `      Stack() {`,
    `        ForEach(`,
    `          this.hotTabs,`,
    `          (tab: ConsoleTabState) => {`,
    `            Web({`,
    `              src: tab.consoleUrl,`,
    `              controller: this.resolveTabController(tab),`,
    `            })`,
    `              .javaScriptAccess(true)`,
    `              .textZoomRatio(this.fontScalePercent)`,
    `              .domStorageAccess(true)`,
    `              .fileAccess(false)`,
    `              .onConfirm((event) => {`,
    `                this.showConfirm(String(event?.message ?? ''), event.result);`,
    `                return true;`,
    `              })`,
    `              .onBeforeUnload((event) => {`,
    `                this.showConfirm(String(event?.message ?? ''), event.result, true);`,
    `                return true;`,
    `              })`,
    `              .onAlert((event) => {`,
    `                this.showAlert(String(event?.message ?? ''), event.result);`,
    `                return true;`,
    `              })`,
    `              .onPrompt((event) => {`,
    `                this.showPrompt(String(event?.message ?? ''), String(event?.value ?? ''), event.result);`,
    `                return true;`,
    `              })`,
    `              .onShowFileSelector((event) => {`,
    `                const context = this.getUIContext().getHostContext() as common.UIAbilityContext;`,
    `                const docPicker = new picker.DocumentViewPicker(context);`,
    `                const options = new picker.DocumentSelectOptions();`,
    `                options.maxSelectNumber = event.fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode ? 100 : 1;`,
    `                docPicker.select(options)`,
    `                  .then((uris: Array<string>) => event.result.handleFileList(uris))`,
    `                  .catch(() => event.result.handleFileList([]));`,
    `                return true;`,
    `              })`,
    `              .onErrorReceive((event) => {`,
    `                if (event && event.request && event.request.isMainFrame()) {`,
    `                  this.failedConsoleId = tab.consoleId;`,
    `                  this.loadErrorText = event.error ? event.error.getErrorInfo() : '页面加载失败';`,
    `                }`,
    `              })`,
    `              .onLoadIntercept((event) => {`,
    `                const raw = String(event?.data?.getRequestUrl?.() ?? '');`,
    `                const prefix = 'nomoto://console/api/scheduling-sessions/';`,
    `                if (!raw.startsWith(prefix) || !raw.includes('/download')) return false;`,
    `                const rt = getActiveHarmonyStageRuntime();`,
    `                if (!rt) return false;`,
    `                const rest = raw.slice(prefix.length);`,
    `                const dlIdx = rest.indexOf('/download');`,
    `                if (dlIdx <= 0) return false;`,
    `                const queryStr = rest.slice(dlIdx + 9);`,
    `                if (getHarmonyQueryParam(queryStr, 'inline') === '1') return false;`,
    `                let sessionId = '';`,
    `                try { sessionId = decodeURIComponent(rest.slice(0, dlIdx)); } catch { return false; }`,
    `                const relPath = getHarmonyQueryParam(queryStr, 'path');`,
    `                if (!sessionId || !relPath) return false;`,
    `                void rt.getShellBridge().downloadArtifact(tab.consoleId, { sessionId: sessionId, path: relPath }).catch(() => {});`,
    `                return true;`,
    `              })`,
    `              .onDownloadStart((event) => {`,
    `                const rt = getActiveHarmonyStageRuntime();`,
    `                const raw = String(event?.url ?? '');`,
    `                const prefix = 'nomoto://console/api/scheduling-sessions/';`,
    `                if (rt && raw.startsWith(prefix)) {`,
    `                  const rest = raw.slice(prefix.length);`,
    `                  const dlIdx = rest.indexOf('/download');`,
    `                  if (dlIdx > 0) {`,
    `                    let sessionId = '';`,
    `                    try { sessionId = decodeURIComponent(rest.slice(0, dlIdx)); } catch { sessionId = ''; }`,
    `                    const relPath = getHarmonyQueryParam(rest.slice(dlIdx + 9), 'path');`,
    `                    if (sessionId && relPath) void rt.getShellBridge().downloadArtifact(tab.consoleId, { sessionId: sessionId, path: relPath }).catch(() => {});`,
    `                  }`,
    `                }`,
    `              })`,
    `              .onControllerAttached(() => {`,
    `                const rt = getActiveHarmonyStageRuntime();`,
    `                if (rt) rt.attachConsoleWebController(tab.consoleId, tab.controller);`,
    `              })`,
    `              .visibility(tab.consoleId === this.activeConsoleId ? Visibility.Visible : Visibility.None)`,
    `              .width('100%')`,
    `              .height('100%')`,
    `          },`,
    `          (tab: ConsoleTabState) => tab.partition,`,
    `        )`,
    `        if (this.failedConsoleId && this.failedConsoleId === this.activeConsoleId) {`,
    `          Column({ space: 10 }) {`,
    `            Text('控制台页面加载失败').fontSize(16).fontWeight(FontWeight.Medium)`,
    `            Text(this.loadErrorText).fontSize(12).fontColor('#607068').maxLines(3)`,
    `            Button('重新加载').onClick(() => {`,
    `              this.failedConsoleId = '';`,
    `              const rt = getActiveHarmonyStageRuntime();`,
    `              if (rt) rt.getShellBridge().retryTab(this.activeConsoleId);`,
    `              const tab = this.hotTabs.find(t => t.consoleId === this.activeConsoleId);`,
    `              if (tab) this.resolveTabController(tab).loadUrl(tab.consoleUrl);`,
    `            })`,
    `          }`,
    `          .width('100%')`,
    `          .height('100%')`,
    `          .justifyContent(FlexAlign.Center)`,
    `          .backgroundColor('#f4f6f8')`,
    `        }`,
    `        if (this.downloadProgress && this.shellHeight !== '100%') {`,
    `          Column({ space: 6 }) {`,
    `            Row({ space: 8 }) {`,
    `              Text(this.formatDownloadTitle(this.downloadProgress))`,
    `                .fontSize(13)`,
    `                .fontWeight(FontWeight.Medium)`,
    `                .fontColor('#ffffff')`,
    `                .layoutWeight(1)`,
    `              if (this.downloadProgress.phase === 'done' && this.downloadProgress.savedPath && this.downloadProgress.savedPath.startsWith('file://')) {`,
    `                Button('打开')`,
    `                  .fontSize(11)`,
    `                  .height(26)`,
    `                  .backgroundColor('#157a65')`,
    `                  .fontColor('#ffffff')`,
    `                  .onClick(() => {`,
    `                    const ev = this.downloadProgress;`,
    `                    const rt = getActiveHarmonyStageRuntime();`,
    `                    if (ev && ev.savedPath && rt) {`,
    `                      this.downloadOpenHint = '';`,
    `                      void rt.getShellBridge().openArtifact({ uri: ev.savedPath, fileName: ev.fileName })`,
    `                        .then((res: ArtifactOpenResult) => {`,
    `                          if (!res.ok) {`,
    `                            this.downloadOpenHint = res.error === 'OPEN_ARTIFACT_NO_APP'`,
    `                              ? '没有找到可直接打开的应用，可点「分享」用其他应用查看'`,
    `                              : '无法直接打开，可点「分享」用其他应用查看';`,
    `                          }`,
    `                        })`,
    `                        .catch(() => {`,
    `                          this.downloadOpenHint = '无法直接打开，可点「分享」用其他应用查看';`,
    `                        });`,
    `                    }`,
    `                  })`,
    `              }`,
    `              if (this.downloadProgress.phase === 'done') {`,
    `                Button('分享')`,
    `                  .fontSize(11)`,
    `                  .height(26)`,
    `                  .backgroundColor((this.downloadProgress.savedPath && this.downloadProgress.savedPath.startsWith('file://')) ? '#2e3d38' : '#157a65')`,
    `                  .fontColor((this.downloadProgress.savedPath && this.downloadProgress.savedPath.startsWith('file://')) ? '#d7e2de' : '#ffffff')`,
    `                  .onClick(() => {`,
    `                    const ev = this.downloadProgress;`,
    `                    const rt = getActiveHarmonyStageRuntime();`,
    `                    if (ev && rt) {`,
    `                      void rt.getShellBridge().shareArtifact(ev.consoleId, { sessionId: ev.sessionId, path: ev.path }).catch(() => {});`,
    `                    }`,
    `                  })`,
    `              }`,
    `              if (this.downloadProgress.phase === 'error') {`,
    `                Button('重试')`,
    `                  .fontSize(11)`,
    `                  .height(26)`,
    `                  .backgroundColor('#157a65')`,
    `                  .fontColor('#ffffff')`,
    `                  .onClick(() => {`,
    `                    const ev = this.downloadProgress;`,
    `                    if (ev) this.startArtifactDownload(ev.consoleId, ev.sessionId, ev.path);`,
    `                  })`,
    `              }`,
    `              if (this.downloadProgress.phase === 'done' || this.downloadProgress.phase === 'error') {`,
    `                Button('关闭')`,
    `                  .fontSize(11)`,
    `                  .height(26)`,
    `                  .backgroundColor('#2e3d38')`,
    `                  .fontColor('#d7e2de')`,
    `                  .onClick(() => {`,
    `                    const rt = getActiveHarmonyStageRuntime();`,
    `                    if (rt) rt.clearDownloadProgress();`,
    `                  })`,
    `              }`,
    `            }`,
    `            .width('100%')`,
    `            Text(this.downloadProgress.fileName)`,
    `              .fontSize(11.5)`,
    `              .fontColor('#c9d8d3')`,
    `              .maxLines(1)`,
    `              .textOverflow({ overflow: TextOverflow.Ellipsis })`,
    `              .width('100%')`,
    `            Progress({`,
    `              value: this.downloadProgress.phase === 'done' ? 100 : Math.max(0, Math.min(100, this.downloadProgress.percent)),`,
    `              total: 100,`,
    `              type: ProgressType.Linear,`,
    `            })`,
    `              .width('100%')`,
    `              .color(this.downloadProgress.phase === 'error' ? '#e06060' : '#26b99a')`,
    `              .backgroundColor('#2c3c37')`,
    `            Row({ space: 8 }) {`,
    `              Text(this.formatDownloadMeta(this.downloadProgress))`,
    `                .fontSize(11)`,
    `                .fontColor('#a8bdb6')`,
    `                .layoutWeight(1)`,
    `              if (this.downloadProgress.phase === 'downloading' || this.downloadProgress.phase === 'saving') {`,
    `                Text('完成后自动存入系统「下载」')`,
    `                  .fontSize(11)`,
    `                  .fontColor('#8ba39b')`,
    `              } else if (this.downloadProgress.phase === 'done' && this.downloadOpenHint) {`,
    `                Text(this.downloadOpenHint)`,
    `                  .fontSize(11)`,
    `                  .fontColor('#f2c078')`,
    `              }`,
    `            }`,
    `            .width('100%')`,
    `          }`,
    `          .width('calc(100% - 24vp)')`,
    `          .padding({ left: 14, right: 14, top: 10, bottom: 10 })`,
    `          .margin({ bottom: 14 })`,
    `          .borderRadius(12)`,
    `          .backgroundColor('#16231f')`,
    `          .shadow({ radius: 18, color: '#44000000', offsetY: 6 })`,
    `          .position({ x: 12, y: '100%' })`,
    `          .markAnchor({ x: 0, y: '100%' })`,
    `        }`,
    `      }`,
    `      .layoutWeight(1)`,
    `      .width('100%')`,
    `    }`,
    `    .width('100%')`,
    `    .height('100%')`,
    `  }`,
    `}`,
    ``,
  ].join('\n');
}

const HVIGOR_MODEL_VERSION = '6.0.0';

export function stageHarmonyWorkspace({ repoRoot = DEFAULT_REPO_ROOT, stageDir, webDebugging = isHarmonyWebDebugEnabled() } = {}) {
  if (!stageDir) throw new Error('stageHarmonyWorkspace 需要提供目标 stageDir');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  cpSync(path.join(repoRoot, 'harmony'), stageDir, { recursive: true });
  verifyPushClientIdMetadata(parseJson5(readFileSync(path.join(stageDir, 'entry/src/main/module.json5'), 'utf8')));

  // 真机实测：页面来自 resource://rawfile，ArkWeb 的 CORS 规则拒绝加载 <script type="module">（只允许 arkweb/http(s)/nomoto 等协议），
  // 界面脚本因此从未执行。暂存时把 ESM 的 shell.mjs 转成普通脚本 shell.js（仅去掉顶层 export），并改 html 引用；
  // 仓库里的 shell.mjs/shell.html 保持不变，单测和浏览器预览照常按模块加载。
  const rawfileDir = path.join(stageDir, 'entry/src/main/resources/rawfile');
  const shellMjs = readFileSync(path.join(rawfileDir, 'shell.mjs'), 'utf8');
  if (/^import\s/m.test(shellMjs)) throw new Error('shell.mjs 含 import，无法转为普通脚本；请改为单文件或加入打包步骤');
  writeFileSync(path.join(rawfileDir, 'shell.js'), shellMjs.replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|class)\b)/gm, ''), 'utf8');
  const shellHtmlPath = path.join(rawfileDir, 'shell.html');
  const shellHtml = readFileSync(shellHtmlPath, 'utf8');
  const classicHtml = shellHtml.replace('<script type="module" src="./shell.mjs"></script>', '<script src="./shell.js" defer></script>');
  if (classicHtml === shellHtml) throw new Error('shell.html 未找到 <script type="module" src="./shell.mjs">，无法转为普通脚本引用');
  writeFileSync(shellHtmlPath, classicHtml, 'utf8');

  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const version = String(pkg.version || '2.3.1');

  // 应用版本以 package.json 为准：app.json5 的 versionName/versionCode 与客户端更新检查里的当前版本都在暂存时改写，
  // 否则装到真机上的 2.4.0 仍自报 2.3.1（真机实测）。
  const vm = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!vm) throw new Error(`package.json 版本号不合法: ${version}`);
  const versionCode = Number(vm[1]) * 10000 + Number(vm[2]) * 100 + Number(vm[3]);
  const appJsonPath = path.join(stageDir, 'AppScope/app.json5');
  const appJson = readFileSync(appJsonPath, 'utf8')
    .replace(/"versionName":\s*"[^"]*"/, `"versionName": "${version}"`)
    .replace(/"versionCode":\s*\d+/, `"versionCode": ${versionCode}`);
  writeFileSync(appJsonPath, appJson, 'utf8');
  const nativeEtsPath = path.join(stageDir, 'entry/src/main/ets/NativeCapabilities.ets');
  const nativeEts = readFileSync(nativeEtsPath, 'utf8');
  const nativeEtsNext = nativeEts.replace(/export const HARMONY_APP_VERSION = '[^']*';/, `export const HARMONY_APP_VERSION = '${version}';`);
  if (nativeEtsNext === nativeEts && !nativeEts.includes(`HARMONY_APP_VERSION = '${version}'`)) throw new Error('NativeCapabilities.ets 缺少 HARMONY_APP_VERSION 常量，无法写入构建版本');
  writeFileSync(nativeEtsPath, nativeEtsNext, 'utf8');

  writeFileSync(path.join(stageDir, 'oh-package.json5'), `${JSON.stringify({
    modelVersion: HVIGOR_MODEL_VERSION,
    name: 'nomoto-harmony',
    version,
    description: 'NoMoTo HarmonyOS NEXT Stage Client',
    dependencies: {},
    devDependencies: {},
  }, null, 2)}\n`, 'utf8');

  // 真实 hvigor 要求工程根有 hvigor/hvigor-config.json5（2026-12-18 真机构建实测）
  mkdirSync(path.join(stageDir, 'hvigor'), { recursive: true });
  writeFileSync(path.join(stageDir, 'hvigor/hvigor-config.json5'), `${JSON.stringify({
    modelVersion: HVIGOR_MODEL_VERSION,
    dependencies: {},
  }, null, 2)}\n`, 'utf8');

  writeFileSync(path.join(stageDir, 'entry/oh-package.json5'), `${JSON.stringify({
    name: 'entry',
    version,
    description: 'NoMoTo HarmonyOS Stage entry module',
    main: '',
    author: 'NoMoTo',
    license: 'MIT',
    dependencies: {},
  }, null, 2)}\n`, 'utf8');

  writeFileSync(path.join(stageDir, 'entry/build-profile.json5'), `${JSON.stringify({
    apiType: 'stageMode',
    buildOption: {},
    targets: [{ name: 'default' }],
  }, null, 2)}\n`, 'utf8');

  writeFileSync(path.join(stageDir, 'entry/hvigorfile.ts'), [
    `import { hapTasks } from '@ohos/hvigor-ohos-plugin';`,
    ``,
    `export default {`,
    `  system: hapTasks,`,
    `  plugins: [],`,
    `};`,
    ``,
  ].join('\n'), 'utf8');

  const appScopeElemDir = path.join(stageDir, 'AppScope/resources/base/element');
  const appScopeMediaDir = path.join(stageDir, 'AppScope/resources/base/media');
  mkdirSync(appScopeElemDir, { recursive: true });
  mkdirSync(appScopeMediaDir, { recursive: true });
  writeFileSync(path.join(appScopeElemDir, 'string.json'), `${JSON.stringify({
    string: [{ name: 'app_name', value: 'NoMoTo' }],
  }, null, 2)}\n`, 'utf8');

  const iconPng = loadBrandIconPng(repoRoot);
  writeFileSync(path.join(appScopeMediaDir, 'app_icon.png'), iconPng);

  const entryResBase = path.join(stageDir, 'entry/src/main/resources/base');
  mkdirSync(path.join(entryResBase, 'profile'), { recursive: true });
  mkdirSync(path.join(entryResBase, 'element'), { recursive: true });
  mkdirSync(path.join(entryResBase, 'media'), { recursive: true });

  writeFileSync(path.join(entryResBase, 'profile/main_pages.json'), `${JSON.stringify({
    src: ['pages/Index'],
  }, null, 2)}\n`, 'utf8');

  writeFileSync(path.join(entryResBase, 'element/string.json'), `${JSON.stringify({
    string: [
      { name: 'app_name', value: 'NoMoTo' },
      { name: 'module_desc', value: 'NoMoTo 原生鸿蒙多控制台工作台' },
      { name: 'EntryAbility_desc', value: 'NoMoTo 鸿蒙双屏自适应工作台入口' },
      { name: 'EntryAbility_label', value: 'NoMoTo' },
    ],
  }, null, 2)}\n`, 'utf8');

  writeFileSync(path.join(entryResBase, 'element/color.json'), `${JSON.stringify({
    color: [{ name: 'start_window_background', value: '#F4F6F8' }],
  }, null, 2)}\n`, 'utf8');

  writeFileSync(path.join(entryResBase, 'media/app_icon.png'), iconPng);

  const pagesDir = path.join(stageDir, 'entry/src/main/ets/pages');
  mkdirSync(pagesDir, { recursive: true });
  writeFileSync(path.join(pagesDir, 'Index.ets'), buildIndexPageArkTs({ webDebugging }), 'utf8');

  copyPublicConsoleAssets(
    path.join(repoRoot, 'public'),
    path.join(stageDir, 'entry/src/main/resources/rawfile/console'),
  );
  const bundled = bundleConsoleDependencies({
    repoRoot,
    consoleDir: path.join(stageDir, 'entry/src/main/resources/rawfile/console'),
  });
  void bundled;
  // 控制台顶栏 logo 引用 /mobile/icon.svg（服务端从 mobile/app/www 提供），public/ 里没有，不补会在鸿蒙里显示破图
  const consoleMobileDir = path.join(stageDir, 'entry/src/main/resources/rawfile/console/mobile');
  mkdirSync(consoleMobileDir, { recursive: true });
  cpSync(path.join(repoRoot, 'mobile/app/www/icon.svg'), path.join(consoleMobileDir, 'icon.svg'));

  return stageDir;
}

function collectDollarRefs(node, out = []) {
  if (typeof node === 'string' && /^\$(?:string|color|media|profile):[A-Za-z0-9_]+$/.test(node)) {
    out.push(node);
  } else if (Array.isArray(node)) {
    for (const item of node) collectDollarRefs(item, out);
  } else if (node && typeof node === 'object') {
    for (const val of Object.values(node)) collectDollarRefs(val, out);
  }
  return out;
}

function verifyStagedResources(stageDir, appJson, moduleJson) {
  const appStrings = new Set(
    (JSON.parse(readFileSync(path.join(stageDir, 'AppScope/resources/base/element/string.json'), 'utf8')).string || [])
      .map(item => item.name),
  );
  const entryStrings = new Set(
    (JSON.parse(readFileSync(path.join(stageDir, 'entry/src/main/resources/base/element/string.json'), 'utf8')).string || [])
      .map(item => item.name),
  );
  const entryColors = new Set(
    (JSON.parse(readFileSync(path.join(stageDir, 'entry/src/main/resources/base/element/color.json'), 'utf8')).color || [])
      .map(item => item.name),
  );

  for (const ref of [...collectDollarRefs(appJson), ...collectDollarRefs(moduleJson)]) {
    const [kind, name] = ref.slice(1).split(':');
    if (kind === 'string' && !appStrings.has(name) && !entryStrings.has(name)) {
      throw new Error(`Stage 资源表缺少字符串定义: ${ref}`);
    }
    if (kind === 'color' && !entryColors.has(name)) {
      throw new Error(`Stage 资源表缺少颜色定义: ${ref}`);
    }
    if (kind === 'media') {
      const appMedia = path.join(stageDir, `AppScope/resources/base/media/${name}.png`);
      const entryMedia = path.join(stageDir, `entry/src/main/resources/base/media/${name}.png`);
      if (!existsSync(appMedia) && !existsSync(entryMedia)) {
        throw new Error(`Stage 资源目录缺少媒体图标: ${ref}`);
      }
    }
    if (kind === 'profile') {
      const profilePath = path.join(stageDir, `entry/src/main/resources/base/profile/${name}.json`);
      if (!existsSync(profilePath)) {
        throw new Error(`Stage 资源目录缺少页面路由配置: ${ref}`);
      }
      const pages = JSON.parse(readFileSync(profilePath, 'utf8')).src || [];
      for (const pageRoute of pages) {
        const pageEts = path.join(stageDir, `entry/src/main/ets/${pageRoute}.ets`);
        if (!existsSync(pageEts)) {
          throw new Error(`main_pages.json 引用的页面不存在: ${pageRoute}`);
        }
        const pageSrc = readFileSync(pageEts, 'utf8');
        if (!pageSrc.includes('@Entry') || !pageSrc.includes('@Component') || !pageSrc.includes('Web(')) {
          throw new Error(`${pageRoute}.ets 未挂载 ArkWeb 组件`);
        }
        verifyArkTsStrictSubset(pageSrc, `entry/src/main/ets/${pageRoute}.ets`);
      }
    }
  }

  compileArkTsSource(readFileSync(path.join(stageDir, 'entry/hvigorfile.ts'), 'utf8'), 'entry/hvigorfile.ts', { repoRoot: stageDir });
  if (!existsSync(path.join(stageDir, 'entry/src/main/resources/rawfile/console/index.html'))) {
    throw new Error('Stage 打包工作区缺少 rawfile/console/index.html 静态前端资源');
  }
}

export async function verifyHarmonyContract({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  for (const rel of REQUIRED_HARMONY_FILES) {
    const abs = path.join(repoRoot, rel);
    if (!existsSync(abs)) {
      throw new Error(`缺少鸿蒙工程必需文件: ${rel}`);
    }
    const content = readFileSync(abs, 'utf8');
    if (!content.trim()) {
      throw new Error(`鸿蒙工程文件为空: ${rel}`);
    }
    const hits = scanSensitiveText(content, rel);
    if (hits.length > 0) {
      throw new Error(`敏感信息守门拦截: ${hits.join(', ')}`);
    }
    for (const forbidden of FORBIDDEN_PERMISSION_TOKENS) {
      if (content.includes(forbidden)) {
        throw new Error(`${rel} 违反权限禁令，出现禁止声明: ${forbidden}`);
      }
    }
  }

  const appJson = parseJson5(readFileSync(path.join(repoRoot, 'harmony/AppScope/app.json5'), 'utf8'));
  if (appJson?.app?.bundleName !== EXPECTED_BUNDLE_NAME) {
    throw new Error(`app.json5 bundleName 必须为 ${EXPECTED_BUNDLE_NAME}`);
  }

  const buildProfile = parseJson5(readFileSync(path.join(repoRoot, 'harmony/build-profile.json5'), 'utf8'));
  if (!Array.isArray(buildProfile?.app?.signingConfigs) || buildProfile.app.signingConfigs.length !== 0) {
    throw new Error('harmony/build-profile.json5 仓库内 signingConfigs 必须保持为空数组');
  }

  const moduleJson = parseJson5(readFileSync(path.join(repoRoot, 'harmony/entry/src/main/module.json5'), 'utf8'));
  const pushClientId = verifyPushClientIdMetadata(moduleJson);
  const perms = (moduleJson?.module?.requestPermissions || []).map(item => item.name);
  if (JSON.stringify(perms) !== JSON.stringify(ALLOWED_PERMISSIONS)) {
    throw new Error(`module.json5 权限声明不符: ${JSON.stringify(perms)}`);
  }

  const entryAbility = (moduleJson?.module?.abilities || []).find(item => item.name === 'EntryAbility');
  if (!entryAbility) throw new Error('module.json5 缺少 EntryAbility');
  for (const mode of ['fullscreen', 'split', 'floating']) {
    if (!(entryAbility.supportWindowMode || []).includes(mode)) {
      throw new Error(`EntryAbility 缺少窗口模式支持: ${mode}`);
    }
  }
  const actions = (entryAbility.skills || []).flatMap(item => item.actions || []);
  const uris = (entryAbility.skills || []).flatMap(item => item.uris || []);
  if (!actions.includes('autoloop.intent.OPEN')) {
    throw new Error('EntryAbility 缺少 autoloop.intent.OPEN Want 路由');
  }
  if (!uris.some(u => u.scheme === 'autoloop' && u.host === 'bind')) {
    throw new Error('EntryAbility 缺少 autoloop://bind URI 路由');
  }

  // 编译语法与契约行为自检
  compileArkTsSource(readFileSync(path.join(repoRoot, 'harmony/hvigorfile.ts'), 'utf8'), 'harmony/hvigorfile.ts', { repoRoot });
  for (const etsRel of REQUIRED_HARMONY_FILES.filter(f => f.endsWith('.ets'))) {
    const etsSource = readFileSync(path.join(repoRoot, etsRel), 'utf8');
    compileArkTsSource(etsSource, etsRel, { repoRoot });
    verifyArkTsImplementsContract(etsSource, etsRel, { repoRoot });
  }

  // 合成临时 Stage 工作区（严格位于工作区内，禁写 /tmp）并核验所有 $profile/$string/$color/$media 与 pages/Index.ets 完整性
  const verifyStageDir = path.join(repoRoot, `.harmony-verify-${process.pid}`);
  try {
    stageHarmonyWorkspace({ repoRoot, stageDir: verifyStageDir });
    verifyStagedResources(verifyStageDir, appJson, moduleJson);
  } finally {
    rmSync(verifyStageDir, { recursive: true, force: true });
  }

  const schemeMod = await importCompiledArkTs(
    readFileSync(path.join(repoRoot, 'harmony/entry/src/main/ets/NomotoSchemeHandler.ets'), 'utf8'),
    'harmony/entry/src/main/ets/NomotoSchemeHandler.ets',
    repoRoot,
  );
  const probeRoutes = [
    ['GET', '/api/state'],
    ['GET', '/api/scheduling-sessions'],
    ['POST', '/api/scheduling-sessions'],
    ['GET', '/api/session-plugins'],
    ['GET', '/api/session-plugins/demo/panel-frame'],
    ['GET', '/api/session-plugins/marketplace'],
    ['POST', '/api/session-plugins/billion-context/install'],
    ['PATCH', '/api/session-plugins/billion-context/settings'],
    ['PUT', '/api/session-plugins/billion-context/settings'],
    ['POST', '/api/session-plugins/billion-context/restart'],
    ['DELETE', '/api/session-plugins/billion-context'],
    ['POST', '/api/scheduling-sessions/sess-1/compact'],
    ['GET', '/api/update-check'],
    ['POST', '/api/admin/platform-models/probe'],
    ['GET', '/api/devices'],
    ['POST', '/api/devices'],
    ['GET', '/api/state%2fdevices'],
  ];
  for (const [verb, route] of probeRoutes) {
    if (schemeMod.harmonyDevicePath(verb, route) !== desktopDevicePath(verb, route)) {
      throw new Error(`NomotoSchemeHandler 路由白名单与 desktopDevicePath 不一致: ${verb} ${route}`);
    }
  }
  if (schemeMod.harmonyDevicePath('GET', '/api/devices') !== null) {
    throw new Error('NomotoSchemeHandler 未硬拦截 /api/devices');
  }
  if (schemeMod.harmonyDevicePath('POST', '/api/dag-runs/dagrun-demo/cancel') !== '/api/mobile/dag-runs/dagrun-demo/cancel') {
    throw new Error('NomotoSchemeHandler 缺少 POST /api/dag-runs/:id/cancel 白名单映射');
  }
  for (const blocked of ['/api/dag-runs/dagrun-demo/slot-release', '/api/dag-runs/dagrun-demo/revive']) {
    if (schemeMod.harmonyDevicePath('POST', blocked) !== null) {
      throw new Error(`NomotoSchemeHandler 未硬拦截 ${blocked}`);
    }
  }
  // 插件市场 billion-context 与手动 compact 路由：精确映射断言（与 src/mobile-write.mjs 设备路由同口径）
  const marketplaceRouteChecks = [
    ['GET', '/api/session-plugins/marketplace', '/api/mobile/session-plugins/marketplace'],
    ['POST', '/api/session-plugins/billion-context/install', '/api/mobile/session-plugins/billion-context/install'],
    ['PATCH', '/api/session-plugins/billion-context/settings', '/api/mobile/session-plugins/billion-context/settings'],
    ['PUT', '/api/session-plugins/billion-context/settings', '/api/mobile/session-plugins/billion-context/settings'],
    ['POST', '/api/session-plugins/billion-context/restart', '/api/mobile/session-plugins/billion-context/restart'],
    ['DELETE', '/api/session-plugins/billion-context', '/api/mobile/session-plugins/billion-context'],
    ['POST', '/api/scheduling-sessions/sess-1/compact', '/api/mobile/sessions/sess-1/compact'],
  ];
  for (const [verb, route, expected] of marketplaceRouteChecks) {
    if (schemeMod.harmonyDevicePath(verb, route) !== expected) {
      throw new Error(`NomotoSchemeHandler 插件市场/compact 路由映射异常: ${verb} ${route}`);
    }
  }
  for (const [verb, route] of [
    ['GET', '/api/session-plugins/billion-context/install'],
    ['POST', '/api/session-plugins/billion-context/settings'],
    ['PATCH', '/api/session-plugins/marketplace'],
    ['DELETE', '/api/session-plugins/marketplace'],
    ['GET', '/api/scheduling-sessions/sess-1/compact'],
    ['PUT', '/api/scheduling-sessions/sess-1/compact'],
    ['POST', '/api/scheduling-sessions/sess-1/compact/extra'],
    ['POST', '/api/scheduling-sessions/sess-1%2f..%2fcompact'],
    ['DELETE', '/api/session-plugins/billion-context/extra'],
  ]) {
    if (schemeMod.harmonyDevicePath(verb, route) !== null) {
      throw new Error(`NomotoSchemeHandler 未硬拦截 ${verb} ${route}`);
    }
  }

  const nativeMod = await importCompiledArkTs(
    readFileSync(path.join(repoRoot, 'harmony/entry/src/main/ets/NativeCapabilities.ets'), 'utf8'),
    'harmony/entry/src/main/ets/NativeCapabilities.ets',
    repoRoot,
  );
  if (nativeMod.isTrustedMainFrame({ isMainFrame: false, origin: 'nomoto://console' }) !== false) {
    throw new Error('NativeCapabilities 未拦截非顶层子 frame');
  }
  if (nativeMod.isTrustedMainFrame({ isMainFrame: true, origin: 'null' }) !== false) {
    throw new Error('NativeCapabilities 未拦截无源沙箱 origin');
  }
  if (nativeMod.isTrustedMainFrame({ isMainFrame: true, origin: 'nomoto://console' }) !== true) {
    throw new Error('NativeCapabilities 顶层 nomoto://console 守卫异常');
  }
  const bareBridge = nativeMod.createNativeCapabilitiesBridge();
  await bareBridge.ready;
  const bareAuth = await bareBridge.invoke({ isMainFrame: true, origin: 'nomoto://console' }, 'authenticateBiometric');
  if (bareAuth?.ok !== false || bareBridge.canAccess() !== true || bareBridge.getStartupLockState().enabled !== false) {
    throw new Error('NativeCapabilities 默认启动锁应为关闭，且生物识别 Kit 不可用时认证本身必须 fail-closed');
  }
  const makeMemPrefs = map => ({
    open: async () => ({
      get: async (k, d) => (map.has(k) ? map.get(k) : d),
      put: async (k, v) => { map.set(k, v); },
      flush: async () => {},
    }),
  });
  const sharedPrefs = new Map();
  const lockBridge = nativeMod.createNativeCapabilitiesBridge({
    preferencesApi: makeMemPrefs(sharedPrefs),
    hasSystemCredential: async () => true,
    biometricVerify: async () => ({ ok: true, method: 'PIN' }),
  });
  await lockBridge.ready;
  const lockOn = await lockBridge.setDevicePreferences({ isMainFrame: true, origin: 'nomoto://console' }, { startupLockEnabled: true });
  if (!lockOn?.ok || lockBridge.canAccess() !== true) throw new Error('NativeCapabilities 验证通过后应开启启动锁并直接进入');
  const lockedCold = nativeMod.createNativeCapabilitiesBridge({ preferencesApi: makeMemPrefs(sharedPrefs) });
  await lockedCold.ready;
  if (lockedCold.getStartupLockState().enabled !== true || lockedCold.canAccess() !== false) {
    throw new Error('NativeCapabilities 开启启动锁后冷启动必须 fail-closed');
  }
  await bareBridge.setDevicePreferences({ isMainFrame: true, origin: 'nomoto://console' }, { startupLockEnabled: false });
  const bareOpAuth = await bareBridge.invoke(
    { isMainFrame: true, origin: 'nomoto://console' },
    'authenticateOperationBiometric',
    { action: 'approve-plan', targetId: 'sess-demo' },
  );
  if (bareOpAuth?.ok !== false) {
    throw new Error('NativeCapabilities 操作级生物识别未做到 fail-closed 或被 biometricEnabled=false 跳过');
  }
  const bareNotify = await bareBridge.invoke({ isMainFrame: true, origin: 'nomoto://console' }, 'getNotificationPermission');
  if (bareNotify?.enabled !== false) {
    throw new Error('NativeCapabilities 无 NotificationKit 时必须如实返回未开启系统通知');
  }
  for (const method of ['getNotificationPermission', 'requestNotificationPermission', 'authenticateOperationBiometric', 'shareArtifact', 'triggerHaptic']) {
    let blocked = false;
    try {
      await bareBridge.invoke({ isMainFrame: false, origin: 'nomoto://console' }, method);
    } catch {
      blocked = true;
    }
    if (!blocked) throw new Error(`NativeCapabilities 未拦截非顶层 frame 调用 ${method}`);
  }

  return {
    ok: true,
    bundleName: EXPECTED_BUNDLE_NAME,
    permissions: perms,
    pushClientId,
    checkedFiles: REQUIRED_HARMONY_FILES.length,
  };
}

function findSignedHapFile(dir) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findSignedHapFile(full);
      if (nested) return nested;
    } else if (entry.isFile() && entry.name.endsWith('.hap')) {
      return full;
    }
  }
  return null;
}

export async function runBuildHarmony(argv = process.argv.slice(2), { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  let unsignedVerify = false;
  let signingEnvPath = path.join(process.env.HOME || homedir(), '.config', 'autoloop', 'harmony-signing.env');
  let outDir = path.join(repoRoot, 'hap');
  let exportStageDir = '';
  let jsonMode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--unsigned-verify') unsignedVerify = true;
    else if (arg === '--json') jsonMode = true;
    else if (arg === '--signing-env' && argv[i + 1]) { signingEnvPath = path.resolve(argv[i + 1]); i += 1; }
    else if (arg === '--out-dir' && argv[i + 1]) { outDir = path.resolve(argv[i + 1]); i += 1; }
    else if (arg === '--stage-dir' && argv[i + 1]) { exportStageDir = path.resolve(argv[i + 1]); i += 1; }
  }

  const contractReport = await verifyHarmonyContract({ repoRoot });
  if (exportStageDir) {
    stageHarmonyWorkspace({ repoRoot, stageDir: exportStageDir });
  }

  const signingEnv = parseEnvFile(signingEnvPath);
  const p7bFile = signingEnv?.HARMONY_PROFILE_P7B || '';
  const hasRealDeviceProfile = Boolean(p7bFile && existsSync(p7bFile));

  if (unsignedVerify) {
    if (signingEnv && p7bFile && !existsSync(p7bFile)) {
      throw new Error(`harmony-signing.env 指定的 HARMONY_PROFILE_P7B 文件不存在: ${p7bFile}`);
    }
    const result = {
      ...contractReport,
      mode: 'unsigned-verify',
      status: hasRealDeviceProfile ? 'SIGNING_PROFILE_READY_UNSIGNED_VERIFY' : PENDING_UDID_STATUS,
      ...(exportStageDir ? { stageDir: exportStageDir } : {}),
    };
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(`[harmony-verify] bundle=${result.bundleName} files=${result.checkedFiles} status=${result.status}\n`);
    }
    return result;
  }

  if (!signingEnv) {
    throw new Error(`未找到签名配置文件 ${signingEnvPath}；离线契约核验请显式传 --unsigned-verify`);
  }
  if (!p7bFile || !existsSync(p7bFile)) {
    throw new Error(`harmony-signing.env 缺少有效 HARMONY_PROFILE_P7B 文件: ${p7bFile || '(未配置)'}`);
  }

  const storeFile = signingEnv.HARMONY_STORE_FILE || '';
  const certFile = signingEnv.HARMONY_CERT_FILE || '';
  const keyAlias = signingEnv.HARMONY_KEY_ALIAS || '';
  const storePassword = signingEnv.HARMONY_STORE_PASSWORD || '';
  const keyPassword = signingEnv.HARMONY_KEY_PASSWORD || '';
  if (!storeFile || !existsSync(storeFile) || !certFile || !existsSync(certFile) || !keyAlias || !storePassword || !keyPassword) {
    throw new Error('harmony-signing.env 缺少完整的签名证书或密钥库配置（HARMONY_STORE_FILE / HARMONY_CERT_FILE / HARMONY_KEY_ALIAS）');
  }

  const hvigorBin = signingEnv.HARMONY_HVIGORW || process.env.HARMONY_HVIGORW || 'hvigorw';
  // 临时构建目录严格落在项目工作区内（禁写 /tmp），用完即删，保持受跟踪 harmony/build-profile.json5 零凭据污染
  // hvigor 只接受 [A-Za-z0-9 -_.()@/] 组成的工程路径；仓库路径含中文时改放 ~/.cache（同样在仓库外、用完即删）
  const hvigorSafePath = p => /^[A-Za-z0-9 \-_.()@/]+$/.test(p);
  const stageParent = hvigorSafePath(repoRoot) ? repoRoot : path.join(process.env.HOME || homedir(), '.cache');
  mkdirSync(stageParent, { recursive: true });
  const workStageDir = path.join(stageParent, `.harmony-build-${process.pid}`);
  rmSync(workStageDir, { recursive: true, force: true });
  try {
    stageHarmonyWorkspace({ repoRoot, stageDir: workStageDir });
    const stagedProfilePath = path.join(workStageDir, 'build-profile.json5');
    const stagedProfile = parseJson5(readFileSync(stagedProfilePath, 'utf8'));
    // hvigor 的 SignHap 只接受 DevEco 加密口令，明文口令会崩（ENOENT .../material）。
    // 所以让 hvigor 只出未签名包，签名交给华为 hap-sign-tool（见下）。
    stagedProfile.app.signingConfigs = [];
    for (const product of stagedProfile.app.products || []) delete product.signingConfig;
    writeFileSync(stagedProfilePath, `${JSON.stringify(stagedProfile, null, 2)}\n`, { mode: 0o600 });

    const buildProc = spawnSync(hvigorBin, [
      'assembleHap',
      '--mode', 'module',
      '-p', 'product=default',
      '-p', 'buildMode=release',
      '--no-daemon',
    ], {
      cwd: workStageDir,
      encoding: 'utf8',
    });
    if (buildProc.status !== 0) {
      throw new Error(`hvigorw 打包失败 (exit=${buildProc.status}): ${buildProc.stderr || buildProc.stdout}`);
    }

    const unsignedHap = findSignedHapFile(path.join(workStageDir, 'entry', 'build'));
    if (!unsignedHap) {
      throw new Error('hvigorw 执行成功但未在 entry/build 下找到生成的 .hap 产物');
    }
    // shortcut: 口令经 argv 传给 hap-sign-tool，签名期间本机其他进程可见；仅限单用户个人机，多人机器需改走证书密码文件
    const signTool = signingEnv.HARMONY_SIGN_TOOL || process.env.HARMONY_SIGN_TOOL
      || path.resolve(path.dirname(hvigorBin), '..', 'sdk', 'default', 'openharmony', 'toolchains', 'lib', 'hap-sign-tool.jar');
    if (!existsSync(signTool)) throw new Error(`找不到 hap-sign-tool.jar: ${signTool}（可用 HARMONY_SIGN_TOOL 指定）`);
    const builtHap = path.join(workStageDir, 'entry', 'build', 'nomoto-signed.hap');
    const signProc = spawnSync(signingEnv.HARMONY_JAVA || process.env.HARMONY_JAVA || 'java', [
      '-jar', signTool, 'sign-app',
      '-keyAlias', keyAlias, '-signAlg', 'SHA256withECDSA', '-mode', 'localSign',
      '-appCertFile', certFile, '-profileFile', p7bFile, '-profileSigned', '1',
      '-inFile', unsignedHap, '-keystoreFile', storeFile, '-outFile', builtHap,
      '-keyPwd', keyPassword, '-keystorePwd', storePassword,
    ], { encoding: 'utf8' });
    if (signProc.status !== 0 || !existsSync(builtHap)) {
      throw new Error(`hap-sign-tool 签名失败 (exit=${signProc.status}): ${String(signProc.stdout || '').split('\n').slice(-4).join(' ')}`);
    }

    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const version = String(pkg.version || '2.3.1');
    const hapName = `nomoto-harmony-${version}-arm64.hap`;
    mkdirSync(outDir, { recursive: true });
    const targetHap = path.join(outDir, hapName);
    const targetSha = `${targetHap}.sha256`;
    cpSync(builtHap, targetHap);
    const digest = createHash('sha256').update(readFileSync(targetHap)).digest('hex');
    writeFileSync(targetSha, `${digest}  ${hapName}\n`, 'utf8');

    const result = {
      ...contractReport,
      mode: 'signed-hap',
      status: 'SIGNED_HAP_READY',
      hapPath: targetHap,
      sha256Path: targetSha,
      sha256: digest,
    };
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(`[harmony-build] built ${hapName} sha256=${digest}\n`);
    }
    return result;
  } finally {
    // HARMONY_KEEP_BUILD=1 时保留构建目录（内含明文签名配置，仅排错用，用后手动删除）
    if (process.env.HARMONY_KEEP_BUILD !== '1') rmSync(workStageDir, { recursive: true, force: true });
  }
}

const isDirectCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectCli) {
  runBuildHarmony().catch(err => {
    process.stderr.write(`[harmony-build] ERROR: ${err.message}\n`);
    process.exit(1);
  });
}
