import assert from 'node:assert/strict';
import { api } from '../api.mjs';
import { operate } from '../operator.mjs';

const web = 'https://lulio.website.yandexcloud.net';
const native = 'https://localhost';
const low = '00000000-0000-4000-8000-000000000001';
const high = 'f0000000-0000-4000-8000-000000000002';
const cycle = 'd0000000-0000-5000-8000-000000000003';
const at = '2026-10-24T10:00:00.000Z';
const end = '2026-10-24T11:00:00.000Z';
const entry = (value, revision = 1, device = low) => ({ value, revision, device });
const diaper = (id, note = '') => ({ id, type: 'diaper', state: 'wet', startTime: at, updatedAt: at, note });
const event = (body, token, origin = web) => ({ httpMethod: 'POST', headers: { Origin: origin,
  'Content-Type': 'application/json', ...(token && { 'X-Lulio-Device-Authorization': token }) }, body: JSON.stringify(body) });
const post = async (store, body, token, status = 200) => {
  const result = await api(event(body, token), fn => fn(store));
  assert.equal(result.statusCode, status);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.equal(result.headers['Access-Control-Allow-Origin'], web);
  assert.ok(Buffer.byteLength(result.body) <= 96 * 1024);
  return JSON.parse(result.body);
};
const join = async (store, family) => {
  const invite = await operate(store, { op: 'invite', family });
  const session = await post(store, { op: 'activate' }, invite.invitation);
  return { ...invite, ...session };
};
async function setup(store, cycles = {}) {
  const created = await operate(store, { op: 'create', cycles });
  const { family, scope } = created;
  const a = await join(store, family);
  const b = await join(store, family);
  const { epoch } = await operate(store, { op: 'mode', family, epoch: created.epoch, mode: 'writable' });
  const sync = (entries = {}, since = 0) => ({ op: 'exchange', scope, epoch, entries, since });
  return { family, scope, epoch, a, b, sync };
}
function clock(t) {
  let now = Date.parse(at);
  t.mock.method(Date, 'now', () => now);
  return minutes => { now += minutes * 60000; };
}

export { web, native, low, high, cycle, at, end, entry, diaper, event, post, join, setup, clock };
