'use strict';
const { Readable } = require('node:stream');

function dispatch(server, { url, method = 'GET', headers = {}, body } = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined && !requestHeaders['content-type']) requestHeaders['content-type'] = 'application/json';
  const input = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = Object.assign(Readable.from(input), { url, method, headers: requestHeaders });

  return new Promise((resolve, reject) => {
    const responseHeaders = {};
    let status;
    const res = {
      setHeader(key, value) { responseHeaders[key.toLowerCase()] = value; },
      writeHead(code, fields) {
        status = code;
        for (const [key, value] of Object.entries(fields)) res.setHeader(key, value);
      },
      end(output) {
        const text = Buffer.from(output || '').toString('utf8');
        const body = text && responseHeaders['content-type']?.includes('application/json') ? JSON.parse(text) : text;
        resolve({ status, headers: responseHeaders, body });
      },
    };
    const [listener] = server.listeners('request');
    Promise.resolve(listener(req, res)).catch(reject);
  });
}

module.exports = { dispatch };
