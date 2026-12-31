import { isSyncEntries } from '../../src/app/core/models/sync.models.ts';
import { check, digest, shape, uuid } from './auth.mjs';

const eventFields = {
  sleep: ['isNightSleep', 'pauses', 'tags'], breastfeeding: ['leftDurationSec', 'rightDurationSec', 'lastSide'],
  bottle: ['content', 'volumeMl'], solids: ['food', 'amountGrams'], pumping: ['volumeMl', 'side'],
  diaper: ['state'], growth: ['weightKg', 'heightCm', 'headCm', 'chestCm'],
};
const timerFields = {
  sleepTimer: ['id', 'startedAt', 'isNightSleep', 'pausedAt', 'pauses'],
  breastTimer: ['startedAt', 'activeSide', 'currentSideStartedAt', 'pausedAt', 'accumulatedLeftSec', 'accumulatedRightSec', 'lastActiveSide'],
};

export function registers(entries, scope, limit = 128) {
  check(entries && typeof entries === 'object' && !Array.isArray(entries));
  const keys = Object.keys(entries);
  check(keys.length <= limit, 413, 'count');
  check(isSyncEntries(entries));
  for (const key of keys) {
    const entry = entries[key];
    shape(entry, 'revision', 'device', 'value');
    check(key.isWellFormed() && !/[\u0000-\u001f]/.test(key));
    check(Buffer.byteLength(key) <= 256 && Buffer.byteLength(JSON.stringify(entry)) <= 16 * 1024, 413, 'record');
    const item = entry.value;
    if (!item) continue;
    if (key.startsWith('preparation:') || key.startsWith('suppression:')) check(item.scope === scope, 409, 'scope');
    const fields = key.startsWith('event:') ? ['id', 'type', 'startTime', 'endTime', 'note', 'updatedAt', ...eventFields[item.type]] : timerFields[key];
    if (fields) check(Object.keys(item).every(field => fields.includes(field)));
    if (item.pauses) for (const pause of item.pauses) shape(pause, 'startTime', 'endTime');
  }
}

export function validate(body) {
  const { op } = body;
  if (op === 'activate' || op === 'refresh') return shape(body, 'op');
  if (op === 'page') {
    shape(body, 'op', 'next');
    return check(typeof body.next === 'string' && body.next.length <= 4096);
  }
  const common = ['op', 'scope', 'since'];
  check(uuid(body.scope) && Number.isSafeInteger(body.since) && body.since >= 0);
  if (op === 'exchange') {
    shape(body, ...common, 'epoch', 'entries');
    registers(body.entries, body.scope);
    return check(uuid(body.epoch) || (body.epoch === null && !Object.keys(body.entries).length));
  }
  check((op === 'stage' || op === 'commit') && uuid(body.epoch));
  shape(body, ...common, 'epoch', 'manifest', ...(op === 'stage' ? ['index', 'entries'] : []));
  check(Array.isArray(body.manifest) && body.manifest.length >= 1 && body.manifest.length <= 8 &&
    body.manifest.every(hash => typeof hash === 'string' && /^[\w-]{43}$/.test(hash)));
  if (op === 'stage') {
    check(Number.isInteger(body.index) && body.index >= 0 && body.index < body.manifest.length);
    registers(body.entries, body.scope);
    check(Object.keys(body.entries).length && digest(JSON.stringify(body.entries)) === body.manifest[body.index]);
  }
}
