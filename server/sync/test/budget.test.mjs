import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocalBudget } from '../budget.mjs';
import { api, handler } from '../api.mjs';
import { handler as operator, operate } from '../operator.mjs';
import { budgeted } from '../http.mjs';
import { event, web } from './fixtures.mjs';
import { local } from './local.mjs';

const keys = ['calls', 'compute', 'ru', 'storage', 'egress', 'logs', 'metrics'];
function sample() {
  // 100 units available. Forecast includes 2 units of delay and 3 after shutdown.
  return { observedAt: Date.now(), bounds: Object.fromEntries(keys.map(key => [key,
    { allowance: 150, shared: 40, reserve: 10, consumed: 0, lag: 2, ongoing: 3, maximum: 1 }])) };
}
function ledger(t) {
  let time = Date.parse('2026-03-31T23:55:00Z');
  t.mock.method(Date, 'now', () => time);
  const dir = mkdtempSync(join(tmpdir(), 'lulio-budget-'));
  const file = join(dir, 'account.db');
  const handles = [];
  const open = () => { const b = new LocalBudget(file); handles.push(b); return b; };
  t.after(() => { for (const b of handles) b.close(); rmSync(dir, { recursive: true }); });
  const b = open();
  assert.ok(b.resume(sample(), b.inspect().state.ticket));
  return { b, open, file, advance: (ms = 1) => { time += ms; } };
}

for (const key of keys) test(`durable warning, owner acknowledgement and cutoff: ${key}`, t => {
  const { b, open, advance } = ledger(t);
  const reading = sample();
  reading.bounds[key].consumed = 63;
  assert.ok(b.reserve(reading)); // 69
  assert.equal(b.reserve(reading), false); // 70
  const other = open();
  const { notices: [notice], state } = other.inspect();
  assert.deepEqual(notice.warning, [key]);
  assert.equal(notice.pause, 'warning');
  assert.equal(state.reserved[key], 1);
  assert.equal(other.reserve(reading), false);
  assert.equal(other.resume(reading, notice.ticket), false);
  advance(); reading.observedAt = Date.now();
  assert.equal(other.resume(reading, 'obsolete'), false);
  assert.ok(other.resume(reading, notice.ticket));
  reading.bounds[key].consumed = 82;
  assert.ok(b.reserve(reading)); // 89
  assert.equal(other.reserve(reading), false); // 90
  const limit = b.inspect().notices.at(-1);
  assert.deepEqual(limit.stop, [key]);
  advance();
  assert.equal(other.resume(sample(), limit.ticket), false); // Lower reading cannot erase usage.
  assert.equal(open().inspect().state.reserved[key], 2);
});

test('no automatic recovery after missing, stale, regressing or incomplete readings, or rollover', t => {
  const { b, advance, open } = ledger(t);
  for (const invalid of [undefined, { ...sample(), observedAt: Date.now() + 10000 },
    { ...sample(), observedAt: Date.now() - 60001 }, { ...sample(), observedAt: Date.now() - 1 },
    { ...sample(), bounds: {} }, ...['maximum', 'ongoing', 'reserve', 'allowance'].map(field => {
      const r = sample(); r.bounds.storage[field] = 0; return r;
    })]) {
    assert.equal(b.reserve(invalid), false);
    const { state } = b.inspect();
    assert.equal(state.pause, 'unknown');
    advance();
    assert.equal(b.reserve(sample()), false);
    assert.ok(b.resume(sample(), state.ticket));
  }
  assert.ok(b.reserve(sample()));
  advance(300000);
  assert.equal(b.reserve(sample()), false);
  const restarted = open(), { state } = restarted.inspect();
  assert.equal(state.pause, 'month');
  assert.equal(state.reserved.calls, 1);
  advance();
  assert.ok(restarted.resume(sample(), state.ticket));
  assert.ok(b.reserve(sample()));
  assert.equal(b.inspect().state.reserved.calls, 1);
});

test('two connections compete for one remaining reservation before activation; warning cannot be bypassed', async t => {
  const { b, open, advance } = ledger(t);
  const store = local(t);
  const { family } = await operate(store, { op: 'create', cycles: {} });
  const first = await operate(store, { op: 'invite', family });
  const second = await operate(store, { op: 'invite', family });
  const reading = sample(); reading.bounds.ru.consumed = 83;
  const invoke = (budget, invite) => api(event({ op: 'activate' }, invite.invitation),
    budgeted(fn => fn(store), () => budget.reserve(reading)));
  assert.equal((await invoke(b, first)).statusCode, 423);
  advance(); reading.observedAt = Date.now();
  assert.ok(b.resume(reading, b.inspect().state.ticket));
  const results = await Promise.all([invoke(b, first), invoke(open(), second)]);
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 423]);
  assert.equal(b.inspect().state.reserved.ru, 1);
  const denied = [first, second][results.findIndex(r => r.statusCode === 423)];
  const unused = await api(event({ op: 'activate' }, denied.invitation), fn => fn(store));
  assert.equal(unused.statusCode, 200);
});

test('notice write or stop commit failure never opens the data store', async t => {
  const { b, file, open, advance } = ledger(t);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const reading = sample(); reading.bounds.storage.ongoing = 90;
  let opened = false;
  const invoke = () => api(event({ op: 'activate' }), budgeted(() => { opened = true; }, () => b.reserve(reading)));
  db.exec(`CREATE TRIGGER fault BEFORE UPDATE ON budget BEGIN SELECT RAISE(ABORT, 'disk'); END;`);
  assert.equal((await invoke()).statusCode, 423);
  assert.equal(b.inspect().notices.length, 0);
  db.exec(`DROP TRIGGER fault; CREATE TRIGGER fault BEFORE INSERT ON notices BEGIN SELECT RAISE(ABORT, 'disk'); END;`);
  assert.equal((await invoke()).statusCode, 423);
  assert.equal(opened, false);
  const other = open(), { state } = other.inspect();
  assert.deepEqual(state.undelivered.warning, ['storage']);
  assert.equal(state.pause, 'limit');
  advance();
  assert.equal(other.reserve(sample()), false);
  assert.throws(() => other.resume(sample(), state.ticket), /disk/);
  db.exec('DROP TRIGGER fault');
  assert.ok(other.resume(sample(), state.ticket));
  assert.deepEqual(b.inspect().notices[0], state.undelivered);
});

test('cloud handlers deny before credentials, even when enabled; preflight can still expose pause to browsers', async () => {
  const saved = process.env.SYNC_ENABLED;
  let accessed = false;
  const context = { get token() { accessed = true; throw new Error(); } };
  try {
    process.env.SYNC_ENABLED = 'true';
    const preflight = await handler({ httpMethod: 'OPTIONS', headers: { Origin: web, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Content-Type, X-Lulio-Device-Authorization' } }, context);
    assert.equal(preflight.statusCode, 204);
    const request = event({ op: 'activate' });
    const response = await handler(request, context);
    assert.equal(response.headers['Access-Control-Allow-Origin'], web);
    delete request.headers.Origin;
    for (const r of [response, await operator(request, context)]) {
      assert.equal(r.statusCode, 423);
      assert.equal(r.body, '{"error":"budget-paused"}');
      assert.equal(r.headers['Retry-After'], undefined);
    }
    assert.equal(accessed, false);
  } finally {
    if (saved === undefined) delete process.env.SYNC_ENABLED; else process.env.SYNC_ENABLED = saved;
  }
});
