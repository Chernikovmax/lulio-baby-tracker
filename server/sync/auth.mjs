import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export class Failure extends Error {
  constructor(status, code, retry = 0) {
    super(code);
    this.status = status;
    this.retry = retry;
  }
}
export function check(ok, status = 400, code = 'invalid') {
  if (!ok) throw new Failure(status, code);
}
export function shape(value, ...keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)));
}
export const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export const secret = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('base64url');
export const minute = 60_000;

function issue(id, now) {
  const access = `${id}.${secret()}`;
  const refresh = `${id}.${secret()}`;
  const accessUntil = now + 15 * minute;
  const refreshUntil = now + 30 * 24 * 60 * minute;
  return {
    session: { accessHash: digest(access), refreshHash: digest(refresh), accessUntil, refreshUntil, pageKey: secret() },
    tokens: { access, refresh, accessUntil, refreshUntil },
  };
}

// Expected denials must commit their rate counters, not the application changes.
// All business validation precedes business writes. Storage failures always abort.
export async function authorized(store, credential, op, handle) {
  const result = await store.transaction(async tx => {
    const now = Date.now();
    const bucket = Math.floor(now / minute);
    const counters = [];
    async function charge(key, limit) {
      const id = `rate:${key}`;
      const previous = await tx.get('state', id);
      const used = previous?.bucket === bucket ? previous.used : 0;
      if (used >= limit) throw new Failure(429, 'limited', Math.ceil(((bucket + 1) * minute - now) / 1000));
      counters.push([id, { bucket, used: used + 1 }]);
    }
    let output;
    try {
      const activation = op === 'activate';
      await charge(activation ? 'activate' : 'requests', activation ? 10 : 180);
      const [id, token, ...extra] = (typeof credential === 'string' ? credential : '').split('.');
      check(uuid(id) && /^[\w-]{43}$/.test(token) && !extra.length, 401, 'unauthorized');
      const device = await tx.get('access', `device:${id}`);
      check(device, 401, 'unauthorized');
      const session = await tx.get('state', `session:${id}`);
      const refresh = op === 'refresh';
      const verifier = activation ? !session && device.inviteHash : refresh ? session?.refreshHash : session?.accessHash;
      check(verifier && timingSafeEqual(Buffer.from(verifier), Buffer.from(digest(credential))), 401, 'unauthorized');
      const policy = await tx.get('access', `family:${device.family}`);
      check(policy?.devices.includes(id), 401, 'unauthorized');
      await charge(`device:${id}`, 60);
      await charge(`family:${device.family}`, 100);
      const until = activation ? device.until : refresh ? session.refreshUntil : session.accessUntil;
      check(now < until, 401, !activation && !refresh ? 'expired' : 'unauthorized');
      if (activation || refresh) {
        const next = issue(id, now);
        await tx.put('state', `session:${id}`, next.session);
        output = { ...next.tokens, scope: policy.scope, cycles: policy.cycles, mode: policy.mode, epoch: policy.epoch };
      } else {
        output = await handle({ tx, id, family: device.family, policy, session, now });
      }
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      output = error;
    }
    for (const [key, count] of counters) await tx.put('state', key, count);
    return output;
  });
  if (result instanceof Failure) throw result;
  return result;
}
