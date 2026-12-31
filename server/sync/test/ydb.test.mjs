import test from 'node:test';
import assert from 'node:assert/strict';
import { Driver } from '@ydbjs/core';
import { AccessTokenCredentialsProvider } from '@ydbjs/auth/access-token';
import { QueryClient } from '@ydbjs/query/client';
import { fromJs, fromYdb, toJs } from '@ydbjs/value';
import { ydbStore } from '../store.mjs';

// Ydb.StatusIds.StatusCode on the wire. Replace only RPC delivery; the real
// QueryClient owns sessions, retries, statement encoding and result decoding.
const success = 400000;
const aborted = 400040;
const undetermined = 400170;
const ok = { status: success };

function offline(t, respond, commits = []) {
  const driver = new Driver('grpcs://127.0.0.1:1/synthetic', {
    'ydb.sdk.enable_discovery': false,
    credentialsProvider: new AccessTokenCredentialsProvider({ token: 'synthetic' }),
  });
  const calls = { attempts: 0, committed: [], rolledBack: [] };
  t.mock.method(driver, 'createClient', service => ({
    async createSession() { return { ...ok, sessionId: 'test-session', nodeId: 1n }; },
    async *attachSession(_, { signal }) {
      yield ok;
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
    async deleteSession() { return ok; },
    async beginTransaction(request) {
      assert.equal(request.txSettings.txMode.case, 'serializableReadWrite');
      return { ...ok, txMeta: { id: `tx-${++calls.attempts}` } };
    },
    async *executeQuery(parts) {
      const method = service.executeQuery;
      const wire = method.requestDeserialize(method.requestSerialize(parts));
      assert.equal(wire.sessionId, 'test-session');
      assert.equal(wire.txControl.txSelector.value, `tx-${calls.attempts}`);
      const params = Object.fromEntries(Object.entries(wire.parameters).map(([key, v]) =>
        [key, toJs(fromYdb(v.value, v.type))]));
      for (const part of respond(params, wire, calls.attempts)) {
        yield method.responseDeserialize(method.responseSerialize(part));
      }
    },
    async commitTransaction({ txId }) {
      const status = commits.shift() ?? success;
      if (status === success) calls.committed.push(txId);
      return { status, issues: [] };
    },
    async rollbackTransaction({ txId }) { calls.rolledBack.push(txId); return ok; },
  }));
  const client = new QueryClient(driver);
  t.after(async () => { try { await client.close(); } finally { driver.close(); } });
  return { store: ydbStore(client), calls };
}

function row(values, truncated = false) {
  const fields = Object.entries(values).map(([name, value]) => [name, fromJs(value)]);
  return { ...ok, resultSetIndex: 0n, resultSet: {
    columns: fields.map(([name, value]) => ({ name, type: value.type.encode() })),
    rows: [{ items: fields.map(([, value]) => value.encode()) }], truncated,
  } };
}

test('YDB wire: key lists, Int64 cursor, Uint64 TTL, typed batch, Unicode and streamed result sets', async t => {
  const version = 2 ** 40;
  const entry = { revision: 7, device: 'a'.repeat(36), value: null };
  const key = "event:ночь'🌙";
  const payload = JSON.stringify(entry);
  const seen = [];
  const { store, calls } = offline(t, (params, wire) => {
    seen.push(params);
    if (params.$after === 'event:0') return [row({ changed: BigInt(version), register_key: key, payload })];
    if (params.$keys) return [row({ register_key: key, payload })];
    if (params.$exclude) return [row({ changed: BigInt(version), register_key: key, payload }),
      row({ changed: BigInt(version + 1), register_key: 'sleepTimer', payload })];
    if (params.$expires) assert.equal(wire.parameters.$expires.value.value.case, 'uint64Value');
    if (params.$rows) {
      const item = wire.parameters.$rows.type.type.value.item.type.value;
      assert.ok(item.members.every(field => field.type.type.case === 'optionalType'));
    }
    return [ok];
  });
  const delta = await store.transaction(async tx => {
    assert.deepEqual(await tx.scan('family', 'event:0'), [{ key, version, entry }]);
    const current = await tx.current('family', [key]);
    assert.deepEqual(current.get(key), entry);
    const changes = await tx.changes('family', version - 1, 'event:a', ['breastTimer']);
    await tx.put('parts', 'slot', { expires: version });
    await tx.publish('family', [{ key, entry, version }]);
    return changes;
  });
  assert.deepEqual(delta, [{ key, entry, version }, { key: 'sleepTimer', entry, version: version + 1 }]);
  assert.deepEqual(seen, [
    { $family: 'family', $after: 'event:0' },
    { $keys: [key], $family: 'family' },
    { $family: 'family', $version: BigInt(version - 1), $after: 'event:a', $exclude: ['breastTimer'] },
    { $id: 'slot', $payload: JSON.stringify({ expires: version }), $expires: BigInt(version) },
    { $rows: [{ family: 'family', register_key: key, changed: BigInt(version), payload }] },
  ]);
  assert.deepEqual(calls.committed, ['tx-1']);
});

test('YDB wire: a truncated result cannot advance the transaction', async t => {
  const { store, calls } = offline(t, () => [row({ payload: '1' }), row({ payload: '2' }, true)]);
  await assert.rejects(store.transaction(tx => tx.get('heads', 'family')), /Incomplete result/);
  assert.deepEqual(calls.rolledBack, ['tx-1']);
  assert.deepEqual(calls.committed, []);
});

test('YDB wire: a definite abort restarts the full read; an uncertain commit does not replay', async t => {
  const { store, calls } = offline(t, (_, __, attempt) => [row({ payload: attempt === 1 ? '4' : '5' })],
    [aborted, success, undetermined]);
  const read = () => store.transaction(tx => tx.get('heads', 'family'));
  assert.equal(await read(), 5);
  assert.deepEqual(calls.committed, ['tx-2']);
  await assert.rejects(read(), error => error.cause?.code === undetermined);
  assert.equal(calls.attempts, 3);
  assert.deepEqual(calls.rolledBack, ['tx-1', 'tx-3']);
});
