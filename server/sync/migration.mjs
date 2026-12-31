import { isDeepStrictEqual as same } from 'node:util';
import { sleepCycleId } from '../../src/app/core/models/sleep-assistant.models.ts';
import { newerEntry } from '../../src/app/core/models/sync.models.ts';
import { cycleMap, validCycles } from '../../src/app/core/services/yandex-transport.ts';
import { excludeSource, translate } from '../../src/app/core/services/yandex-transition.ts';
import { check, shape, uuid } from './auth.mjs';
import { transferLimit } from './http.mjs';
import { validateSnapshot } from './transfer.mjs';

// Local only. Never include the original scope or a Supabase cursor in a cloud request.
export async function migrate(action, input) {
  const preparing = action === 'prepare';
  const confirming = action === 'confirm';
  check(preparing || confirming || ['compare', 'reverse'].includes(action));
  shape(input, 'sourceScope', 'source', 'recheck', 'cycles', 'target',
    ...(preparing ? [] : ['snapshot']), ...(confirming ? ['restored'] : []));
  const { sourceScope, source, recheck, target, snapshot, restored } = input;
  shape(source, 'version', 'entries');
  shape(target, 'family', 'scope', 'epoch', 'mode');
  const { family, scope, epoch, mode } = target;
  check(uuid(family) && uuid(scope) && uuid(epoch) && mode === 'readOnly');
  check(Number.isSafeInteger(source.version) && source.version > 0 && same(source, recheck), 409, 'source');
  const url = new URL(sourceScope);
  const familyId = url.pathname.slice(1);
  check(url.protocol === 'https:' && uuid(familyId) && `${url.origin}/${familyId}` === sourceScope);
  check(validCycles(input.cycles), 409, 'cycle');
  for (const [anchor, id] of Object.entries(input.cycles)) {
    check(await sleepCycleId(sourceScope, anchor) === id, 409, 'cycle');
  }
  const journal = { scope: sourceScope, entries: source.entries };
  const original = { journal, config: { url: url.origin } };
  const cycles = await cycleMap(source.entries, sourceScope, input.cycles);
  const converted = translate(journal, scope, cycles);
  check(same(translate(converted, sourceScope, cycles), journal), 409, 'mismatch');
  const packet = { op: 'import', family, scope, epoch, cycles, entries: converted.entries };
  excludeSource(packet, original);
  validateSnapshot(packet.entries, scope, cycles);
  check(Object.keys(packet.entries).length && Buffer.byteLength(JSON.stringify(packet)) <= transferLimit, 413, 'size');
  if (preparing) return packet;

  shape(snapshot, 'family', 'scope', 'epoch', 'mode', 'cycles', 'version', 'entries');
  check(snapshot.family === family && snapshot.scope === scope && snapshot.mode === 'readOnly' && uuid(snapshot.epoch) &&
    same(snapshot.cycles, cycles) && Number.isSafeInteger(snapshot.version) && snapshot.version >= 1, 409, 'mismatch');
  excludeSource(snapshot, original);
  validateSnapshot(snapshot.entries, scope, cycles);
  if (action === 'compare') {
    check(snapshot.version === 1 && snapshot.epoch === epoch && same(snapshot.entries, converted.entries), 409, 'mismatch');
    return { verified: true, count: Object.keys(converted.entries).length };
  }
  const backCycles = await cycleMap(snapshot.entries, scope, cycles);
  const back = translate(snapshot, sourceScope, backCycles);
  check(same(translate(back, scope, backCycles).entries, snapshot.entries), 409, 'mismatch');
  for (const [key, old] of Object.entries(source.entries)) {
    const current = back.entries[key];
    check(current && (same(current, old) || newerEntry(current, old) === current), 409, 'conflict');
  }
  if (!confirming) return { incoming: back.entries, cycles: backCycles };
  shape(restored, 'version', 'entries');
  check(Number.isSafeInteger(restored.version) && restored.version === source.version + Number(!same(back.entries, source.entries)) &&
    same(restored.entries, back.entries), 409, 'mismatch');
  return { verified: true, count: Object.keys(back.entries).length };
}
