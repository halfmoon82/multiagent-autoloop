// 阿里云 OSS 最小客户端（Spec 2026-12-13 §4.4/§4.5）：列出/读取访问日志对象、上传页面并回读校验。
// 签名用 OSS V1（HMAC-SHA1 Authorization 头）；只接受规范 bucket 名与 endpoint 主机名，不代理任意 URL；
// 报错信息只含 HTTP 状态与对象名，绝不带 AccessKey/签名。
import { createHash, createHmac } from 'node:crypto';

const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const ENDPOINT_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

function decodeXml(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlField(block, name) {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return m ? decodeXml(m[1]) : null;
}

export function sha256Hex(body) {
  return createHash('sha256').update(body).digest('hex');
}

export function createOssClient({
  accessKeyId,
  accessKeySecret,
  endpoint,
  bucket,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
} = {}) {
  if (!accessKeyId || !accessKeySecret) throw new Error('OSS 凭据缺失：需要 AccessKey ID 与 Secret');
  const host = String(endpoint ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!ENDPOINT_RE.test(host)) throw new Error('OSS endpoint 必须是主机名，例如 oss-cn-hongkong.aliyuncs.com');
  if (!BUCKET_RE.test(String(bucket ?? ''))) throw new Error('OSS bucket 名称不合法');
  const origin = `https://${bucket}.${host}`;

  async function request(method, key, { query = '', body, headers = {} } = {}) {
    const date = now().toUTCString();
    const contentType = headers['content-type'] || '';
    const contentMd5 = headers['content-md5'] || '';
    const ossHeaders = Object.keys(headers)
      .filter(k => k.toLowerCase().startsWith('x-oss-'))
      .map(k => [k.toLowerCase(), String(headers[k]).trim()])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}:${v}\n`)
      .join('');
    // V1 规范资源用未编码的对象名；查询参数（prefix/marker 等）不参与签名
    const resource = `/${bucket}/${key}`;
    const signature = createHmac('sha1', accessKeySecret)
      .update(`${method}\n${contentMd5}\n${contentType}\n${date}\n${ossHeaders}${resource}`)
      .digest('base64');
    const path = key.split('/').map(encodeURIComponent).join('/');
    const res = await fetchImpl(`${origin}/${path}${query ? `?${query}` : ''}`, {
      method,
      headers: { ...headers, date, authorization: `OSS ${accessKeyId}:${signature}` },
      body,
    });
    if (!res.ok) {
      throw Object.assign(new Error(`OSS ${method} ${key || '(列表)'} 失败：HTTP ${res.status}`), { status: res.status });
    }
    return res;
  }

  return {
    async listObjects({ prefix = '', marker = '', maxKeys = 1000 } = {}) {
      const query = new URLSearchParams({ 'max-keys': String(maxKeys), prefix, marker }).toString();
      const xml = await (await request('GET', '', { query })).text();
      const objects = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, block]) => ({
        key: xmlField(block, 'Key'),
        etag: (xmlField(block, 'ETag') || '').replace(/^"|"$/g, '') || null,
        lastModified: xmlField(block, 'LastModified'),
        size: Number(xmlField(block, 'Size') || 0),
      })).filter(o => o.key);
      const truncated = xmlField(xml, 'IsTruncated') === 'true';
      const nextMarker = xmlField(xml, 'NextMarker') || (objects.length ? objects[objects.length - 1].key : '');
      return { objects, truncated, nextMarker };
    },

    // 列出前缀下全部对象；since 给定时只保留 LastModified >= since 的对象（--since 回溯）。
    async listAllObjects({ prefix = '', since = null } = {}) {
      const sinceMs = since ? Date.parse(since) : null;
      if (since && !Number.isFinite(sinceMs)) throw new Error(`--since 不是合法时间：${since}`);
      const all = [];
      let marker = '';
      for (;;) {
        const page = await this.listObjects({ prefix, marker });
        all.push(...page.objects);
        if (!page.truncated || !page.nextMarker || page.nextMarker === marker) break;
        marker = page.nextMarker;
      }
      return sinceMs == null ? all : all.filter(o => Date.parse(o.lastModified) >= sinceMs);
    },

    async getObjectText(key) {
      return (await request('GET', key)).text();
    },

    async getObjectBuffer(key) {
      return Buffer.from(await (await request('GET', key)).arrayBuffer());
    },

    async putObject(key, body, { contentType = 'application/octet-stream', cacheControl, acl } = {}) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      const headers = {
        'content-type': contentType,
        'content-md5': createHash('md5').update(buf).digest('base64'),
        'content-length': String(buf.length),
        ...(cacheControl ? { 'cache-control': cacheControl } : {}),
        ...(acl ? { 'x-oss-object-acl': acl } : {}),
      };
      await request('PUT', key, { body: buf, headers });
      return { key, bytes: buf.length, sha256: sha256Hex(buf) };
    },
  };
}
