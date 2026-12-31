import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { sleepCycleId } from '../../../src/app/core/models/sleep-assistant.models.ts';
import { handler as api } from '../api.mjs';
import { handler as operator, operate } from '../operator.mjs';
import { migrate } from '../migration.mjs';
import { local } from './local.mjs';
import { at, low, high, diaper, entry, event, join, post } from './fixtures.mjs';

function environment(t, values) {
  const saved = { ...process.env };
  t.after(() => { for (const key in values) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  } });
  Object.assign(process.env, values);
}

test('both handlers need explicit activation, cannot roll over, and honor the emergency pause before IAM', async t => {
  environment(t, { SYNC_ENABLED: 'true', SYNC_PILOT_START: '2026-12-28', SYNC_PAUSED: 'false' });
  const start = Date.parse('2026-12-28T00:00:00Z');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  for (const fn of [api, operator]) {
    const req = event({ op: 'activate' });
    if (fn === operator) delete req.headers.Origin;
    let attempts = 0;
    const invoke = () => fn(req, { get token() { attempts++; return undefined; } });
    now = start;
    assert.equal((await invoke()).statusCode, 503); // admitted, no credentials
    now += 31 * 86400000;
    assert.equal((await invoke()).statusCode, 423);
    now = start - 1;
    assert.equal((await invoke()).statusCode, 423);
    now = start;
    process.env.SYNC_PAUSED = 'true';
    assert.equal((await invoke()).statusCode, 423);
    process.env.SYNC_PAUSED = 'false';
    process.env.SYNC_ENABLED = 'false';
    assert.equal((await invoke()).statusCode, 423);
    process.env.SYNC_ENABLED = 'true';
    assert.equal(attempts, 1);
  }
});

async function sourceFixture(store) {
  const target = await operate(store, { op: 'create', cycles: {} });
  const sourceScope = `https://old.invalid/${randomUUID()}`;
  const anchorId = `wake:${low}`;
  const id = await sleepCycleId(sourceScope, anchorId);
  const deleted = await sleepCycleId(sourceScope, `wake:${high}`);
  const entries = { 'event:gone': entry(null, 4), sleepTimer: entry(null, 5), breastTimer: entry(null, 7),
    [`suppression:${id}`]: entry({ id, anchorId, scope: sourceScope, anchorAt: at, anchorRevision: 'old:1', suppressedAt: at }),
    [`preparation:${deleted}`]: entry(null, 8) };
  for (let i = 0; i < 135; i++) entries[`event:${i}`] = entry(diaper(String(i)), i);
  const source = { version: 77, entries };
  return { target, source, recheck: structuredClone(source), cycles: { [`wake:${high}`]: deleted }, sourceScope };
}

test('read-only import, independent comparison, two writers, reverse transfer with a new cycle and fresh deletion', async t => {
  const store = local(t);
  const input = await sourceFixture(store);
  const { family, scope, epoch } = input.target;
  const packet = await migrate('prepare', input);
  assert.ok(!JSON.stringify(packet).includes(input.sourceScope.split('/').at(-1)));
  assert.equal(packet.version, undefined);
  environment(t, { SYNC_TRANSFER: 'false' });
  await assert.rejects(operate(store, packet), /disabled/);
  process.env.SYNC_TRANSFER = 'true';
  const receipt = await operate(store, packet);
  assert.equal(receipt.mode, 'readOnly');
  assert.equal(receipt.version, 1);
  await assert.rejects(operate(store, packet), /occupied/);
  const snapshot = gen => operate(store, { op: 'snapshot', family, scope, epoch: gen });
  const first = await snapshot(epoch);
  assert.equal((await migrate('compare', { ...input, snapshot: first })).verified, true);
  assert.deepEqual(first.entries['event:gone'], entry(null, 4));
  const a = await join(store, family), b = await join(store, family);
  assert.deepEqual(a.cycles, b.cycles);
  const send = (token, epoch, entries, since = 1, status = 200) => post(store, { op: 'exchange', epoch, scope, since, entries }, token, status);
  const edit = { 'event:1': entry(diaper('1', 'changed'), 1000) };
  await send(a.access, epoch, edit, 1, 409);
  await post(store, packet, a.access, 400);
  const write = await operate(store, { op: 'mode', mode: 'writable', family, epoch });
  await assert.rejects(snapshot(write.epoch), /stale/);
  await send(a.access, write.epoch, edit);
  assert.deepEqual((await send(b.access, write.epoch, {})).entries, edit);
  const anchorId = 'sleep:night', id = await sleepCycleId(scope, anchorId);
  const back = { 'event:2': entry(null, 2000, high), [`suppression:${id}`]: entry({ id, anchorId, scope,
    anchorAt: at, anchorRevision: 'new:1', suppressedAt: at }) };
  await send(b.access, write.epoch, back, 2);
  assert.deepEqual((await send(a.access, write.epoch, {}, 2)).entries, back);
  const frozen = await operate(store, { op: 'mode', mode: 'readOnly', family, epoch: write.epoch });
  const reverse = { ...input, snapshot: await snapshot(frozen.epoch) };
  const result = await migrate('reverse', reverse);
  assert.equal(result.cycles[anchorId], id);
  const expected = { ...input.source.entries, ...edit, ...back, [`suppression:${id}`]: entry({ ...back[`suppression:${id}`].value, scope: input.sourceScope }) };
  assert.deepEqual(result.incoming, expected);
  await assert.rejects(migrate('confirm', { ...reverse, restored: input.source }), /mismatch/);
  assert.equal((await migrate('confirm', { ...reverse, restored: { version: 78, entries: expected } })).verified, true);
  reverse.snapshot.entries['event:1'] = entry(diaper('1', 'conflict'), 1);
  await assert.rejects(migrate('reverse', reverse), /conflict/);
});

test('rejects mismatched sources, missing anchors, secrets, orphaned rows and incomplete read-back', async t => {
  environment(t, { SYNC_TRANSFER: 'true' });
  const store = local(t), input = await sourceFixture(store);
  const { family, epoch } = input.target;
  await assert.rejects(migrate('prepare', { ...input, cycles: {} }), /cycle/);
  await assert.rejects(migrate('prepare', { ...input, recheck: { ...input.source, version: 78 } }), /source/);
  for (const note of [input.sourceScope.toUpperCase(), 'sb_secret_synthetic']) {
    const source = structuredClone(input.source);
    source.entries['event:1'].value.note = note;
    await assert.rejects(migrate('prepare', { ...input, source, recheck: source }), /scope|sensitive/);
  }
  const packet = await migrate('prepare', input);
  await store.transaction(tx => tx.publish(family, [{ key: 'event:orphan', version: 0, entry: entry(null) }]));
  await assert.rejects(operate(store, packet), /occupied/);
  store.db.exec('DELETE FROM journal');
  store.db.exec(`CREATE TRIGGER missing AFTER INSERT ON journal WHEN NEW.k='event:gone'
    BEGIN DELETE FROM journal WHERE k=NEW.k; END;`);
  await assert.rejects(operate(store, packet), /conflict/);
  await assert.rejects(operate(store, { op: 'invite', family }), /unverified/);
  await assert.rejects(operate(store, { op: 'mode', family, epoch, mode: 'writable' }), /unverified/);
  await assert.rejects(operate(store, { ...packet, op: 'verify' }), /conflict/);
});
