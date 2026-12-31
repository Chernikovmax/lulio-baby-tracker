import { DestroyRef, Service, computed, inject, resource, signal } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import {
  ActiveTimerState, AnyTrackerEvent, BabyProfile, TrackerBackup, TrackerData,
  isAnyTrackerEvent, isBabyProfile, isTrackerBackup, isTrackerData,
} from '../models/tracker.models';
import {
  SupabaseCheckpoint, SyncDocument, SyncEntry, SyncResponse,
  isSupabaseCheckpoint, isSyncDocument, isSyncResponse, newerEntry,
} from '../models/sync.models';
import { isSleepRoutine, type SleepRoutine } from '../models/sleep-routine.models';
import { isConfirmedWake, isHistoryAssertion, assertionMatches, type ConfirmedWake, type HistoryAssertion } from '../models/sleep-history.models';
import { sleepCycleId, type SleepPreparation, type SleepCycleSuppression } from '../models/sleep-assistant.models';
import { calculateSleepForecast, type SleepForecast } from './sleep-forecast';
import { NightPeriodService } from './night-period.service';
import { cycleAnchorRevision, reconcileSleepPreparations } from './sleep-preparation';
import { androidPreparationSupported, preparationNative } from './preparation-reminder.native';
import { fenceWebReminderDiary } from './web-reminder-ledger';
import { ANDROID_FAMILY_JOB } from './android-family-sync';

import { compareProjection, initialDiary, quiet, sameSource, translate, validateTransfer, type Source, type StoredData, type Transfer } from './yandex-transition';
import { cycleMap, ensure, same, type Snapshot } from './yandex-transport';
import { YandexVault } from './yandex-vault';

const STORAGE_KEY = 'baby-tracker.v1';
const EMPTY_DATA: TrackerData = {
  profile: null, events: [], activeTimers: { sleepTimer: null, breastTimer: null }, sleepRoutine: null,
  confirmedWakes: [], historyAssertions: [], sleepPreparations: [], sleepCycleSuppressions: [],
};

@Service()
export class StorageService {
  // Один снимок: завершение таймера и добавление события сохраняются атомарно.
  private readonly vault = inject(YandexVault);
  private readonly device = crypto.randomUUID();
  private readonly nightPeriod = inject(NightPeriodService);
  private readonly web = Capacitor.getPlatform() === 'web';
  private readonly background = inject(ANDROID_FAMILY_JOB, { optional: true });
  private readonly shared = this.web || !!this.background ||
    (Capacitor.getPlatform() === 'android' && !!navigator.locks);
  private readonly initialRead = this.withDiaryLock(() => this.readStoredData(true));
  private async readStoredData(migrate = false): Promise<StoredData> {
    const value = await (this.background?.readDiary() ??
      Preferences.get({ key: STORAGE_KEY }).then(result => result.value));
    if (value === null) return structuredClone(EMPTY_DATA);
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { throw new Error('Не удалось прочитать сохранённые данные.'); }
    if (!isTrackerData(parsed)) throw new Error('Сохранённые данные имеют неверный формат.');
    if ('sync' in parsed && !isSyncDocument(parsed.sync)) throw new Error('Повреждены данные синхронизации.');
    if ('supabase' in parsed && (!isSupabaseCheckpoint(parsed.supabase) ||
      !('sync' in parsed) || (parsed.sync as SyncDocument).scope !== parsed.supabase.scope)) {
      throw new Error('Повреждён курсор синхронизации.');
    }
    validateTransfer(parsed as StoredData);
    // Never seed defaults or upgrade registers behind a migration fence.
    if (!migrate || 'transfer' in parsed) return parsed as StoredData;
    const migrated: StoredData = { ...parsed, sleepRoutine: parsed.sleepRoutine ?? null,
      confirmedWakes: parsed.confirmedWakes ?? [], historyAssertions: parsed.historyAssertions ?? [],
      sleepPreparations: parsed.sleepPreparations ?? [], sleepCycleSuppressions: parsed.sleepCycleSuppressions ?? [] };
    if (migrated.activeTimers.sleepTimer && !migrated.activeTimers.sleepTimer.id) {
      migrated.activeTimers.sleepTimer.id = await sleepCycleId('legacy-sleep-timer', migrated.activeTimers.sleepTimer.startedAt);
      if (migrated.sync?.entries['sleepTimer']?.value) {
        migrated.sync.entries['sleepTimer'].value = migrated.activeTimers.sleepTimer;
        if (migrated.supabase?.pending['sleepTimer']) migrated.supabase.pending['sleepTimer'].value = migrated.activeTimers.sleepTimer;
      }
    }
    // Upgrade an existing family journal/outbox without inventing a newer edit.
    if (migrated.sync && !('sleepRoutine' in migrated.sync.entries)) {
      const entry: SyncEntry = { revision: 0, device: this.device, value: migrated.sleepRoutine };
      migrated.sync = { ...migrated.sync, entries: { ...migrated.sync.entries, sleepRoutine: entry } };
      if (migrated.supabase) migrated.supabase = { ...migrated.supabase,
        pending: { ...migrated.supabase.pending, sleepRoutine: entry } };
    }
    const snapshot = JSON.stringify(migrated);
    if (snapshot !== value) await this.writeStoredData(snapshot);
    return migrated;
  }

  private writeStoredData(snapshot: string): Promise<void> {
    return this.background?.writeDiary(snapshot) ?? Preferences.set({ key: STORAGE_KEY, value: snapshot });
  }
  private readonly dataResource = resource({ loader: () => this.initialRead });
  private writes: Promise<void> = Promise.resolve();
  readonly isLoading = this.dataResource.isLoading;
  private readonly refreshError = signal<unknown>(undefined);
  readonly error = computed(() => this.refreshError() ?? this.dataResource.error());
  readonly profile = computed(() => this.dataResource.hasValue() ? this.dataResource.value().profile : null);
  readonly events = computed<readonly AnyTrackerEvent[]>(() => this.dataResource.hasValue() ? this.dataResource.value().events : []);
  readonly activeTimers = computed<ActiveTimerState>(() => this.dataResource.hasValue() ? this.dataResource.value().activeTimers : EMPTY_DATA.activeTimers);
  readonly sleepRoutine = computed(() => this.dataResource.hasValue() ? this.dataResource.value().sleepRoutine ?? null : null);
  readonly confirmedWakes = computed(() => this.dataResource.hasValue() ? this.dataResource.value().confirmedWakes ?? [] : []);
  readonly historyAssertions = computed(() => this.dataResource.hasValue() ? this.dataResource.value().historyAssertions ?? [] : []);
  readonly sleepPreparations = computed(() => this.dataResource.hasValue() ? this.dataResource.value().sleepPreparations ?? [] : []);
  readonly sleepCycleSuppressions = computed(() => this.dataResource.hasValue() ? this.dataResource.value().sleepCycleSuppressions ?? [] : []);
  /** Import invalidation is independent of repeated event IDs and timestamps. */
  readonly importGeneration = signal(0);
  /** Device fence changes also reconcile after failed diary persistence. */
  readonly reminderGeneration = signal(0);
  readonly syncDocument = computed(() => this.dataResource.hasValue() ? this.dataResource.value().sync ?? null : null);
  readonly transfer = computed(() => this.dataResource.hasValue() ? this.dataResource.value().transfer ?? null : null);
  readonly yandexCheckpoint = computed(() => this.dataResource.hasValue() ? this.dataResource.value().yandex ?? null : null);
  readonly supabaseCheckpoint = computed(() => this.dataResource.hasValue() ? this.dataResource.value().supabase ?? null : null);

  constructor() {
    if (!this.web || this.background) return;
    const refresh = () => {
      void this.refresh().then(
        () => this.refreshError.set(undefined),
        error => this.refreshError.set(error),
      );
    };
    const storage = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === null || event.key === `CapacitorStorage.${STORAGE_KEY}`)) refresh();
    };
    const visible = () => { if (document.visibilityState !== 'hidden') refresh(); };
    window.addEventListener('storage', storage);
    window.addEventListener('pageshow', visible);
    document.addEventListener('visibilitychange', visible);
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('storage', storage);
      window.removeEventListener('pageshow', visible);
      document.removeEventListener('visibilitychange', visible);
    });
  }

  private withDiaryLock<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.shared) return operation();
    if (!navigator.locks) return Promise.reject(new Error('Для безопасного сохранения дневника откройте приложение по HTTPS в поддерживаемом браузере.'));
    return navigator.locks.request(STORAGE_KEY, operation);
  }

  refresh(): Promise<void> { return this.commit(data => data); }

  async ready(): Promise<void> {
    const initial = await this.initialRead;
    if (!this.dataResource.hasValue()) this.dataResource.value.set(initial);
  }

  /** Finish already queued diary writes before a user-requested application reload. */
  async whenIdle(): Promise<void> {
    await this.writes;
    await this.ready();
  }

  /** Serialize native publication rights with diary writes across the two durable stores. */
  withCommittedSnapshot(read: () => Promise<void>): Promise<void> {
    const operation = this.writes.then(async () => { await this.ready(); await read(); });
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  /** Последовательная read–modify–write транзакция; при ошибке записи состояние не меняется. */
  update(transform: (data: TrackerData) => TrackerData): Promise<void> {
    return this.commit(data => {
      if (data.transfer && ['paused', 'compared', 'reversed'].includes(data.transfer.phase)) {
        throw new Error('Идёт сверка. Ввод приостановлен до решения оператора.');
      }
      const next = reconcileSleepPreparations(transform(data), data.sync?.scope ?? 'local');
      if (!data.sync) return next;
      const entries = { ...data.sync.entries };
      const checkpoint = data.yandex ?? data.supabase;
      const pending = checkpoint ? { ...checkpoint.pending } : null;
      let revision = Date.now();
      for (const entry of Object.values(entries)) revision = Math.max(revision, entry.revision + 1);
      if (data.transfer && !Number.isSafeInteger(revision)) throw new Error('Исчерпан диапазон версий дневника. Нужна сверка.');
      const previous = new Map(data.events.map(event => [event.id, event]));
      const current = new Map(next.events.map(event => [event.id, event]));
      for (const id of new Set([...previous.keys(), ...current.keys()])) {
        if (JSON.stringify(previous.get(id)) !== JSON.stringify(current.get(id))) {
          entries[`event:${id}`] = { revision, device: this.device, value: current.get(id) ?? null };
          if (pending) pending[`event:${id}`] = entries[`event:${id}`];
        }
      }
      for (const [field, prefix] of [['confirmedWakes', 'wake'], ['historyAssertions', 'assertion'],
        ['sleepPreparations', 'preparation'], ['sleepCycleSuppressions', 'suppression']] as const) {
        const oldFacts = new Map((data[field] ?? []).map(item => [item.id, item]));
        const newFacts = new Map((next[field] ?? []).map(item => [item.id, item]));
        for (const id of new Set([...oldFacts.keys(), ...newFacts.keys()])) {
          if (JSON.stringify(oldFacts.get(id)) !== JSON.stringify(newFacts.get(id))) {
            const key = `${prefix}:${id}`;
            entries[key] = { revision, device: this.device, value: newFacts.get(id) ?? null };
            if (pending) pending[key] = entries[key];
          }
        }
      }
      for (const key of ['sleepTimer', 'breastTimer'] as const) {
        if (JSON.stringify(data.activeTimers[key]) !== JSON.stringify(next.activeTimers[key])) {
          entries[key] = { revision, device: this.device, value: next.activeTimers[key] };
          if (pending) pending[key] = entries[key];
        }
      }
      if (JSON.stringify(data.sleepRoutine ?? null) !== JSON.stringify(next.sleepRoutine ?? null)) {
        entries['sleepRoutine'] = { revision, device: this.device, value: next.sleepRoutine ?? null };
        if (pending) pending['sleepRoutine'] = entries['sleepRoutine'];
      }
      return { ...next, sync: { scope: data.sync.scope, entries },
        ...(data.transfer ? { transfer: data.transfer } : {}),
        ...(data.yandex && pending ? { yandex: { ...data.yandex, pending } } : {}),
        ...(data.supabase && pending ? { supabase: { ...data.supabase, pending } } : {}) };
    });
  }

  /** The replication journal and visible data share the same atomic Preferences write. */
  private commit(transform: (data: StoredData) => StoredData): Promise<void> {
    const operation = this.writes.then(async () => {
      await this.ready();
      return this.withDiaryLock(async () => {
        const current = this.shared ? await this.readStoredData() : this.dataResource.value()!;
        const previousSnapshot = JSON.stringify(current);
        if (this.shared && previousSnapshot !== JSON.stringify(this.dataResource.value())) this.dataResource.value.set(current);
        const next = transform(structuredClone(current));
        if (!isTrackerData(next)) throw new Error('Невозможно сохранить некорректные данные.');
        if (current.yandex && next.yandex && next.transfer && next.sync && current.sync) {
          const changes: Record<string, SyncEntry> = {};
          for (const [key, entry] of Object.entries(next.sync.entries)) {
            const old = current.sync.entries[key];
            if (!old || old.revision !== entry.revision || old.device !== entry.device) changes[key] = entry;
          }
          if (Object.keys(changes).length) {
            next.transfer.cycles = await cycleMap(changes, next.sync.scope, next.transfer.cycles);
            // Write ahead, then publish the new head with the diary. An interrupted
            // commit may leave an orphan, never a reference to an unwritten record.
            const head = crypto.randomUUID();
            await this.vault.save(head, { previous: next.transfer.history, scope: next.sync.scope, changes });
            next.transfer.history = head;
          }
        }
        validateTransfer(next);
        const snapshot = JSON.stringify(next);
        if (snapshot === previousSnapshot) return;
        if (!this.background && androidPreparationSupported()) {
          // Cancel and durably fence before the diary commit. A crash between stores misses
          // a reminder rather than publishing a superseded plan while JavaScript is closed.
          await preparationNative.preparationInvalidate();
        }
        if (!this.background) fenceWebReminderDiary();
        this.reminderGeneration.update(value => value + 1);
        await this.writeStoredData(snapshot);
        this.dataResource.value.set(JSON.parse(snapshot) as StoredData);
      });
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  async reminderScope(anchor: string, scope: string): Promise<string> {
    const t = this.transfer();
    if (!t?.scope || t.phase === 'paused') return scope;
    // A consumed reminder remains consumed across both scope changes.
    const original = (await this.vault.load<Source>(t.id)).journal;
    return original?.entries[anchor.replace(/^sleep:/, 'event:')] ? original.scope : t.scope;
  }

  beginTransfer(transfer: Transfer, source: Source): Promise<void> {
    return this.commit(data => {
      ensure(!data.transfer && sameSource(source, data), 'source');
      initialDiary(data);
      return { ...data, transfer };
    });
  }

  changeTransfer(expected: Transfer, patch: Partial<Transfer>): Promise<void> {
    return this.commit(data => {
      ensure(data.transfer?.id === expected.id && data.transfer.phase === expected.phase && data.transfer.epoch === expected.epoch, 'stale');
      return { ...data, transfer: { ...data.transfer, ...patch } };
    });
  }

  compareTransfer(expected: Transfer, source: Source, remote: Snapshot, cycles: Record<string, string>,
    phase: 'compared' | 'active' | 'reversed' | 'returned', reverse?: SyncResponse): Promise<void> {
    return this.commit(data => {
      ensure(same(data.transfer, expected) && expected.scope === remote.scope, 'stale');
      // A replacement session may resume the SAME family with an intact outbox.
      // Never use this exception for first activation or rollback.
      if (expected.phase === 'stopped' && phase === 'active' && data.yandex && data.sync) {
        ensure(remote.version >= data.yandex.version, 'cursor');
        const overlay = { ...remote.entries };
        for (const [key, entry] of Object.entries(data.yandex.pending)) {
          const other = overlay[key];
          ensure(!other || same(entry, other) || newerEntry(entry, other) === entry, 'conflict');
          overlay[key] = entry;
        }
        ensure(same(data.sync.entries, overlay), 'mismatch');
        return { ...data, transfer: { ...expected, phase, epoch: remote.epoch, reason: undefined, budgetEpoch: undefined, retryAt: undefined } };
      }
      quiet(data, data.yandex ?? data.supabase);
      if (expected.phase === 'paused') {
        initialDiary(data);
        ensure(sameSource(source, data), 'source');
      }
      if (data.yandex) ensure(remote.version >= data.yandex.version, 'cursor');
      const original = data.sync;
      const target = original ? translate(original, remote.scope, cycles) : { scope: remote.scope, entries: {} };
      ensure(same(remote.entries, target.entries), 'mismatch');
      if (original) ensure(same(translate(target, original.scope, cycles), original), 'mismatch');
      if (reverse) {
        ensure(source.journal && same(reverse.entries, translate(target, source.journal.scope, cycles).entries), 'mismatch');
      }
      const returning = phase === 'returned';
      const journal = returning ? translate(target, source.journal!.scope, cycles) : target;
      const draft = this.mergeEntries({ ...data, sync: journal, supabase: undefined }, { scope: journal.scope, entries: {} });
      ensure(!Object.keys(draft.reconciled).length, 'mismatch');
      compareProjection(data, draft.snapshot, journal.scope);
      return { ...draft.snapshot,
        transfer: { ...expected, phase, cycles, reason: undefined, retryAt: undefined, epoch: phase === 'active' ? remote.epoch : null },
        supabase: returning ? { scope: journal.scope, version: reverse!.version, pending: {} } : undefined,
        yandex: returning ? undefined : { scope: remote.scope, version: remote.version, pending: {} } };
    });
  }

  mergeYandex(expected: Transfer, sent: SupabaseCheckpoint, remote: Snapshot, cycles: Record<string, string>): Promise<void> {
    return this.commit(data => {
      const t = data.transfer;
      ensure(t && t.id === expected.id && t.phase === 'active' && t.epoch === expected.epoch && t.endpoint === expected.endpoint &&
        remote.epoch === t.epoch && remote.mode === 'writable' && t.scope === remote.scope && sent.scope === t.scope &&
        data.sync?.scope === t.scope && data.yandex?.version === sent.version && remote.version >= sent.version, 'stale');
      const pending = { ...data.yandex.pending };
      for (const [key, entry] of Object.entries(sent.pending)) {
        if (pending[key]?.revision === entry.revision && pending[key]?.device === entry.device) delete pending[key];
      }
      const merged = this.mergeEntries(data, remote);
      return { ...merged.snapshot, transfer: { ...t, cycles: { ...t.cycles, ...cycles }, retryAt: undefined },
        yandex: { scope: t.scope, version: remote.version, pending: { ...pending, ...merged.reconciled } } };
    });
  }

  configureSync(scope: string): Promise<void> {
    return this.commit(data => {
      if (data.transfer) throw new Error('Смена семьи во время перехода запрещена.');
      if (data.sync?.scope === scope) return data;
      const entries: Record<string, SyncEntry> = {};
      // Existing data seeds a new family but must not overwrite that family's newer changes.
      for (const event of data.events) entries[`event:${event.id}`] = { revision: 0, device: this.device, value: event };
      for (const key of ['sleepTimer', 'breastTimer'] as const) {
        entries[key] = { revision: 0, device: this.device, value: data.activeTimers[key] };
      }
      entries['sleepRoutine'] = { revision: 0, device: this.device, value: data.sleepRoutine ?? null };
      for (const [field, prefix] of [['confirmedWakes', 'wake'], ['historyAssertions', 'assertion'],
        ['sleepPreparations', 'preparation'], ['sleepCycleSuppressions', 'suppression']] as const) {
        for (const fact of data[field] ?? []) entries[`${prefix}:${fact.id}`] = { revision: 0, device: this.device, value: fact };
      }
      return { ...reconcileSleepPreparations(data, scope), sync: { scope, entries }, supabase: undefined };
    });
  }

  configureSupabaseSync(scope: string): Promise<void> {
    return this.configureSync(scope).then(() => this.commit(data => {
      if (data.transfer || data.sync?.scope !== scope || data.supabase?.scope === scope) return data;
      // Existing installations publish their journal once; subsequent exchanges use only the outbox.
      return { ...data, supabase: { scope, version: 0, pending: { ...data.sync.entries } } };
    }));
  }

  mergeSupabase(scope: string, sinceVersion: number, sent: Record<string, SyncEntry>, remote: SyncResponse): Promise<void> {
    if (!isSyncResponse(remote) || remote.version < sinceVersion) {
      return Promise.reject(new Error('Неверный ответ синхронизации.'));
    }
    return this.commit(data => {
      if (data.transfer && data.transfer.phase !== 'returned') return data;
      if (data.sync?.scope !== scope || data.supabase?.scope !== scope || data.supabase.version !== sinceVersion) return data;
      const pending = { ...data.supabase.pending };
      for (const [key, entry] of Object.entries(sent)) {
        // A local edit made while the request was in flight must remain in the durable outbox.
        if (pending[key]?.revision === entry.revision && pending[key]?.device === entry.device) delete pending[key];
      }
      const merged = this.mergeEntries(data, { scope, entries: remote.entries });
      return { ...merged.snapshot,
        supabase: { scope, version: remote.version, pending: { ...pending, ...merged.reconciled } } };
    });
  }

  mergeSync(remote: SyncDocument): Promise<void> {
    if (!isSyncDocument(remote)) return Promise.reject(new Error('Неверный формат семейных данных.'));
    return this.commit(data => {
      if (data.transfer || data.sync?.scope !== remote.scope) return data;
      return this.mergeEntries(data, remote).snapshot;
    });
  }

  private mergeEntries(data: StoredData, remote: SyncDocument): { snapshot: StoredData; reconciled: Record<string, SyncEntry> } {
    const entries = { ...data.sync!.entries };
    for (const [key, entry] of Object.entries(remote.entries)) {
      const local = entries[key];
      if (data.transfer && local && local.revision === entry.revision && local.device === entry.device) {
        ensure(same(local.value, entry.value), 'conflict');
      }
      entries[key] = local ? newerEntry(local, entry) : entry;
    }
    const events: AnyTrackerEvent[] = [];
    for (const [key, entry] of Object.entries(entries)) {
      if (key.startsWith('event:') && entry.value !== null) events.push(entry.value as AnyTrackerEvent);
    }
    const activeTimers: ActiveTimerState = {
      sleepTimer: (entries['sleepTimer']?.value ?? null) as ActiveTimerState['sleepTimer'],
      breastTimer: (entries['breastTimer']?.value ?? null) as ActiveTimerState['breastTimer'],
    };
    const sleepRoutine = (entries['sleepRoutine']?.value ?? null) as SleepRoutine | null;
    const confirmedWakes = Object.entries(entries).filter(([key, entry]) => key.startsWith('wake:') && entry.value !== null)
      .map(([, entry]) => entry.value as ConfirmedWake);
    const historyAssertions = Object.entries(entries).filter(([key, entry]) => key.startsWith('assertion:') && entry.value !== null)
      .map(([, entry]) => entry.value as HistoryAssertion);
    const sleepPreparations = Object.entries(entries).filter(([key, entry]) => key.startsWith('preparation:') && entry.value !== null)
      .map(([, entry]) => entry.value as SleepPreparation);
    const sleepCycleSuppressions = Object.entries(entries).filter(([key, entry]) => key.startsWith('suppression:') && entry.value !== null)
      .map(([, entry]) => entry.value as SleepCycleSuppression);
    // A late timer value cannot resurrect a sleep already completed/deleted in this journal.
    const terminal = activeTimers.sleepTimer?.id ? entries[`event:${activeTimers.sleepTimer.id}`] : undefined;
    if (terminal && (data.transfer || newerEntry(terminal, entries['sleepTimer']) === terminal)) activeTimers.sleepTimer = null;
    const next = reconcileSleepPreparations({ ...data, events, activeTimers, sleepRoutine, confirmedWakes, historyAssertions,
      sleepPreparations, sleepCycleSuppressions }, remote.scope);
    // Invalidation is a durable lifecycle transition, not a temporary display filter.
    // Otherwise restoring old settings/anchor content could resurrect a cancelled attempt.
    const reconciled: Record<string, SyncEntry> = {};
    let revision = Date.now();
    for (const entry of Object.values(entries)) revision = Math.max(revision, entry.revision + 1);
    for (const prep of next.sleepPreparations ?? []) {
      const key = `preparation:${prep.id}`;
      if (JSON.stringify(entries[key]?.value) !== JSON.stringify(prep)) {
        if (data.transfer) ensure(Number.isSafeInteger(revision), 'exhausted');
        entries[key] = reconciled[key] = { revision, device: this.device, value: prep };
      }
    }
    return { snapshot: { ...next, sync: { scope: remote.scope, entries },
      ...(data.supabase ? { supabase: { ...data.supabase, pending: { ...data.supabase.pending, ...reconciled } } } : {}) }, reconciled };
  }

  saveSleepRoutine(sleepRoutine: SleepRoutine): Promise<void> {
    if (!isSleepRoutine(sleepRoutine)) return Promise.reject(new Error('Проверьте настройки индивидуального режима.'));
    return this.update(data => ({ ...data, sleepRoutine }));
  }

  saveProfile(profile: BabyProfile): Promise<void> {
    if (!isBabyProfile(profile)) return Promise.reject(new Error('Проверьте имя, дату рождения и ПДР.'));
    return this.update(data => ({ ...data, profile }));
  }

  saveEvent(event: AnyTrackerEvent): Promise<void> {
    if (!isAnyTrackerEvent(event)) return Promise.reject(new Error('Событие имеет неверный формат.'));
    return this.update(data => ({ ...data, events: [...data.events.filter(item => item.id !== event.id), event] }));
  }

  deleteEvent(id: string): Promise<void> {
    return this.update(data => ({ ...data, events: data.events.filter(event => event.id !== id) }));
  }

  saveConfirmedWake(wake: ConfirmedWake): Promise<void> {
    if (!isConfirmedWake(wake) || Date.parse(wake.at) > Date.now()) return Promise.reject(new Error('Укажите прошедшее время пробуждения.'));
    return this.update(data => {
      if (data.activeTimers.sleepTimer) throw new Error('Сначала завершите или отмените таймер сна.');
      if (data.events.some(event => event.type === 'sleep' && Date.parse(wake.at) >= Date.parse(event.startTime) &&
        Date.parse(wake.at) < Date.parse(event.endTime))) throw new Error('Пробуждение попадает внутрь записанного сна.');
      return { ...data, confirmedWakes: [...(data.confirmedWakes ?? []).filter(item => item.id !== wake.id), wake] };
    });
  }

  deleteConfirmedWake(id: string): Promise<void> {
    return this.update(data => ({ ...data, confirmedWakes: (data.confirmedWakes ?? []).filter(item => item.id !== id) }));
  }

  saveHistoryAssertion(assertion: HistoryAssertion): Promise<void> {
    if (!isHistoryAssertion(assertion) || Date.parse(assertion.endAt) > Date.now()) {
      return Promise.reject(new Error('Проверьте прошедший интервал истории.'));
    }
    return this.update(data => {
      const before = data.events.find(event => event.id === assertion.boundaries[0].sleepId);
      const after = data.events.find(event => event.id === assertion.boundaries[1].sleepId);
      if (before?.type !== 'sleep' || after?.type !== 'sleep' || !assertionMatches(assertion, before, after) ||
        Date.parse(before.endTime) < Date.parse(assertion.startAt) || Date.parse(after.startTime) > Date.parse(assertion.endAt)) {
        throw new Error('Границы изменились. Подтвердите интервал заново.');
      }
      return { ...data, historyAssertions: [...(data.historyAssertions ?? []).filter(item => item.id !== assertion.id), assertion] };
    });
  }

  deleteHistoryAssertion(id: string): Promise<void> {
    return this.update(data => ({ ...data, historyAssertions: (data.historyAssertions ?? []).filter(item => item.id !== id) }));
  }

  async beginSleepPreparation(plan: SleepForecast): Promise<void> {
    if (!plan.anchor) throw new Error('Уточните пробуждение.');
    const generation = this.importGeneration();
    const id = this.transfer()?.cycles[plan.anchor.id] ?? await sleepCycleId(plan.scope, plan.anchor.id);
    await this.update(data => {
      const fresh = calculateSleepForecast({ ...data, scope: this.syncDocument()?.scope ?? 'local',
        journal: this.syncDocument(), importGeneration: this.importGeneration() }, Date.now());
      if (generation !== this.importGeneration() || fresh.state !== 'ready' || fresh.scope !== plan.scope ||
        fresh.anchor?.id !== plan.anchor!.id || fresh.anchor.at !== plan.anchor!.at || fresh.inputVersion !== plan.inputVersion) {
        throw new Error('Прогноз изменился или просрочен. Уточните пробуждение.');
      }
      const existing = data.sleepPreparations?.find(item => item.id === id);
      if (existing && existing.state !== 'cancelled') return data;
      const prep: SleepPreparation = { id, scope: plan.scope, anchorId: plan.anchor!.id, anchorAt: plan.anchor!.at,
        anchorRevision: cycleAnchorRevision(data, plan.anchor!.id)!, preparationId: crypto.randomUUID(),
        startedAt: new Date().toISOString(), state: 'preparing', sleepEventId: null, completedAt: null };
      return { ...data, sleepPreparations: [...(data.sleepPreparations ?? []).filter(item => item.id !== id), prep] };
    });
  }

  async completeSleepPreparation(id: string, preparationId: string): Promise<void> {
    const startedAt = new Date();
    await this.nightPeriod.ready();
    return this.update(data => {
      const prep = data.sleepPreparations?.find(item => item.id === id);
      if (!prep || prep.preparationId !== preparationId || prep.state === 'cancelled') throw new Error('Подготовка изменилась. Проверьте семейные записи.');
      if (prep.state === 'completed') return data;
      if (prep.scope !== (this.syncDocument()?.scope ?? 'local') || cycleAnchorRevision(data, prep.anchorId) !== prep.anchorRevision ||
        !data.sleepRoutine?.assistantEnabled) throw new Error('Подготовка больше не актуальна.');
      if (data.activeTimers.sleepTimer || data.events.some(event => event.id === id)) throw new Error('Сон уже записан или запущен.');
      const completedAt = startedAt.toISOString();
      const sleepTimer = { id, startedAt: completedAt, isNightSleep: this.nightPeriod.isNightAt(startedAt.getTime()) };
      return { ...data, sleepPreparations: data.sleepPreparations!.map(item => item.id === id
        ? { ...item, state: 'completed' as const, sleepEventId: id, completedAt } : item),
        activeTimers: { ...data.activeTimers, sleepTimer } };
    });
  }

  cancelSleepPreparation(id: string): Promise<void> {
    return this.update(data => ({ ...data, sleepPreparations: (data.sleepPreparations ?? []).map(item =>
      item.id === id && item.state === 'preparing' ? { ...item, state: 'cancelled' as const, sleepEventId: null, completedAt: null } : item) }));
  }

  async suppressSleepCycle(plan: SleepForecast): Promise<void> {
    if (!plan.anchor) throw new Error('Нет подтверждённого цикла.');
    const generation = this.importGeneration(), id = this.transfer()?.cycles[plan.anchor.id] ?? await sleepCycleId(plan.scope, plan.anchor.id);
    await this.update(data => {
      const fresh = calculateSleepForecast({ ...data, scope: this.syncDocument()?.scope ?? 'local', importGeneration: this.importGeneration() }, Date.now());
      if (generation !== this.importGeneration() || fresh.scope !== plan.scope || fresh.anchor?.id !== plan.anchor!.id ||
        fresh.anchor.at !== plan.anchor!.at) throw new Error('Цикл изменился.');
      if (data.sleepCycleSuppressions?.some(item => item.id === id)) return data;
      const suppression: SleepCycleSuppression = { id, scope: plan.scope, anchorId: plan.anchor!.id, anchorAt: plan.anchor!.at,
        anchorRevision: cycleAnchorRevision(data, plan.anchor!.id)!, suppressedAt: new Date().toISOString() };
      return { ...data, sleepCycleSuppressions: [...(data.sleepCycleSuppressions ?? []), suppression] };
    });
  }

  async exportBackup(): Promise<string> {
    await this.writes;
    await this.ready();
    const { profile, events, activeTimers, sleepRoutine = null, confirmedWakes = [], historyAssertions = [],
      sleepPreparations = [], sleepCycleSuppressions = [] } = this.dataResource.value()!;
    const backup: TrackerBackup = { profile, events, activeTimers, sleepRoutine, confirmedWakes, historyAssertions,
      sleepPreparations, sleepCycleSuppressions, version: 4, exportedAt: new Date().toISOString() };
    return JSON.stringify(backup, null, 2);
  }

  importBackup(json: string): Promise<void> {
    let parsed: unknown;
    try { parsed = JSON.parse(json); } catch { return Promise.reject(new Error('Файл не является корректным JSON.')); }
    if (!isTrackerBackup(parsed)) return Promise.reject(new Error('Неверный формат или версия резервной копии.'));
    const { profile, events, activeTimers } = parsed;
    // Import is not consent to enable the assistant, even if it was enabled on the exporting device.
    const sleepRoutine = parsed.sleepRoutine ? { ...parsed.sleepRoutine, assistantEnabled: false } : null;
    const replacement = structuredClone({ profile, events, activeTimers, sleepRoutine,
      confirmedWakes: parsed.confirmedWakes ?? [], historyAssertions: parsed.historyAssertions ?? [],
      sleepPreparations: (parsed.sleepPreparations ?? []).map(prep => prep.state === 'preparing'
        ? { ...prep, state: 'cancelled' as const, sleepEventId: null, completedAt: null } : prep),
      sleepCycleSuppressions: parsed.sleepCycleSuppressions ?? [] });
    return this.update(data => {
      if ('transfer' in data) throw new Error('Импорт недоступен в переходном режиме.');
      return replacement;
    }).then(() => { this.importGeneration.update(value => value + 1); });
  }
}
