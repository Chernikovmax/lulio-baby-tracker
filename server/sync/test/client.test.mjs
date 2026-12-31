import assert from 'node:assert/strict';
import test from 'node:test';
import { api } from '../api.mjs';
import { operate } from '../operator.mjs';
import { local } from './local.mjs';
import { clock, entry, diaper, native, high } from './fixtures.mjs';
import { exchange, issue } from '../../../src/app/core/services/yandex-transport.ts';
import { YANDEX_TEST_ENDPOINTS } from '../../../src/app/core/services/yandex-endpoints.ts';

const endpoint = 'https://synthetic.invalid/sync';
function fixture(t, store, intercept) {
  // In-process only. No HTTP listener, DNS, credentials or production endpoint.
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, endpoint);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    const event = { httpMethod: options.method, headers: { ...options.headers, Origin: native }, body: options.body };
    const result = await api(event, fn => fn(store));
    const override = await intercept?.(JSON.parse(event.body), result);
    return override ?? new Response(result.body, { status: result.statusCode, headers: result.headers });
  });
  YANDEX_TEST_ENDPOINTS.push(endpoint);
  t.after(() => YANDEX_TEST_ENDPOINTS.pop());
}

test('two installations: activation, byte and count staging, lost commit, page restart, rotation and revocation', async t => {
  const advance = clock(t), store = local(t);
  const family = await operate(store, { op: 'create', cycles: {} });
  const invite = () => operate(store, { op: 'invite', family: family.family });
  const first = await invite(), second = await invite();
  let commits = 0, stages = 0, pages = 0, rotations = 0;
  fixture(t, store, (body, result) => {
    if (body.op === 'stage') stages++;
    if (body.op === 'commit' && ++commits === 1) {
      assert.equal(result.statusCode, 200);
      throw new TypeError('connection lost');
    }
    if (body.op === 'page' && ++pages === 1) return new Response('{"error":"restart"}', { status: 409 });
    if (body.op === 'refresh') rotations++;
  });
  await assert.rejects(issue(`${endpoint}?x=1`, first.invitation), /endpoint/);
  const a = await issue(endpoint, first.invitation), b = await issue(endpoint, second.invitation);
  await assert.rejects(issue(endpoint, first.invitation), /unauthorized/);
  const unexpected = () => assert.fail('unexpected rotation');
  assert.deepEqual((await exchange(endpoint, a, null, 0, {}, unexpected)).entries, {});
  const { epoch } = await operate(store, { op: 'mode', family: family.family, epoch: family.epoch, mode: 'writable' });
  const entries = Object.fromEntries(Array.from({ length: 135 }, (_, n) => [`event:${n}`, entry(diaper(String(n), n < 24 ? 'ж'.repeat(6100) : ''))]));
  entries.sleepTimer = entry(null);
  const written = await exchange(endpoint, a, epoch, 0, entries, unexpected);
  assert.equal(written.version, 1);
  assert.deepEqual(written.entries, entries);
  assert.ok(stages > 1 && pages > 1 && commits === 3);
  advance(16);
  let fresh;
  const deletion = { 'event:1': entry(null, 1, high) };
  const read = await exchange(endpoint, b, epoch, 0, deletion, next => { fresh = next; });
  assert.equal(rotations, 1);
  assert.equal(read.version, 2);
  assert.deepEqual(read.entries, { ...entries, ...deletion });
  assert.deepEqual((await exchange(endpoint, fresh, epoch, 2, entries, unexpected)).entries, {});
  await operate(store, { op: 'revoke', family: family.family, device: second.device });
  await assert.rejects(exchange(endpoint, fresh, epoch, 2, {}, unexpected), /unauthorized/);
  await assert.rejects(exchange(endpoint, a, epoch, 0, Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`event:${i}`, entry(null)])), unexpected), /size/);
  await assert.rejects(exchange(endpoint, a, epoch, 0, { 'event:x': entry(diaper('x', 'я'.repeat(8300))) }, unexpected), /size/);
});

test('rejects mixed versions, duplicate keys, truncated confirmation and oversized response', async t => {
  const store = local(t);
  const { family } = await operate(store, { op: 'create', cycles: {} });
  const { invitation } = await operate(store, { op: 'invite', family });
  let bad;
  fixture(t, store, (body, result) => {
    if (body.op === 'activate') return;
    if (body.op === 'exchange') {
      const page = { ...JSON.parse(result.body), version: 1, entries: { sleepTimer: entry(null) }, next: 'continue' };
      bad = { ...page, next: null, ...bad };
      return Response.json(page);
    }
    return Response.json(bad);
  });
  const session = await issue(endpoint, invitation);
  for (const [patch, error] of [[{ version: 2 }, /invalid/], [{}, /duplicate/], [{ confirmation: null }, /invalid/],
    [{ extra: 'ж'.repeat(50000) }, /size/]]) {
    bad = patch;
    await assert.rejects(exchange(endpoint, session, null, 0, {}, () => assert.fail()), error);
  }
});
