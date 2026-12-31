import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { api, handler } from '../api.mjs';
import { operate } from '../operator.mjs';
import { local } from './local.mjs';
import { clock, diaper, entry, event, native, post, setup, web } from './fixtures.mjs';

const many = (n, note = '') => Object.fromEntries(Array.from({ length: n }, (_, i) =>
  [`event:${i}`, entry(diaper(String(i), note))]));

test('byte and row limited snapshot, stable replay, no mixed versions, no continuation after revoke', async t => {
  const advance = clock(t);
  const store = local(t);
  const { family, sync, a, b } = await setup(store);
  const big = many(12, '🌙'.repeat(3500));
  const one = await post(store, sync(big), a.access);
  assert.ok(one.next && Object.keys(one.entries).length < 12);
  const next = { op: 'page', next: one.next };
  const second = await post(store, next, a.access);
  assert.deepEqual({ ...one.entries, ...second.entries }, big);
  assert.equal(second.next, null);
  assert.deepEqual(await post(store, next, a.access), second);
  await post(store, next, b.access, 409);
  await post(store, { ...next, next: next.next + 'a' }, a.access, 409);
  const more = many(75);
  for (const record of Object.values(more)) record.revision = 2;
  const changed = await post(store, sync(more, 0), b.access);
  assert.equal(changed.version, 2);
  assert.equal((await post(store, next, a.access, 409)).error, 'restart');
  const all = { ...changed.entries };
  let page = changed;
  while (page.next) {
    page = await post(store, { op: 'page', next: page.next }, b.access);
    assert.equal(page.version, 2);
    for (const key of Object.keys(page.entries)) assert.ok(!(key in all));
    Object.assign(all, page.entries);
  }
  assert.deepEqual(all, more);
  advance(10);
  await post(store, { op: 'page', next: changed.next }, b.access, 409);
  const fresh = await post(store, sync(), b.access);
  await operate(store, { op: 'revoke', family, device: b.device });
  await post(store, { op: 'page', next: fresh.next }, b.access, 401);
});

test('a long delta excludes superseded keys and includes the posting device exactly once', async t => {
  const store = local(t);
  const { a, b, sync } = await setup(store);
  const base = many(62);
  await post(store, sync(base), a.access);
  const update = { 'event:0': entry(null, 2), 'event:🌙': entry(null), 'event:': entry(null) };
  let page = await post(store, sync(update), b.access);
  const ordered = Object.entries(page.entries);
  while (page.next) {
    page = await post(store, { op: 'page', next: page.next }, b.access);
    ordered.push(...Object.entries(page.entries));
  }
  assert.equal(ordered.length, 64);
  assert.deepEqual(ordered.slice(-3).map(([key]) => key), ['event:0', 'event:', 'event:🌙']);
  assert.deepEqual(Object.fromEntries(ordered), { ...base, ...update });
});

test('private multipart upload publishes all or nothing; expiration, replay and migration fence', async t => {
  const advance = clock(t);
  const store = local(t);
  const { scope, epoch, family, a, b, sync } = await setup(store);
  const chunks = [many(9, 'я'.repeat(6500)), { 'event:other': entry(diaper('other', 'я'.repeat(6500))), ...Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [`event:x${i}`, entry(diaper(`x${i}`, 'я'.repeat(6500)))])) }];
  const manifest = chunks.map(x => createHash('sha256').update(JSON.stringify(x)).digest('base64url'));
  const commit = { op: 'commit', manifest, epoch, scope, since: 0 };
  const stage = i => ({ ...commit, op: 'stage', index: i, entries: chunks[i] });
  await post(store, { ...stage(1), entries: chunks[0] }, a.access, 400);
  await post(store, stage(0), a.access);
  await post(store, commit, a.access, 409);
  await post(store, stage(1), a.access);
  await post(store, commit, b.access, 409);
  assert.equal((await post(store, sync(), b.access)).version, 0);
  advance(15);
  const renewed = await post(store, { op: 'refresh' }, a.refresh);
  const token = renewed.access;
  await post(store, commit, token, 409);
  await post(store, stage(0), token);
  await post(store, stage(1), token);
  assert.equal((await post(store, commit, token)).version, 1);
  assert.equal((await post(store, commit, token)).version, 1);
  const snapshot = {};
  let result = await post(store, sync(), token);
  while (true) {
    Object.assign(snapshot, result.entries);
    if (!result.next) break;
    result = await post(store, { op: 'page', next: result.next }, token);
  }
  assert.deepEqual(snapshot, { ...chunks[0], ...chunks[1] });
  const frozen = await operate(store, { op: 'mode', mode: 'readOnly', epoch, family });
  for (const packet of [stage(1), commit, sync({ breastTimer: entry(null) })]) {
    assert.equal((await post(store, packet, token, 409)).error, 'read-only');
  }
  assert.equal((await post(store, sync(), token)).mode, 'readOnly');
  await operate(store, { op: 'mode', mode: 'writable', epoch: frozen.epoch, family });
  assert.equal((await post(store, commit, token, 409)).error, 'stale');
});

test('invalid registers and cursors reject the whole packet without changing the journal', async t => {
  const store = local(t);
  const { sync, a } = await setup(store);
  const bad = [{ sleepTimer: entry({ startedAt: 'invalid' }) }, { 'event:id': entry(diaper('other')) },
    { 'event:id': entry({ ...diaper('id'), profile: {} }) }, { 'event:x': entry(null, -1) },
    { sleepRoutine: entry(null, Number.MAX_SAFE_INTEGER + 1) }, { breastTimer: entry(null, 0.5) },
    { profile: entry(null) }, { 'wake:bad': entry(null) }, { 'event:x': entry(null, 1, 'bad') }];
  for (const entries of bad) await post(store, sync({ 'event:ok': entry(null), ...entries }), a.access, 400);
  await post(store, sync({}, -1), a.access, 400);
  await post(store, sync(many(129)), a.access, 413);
  await post(store, sync(many(1, 'я'.repeat(8192))), a.access, 413);
  await post(store, sync(many(14, 'я'.repeat(7500))), a.access, 413);
  assert.equal((await post(store, sync(), a.access)).version, 0);
});

test('rate limits persist across denials, cover both devices, and release with Retry-After', async t => {
  const advance = clock(t);
  const store = local(t);
  const { sync, a, b } = await setup(store);
  for (let i = 0; i < 8; i++) await post(store, { op: 'activate' }, a.invitation, 401);
  const denied = await api(event({ op: 'activate' }, a.invitation), fn => fn(store));
  assert.equal(denied.statusCode, 429);
  assert.equal(denied.headers['Retry-After'], '60');
  advance(1);
  await post(store, { op: 'activate' }, a.invitation, 401);
  for (let i = 0; i < 60; i++) await post(store, sync(), a.access);
  await post(store, sync(), a.access, 429);
  for (let i = 0; i < 40; i++) await post(store, sync(), b.access);
  await post(store, sync(), b.access, 429);
  advance(1);
  await post(store, sync(), a.access);
});

test('CORS, preflight, opaque failures and malformed HTTP requests never open a database', async () => {
  let connections = 0;
  const invoke = event => api(event, () => { connections++; throw new Error('sensitive detail'); });
  for (const origin of [web, native]) {
    const preflight = { httpMethod: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Content-Type, X-Lulio-Device-Authorization' } };
    const ok = await invoke(preflight);
    assert.equal(ok.statusCode, 204);
    assert.equal(ok.body, '');
    assert.equal(ok.headers['Access-Control-Allow-Origin'], origin);
    preflight.headers['Access-Control-Request-Headers'] = 'X-Other';
    assert.equal((await invoke(preflight)).statusCode, 403);
  }
  for (const origin of ['null', '*', web + '.invalid', '']) {
    const response = await invoke(event({}, '', origin));
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers['Access-Control-Allow-Origin'], undefined);
  }
  const base = event({ op: 'activate' });
  for (const invalid of [{ body: '{' }, { body: '{"op":"create","op":"activate"}' }, { isBase64Encoded: true },
    { httpMethod: 'GET' }, { headers: { Origin: web, 'Content-Type': 'text/plain' } }]) {
    assert.ok((await invoke({ ...base, ...invalid })).statusCode >= 400);
  }
  assert.equal((await invoke({ ...base, headers: { 'Content-Type': 'application/json' } })).statusCode, 403);
  assert.equal(connections, 0);
  const failure = await invoke(base);
  assert.equal(failure.statusCode, 503);
  assert.equal(failure.body, '{"error":"unavailable"}');
  assert.equal(failure.headers['Access-Control-Allow-Origin'], web);
  const paused = await handler(base, {});
  assert.equal(paused.statusCode, 423);
  assert.equal(paused.body, '{"error":"budget-paused"}');
});

test('failed head write rolls back journal and a retry needs no repair', async t => {
  const store = local(t);
  const { a, b, sync } = await setup(store);
  store.db.exec(`CREATE TRIGGER reject_head BEFORE INSERT ON documents WHEN NEW.kind='heads'
    BEGIN SELECT RAISE(ABORT, 'sensitive database detail'); END;`);
  const packet = sync({ 'event:1': entry(diaper('1')) });
  assert.deepEqual(await post(store, packet, a.access, 503), { error: 'unavailable' });
  store.db.exec('DROP TRIGGER reject_head');
  assert.equal((await post(store, sync(), b.access)).version, 0);
  assert.equal((await post(store, packet, a.access)).version, 1);
});
