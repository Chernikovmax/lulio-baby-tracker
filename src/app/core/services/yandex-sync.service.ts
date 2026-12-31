import { Service, inject } from '@angular/core';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Preferences } from '@capacitor/preferences';
import { isSyncResponse, newerEntry, type SyncConfig, type SyncResponse } from '../models/sync.models';
import { StorageService } from './storage.service';
import { YandexVault } from './yandex-vault';
import { approved, cycleMap, ensure, exchange, ExchangeFailure, hasTransferCredential, issue, same, uuid, validateEntries, type YandexSession } from './yandex-transport';
import { excludeSource, quiet, translate, validSource, type Source, type Transfer } from './yandex-transition';

export const CONFIG_KEY = 'baby-tracker.sync.v1';
export const DEFAULT_CONFIG: SyncConfig = { enabled: false, url: '', anonKey: '', familyId: '' };
export type TransferAction = 'pause' | 'invite' | 'compare' | 'enable' | 'stop' | 'reverse' | 'return' | 'forget' | 'resume';
export interface TransferInput { endpoint: string; invitation: string; epoch: string; synthetic: boolean; confirmed: boolean }

export function failureMessage(code: string): string {
  switch (code) {
    case 'budget-paused': return 'Обмен приостановлен по бюджету. Очередь сохранена. Дождитесь решения оператора.';
    case 'offline': return 'Нет связи или сервер занят. Очередь сохранена на устройстве.';
    case 'unauthorized': case 'expired': case 'vault': return 'Сеанс недоступен. Попросите оператора отозвать место и выдать новое приглашение. Не очищайте хранилище.';
    case 'endpoint': return 'В этой сборке нет разрешения на указанный тестовый адрес.';
    case 'source': return 'Нужна пустая установка или согласованный журнал Supabase. Проверьте исходную семью и доступ без повторного входа.';
    case 'pending': return 'Есть неотправленные записи. Нельзя переключить сервер.';
    case 'timers': return 'Сначала завершите таймеры и подготовку ко сну.';
    case 'size': return 'Данные превышают предел обмена. История не обрезана.';
    case 'stale': case 'read-only': return 'Режим или поколение записи изменились. Получите решение оператора.';
    case 'cycle': return 'Не удалось установить соответствие циклов сна. Нужна сверка с оператором.';
    case 'mismatch': case 'scope': case 'conflict': case 'duplicate': case 'cursor': return 'Семья, журнал или версия не совпадают. Обмен остановлен до сверки.';
    case 'consent': return 'Подтвердите условия испытания и решение оператора.';
    default: return 'Обмен не завершён. Проверьте ответ сервера и локальное хранилище с оператором.';
  }
}

/** No anonymous sign-in and no join: a missing or inaccessible source is a hard stop. */
async function readSource(source: Source, connected?: SupabaseClient): Promise<SyncResponse> {
  const { url, anonKey, familyId } = source.config;
  ensure(source.journal && source.checkpoint && source.journal.scope === `${url}/${familyId}` && uuid(familyId), 'source');
  const client = connected ?? createClient(url, anonKey, { auth: { persistSession: true, autoRefreshToken: false, detectSessionInUrl: false } });
  try {
    const session = await client.auth.getSession();
    ensure(!session.error && session.data.session, 'source');
    const { data, error } = await client.rpc('exchange_tracker_family', { target_family: familyId, since_version: 0, incoming: {} });
    ensure(!error && isSyncResponse(data) && data.version >= source.checkpoint.version, 'source');
    for (const [key, old] of Object.entries(source.journal.entries)) {
      const current = data.entries[key];
      ensure(current && (same(current, old) || (newerEntry(current, old) === current)), 'conflict');
    }
    return data;
  } finally { if (!connected) client.auth.dispose(); }
}

/** All methods run under the same exchange lock as legacy join and publication. */
@Service()
export class YandexSync {
  private readonly storage = inject(StorageService);
  private readonly vault = inject(YandexVault);

  private async source(t: Transfer): Promise<Source> {
    const source = await this.vault.load<Source>(t.id);
    ensure(validSource(source), 'source');
    return source;
  }

  /** Private local file only. Never use the outbox or a cached response as the second read. */
  async exportSource(config: SyncConfig, connected?: SupabaseClient): Promise<string> {
    const transfer = this.storage.transfer();
    ensure(!transfer || (transfer.phase === 'paused' && !transfer.reason), 'stale');
    const original: Source = transfer ? await this.source(transfer) : {
      config, journal: this.storage.syncDocument() ?? undefined, checkpoint: this.storage.supabaseCheckpoint() ?? undefined,
    };
    const { journal, checkpoint, config: { url, enabled, anonKey } } = original;
    ensure(enabled && anonKey && url.startsWith('https://') && new URL(url).origin === url &&
      journal && checkpoint && checkpoint.version > 0 && journal.scope === checkpoint.scope, 'source');
    const checkLocal = () => {
      quiet({ activeTimers: this.storage.activeTimers(), sleepPreparations: this.storage.sleepPreparations() }, checkpoint);
      ensure(same(transfer, this.storage.transfer()) && same(journal, this.storage.syncDocument()) &&
        same(checkpoint, this.storage.supabaseCheckpoint()), 'source');
    };
    checkLocal();
    const source = await readSource(original, connected);
    ensure(Object.keys(source).length === 2 && source.version === checkpoint.version && same(source.entries, journal.entries), 'source');
    validateEntries(source.entries, journal.scope);
    const recheck = await readSource(original, connected);
    ensure(same(source, recheck), 'mismatch');
    await this.storage.refresh();
    checkLocal();
    const json = JSON.stringify({ sourceScope: journal.scope, source, recheck });
    ensure(!hasTransferCredential(json) && !json.includes(anonKey), 'source');
    return json;
  }

  private async session(t: Transfer): Promise<YandexSession> {
    const session = await this.vault.load<YandexSession>(`session:${t.id}`);
    ensure(session.scope === t.scope && Object.entries(session.cycles).every(([anchor, id]) => t.cycles[anchor] === id), 'scope');
    return session;
  }

  async act(action: TransferAction, input: TransferInput, config: SyncConfig): Promise<void> {
    const t = this.storage.transfer();
    if (action === 'pause') {
      ensure(!t && navigator.locks && approved(input.endpoint), 'endpoint');
      ensure(input.synthetic && input.confirmed, 'consent');
      ensure(!Object.keys(this.storage.supabaseCheckpoint()?.pending ?? {}).length, 'pending');
      const journal = this.storage.syncDocument() ?? undefined;
      const checkpoint = this.storage.supabaseCheckpoint() ?? undefined;
      ensure(journal ? config.enabled && journal.scope === `${config.url}/${config.familyId}` : !config.enabled, 'source');
      const source: Source = { config, journal, checkpoint };
      const id = crypto.randomUUID();
      await this.vault.save(id, source);
      ensure(same(await this.vault.load(id), JSON.parse(JSON.stringify(source))), 'vault');
      await this.storage.beginTransfer({ id, endpoint: input.endpoint, phase: 'paused', scope: null, cycles: {}, epoch: null, history: id }, source);
      // The diary fence comes first. Even a crash before this second write cannot reconnect Supabase.
      await Preferences.set({ key: CONFIG_KEY, value: JSON.stringify(DEFAULT_CONFIG) });
      return;
    }
    ensure(t && t.phase !== 'returned', 'stale');
    if (action === 'resume') {
      ensure(t.reason === 'budget-paused' && input.confirmed && input.synthetic, 'consent');
      // Unlock manual checks only. An active installation must still verify a new generation.
      await this.storage.changeTransfer(t, { reason: undefined });
      return;
    }
    ensure(t.reason !== 'budget-paused', 'budget-paused');
    if (t.budgetEpoch) ensure(['enable', 'invite', 'forget'].includes(action), 'stale');
    try {
      await this.transition(t, action, input);
    } catch (error) {
      if (error instanceof ExchangeFailure && error.code === 'budget-paused') {
        await this.storage.changeTransfer(t, { reason: error.code });
      }
      throw error;
    }
  }

  private async transition(t: Transfer, action: TransferAction, input: TransferInput): Promise<void> {
    if (action === 'stop' || action === 'forget') {
      await this.storage.changeTransfer(t, { phase: t.phase === 'paused' ? 'paused' : 'stopped', epoch: null,
        reason: action === 'forget' ? 'unauthorized' : undefined });
      if (action === 'forget') await this.vault.forgetSession(t.id);
      return;
    }
    ensure(approved(t.endpoint), 'endpoint');
    const source = await this.source(t);
    if (action === 'invite') {
      ensure(input.synthetic && input.confirmed && ['paused', 'stopped'].includes(t.phase), 'consent');
      const next = await issue(t.endpoint, input.invitation);
      ensure(!t.scope || (next.scope === t.scope && Object.entries(next.cycles).every(([key, id]) => t.cycles[key] === id)), 'scope');
      excludeSource({ scope: next.scope, cycles: next.cycles }, source);
      await this.vault.save(`session:${t.id}`, next);
      await this.storage.changeTransfer(t, { scope: next.scope, cycles: { ...t.cycles, ...next.cycles }, reason: undefined });
      return;
    }
    const reversing = action === 'reverse' || action === 'return';
    const enabling = action === 'enable';
    if (enabling || reversing) ensure(input.confirmed && input.synthetic, 'consent');
    if (enabling) ensure(['compared','stopped'].includes(t.phase) && uuid(input.epoch) && t.budgetEpoch !== input.epoch, 'stale');
    else if (reversing) ensure(source.journal && (action === 'return' ? t.phase === 'reversed' : ['stopped','compared'].includes(t.phase)), 'source');
    else ensure(['paused','compared','stopped'].includes(t.phase), 'stale');
    const session = await this.session(t);
    const remote = await exchange(t.endpoint, session, null, 0, {}, next => this.vault.save(`session:${t.id}`, next));
    ensure(enabling ? remote.mode === 'writable' && remote.epoch === input.epoch : remote.mode === 'readOnly', 'stale');
    excludeSource(remote.entries, source);
    // A pre-existing cycle must have an explicit operator mapping, even when its ID happens to match.
    const cycles = t.phase === 'paused' ? t.cycles : await cycleMap(remote.entries, remote.scope, t.cycles);
    let reverse: SyncResponse | undefined;
    if (source.journal && !t.budgetEpoch) {
      const current = await readSource(source);
      if (reversing) reverse = current;
      else ensure(current.version === source.checkpoint!.version && same(current.entries, source.journal.entries), 'source');
    }
    if (action === 'return') {
      // The reversed diary fence still blocks the old client if this process dies here.
      ensure(reverse && same(reverse.entries, translate(remote, source.journal!.scope, cycles).entries), 'mismatch');
      await Preferences.set({ key: CONFIG_KEY, value: JSON.stringify(source.config) });
    }
    if (enabling && t.budgetEpoch && 'budgetPaused' in session) {
      const latest: YandexSession & { budgetPaused?: boolean } = await this.session(t);
      delete latest.budgetPaused;
      await this.vault.save(`session:${t.id}`, latest);
    }
    await this.storage.compareTransfer(t, source, remote, cycles,
      action === 'return' ? 'returned' : reversing ? 'reversed' : enabling ? 'active' : 'compared', reverse);
    if (action === 'return') await this.vault.forgetSession(t.id);
  }

  async synchronize(t: Transfer): Promise<void> {
    ensure(t.phase === 'active' && t.epoch && t.scope, 'stale');
    if (t.retryAt && t.retryAt > Date.now()) throw new ExchangeFailure('offline');
    try {
      const sent = this.storage.yandexCheckpoint();
      ensure(sent && sent.scope === t.scope, 'scope');
      const source = await this.source(t);
      const session = await this.session(t);
      ensure(!('budgetPaused' in session), 'budget-paused');
      if (t.history !== t.id) await this.vault.load(t.history);
      excludeSource(sent.pending, source);
      await cycleMap(sent.pending, t.scope, t.cycles);
      const remote = await exchange(t.endpoint, session, t.epoch, sent.version, sent.pending,
        next => this.vault.save(`session:${t.id}`, next));
      excludeSource(remote.entries, source);
      const cycles = await cycleMap(remote.entries, t.scope, t.cycles);
      await this.storage.mergeYandex(t, sent, remote, cycles);
    } catch (error) {
      const failure = error instanceof ExchangeFailure ? error : new ExchangeFailure('vault');
      if (failure.code === 'offline') {
        await this.storage.changeTransfer(t, { retryAt: Date.now() + Math.max(300_000, failure.retryAfter) });
      } else if (failure.code === 'budget-paused') {
        try {
          await this.storage.changeTransfer(t, { phase: 'stopped', reason: failure.code, epoch: null, budgetEpoch: t.epoch, retryAt: undefined });
        } catch {
          // If the diary write fails, fence the latest (possibly rotated) session separately.
          // The next job retries only the local pause, never the HTTP request.
          const session = await this.session(t);
          if (!('budgetPaused' in session)) await this.vault.save(`session:${t.id}`, { ...session, budgetPaused: true });
        }
      } else {
        await this.storage.changeTransfer(t, { phase: 'stopped', epoch: null, reason: failure.code });
        if (failure.code === 'unauthorized') await this.vault.forgetSession(t.id);
      }
      throw failure;
    }
  }
}
