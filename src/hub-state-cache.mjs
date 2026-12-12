// 控制台轮询状态与磁盘投影共享缓存（#909）：
// - 按源文件 (ino, size, mtimeNs, ctimeNs) 增量重解析变化文件，源损坏不缓存、不掩盖；
// - 并发 miss 合并（single-flight），有界 LRU 容量淘汰；
// - 预序列化 (etag, jsonBuffer)：无 If-None-Match 直接 O(1) 回 200 + jsonBuffer，匹配条件头回 304。
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export function isSerializedPayload(candidate) {
  return Boolean(
    candidate
    && typeof candidate === 'object'
    && Buffer.isBuffer(candidate.jsonBuffer)
    && typeof candidate.etag === 'string',
  );
}

export function serializeJsonPayload(value) {
  const jsonBuffer = Buffer.from(JSON.stringify(value), 'utf8');
  const etag = `"${createHash('sha256').update(jsonBuffer).digest('base64url')}"`;
  return { value, jsonBuffer, etag, byteLength: jsonBuffer.byteLength };
}

function stripWeakEtag(tag) {
  const trimmed = String(tag ?? '').trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(headerValue, etag) {
  if (typeof headerValue !== 'string' || !etag) return false;
  const raw = headerValue.trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const target = stripWeakEtag(etag);
  if (!target) return false;
  return raw.split(',').some(part => stripWeakEtag(part) === target);
}

export function sendCachedJson(req, res, payloadOrValue, extraHeaders = {}) {
  const payload = isSerializedPayload(payloadOrValue) ? payloadOrValue : serializeJsonPayload(payloadOrValue);
  const method = String(req?.method || 'GET').toUpperCase();
  if ((method === 'GET' || method === 'HEAD') && matchesIfNoneMatch(req?.headers?.['if-none-match'], payload.etag)) {
    res.writeHead(304, { ...extraHeaders, etag: payload.etag });
    res.end();
    return 304;
  }
  res.writeHead(200, {
    ...extraHeaders,
    etag: payload.etag,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.jsonBuffer.byteLength),
  });
  if (method === 'HEAD') res.end();
  else res.end(payload.jsonBuffer);
  return 200;
}

export function createProjectionCache({ maxEntries = 64, now = Date.now } = {}) {
  const entries = new Map();
  const inflight = new Map();
  let generation = 0;
  const keyGenerations = new Map();
  const genOf = key => `${generation}:${keyGenerations.get(key) || 0}`;

  const touch = (key, entry) => {
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  };

  const getEntry = (key, { signature, ttlMs } = {}) => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (signature !== undefined && entry.signature !== signature) return undefined;
    if (Number.isFinite(ttlMs) && ttlMs >= 0 && (ttlMs === 0 || now() - entry.at >= ttlMs)) {
      entries.delete(key);
      return undefined;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  };

  return {
    get(key, options) {
      return getEntry(key, options)?.payload;
    },
    set(key, valueOrPayload, { signature = null } = {}) {
      const payload = isSerializedPayload(valueOrPayload) ? valueOrPayload : serializeJsonPayload(valueOrPayload);
      touch(key, { signature, at: now(), payload });
      return payload;
    },
    async getOrCompute(key, optionsOrFactory, maybeFactory) {
      const options = typeof optionsOrFactory === 'function' ? {} : (optionsOrFactory || {});
      const factory = typeof optionsOrFactory === 'function' ? optionsOrFactory : maybeFactory;
      if (options.signature !== undefined) {
        const hit = getEntry(key, options);
        if (hit) return hit.payload;
      }
      const gen = genOf(key);
      const pending = inflight.get(key);
      if (pending && pending.gen === gen && (options.signature === undefined || pending.sig === options.signature)) {
        return pending.promise;
      }

      const previous = entries.get(key);
      const promise = (async () => {
        try {
          const result = await factory({ previous });
          if (result && typeof result === 'object' && 'hit' in result && isSerializedPayload(result.hit)) {
            if (genOf(key) === gen) {
              touch(key, { signature: result.signature ?? previous?.signature ?? null, at: now(), payload: result.hit });
            }
            return result.hit;
          }
          let payload;
          let sig;
          if (result && typeof result === 'object' && ('value' in result || 'payload' in result) && 'signature' in result) {
            const raw = 'payload' in result ? result.payload : result.value;
            payload = isSerializedPayload(raw) ? raw : serializeJsonPayload(raw);
            sig = result.signature;
          } else {
            payload = isSerializedPayload(result) ? result : serializeJsonPayload(result);
            sig = options.signature ?? null;
          }
          if (previous && previous.payload.etag === payload.etag) payload = previous.payload;
          if (genOf(key) === gen) touch(key, { signature: sig, at: now(), payload });
          return payload;
        } catch (error) {
          if (entries.get(key) === previous) entries.delete(key);
          throw error;
        }
      })().finally(() => {
        if (inflight.get(key)?.promise === promise) inflight.delete(key);
      });

      inflight.set(key, { gen, sig: options.signature, promise });
      return promise;
    },
    invalidate(key) {
      if (key !== undefined) {
        entries.delete(key);
        keyGenerations.set(key, (keyGenerations.get(key) || 0) + 1);
      } else {
        entries.clear();
        generation += 1;
        keyGenerations.clear();
      }
    },
    clear() {
      this.invalidate();
      inflight.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

export function createIncrementalDirCache({
  directory,
  isEntryFile = name => name.endsWith('.json') && !name.startsWith('.'),
  parseFile = contents => JSON.parse(contents),
  onReadError = error => error,
  failClosed = true,
  maxFiles = 4096,
  batchSize = 32,
} = {}) {
  const fileCache = new Map();
  let revision = 0;
  let generation = 0;
  let lastSnapshot = null;
  let inflight = null;

  const stampOf = st => `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const errorKeyOf = list => list.map(item => `${item.name}:${item.error?.message || item.error}`).join('\0');

  async function scan(scanGen) {
    let names;
    try {
      names = (await readdir(directory)).filter(isEntryFile).sort();
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const hadData = Boolean(fileCache.size || lastSnapshot?.values?.length || lastSnapshot?.errors?.length);
        if (scanGen === generation) fileCache.clear();
        if (scanGen !== generation) return { revision: ++revision, values: [], entries: [], errors: [], errorKey: '' };
        if (!lastSnapshot || hadData) {
          revision += 1;
          lastSnapshot = { revision, values: [], entries: [], errors: [], errorKey: '' };
        }
        return lastSnapshot;
      }
      if (scanGen === generation) lastSnapshot = null;
      throw error;
    }

    const present = new Set(names);
    let validChanged = !lastSnapshot;
    if (scanGen === generation) {
      for (const cachedName of [...fileCache.keys()]) {
        if (!present.has(cachedName)) {
          fileCache.delete(cachedName);
          validChanged = true;
        }
      }
    }

    const entries = [];
    const errors = [];
    for (let offset = 0; offset < names.length; offset += batchSize) {
      const slice = names.slice(offset, offset + batchSize);
      const batch = await Promise.all(slice.map(async name => {
        const filePath = path.join(directory, name);
        let st;
        try {
          st = await stat(filePath, { bigint: true });
        } catch (rawErr) {
          if (scanGen === generation) fileCache.delete(name);
          if (rawErr?.code === 'ENOENT' && !failClosed) return null;
          const err = onReadError(rawErr);
          if (failClosed) { if (scanGen === generation) lastSnapshot = null; throw err; }
          return { error: { name, error: err } };
        }
        const stamp = stampOf(st);
        const hit = scanGen === generation ? fileCache.get(name) : undefined;
        if (hit && hit.stamp === stamp) {
          fileCache.delete(name);
          fileCache.set(name, hit);
          return { name, stamp, value: hit.value };
        }
        if (scanGen === generation) fileCache.delete(name);
        let contents;
        try {
          contents = await readFile(filePath, 'utf8');
        } catch (rawErr) {
          if (rawErr?.code === 'ENOENT' && !failClosed) return null;
          const err = onReadError(rawErr);
          if (failClosed) { if (scanGen === generation) lastSnapshot = null; throw err; }
          return { error: { name, error: err } };
        }
        try {
          const value = parseFile(contents, name, stamp);
          if (scanGen === generation) fileCache.set(name, { stamp, value });
          return { name, stamp, value, fresh: true };
        } catch (err) {
          if (failClosed) { if (scanGen === generation) lastSnapshot = null; throw err; }
          return { error: { name, error: err } };
        }
      }));
      for (const item of batch) {
        if (!item) continue;
        if (item.error) errors.push(item.error);
        else {
          if (item.fresh) validChanged = true;
          entries.push(item);
        }
      }
    }

    // 失效扫描独占一个修订号（不写 lastSnapshot），防止下一次扫描复用后让按修订号缓存的消费者卡在旧内容。
    if (scanGen !== generation) {
      return { revision: ++revision, values: entries.map(item => item.value), entries, errors, errorKey: errorKeyOf(errors) };
    }

    while (fileCache.size > maxFiles) fileCache.delete(fileCache.keys().next().value);

    const nextErrorKey = errorKeyOf(errors);
    if (
      validChanged
      || nextErrorKey !== (lastSnapshot?.errorKey ?? '')
      || entries.length !== (lastSnapshot?.entries?.length || 0)
    ) {
      revision += 1;
      lastSnapshot = { revision, values: entries.map(item => item.value), entries, errors, errorKey: nextErrorKey };
    }
    return lastSnapshot;
  }

  return {
    read() {
      const gen = generation;
      if (inflight && inflight.gen === gen) return inflight.promise;
      const promise = scan(gen).finally(() => {
        if (inflight?.promise === promise) inflight = null;
      });
      inflight = { gen, promise };
      return promise;
    },
    invalidate(name) {
      generation += 1;
      if (name !== undefined) fileCache.delete(name);
      else fileCache.clear();
      lastSnapshot = null;
      inflight = null;
    },
    get cachedFileCount() {
      return fileCache.size;
    },
  };
}
