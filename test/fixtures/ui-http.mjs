// HTTP helper for the UI tests: raw requests with full control over Host / Origin / token.

import http from 'node:http';

/**
 * Request the UI server.
 * @param {{port:number, token:string}} srv
 * @param {string} method
 * @param {string} path
 * @param {{body?:any, token?:string|null, headers?:object}} [opts]
 *   token null = send no token; headers override defaults (e.g. Host, Origin, Content-Type)
 * @returns {Promise<{status:number, headers:object, json:any, text:string, buf:Buffer}>}
 */
export function call(srv, method, path, { body, token = srv.token, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: `127.0.0.1:${srv.port}`, Connection: 'close' };
    if (token) h['X-Bunshin-Token'] = token;
    let payload;
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    Object.assign(h, headers);
    for (const [k, v] of Object.entries(h)) if (v === null || v === undefined) delete h[k];
    const req = http.request({ host: '127.0.0.1', port: srv.port, method, path, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text, buf });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Sleep `ms`. */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Tests normally use ephemeral ports; a bounded run can reserve four consecutive ports. */
export function testPort(offset) {
  return process.env.BUNSHIN_UI_TEST_PORT ? Number(process.env.BUNSHIN_UI_TEST_PORT) + offset : 0;
}
