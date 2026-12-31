import { DestroyRef, Service, computed, effect, inject, resource, signal, untracked } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { TimerNotification } from '@baby-tracker/timer-notification';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { environment } from '../../../environments/environment';
import { SyncConfig, isSyncConfig, isSyncResponse } from '../models/sync.models';
import { StorageService } from './storage.service';
import { ANDROID_FAMILY_JOB } from './android-family-sync';

import { CONFIG_KEY, DEFAULT_CONFIG, failureMessage, YandexSync, type TransferAction, type TransferInput } from './yandex-sync.service';
import { ensure, ExchangeFailure, same } from './yandex-transport';
const FAMILY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FOREGROUND_POLL_MS = 5 * 60_000;
interface Connection {
  client: SupabaseClient;
  scope: string;
  familyId: string;
  running: Promise<void> | null;
  requested: boolean;
}

@Service()
export class SyncService {
  private readonly storage = inject(StorageService);
  private readonly yandex = inject(YandexSync);
  readonly phase = computed(() => this.storage.transfer()?.phase ?? null);
  readonly enabled = computed(() => this.phase() === 'active' || (!this.phase() || this.phase() === 'returned') && this.config().enabled);
  readonly pending = computed(() => Object.keys((this.storage.yandexCheckpoint() ?? this.storage.supabaseCheckpoint())?.pending ?? {}).length);
  private readonly destroyRef = inject(DestroyRef);
  private readonly background = inject(ANDROID_FAMILY_JOB, { optional: true });
  private readonly android = Capacitor.getPlatform() === 'android';
  private readConfig(): Promise<SyncConfig> {
    return (this.background?.readConfig() ??
    Preferences.get({ key: CONFIG_KEY }).then(({ value }) => value)).then(value => {
    if (value === null) return { ...DEFAULT_CONFIG };
    const parsed: unknown = JSON.parse(value);
    if (!isSyncConfig(parsed)) throw new Error('Не удалось прочитать настройки синхронизации.');
    return parsed;
  });
  }
  private readonly initialRead = this.readConfig();
  private readonly configResource = resource({ loader: () => this.initialRead });
  readonly config = computed(() => this.configResource.hasValue() ? this.configResource.value() : DEFAULT_CONFIG);
  readonly isLoading = this.configResource.isLoading;
  readonly status = signal('Синхронизация выключена');
  readonly error = signal<string | null>(null);
  private connection: Connection | null = null;
  private connecting: Promise<void> | null = null;
  private generation = 0;
  private configWrites: Promise<void> = Promise.resolve();

  constructor() {
    this.destroyRef.onDestroy(() => { this.generation++; this.disconnect(); });
    if (this.background) return;
    effect(() => {
      if (this.configResource.error()) {
        this.error.set('Не удалось прочитать настройки синхронизации. Локальный дневник доступен.');
        return;
      }
      if (!this.configResource.hasValue()) return;
      if (this.storage.isLoading() || this.storage.error()) return;
      const config = this.config();
      const phase = this.phase();
      const enabled = this.enabled();
      untracked(() => {
        if (this.android) {
          void TimerNotification.scheduleFamilySync({ enabled: enabled && !!navigator.locks }).catch(() => undefined);
        }
        if (phase && phase !== 'returned') {
          this.generation++;
          this.disconnect();
          this.status.set(phase === 'active' ? 'Включён тестовый обмен Yandex Cloud' : 'Обмен приостановлен');
          if (phase === 'active') void this.requestYandex();
        } else void this.connect(config);
      });
    });
    effect(() => {
      if (!this.pending()) return;
      const phase = this.phase();
      const checkpoint = this.storage.yandexCheckpoint() ?? this.storage.supabaseCheckpoint();
      if (!checkpoint) return;
      if (phase === 'active') untracked(() => { void this.requestYandex(); });
      else if (!phase || phase === 'returned') untracked(() => this.requestSync());
    });
    const check = () => {
      if (!this.enabled() || document.visibilityState === 'hidden') return;
      if (this.phase() === 'active') { void this.requestYandex(); return; }
      if (!this.connection && !this.connecting) void this.connect(this.config());
      else if (!this.connecting) void this.requestSync();
    };
    let interval: number | undefined;
    const visible = () => {
      clearInterval(interval);
      interval = undefined;
      if (document.visibilityState === 'hidden') return;
      interval = window.setInterval(check, FOREGROUND_POLL_MS);
      if (this.android && navigator.locks) {
        void this.storage.refresh().then(check, () => {
          this.error.set('Не удалось прочитать обновлённый дневник.');
        });
      } else check();
    };
    visible();
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', check);
    this.destroyRef.onDestroy(() => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', check);
    });
  }

  async ready(): Promise<void> {
    try {
      const config = await this.initialRead;
      if (!this.configResource.hasValue()) this.configResource.value.set(config);
    } catch {
      this.error.set('Не удалось прочитать настройки синхронизации. Локальный дневник доступен.');
      throw new Error('Не удалось прочитать настройки синхронизации.');
    }
  }

  // Always acquire the network lock before the short diary lock. Local edits can
  // continue during fetch; switching waits for old RPCs, including Android jobs.
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = async () => {
      await this.storage.refresh();
      if (this.storage.transfer() && !navigator.locks) throw new ExchangeFailure('stale');
      return work();
    };
    return navigator.locks ? navigator.locks.request('lulio-family-exchange', run) : run();
  }

  async exportMigrationSource(): Promise<string> {
    await this.ready();
    await this.configWrites;
    ensure(!this.background && navigator.locks && Capacitor.getPlatform() === 'web', 'source');
    return this.exclusive(async () => {
      const config = await this.readConfig();
      ensure(same(config, this.config()), 'source');
      const source = config.enabled ? this.resolveConfig(config) : config;
      const connection = this.connection;
      ensure(!connection || connection.scope === this.storage.syncDocument()?.scope, 'source');
      const json = await this.yandex.exportSource(source, connection?.client);
      ensure(same(config, await this.readConfig()) && this.connection === connection, 'source');
      return json;
    });
  }

  async transition(action: TransferAction, input: TransferInput): Promise<void> {
    await this.ready();
    await this.configWrites;
    try {
      await this.exclusive(async () => {
        const config = await this.readConfig();
        const source = action === 'pause' && config.enabled ? this.resolveConfig(config) : config;
        await this.yandex.act(action, input, source);
        this.configResource.value.set(await this.readConfig());
      });
      this.error.set(null);
    } catch (error) {
      const message = failureMessage(error instanceof ExchangeFailure ? error.code : 'invalid');
      this.error.set(message);
      throw new Error(message);
    }
  }

  private currentYandex: Promise<boolean> | null = null;
  private again = false;
  private requestYandex(): Promise<boolean> {
    if (!this.background && document.visibilityState === 'hidden') return Promise.resolve(false);
    if (this.currentYandex) { this.again = true; return this.currentYandex; }
    this.currentYandex = this.exclusive(async () => {
      do {
        this.again = false;
        const transfer = this.storage.transfer();
        if (transfer?.phase !== 'active' || (!this.background && document.visibilityState === 'hidden')) return false;
        await this.yandex.synchronize(transfer);
        this.error.set(null);
        this.status.set('Yandex Cloud · основная база обновлена');
      } while (this.again && this.pending());
      return true;
    }).catch(error => {
      this.error.set(failureMessage(error instanceof ExchangeFailure ? error.code : 'invalid'));
      this.status.set('Обмен не завершён');
      return false;
    }).finally(() => { this.currentYandex = null; });
    return this.currentYandex;
  }

  async syncInBackground(): Promise<boolean> {
    if (!this.background) return false;
    await this.ready();
    await this.storage.ready();
    if (this.phase() === 'active') return this.requestYandex();
    if (!this.enabled()) return false;
    await this.connect(this.config());
    if (!this.connection) return false;
    await this.requestSync();
    return this.error() === null;
  }

  /** Await the exchange and its durable merge. */
  async synchronizeNow(): Promise<void> {
    await this.ready();
    await this.configWrites;
    await this.storage.whenIdle();
    await this.storage.refresh();
    if (this.storage.transfer()?.reason === 'budget-paused') throw new Error(failureMessage('budget-paused'));
    if (this.phase() === 'active') {
      if (!await this.requestYandex()) throw new Error(this.error() ?? 'Подключение изменилось.');
      return;
    }
    if (!this.enabled()) throw new Error('Синхронизация выключена. Подключите семейный обмен в профиле.');
    if (document.visibilityState === 'hidden') throw new Error('Вернитесь в приложение и повторите обновление.');
    if (this.connecting) await this.connecting;
    if (!this.connection) await this.connect(this.config());
    const connection = this.connection;
    if (!connection) throw new Error(this.error() ?? 'Не удалось подключиться к семье.');
    await this.requestSync();
    if (this.connection !== connection) throw new Error('Подключение изменилось. Повторите обновление.');
    if (this.error()) throw new Error(this.error()!);
  }

  saveConfig(config: SyncConfig): Promise<void> {
    const operation = this.configWrites.then(() => this.exclusive(async () => {
      if (this.storage.transfer()) throw new Error('Смена сервера во время перехода запрещена.');
      await this.initialRead.catch(() => undefined);
      if (!isSyncConfig(config)) throw new Error('Проверьте настройки синхронизации.');
      const next = { ...config, url: config.url.trim(), anonKey: config.anonKey.trim(), familyId: config.familyId.trim().toLowerCase() };
      if (next.enabled) this.resolveConfig(next);
      await Preferences.set({ key: CONFIG_KEY, value: JSON.stringify(next) });
      this.configResource.value.set(next);
    }));
    this.configWrites = operation.catch(() => undefined);
    return operation;
  }

  private resolveConfig(config: SyncConfig): SyncConfig {
    const resolved = {
      ...config,
      url: (config.url || environment.supabase.url).replace(/\/+$/, ''),
      anonKey: config.anonKey || environment.supabase.anonKey,
      familyId: (config.familyId || environment.supabase.familyId).toLowerCase(),
    };
    let url: URL;
    try { url = new URL(resolved.url); } catch { throw new Error('Укажите корректный адрес Supabase.'); }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) {
      throw new Error('Используйте защищённый адрес Supabase (HTTPS).');
    }
    if (!resolved.anonKey) throw new Error('Укажите публичный анонимный ключ Supabase.');
    if (!FAMILY_ID.test(resolved.familyId)) throw new Error('Идентификатор семьи должен быть случайным UUID v4, одинаковым на обоих устройствах.');
    return resolved;
  }

  private disconnect(): void {
    const connection = this.connection;
    this.connection = null;
    if (!connection) return;
    connection.client.auth.dispose();
  }

  private connect(config: SyncConfig): Promise<void> {
    const attempt = this.exclusive(async () => {
      const phase = this.phase();
      if ((phase && phase !== 'returned') || !same(config, await this.readConfig())) return;
      await this.openConnection(config);
    }).catch(() => { this.error.set('Не удалось прочитать настройки и дневник.'); });
    this.connecting = attempt;
    void attempt.then(() => { if (this.connecting === attempt) this.connecting = null; });
    return attempt;
  }

  private async openConnection(config: SyncConfig): Promise<void> {
    const generation = ++this.generation;
    this.disconnect();
    this.error.set(null);
    if (!config.enabled) { this.status.set('Синхронизация выключена'); return; }
    if (!this.background && document.visibilityState === 'hidden') return;
    this.status.set('Подключение к семье…');
    let client: SupabaseClient | undefined;
    try {
      const resolved = this.resolveConfig(config);
      await this.storage.ready();
      if (generation !== this.generation) return;
      const scope = `${resolved.url}/${resolved.familyId}`;
      if (this.background || this.phase() === 'returned') {
        // The foreground app has already established membership for this scope.
        if (this.storage.supabaseCheckpoint()?.scope !== scope) return;
      } else await this.storage.configureSupabaseSync(scope);
      if (generation !== this.generation) return;
      client = createClient(resolved.url, resolved.anonKey, {
        auth: { persistSession: true, autoRefreshToken: !this.background, detectSessionInUrl: false },
      });
      const { data: session, error: sessionError } = await client.auth.getSession();
      if (sessionError) throw sessionError;
      if (!session.session) {
        if (this.background || this.phase() === 'returned') { throw new Error('Нет сеанса.'); }
        const { error } = await client.auth.signInAnonymously();
        if (error) throw error;
      }
      if (generation !== this.generation) { client.auth.dispose(); return; }
      if (!this.background && this.phase() !== 'returned') {
        const { error } = await client.rpc('join_tracker_family', { target_family: resolved.familyId });
        if (error) throw error;
      }
      if (generation !== this.generation) { client.auth.dispose(); return; }
      this.connection = { client, scope, familyId: resolved.familyId, running: null, requested: false };
      if (!this.background) void this.requestSync();
    } catch {
      client?.auth.dispose();
      if (generation !== this.generation) return;
      this.connection = null;
      this.error.set('Не удалось подключиться. Проверьте настройки, схему базы и анонимный вход Supabase.');
      this.status.set('Нет связи. Локальные изменения сохранены и будут отправлены после подключения.');
    }
  }

  private requestSync(): Promise<void> {
    const connection = this.connection;
    if (!connection || (!this.background && document.visibilityState === 'hidden')) return Promise.resolve();
    connection.requested = true;
    connection.running ??= this.exclusive(async () => {
      const phase = this.phase();
      if ((phase && phase !== 'returned') || !same(this.config(), await this.readConfig())) {
        if (this.connection === connection) this.disconnect();
        return;
      }
      await this.synchronize(connection);
    }).catch(() => { this.error.set('Не удалось прочитать настройки и дневник.'); })
      .finally(() => { connection.running = null; });
    return connection.running;
  }

  private async synchronize(connection: Connection): Promise<void> {
    try {
      while (connection.requested && this.connection === connection &&
        (this.background || document.visibilityState !== 'hidden')) {
        connection.requested = false;
        const checkpoint = this.storage.supabaseCheckpoint();
        if (!checkpoint || checkpoint.scope !== connection.scope) return;
        const { data, error } = await connection.client.rpc('exchange_tracker_family', {
          target_family: connection.familyId, since_version: checkpoint.version, incoming: checkpoint.pending,
        });
        if (this.connection !== connection) return;
        if (error || !isSyncResponse(data)) throw new Error('Неверный ответ синхронизации.');
        await this.storage.mergeSupabase(connection.scope, checkpoint.version, checkpoint.pending, data);
        if (this.connection !== connection) return;
        this.error.set(null);
        this.status.set('Семейная синхронизация включена');
      }
    } catch {
      if (this.connection !== connection) return;
      this.error.set('Не удалось синхронизировать. Изменения сохранены на устройстве; повторим автоматически.');
      this.status.set('Ожидание сети');
    }
  }
}
