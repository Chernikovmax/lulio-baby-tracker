import { randomUUID } from 'node:crypto';
import { ASSISTANT_UUID } from '../../src/app/core/models/sleep-assistant.models.ts';
import { check, digest, minute, secret, shape, uuid } from './auth.mjs';
import { budgeted, endpoint, monthlyPilot } from './http.mjs';
import { transfer } from './transfer.mjs';
import { withDatabase } from './ydb.mjs';

// A separate private Function with its own IAM identity. Never route by URL.
export async function operate(store, body) {
  const { op, family } = body;
  if (['import', 'verify', 'snapshot'].includes(op)) {
    check(process.env.SYNC_TRANSFER === 'true', 403, 'disabled');
    return transfer(store, body);
  }
  return store.transaction(async tx => {
    if (op === 'create') {
      shape(body, 'op', 'cycles');
      const cycles = body.cycles;
      check(cycles && typeof cycles === 'object' && !Array.isArray(cycles));
      check(Buffer.byteLength(JSON.stringify(cycles)) <= 48 * 1024, 413, 'size');
      const ids = new Set();
      for (const [anchor, id] of Object.entries(cycles)) {
        check(/^(sleep|wake):.+$/.test(anchor) && typeof id === 'string' && ASSISTANT_UUID.test(id) && !ids.has(id));
        ids.add(id);
      }
      const family = randomUUID();
      const policy = { scope: randomUUID(), epoch: randomUUID(), mode: 'readOnly', cycles, devices: [] };
      await tx.put('access', `family:${family}`, policy);
      await tx.put('heads', family, 0);
      return { family, scope: policy.scope, epoch: policy.epoch, mode: policy.mode };
    }
    check(uuid(family));
    const key = `family:${family}`;
    const policy = await tx.get('access', key);
    check(policy, 404, 'unknown');
    if (policy.verifying && op !== 'status') check(false, 409, 'unverified');
    if (op === 'invite') {
      shape(body, 'op', 'family');
      check(policy.devices.length < 2, 409, 'occupied');
      const device = randomUUID();
      const invitation = `${device}.${secret()}`;
      const until = Date.now() + 10 * minute;
      await tx.put('access', `device:${device}`, { family, inviteHash: digest(invitation), until });
      await tx.put('access', key, { ...policy, devices: [...policy.devices, device] });
      return { device, invitation, until };
    }
    if (op === 'revoke') {
      shape(body, 'op', 'family', 'device');
      check(policy.devices.includes(body.device), 404, 'unknown');
      await tx.put('access', key, { ...policy, devices: policy.devices.filter(id => id !== body.device) });
      return { revoked: true };
    }
    if (op === 'status') {
      shape(body, 'op', 'family');
      const version = await tx.get('heads', family);
      return { mode: policy.mode, scope: policy.scope, epoch: policy.epoch, devices: policy.devices, version, verifying: !!policy.verifying };
    }
    shape(body, 'op', 'family', 'epoch', 'mode');
    check(op === 'mode' && ['readOnly', 'writable'].includes(body.mode));
    check(body.epoch === policy.epoch, 409, 'stale');
    const epoch = randomUUID();
    await tx.put('access', key, { ...policy, mode: body.mode, epoch });
    return { epoch, mode: body.mode };
  });
}

export const handler = (event, context) => endpoint(event, false, body =>
  budgeted(fn => withDatabase(context, 'operator', fn), monthlyPilot)(store => operate(store, body)));
