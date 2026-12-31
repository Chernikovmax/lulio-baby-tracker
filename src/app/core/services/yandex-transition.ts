import type { SleepCycle } from '../models/sleep-assistant.models';
import { isRecord, type TrackerData } from '../models/tracker.models';
import { isSupabaseCheckpoint, isSyncDocument, type SupabaseCheckpoint, type SyncConfig, type SyncDocument } from '../models/sync.models';
import { ensure, same, uuid, validCycles, validateEntries } from './yandex-transport';

export interface Source {
  config: SyncConfig;
  journal?: SyncDocument;
  checkpoint?: SupabaseCheckpoint;
}
export interface Transfer {
  id: string;
  endpoint: string;
  phase: 'paused' | 'compared' | 'active' | 'stopped' | 'reversed' | 'returned';
  scope: string | null;
  cycles: Record<string, string>;
  epoch: string | null;
  history: string;
  reason?: string;
  budgetEpoch?: string;
  retryAt?: number;
}
export interface StoredData extends TrackerData {
  sync?: SyncDocument;
  supabase?: SupabaseCheckpoint;
  yandex?: SupabaseCheckpoint;
  transfer?: Transfer;
}

export function validateTransfer(data: StoredData): void {
  const t = data.transfer;
  if (!('transfer' in data)) { ensure(!('yandex' in data)); return; }
  ensure(t && uuid(t.id) && typeof t.endpoint === 'string' && uuid(t.history) && validCycles(t.cycles) &&
    (t.scope === null || uuid(t.scope)) && (t.epoch === null || uuid(t.epoch)) &&
    (t.reason === undefined || typeof t.reason === 'string') && (t.retryAt === undefined || Number.isSafeInteger(t.retryAt)));
  ensure(t.budgetEpoch === undefined || (t.phase === 'stopped' && uuid(t.budgetEpoch)));
  ensure(t.reason !== 'budget-paused' || !['active', 'returned'].includes(t.phase));
  if (t.phase === 'paused') {
    ensure(!data.yandex && !t.epoch && (!data.sync || data.supabase));
  } else if (t.phase === 'returned') {
    ensure(!data.yandex && data.supabase && data.sync && !t.epoch);
  } else {
    ensure(['compared','active','stopped','reversed'].includes(t.phase) && t.scope && !data.supabase &&
      isSyncDocument(data.sync) && data.sync.scope === t.scope && isSupabaseCheckpoint(data.yandex) &&
      data.yandex.scope === t.scope && (t.phase === 'active' ? !!t.epoch : !t.epoch));
  }
}

export function quiet(data: Pick<TrackerData, 'activeTimers' | 'sleepPreparations'>, checkpoint?: SupabaseCheckpoint): void {
  ensure(!checkpoint || !Object.keys(checkpoint.pending).length, 'pending');
  ensure(!data.activeTimers.sleepTimer && !data.activeTimers.breastTimer &&
    !data.sleepPreparations?.some(item => item.state === 'preparing'), 'timers');
}

export function initialDiary(data: StoredData): void {
  quiet(data, data.supabase);
  if (data.sync) ensure(data.supabase && data.supabase.scope === data.sync.scope, 'source');
  else ensure(!data.events.length && !data.sleepRoutine && !data.confirmedWakes?.length && !data.historyAssertions?.length &&
    !data.sleepPreparations?.length && !data.sleepCycleSuppressions?.length, 'source');
}

/** Only typed scope fields change. Never substitute in notes, IDs or serialized boundary revisions. */
export function translate(journal: SyncDocument, scope: string, cycles: Record<string, string>): SyncDocument {
  const entries = { ...journal.entries };
  const known = new Set(Object.values(cycles));
  for (const [key, entry] of Object.entries(entries)) {
    if (!/^(preparation|suppression):/.test(key)) continue;
    if (entry.value === null) { ensure(known.has(key.slice(12)), 'cycle'); continue; }
    const cycle = entry.value as SleepCycle;
    ensure(cycle.scope === journal.scope && cycles[cycle.anchorId] === cycle.id, 'cycle');
    entries[key] = { ...entry, value: { ...cycle, scope } };
  }
  validateEntries(entries, scope);
  return { entries, scope };
}

export function excludeSource(value: unknown, source: Source): void {
  if (!source.journal) return;
  const text = JSON.stringify(value).toLowerCase();
  const secret = source.journal.scope.split('/').at(-1)!;
  ensure(uuid(secret) && !text.includes(secret.toLowerCase()) && !text.includes(source.config.url.toLowerCase()) &&
    (!source.config.anonKey || !text.includes(source.config.anonKey.toLowerCase())), 'scope');
}

export function compareProjection(before: TrackerData, after: TrackerData, scope: string): void {
  ensure(same(before.activeTimers, after.activeTimers) && same(before.sleepRoutine ?? null, after.sleepRoutine ?? null), 'mismatch');
  for (const key of ['events','confirmedWakes','historyAssertions','sleepPreparations','sleepCycleSuppressions'] as const) {
    const values = new Map<string, unknown>();
    for (const item of before[key] ?? []) values.set(item.id, 'scope' in item ? { ...item, scope } : item);
    const actual = after[key] ?? [];
    ensure(values.size === actual.length && actual.every(item => same(item, values.get(item.id))), 'mismatch');
  }
}

export function sameSource(source: Source, data: StoredData): boolean {
  return same(source.journal, data.sync) && same(source.checkpoint, data.supabase);
}

export function validSource(value: unknown): value is Source {
  return isRecord(value) && isRecord(value['config']) && (value['journal'] === undefined ? value['checkpoint'] === undefined :
    isSyncDocument(value['journal']) && isSupabaseCheckpoint(value['checkpoint']) && value['journal'].scope === value['checkpoint'].scope);
}
