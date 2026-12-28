import http from 'node:http';
import { Transform, pipeline } from 'node:stream';

// Byte state is bounded even for an arbitrarily long data or comment line.
export function createSseCommentFilter() {
  let lineStart = true;
  let comment = false;
  let commentSeen = false;
  let eventHasFields = false;
  let afterCr = false;
  let dropLf = false;
  return new Transform({
    transform(chunk, encoding, done) {
      const output = Buffer.allocUnsafe(chunk.length);
      let length = 0;
      for (const byte of chunk) {
        if (afterCr) {
          afterCr = false;
          if (byte === 10) { if (!dropLf) output[length++] = byte; continue; }
        }
        let drop = comment;
        if (lineStart) {
          comment = byte === 58;
          drop = comment;
          if (comment) commentSeen = true;
          if (byte === 10 || byte === 13) {
            // Remove the empty delimiter of a comment-only event, not data-event boundaries.
            drop = commentSeen && !eventHasFields;
            commentSeen = false;
            eventHasFields = false;
          } else {
            lineStart = false;
            if (!comment) eventHasFields = true;
          }
        }
        if (!drop) output[length++] = byte;
        if (byte === 10 || byte === 13) {
          afterCr = byte === 13;
          dropLf = drop;
          lineStart = true;
          comment = false;
        }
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

export async function startSseRelay({ proxyUrl, sessionId, onFailure = () => {} } = {}) {
  const target = new URL(proxyUrl);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.username || target.password
    || target.pathname !== '/' || target.search || target.hash) throw new Error('SSE relay requires a loopback proxy origin');
  if (sessionId) http.validateHeaderValue('x-acp-session', String(sessionId));
  const sockets = new Set();
  const active = new Set();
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
    const headers = forwardHeaders(req.headers);
    headers.host = target.host;
    headers['accept-encoding'] = 'identity';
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
      const streams = sse ? [response, createSseCommentFilter(), res] : [response, res];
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
    req.pipe(outgoing);
  });
  server.requestTimeout = 0;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const close = () => {
    if (closing) return closing;
    closed = true;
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
