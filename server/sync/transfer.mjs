import { isDeepStrictEqual } from 'node:util';

import { hasTransferCredential, validCycles } from '../../src/app/core/services/yandex-transport.ts';
import { check, digest, shape, uuid } from './auth.mjs';
import { transferLimit } from './http.mjs';
import { registers } from './registers.mjs';

export function validateSnapshot(entries, scope, cycles) {
  check(validCycles(cycles) && Buffer.byteLength(JSON.stringify(cycles)) <= 48 * 1024, 409, 'cycle');
  registers(entries, scope, 8192);
  check(!entries.sleepTimer?.value && !entries.breastTimer?.value &&
    !Object.values(entries).some(e => e.value?.state === 'preparing'), 409, 'active');
  const text = JSON.stringify([entries, cycles]);
  check(!hasTransferCredential(text) && !/https?:\/\/[^" ]*\.supabase\./i.test(text), 409, 'sensitive');
}

async function readAll(tx, family, policy, version) {
  const entries = {};
  let after = null, bytes = 0;
  for (;;) {
    const rows = await tx.scan(family, after);
    for (const { key, entry, version: changed } of rows) {
      check(Number.isSafeInteger(changed) && changed > 0 && changed <= version && !Object.hasOwn(entries, key), 409, 'conflict');
      bytes += Buffer.byteLength(JSON.stringify(entry)) + Buffer.byteLength(key);
      check(bytes <= transferLimit, 413, 'size');
      check(key !== '__proto__', 409, 'conflict');
      entries[key] = entry;
      after = key;
    }
    if (rows.length < 64) break;
  }
  check((version === 0) === (after === null), 409, 'conflict');
  validateSnapshot(entries, policy.scope, policy.cycles);
  return entries;
}

// Only the private function can run this, with temporary table permissions.
// An interrupted read-back fences both admission and mode changes until verified.
export async function transfer(store, body) {
  const { op, family, epoch, scope, entries, cycles } = body;
  const exporting = op === 'snapshot';
  shape(body, 'op', 'family', 'scope', 'epoch', ...(exporting ? [] : ['entries', 'cycles']));
  check(uuid(family) && uuid(epoch) && uuid(scope));
  const key = `family:${family}`;
  async function locked(tx) {
    const policy = await tx.get('access', key);
    check(policy?.mode === 'readOnly' && policy.epoch === epoch && policy.scope === scope, 409, 'stale');
    const version = await tx.get('heads', family);
    check(Number.isSafeInteger(version) && version >= 0, 409, 'conflict');
    return { policy, version };
  }
  if (exporting) return store.transaction(async tx => {
    const { policy, version } = await locked(tx);
    check(!policy.verifying, 409, 'unverified');
    const entries = await readAll(tx, family, policy, version);
    return { family, scope, epoch, mode: policy.mode, cycles: policy.cycles, version, entries };
  });
  validateSnapshot(entries, scope, cycles);
  const ids = new Set(Object.values(cycles));
  for (const [key, { value }] of Object.entries(entries)) {
    if (/^(preparation|suppression):/.test(key)) {
      check(value ? cycles[value.anchorId] === value.id : ids.has(key.slice(12)), 409, 'cycle');
    }
  }
  const batch = Object.entries(entries).map(([key, entry]) => ({ key, entry, version: 1 }));
  check(batch.length > 0);
  const verifying = digest(JSON.stringify([cycles, entries]));
  if (op === 'import') await store.transaction(async tx => {
    const { policy, version } = await locked(tx);
    check(!version && !policy.devices.length && !policy.verifying && !Object.keys(policy.cycles).length &&
      !(await tx.scan(family, null)).length, 409, 'occupied');
    await tx.publish(family, batch);
    await tx.put('heads', family, 1);
    await tx.put('access', key, { ...policy, cycles, verifying });
  });
  return store.transaction(async tx => {
    const { policy, version } = await locked(tx);
    check(version === 1 && !policy.devices.length && policy.verifying === verifying &&
      isDeepStrictEqual(policy.cycles, cycles), 409, 'conflict');
    const stored = await readAll(tx, family, policy, version);
    check(isDeepStrictEqual(stored, entries), 409, 'conflict');
    delete policy.verifying;
    await tx.put('access', key, policy);
    return { family, scope, epoch, mode: policy.mode, version, verified: true, count: batch.length };
  });
}
