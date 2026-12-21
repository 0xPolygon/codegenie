/**
 * Pinned HTTPS/1.1 keep-alive fetch adapter for evals/runner/http1-meter.mjs.
 * Rejects non-HTTPS, off-origin, and HTTP/2+ responses to avoid multiplexed
 * HTTP/2 transport resets on long streaming sessions.
 */
import https from 'node:https';
import { API } from './http1-meter.mjs';

const h1Agent = new https.Agent({ keepAlive: true, maxSockets: 96, keepAliveMsecs: 15_000 });

export function http1Fetch(input, init = {}) {
  if (input instanceof Request) {
    return Promise.reject(new TypeError('http1Fetch takes a URL and init, not a Request object'));
  }
  const url = new URL(String(input));
  if (url.protocol !== 'https:' || url.origin !== new URL(API).origin) {
    return Promise.reject(new Error('Unexpected endpoint for pinned benchmark transport'));
  }
  return new Promise((resolve, reject) => {
    const headersObj = {};
    const srcHeaders = new Headers(init.headers);
    srcHeaders.forEach((v, k) => { headersObj[k] = v; });
    const req = https.request(url, {
      method: (init.method ?? 'GET').toUpperCase(),
      headers: headersObj,
      agent: h1Agent,
      signal: init.signal
    }, (res) => {
      if (res.httpVersionMajor !== 1) {
        res.destroy();
        reject(new Error(`Expected HTTPS/1.x, received ${res.httpVersion}`));
        return;
      }
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) respHeaders.append(k, item);
        } else if (v !== undefined) {
          respHeaders.set(k, v);
        }
      }
      let streamClosed = false;
      const stream = new ReadableStream({
        start(controller) {
          res.on('data', (chunk) => { if (!streamClosed) controller.enqueue(new Uint8Array(chunk)); });
          res.on('end', () => { if (!streamClosed) { streamClosed = true; controller.close(); } });
          res.on('error', (err) => { if (!streamClosed) { streamClosed = true; controller.error(err); } });
        },
        cancel() {
          streamClosed = true;
          res.destroy();
        }
      });
      resolve(new Response(stream, {
        status: res.statusCode ?? 500,
        statusText: res.statusMessage ?? '',
        headers: respHeaders
      }));
    });
    req.on('error', reject);
    if (init.body !== undefined && init.body !== null) {
      req.write(typeof init.body === 'string' || Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body));
    }
    req.end();
  });
}
