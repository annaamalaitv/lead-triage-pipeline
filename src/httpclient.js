import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { safeLookup, isPrivateAddress } from './netguard.js';

/**
 * Small HTTP client on top of node:http so we can plug in safeLookup (SSRF guard)
 * and cap both time and body size. fetch() doesn't let us do the lookup part.
 *
 * Resolves with { status, headers, body, finalUrl } or rejects with an Error.
 */
export function safeRequest(urlStr, {
  method = 'GET', headers = {}, body = null, timeoutMs = 5000, maxBytes = 256 * 1024, maxRedirects = 3,
} = {}) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    let currentReq = null;
    // Hard wall-clock limit. The socket 'timeout' option only fires on idle sockets,
    // so a server dribbling one byte a second would otherwise keep us waiting.
    const hardTimer = setTimeout(() => {
      currentReq?.destroy();
      done(reject, new Error(`Timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(hardTimer); fn(v); } };

    const go = (target, redirectsLeft) => {
      let url;
      try { url = new URL(target); } catch { return done(reject, new Error(`Invalid URL: ${target}`)); }
      if (!['http:', 'https:'].includes(url.protocol)) return done(reject, new Error(`Unsupported protocol ${url.protocol}`));
      if (url.port && !['80', '443'].includes(url.port)) return done(reject, new Error(`Port ${url.port} not allowed`));
      // Node skips the custom lookup entirely for IP literals, so check those here.
      const bareHost = url.hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(bareHost) && isPrivateAddress(bareHost)) {
        return done(reject, Object.assign(new Error(`Blocked: ${bareHost} is a private/reserved address`), { code: 'EBLOCKED' }));
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) return done(reject, new Error(`Timed out after ${timeoutMs}ms`));

      const lib = url.protocol === 'https:' ? https : http;
      const req = currentReq = lib.request(url, {
        method,
        lookup: safeLookup,
        headers: { 'User-Agent': 'LeadTriageBot/1.0 (+enrichment check)', Accept: 'text/html,application/json;q=0.9,*/*;q=0.5', ...headers },
        timeout: remaining,
      }, (res) => {
        const status = res.statusCode;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && method === 'GET') {
          res.resume();
          if (redirectsLeft <= 0) return done(reject, new Error('Too many redirects'));
          return go(new URL(res.headers.location, url).toString(), redirectsLeft - 1);
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= maxBytes) chunks.push(c);
          else res.destroy(); // enough for a <title>; stop downloading
        });
        const finish = () => done(resolve, {
          status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), finalUrl: url.toString(),
        });
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', finish);
      });

      req.on('timeout', () => req.destroy(new Error(`Timed out after ${timeoutMs}ms`)));
      req.on('error', (err) => done(reject, err));
      if (body) req.write(body);
      req.end();
    };

    go(urlStr, maxRedirects);
  });
}
