import http from 'node:http';
import { Transform, pipeline } from 'node:stream';

const MAX_SSE_LINE_BYTES = 2 * 1024 * 1024;
const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;
const MAX_GEMINI_BODY_BYTES = 8 * 1024 * 1024;
const MAX_SIGNATURES_PER_SESSION = 512;
const MAX_CANDIDATE_GROUPS_PER_RESPONSE = 8;
const MAX_CALL_IDS_PER_GROUP = 128;
const SIGNATURE_TTL_MS = 30 * 60_000;

function markSignatureAmbiguous(id, signatures, expiresAt) {
  signatures.delete(id);
  signatures.set(id, { signature: null, expiresAt });
  while (signatures.size > MAX_SIGNATURES_PER_SESSION) signatures.delete(signatures.keys().next().value);
}

function rememberGeminiCallSignatures(eventData, signatures, now, groups) {
  if (!eventData) return;
  let value;
  try { value = JSON.parse(eventData); } catch { return; }
  for (const candidate of Array.isArray(value?.candidates) ? value.candidates : []) {
    const index = Number.isInteger(candidate?.index) ? candidate.index : 0;
    let group = groups.get(index);
    const finished = typeof candidate?.finishReason === 'string' && candidate.finishReason.length > 0;
    if (!group) {
      if (groups.size >= MAX_CANDIDATE_GROUPS_PER_RESPONSE) continue;
      group = { ids: new Set(), signatures: new Set(), ambiguous: false };
    }
    const content = candidate?.content;
    if (content?.role === 'model' && Array.isArray(content.parts)) {
      for (const part of content.parts) {
        const id = part?.functionCall?.id;
        if (typeof id === 'string' && id.length > 0) {
          if (id.length > 512) {
            group.ambiguous = true;
            markSignatureAmbiguous(id, signatures, now() + SIGNATURE_TTL_MS);
            continue;
          }
          group.ids.add(id);
          if (group.ids.size > MAX_CALL_IDS_PER_GROUP) {
            group.ids.delete(id);
            group.ambiguous = true;
            markSignatureAmbiguous(id, signatures, now() + SIGNATURE_TTL_MS);
          }
        }
        const signature = part?.thoughtSignature;
        if (!group.ambiguous && typeof signature === 'string' && signature.length > 0 && signature.length <= 16_384) {
          if (!group.signatures.has(signature) && group.signatures.size >= 2) group.ambiguous = true;
          else group.signatures.add(signature);
        }
      }
    }
    if (finished) {
      const expiresAt = now() + SIGNATURE_TTL_MS;
      if (!group.ambiguous && group.signatures.size === 1) {
        const signature = group.signatures.values().next().value;
        for (const id of group.ids) {
          const existing = signatures.get(id);
          if (existing && existing.expiresAt > now() && existing.signature !== signature) {
            markSignatureAmbiguous(id, signatures, expiresAt);
          } else {
            signatures.delete(id);
            signatures.set(id, { signature, expiresAt });
            while (signatures.size > MAX_SIGNATURES_PER_SESSION) signatures.delete(signatures.keys().next().value);
          }
        }
      } else {
        for (const id of group.ids) markSignatureAmbiguous(id, signatures, expiresAt);
      }
      groups.delete(index);
    } else if (group.ids.size > 0 || group.signatures.size > 0 || group.ambiguous) {
      groups.set(index, group);
    }
  }
}

export function restoreGeminiCallSignatures(body, signatures, now = () => Date.now()) {
  if (!Buffer.isBuffer(body) || body.length > MAX_GEMINI_BODY_BYTES) return body;
  let value;
  try { value = JSON.parse(body.toString('utf8')); } catch { return body; }
  if (!Array.isArray(value?.contents)) return body;
  let changed = false;
  for (const content of value.contents) {
    if (!content || content.role !== 'model' || !Array.isArray(content.parts)) continue;
    const calls = content.parts.filter(part => part?.functionCall && typeof part.functionCall === 'object');
    if (calls.length === 0 || calls.some(part => typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0)) continue;
    const callIds = new Set();
    let signature;
    let unambiguous = true;
    for (const part of calls) {
      const id = part.functionCall.id;
      if (typeof id !== 'string' || id.length === 0 || callIds.has(id)) { unambiguous = false; break; }
      callIds.add(id);
      const entry = signatures.get(id);
      if (!entry) { unambiguous = false; break; }
      if (entry.expiresAt <= now()) { signatures.delete(id); unambiguous = false; break; }
      if (typeof entry.signature !== 'string' || entry.signature.length === 0
        || (signature !== undefined && signature !== entry.signature)) { unambiguous = false; break; }
      signature = entry.signature;
    }
    if (!unambiguous || signature === undefined) continue;
    calls[0].thoughtSignature = signature;
    changed = true;
  }
  return changed ? Buffer.from(JSON.stringify(value), 'utf8') : body;
}

export function createGeminiSignatureRequestFilter(signatures, now = () => Date.now()) {
  let bytes = 0;
  let overflow = false;
  const chunks = [];
  return new Transform({
    transform(chunk, encoding, done) {
      if (overflow) { this.push(chunk); done(); return; }
      bytes += chunk.length;
      if (bytes > MAX_GEMINI_BODY_BYTES) {
        overflow = true;
        for (const buffered of chunks) this.push(buffered);
        chunks.length = 0;
        this.push(chunk);
      } else {
        chunks.push(Buffer.from(chunk));
      }
      done();
    },
    flush(done) {
      if (!overflow && chunks.length > 0) this.push(restoreGeminiCallSignatures(Buffer.concat(chunks, bytes), signatures, now));
      chunks.length = 0;
      done();
    },
  });
}

// Byte state is bounded even for an arbitrarily long data or comment line.
export function createSseCommentFilter({ onEvent = () => {} } = {}) {
  let lineStart = true;
  let comment = false;
  let commentSeen = false;
  let eventHasFields = false;
  let eventOverflow = false;
  let afterCr = false;
  let dropLf = false;
  let line = [];
  let eventData = [];
  let eventBytes = 0;
  let eventSep = '\n';
  return new Transform({
    transform(chunk, encoding, done) {
      const output = Buffer.allocUnsafe(chunk.length);
      let length = 0;
      const flushEvent = () => {
        if (eventHasFields && !eventOverflow) {
          try { onEvent(eventData.join(eventSep)); } catch { /* observation must not affect the stream */ }
        }
        eventHasFields = false;
        eventOverflow = false;
        eventData = [];
        eventBytes = 0;
        eventSep = '\n';
      };
      for (const byte of chunk) {
        if (afterCr) {
          afterCr = false;
          if (byte === 10) { if (!dropLf) output[length++] = byte; continue; }
        }
        if (lineStart) {
          comment = byte === 58;
          lineStart = false;
        }
        if (byte === 10 || byte === 13) {
          let drop = comment;
          if (!comment && line.length === 0) {
            drop = commentSeen && !eventHasFields;
            flushEvent();
            commentSeen = false;
          } else if (comment) {
            commentSeen = true;
          } else if (line.length > 0) {
            eventHasFields = true;
            if (line.length >= 5 && line[0] === 100 && line[1] === 97 && line[2] === 116 && line[3] === 97 && line[4] === 58 && !eventOverflow) {
              let start = 5;
              if (line[start] === 32) start++;
              const data = Buffer.from(line.slice(start)).toString('utf8');
              eventData.push(data);
              eventBytes += Buffer.byteLength(data, 'utf8');
              if (eventBytes > MAX_SSE_EVENT_BYTES) { eventOverflow = true; eventData = []; }
              eventSep = byte === 13 ? '\r\n' : '\n';
            }
          }
          if (!drop) output[length++] = byte;
          line = [];
          afterCr = byte === 13;
          dropLf = drop;
          lineStart = true;
          comment = false;
          continue;
        }
        if (!comment && line.length < MAX_SSE_LINE_BYTES) line.push(byte);
        else if (!comment) eventOverflow = true;
        if (!comment) output[length++] = byte;
      }
      if (length) this.push(output.subarray(0, length));
      done();
    },
  });
}

function forwardHeaders(input) {
  const headers = { ...input };
  const connectionKeys = String(headers.connection || '').split(',').map(key => key.trim().toLowerCase());
  for (const key of [...connectionKeys, 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade']) delete headers[key];
  return headers;
}

function isGeminiGenerateContentPath(url) {
  return /(?:^|\/)v1(?:beta\d*|internal)?:(?:generateContent|streamGenerateContent)(?:\?|$)/.test(url);
}

export async function startSseRelay({ proxyUrl, sessionId, onFailure = () => {} } = {}) {
  const target = new URL(proxyUrl);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.username || target.password
    || target.pathname !== '/' || target.search || target.hash) throw new Error('SSE relay requires a loopback proxy origin');
  if (sessionId) http.validateHeaderValue('x-acp-session', String(sessionId));
  const sockets = new Set();
  const active = new Set();
  const signatures = new Map();
  let closing = null;
  let closed = false;
  let relayHost;
  const server = http.createServer((req, res) => {
    if (closed || req.headers.origin || req.headers.host !== relayHost || !req.url?.startsWith('/')) {
      res.writeHead(403); res.end(); return;
    }
    let incoming;
    let downstreamGone = false;
    let failed = false;
    const modifyRequest = req.method === 'POST' && isGeminiGenerateContentPath(req.url || '');
    const signatureGroups = new Map();
    const headers = forwardHeaders(req.headers);
    headers.host = target.host;
    headers['accept-encoding'] = 'identity';
    // The JSON filter can add a signature and change the body length.
    if (modifyRequest) delete headers['content-length'];
    if (sessionId) headers['x-acp-session'] = String(sessionId);
    const outgoing = http.request({ hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers,
      agent: false }, response => {
      incoming = response;
      const responseHeaders = forwardHeaders(response.headers);
      const sse = /^text\/event-stream(?:\s*;|$)/i.test(String(responseHeaders['content-type'] || ''));
      if (sse && ![undefined, 'identity'].includes(responseHeaders['content-encoding'])) {
        fail(); return;
      }
      if (sse) delete responseHeaders['content-length'];
      res.writeHead(response.statusCode, responseHeaders);
      res.flushHeaders();
      response.on('error', () => { if (!downstreamGone) fail(); });
      const observeResponse = sse && isGeminiGenerateContentPath(req.url || '')
        ? createSseCommentFilter({ onEvent: eventData => rememberGeminiCallSignatures(eventData, signatures, Date.now, signatureGroups) })
        : null;
      const streams = observeResponse ? [response, observeResponse, res] : sse ? [response, createSseCommentFilter(), res] : [response, res];
      pipeline(...streams, error => { if (error && !downstreamGone) fail(); });
    });
    const cancel = () => { outgoing.destroy(); incoming?.destroy(); active.delete(cancel); };
    const fail = () => {
      if (failed) return;
      failed = true;
      if (!closed) onFailure();
      cancel();
      if (!res.headersSent) { res.writeHead(502); res.end('SSE relay unavailable'); }
      else res.destroy();
    };
    active.add(cancel);
    outgoing.on('error', () => { if (!res.destroyed) fail(); });
    req.on('error', cancel);
    res.on('close', () => { downstreamGone = true; cancel(); });
    const requestFilter = modifyRequest ? createGeminiSignatureRequestFilter(signatures) : null;
    pipeline(req, ...(requestFilter ? [requestFilter] : []), outgoing, error => { if (error && !downstreamGone) fail(); });
  });
  server.requestTimeout = 0;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const close = () => {
    if (closing) return closing;
    closed = true;
    signatures.clear();
    closing = new Promise(resolve => {
      server.close(resolve);
      for (const cancel of active) cancel();
      for (const socket of sockets) socket.destroy();
    });
    return closing;
  };
  await new Promise((resolve, reject) => {
    const fail = () => { clearTimeout(timer); void close(); reject(new Error('SSE relay listener unavailable')); };
    const timer = setTimeout(fail, 800);
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      clearTimeout(timer); server.removeListener('error', fail);
      if (closed) { server.close(); reject(new Error('SSE relay startup cancelled')); return; }
      relayHost = `127.0.0.1:${server.address().port}`;
      server.on('error', () => { onFailure(); void close(); });
      resolve();
    });
  });
  return { url: `http://${relayHost}`, close };
}
