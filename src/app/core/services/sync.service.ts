import { DestroyRef, Service, computed, effect, inject, resource, signal, untracked } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { TimerNotification } from '@baby-tracker/timer-notification';
import type { SupabaseClient } from '@supabase/supabase-js';
import { environment } from '../../../environments/environment';
import { SyncConfig, isSyncConfig, isSyncResponse } from '../models/sync.models';
import { StorageService } from './storage.service';
import { ANDROID_FAMILY_JOB } from './android-family-sync';

const CONFIG_KEY = 'baby-tracker.sync.v1';
const DEFAULT_CONFIG: SyncConfig = { enabled: false, url: '', anonKey: '', familyId: '' };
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
  private readonly destroyRef = inject(DestroyRef);
  private readonly background = inject(ANDROID_FAMILY_JOB, { optional: true });
  private readonly android = Capacitor.getPlatform() === 'android';
  private readonly initialRead = (this.background?.readConfig() ??
    Preferences.get({ key: CONFIG_KEY }).then(({ value }) => value)).then(value => {
    if (value === null) return { ...DEFAULT_CONFIG };
    const parsed: unknown = JSON.parse(value);
    if (!isSyncConfig(parsed)) throw new Error('Не удалось прочитать настройки синхронизации.');
    return parsed;
  });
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
      const config = this.config();
      untracked(() => {
        if (this.android) {
          void TimerNotification.scheduleFamilySync({ enabled: config.enabled && !!navigator.locks }).catch(() => undefined);
        }
        void this.connect(config);
      });
    });
    effect(() => {
      const checkpoint = this.storage.supabaseCheckpoint();
      if (checkpoint && Object.keys(checkpoint.pending).length) untracked(() => this.requestSync());
    });
    const check = () => {
      if (!this.config().enabled || document.visibilityState === 'hidden') return;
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
    this.destroyRef.onDestroy(() => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', visible);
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

  async syncInBackground(): Promise<boolean> {
    if (!this.background) return false;
    await this.ready();
    if (!this.config().enabled) return false;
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
    if (!this.config().enabled) throw new Error('Синхронизация выключена. Подключите семейный обмен в профиле.');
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
    const operation = this.configWrites.then(async () => {
      await this.initialRead.catch(() => undefined);
      if (!isSyncConfig(config)) throw new Error('Проверьте настройки синхронизации.');
      const next = { ...config, url: config.url.trim(), anonKey: config.anonKey.trim(), familyId: config.familyId.trim().toLowerCase() };
      if (next.enabled) this.resolveConfig(next);
      await Preferences.set({ key: CONFIG_KEY, value: JSON.stringify(next) });
      this.configResource.value.set(next);
    });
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
    const attempt = this.openConnection(config);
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
      if (this.background) {
        // The foreground app has already established membership for this scope.
        if (this.storage.supabaseCheckpoint()?.scope !== scope) return;
      } else await this.storage.configureSupabaseSync(scope);
      const { createClient } = await import('@supabase/supabase-js');
      if (generation !== this.generation) return;
      client = createClient(resolved.url, resolved.anonKey, {
        auth: { persistSession: true, autoRefreshToken: !this.background, detectSessionInUrl: false },
      });
      const { data: session, error: sessionError } = await client.auth.getSession();
      if (sessionError) throw sessionError;
      if (!session.session) {
        if (this.background) { client.auth.dispose(); return; }
        const { error } = await client.auth.signInAnonymously();
        if (error) throw error;
      }
      if (generation !== this.generation) { client.auth.dispose(); return; }
      if (!this.background) {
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
    connection.running ??= Promise.resolve().then(() => this.synchronize(connection));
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
    } finally {
      connection.running = null;
    }
  }
}
