import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../api.mjs';
import { operate } from '../operator.mjs';
import { local } from './local.mjs';
import { low, high, cycle, at, end, entry, diaper, event, post, setup, clock } from './fixtures.mjs';

test('one redemption under contention; expired and revoked invitations cannot enroll', async t => {
  const advance = clock(t);
  const store = local(t);
  const { family } = await operate(store, { op: 'create', cycles: {} });
  const first = await operate(store, { op: 'invite', family });
  const activate = token => api(event({ op: 'activate' }, token), fn => fn(store));
  const both = await Promise.all([activate(first.invitation), activate(first.invitation)]);
  assert.deepEqual(both.map(x => x.statusCode).sort(), [200, 401]);
  const lost = await operate(store, { op: 'invite', family });
  await assert.rejects(operate(store, { op: 'invite', family }), /occupied/);
  await operate(store, { op: 'revoke', family, device: lost.device });
  assert.equal((await activate(lost.invitation)).statusCode, 401);
  const last = await operate(store, { op: 'invite', family });
  advance(10);
  assert.equal((await activate(last.invitation)).statusCode, 401);
  const saved = store.db.prepare('SELECT payload FROM documents').all();
  const { access, refresh } = JSON.parse(both.find(x => x.statusCode === 200).body);
  for (const raw of [first.invitation, access, refresh]) assert.ok(!JSON.stringify(saved).includes(raw));
});

test('expiry, refresh replay, immediate revoke and device independence', async t => {
  const advance = clock(t);
  const store = local(t);
  const { family, a, b, sync } = await setup(store);
  const renew = { op: 'refresh' };
  await post(store, sync(), a.refresh, 401);
  await post(store, renew, a.access, 401);
  const next = await post(store, renew, a.refresh);
  await post(store, renew, a.refresh, 401);
  await post(store, sync(), a.access, 401);
  await post(store, sync(), next.access);
  await operate(store, { op: 'revoke', family, device: a.device });
  await post(store, sync(), next.access, 401);
  await post(store, renew, next.refresh, 401);
  await post(store, sync(), b.access);
  advance(15);
  assert.equal((await post(store, sync(), b.access, 401)).error, 'expired');
  const rotated = await post(store, renew, b.refresh);
  advance(30 * 24 * 60);
  await post(store, renew, rotated.refresh, 401);
});

test('the session owns the family; no public administrative path or scope switching', async t => {
  const store = local(t);
  const x = await setup(store);
  const y = await setup(store);
  await post(store, x.sync({ 'event:a': entry(diaper('a')) }), x.a.access);
  assert.equal((await post(store, x.sync(), y.a.access, 409)).error, 'scope');
  await post(store, { ...y.sync(), family: x.family }, y.a.access, 400);
  await post(store, { op: 'create', cycles: {} }, y.a.access, 400);
  await post(store, { op: 'invite', family: x.family }, y.a.access, 400);
  assert.deepEqual((await post(store, y.sync(), y.a.access)).entries, {});
  assert.equal((await post(store, x.sync({}, 2), x.b.access, 409)).error, 'cursor');
});

test('concurrent writes converge in both orders; one version per batch, deletion survives replay', async t => {
  const store = local(t);
  for (const reverse of [false, true]) {
    const { a, b, sync } = await setup(store);
    const left = { 'event:a': entry(diaper('a')), 'event:x': entry(diaper('x'), 2) };
    const right = { 'event:b': entry(diaper('b')), 'event:x': entry(null, 2, high) };
    const sends = [[left, a], [right, b]];
    if (reverse) sends.reverse();
    const replies = await Promise.all(sends.map(([data, device]) => post(store, sync(data), device.access)));
    assert.deepEqual(replies.map(r => r.version).sort(), [1, 2]);
    const replay = await post(store, sync(left), a.access);
    assert.equal(replay.version, 2);
    assert.equal(replay.confirmation, 'primary-only');
    assert.deepEqual(replay.entries, { ...left, ...right });
    assert.deepEqual((await post(store, sync({}, 2), b.access)).entries, {});
    assert.deepEqual((await post(store, sync({}, 1), b.access)).entries, reverse ? { 'event:a': left['event:a'] } : right);
    const conflict = { 'event:new': entry(null), 'event:x': entry(diaper('x'), 2, high) };
    assert.equal((await post(store, sync(conflict), b.access, 409)).error, 'conflict');
    assert.deepEqual((await post(store, sync(), a.access)).entries, replay.entries);
    const higher = { 'event:x': entry(diaper('x'), 3, low) };
    assert.deepEqual((await post(store, sync(higher, 2), b.access)).entries, higher);
  }
});

test('sleep facts, old cycle identities, pauses and timer completion survive a full round trip', async t => {
  const store = local(t);
  const cycles = { [`wake:${low}`]: cycle };
  const { scope, a, b, sync } = await setup(store, cycles);
  assert.deepEqual(a.cycles, cycles);
  assert.deepEqual(b.cycles, cycles);
  const anchor = { id: cycle, scope, anchorId: `wake:${low}`, anchorAt: at, anchorRevision: 'v:1' };
  const pauses = [{ startTime: '2026-10-24T10:05:00Z', endTime: '2026-10-24T10:06:00Z' }];
  const facts = {
    sleepTimer: entry({ id: cycle, startedAt: at, isNightSleep: false, pauses }),
    breastTimer: entry({ startedAt: at, activeSide: null, currentSideStartedAt: null, lastActiveSide: 'right',
      accumulatedLeftSec: 14, accumulatedRightSec: 83, pausedAt: end }),
    sleepRoutine: entry({ version: 1, timeZone: 'UTC', nightStartFrom: '19:00', nightStartTo: '21:00', daytimeNaps: 3,
      dayPreparationMinutes: 12, nightPreparationMinutes: 15, assistantEnabled: true }),
    [`wake:${low}`]: entry({ id: low, at }),
    [`assertion:${high}`]: entry({ id: high, startAt: at, endAt: end, status: 'complete',
      boundaries: [{ sleepId: low, revision: 'one' }, { sleepId: high, revision: 'two' }] }),
    [`preparation:${cycle}`]: entry({ ...anchor, preparationId: high, startedAt: at, state: 'completed', sleepEventId: cycle, completedAt: end }),
    [`suppression:${cycle}`]: entry({ ...anchor, suppressedAt: end }),
  };
  await post(store, sync(facts), a.access);
  assert.deepEqual((await post(store, sync(), b.access)).entries, facts);
  const completion = { sleepTimer: entry(null, 2), [`event:${cycle}`]: entry({ id: cycle, type: 'sleep', startTime: at,
    endTime: end, updatedAt: end, isNightSleep: false, pauses }, 2) };
  assert.deepEqual((await post(store, sync(completion, 1), b.access)).entries, completion);
  assert.deepEqual((await post(store, sync({}, 1), a.access)).entries, completion);
  const bad = { [`suppression:${cycle}`]: entry({ ...anchor, suppressedAt: end, scope: 'old' }, 3) };
  await post(store, sync(bad), a.access, 409);
});
