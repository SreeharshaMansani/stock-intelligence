'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const directory = join(__dirname, '../src/watchlist-ui');
const source = readFileSync(join(directory, 'app.js'), 'utf8');
const markup = readFileSync(join(directory, 'index.html'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const signedIn = { email: 'alice@example.test', active: true, stocks: ['ONE.NS'] };

async function browser(user) {
  const elements = new Map();
  function element() {
    return { hidden: false, value: '', textContent: '', disabled: false, children: [], listeners: {},
      classList: { toggle() {} }, focus() {}, setAttribute() {}, reset() {},
      addEventListener(type, listener) { this.listeners[type] = listener; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; } };
  }
  for (const [, id] of markup.matchAll(/\bid="([^"]+)"/g)) elements.set(id, element());
  const get = id => { assert.ok(elements.has(id), 'Unknown DOM element: ' + id); return elements.get(id); };
  const requests = [], replies = [], mismatches = [];
  const respond = (path, status, body) => replies.push({ path: '/api/watchlist' + path, status, body });
  respond('', user ? 200 : 401, user || {});
  runInNewContext(source, {
    document: { getElementById: get, createElement: element },
    async fetch(url, options = {}) {
      requests.push({ url, body: options.body ? JSON.parse(options.body) : null });
      const reply = replies.shift();
      if (reply?.path !== url) {
        mismatches.push({ expected: reply?.path, actual: url });
        throw new Error('Unexpected browser request');
      }
      return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, async json() { return reply.body; } };
    },
  });
  await settle();
  return { get, requests, respond,
    async event(id, type = 'submit') {
      const target = get(id), submitter = element();
      assert.equal(typeof target.listeners[type], 'function');
      await target.listeners[type]({ preventDefault() {}, submitter, target, currentTarget: target });
      await settle();
      assert.equal(submitter.disabled, false);
      assert.deepEqual(mismatches, []);
      assert.equal(replies.length, 0, 'Expected browser request was not made');
    },
  };
}

test('signed-out page shows Google login without a code form', async () => {
  const page = await browser();
  assert.equal(page.get('sign-in').hidden, false);
  assert.doesNotMatch(markup, /code-form|email-form/);
});
test('Google session opens the watchlist and sign-out hides it', async () => {
  const page = await browser(signedIn);
  assert.equal(page.get('account-email').textContent, signedIn.email);
  page.respond('/logout', 200, { ok: true });
  await page.event('sign-out', 'click');
  assert.equal(page.get('watchlist').hidden, true);
});
