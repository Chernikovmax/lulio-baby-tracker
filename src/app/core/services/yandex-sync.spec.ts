import { TestBed } from '@angular/core/testing';
import { Preferences } from '@capacitor/preferences';
import { SettingsPage } from '../../features/settings/settings.page';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StorageService } from './storage.service';
import { SyncService } from './sync.service';
import { YandexVault } from './yandex-vault';
import { YandexSync, CONFIG_KEY } from './yandex-sync.service';
import { runAndroidFamilyJob } from './android-family-sync';
import type { SyncEntry, SyncResponse } from '../models/sync.models';
import { sleepCycleId } from '../models/sleep-assistant.models';

import { YANDEX_TEST_ENDPOINTS } from './yandex-endpoints';
const legacy = vi.hoisted(() => vi.fn());
const getSession = vi.hoisted(() => vi.fn());
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  rpc: legacy, auth: { getSession, dispose: () => undefined },
}) }));
const familyId = crypto.randomUUID(), device = crypto.randomUUID(), scope = crypto.randomUUID(), epoch = crypto.randomUUID();
const old = { enabled: true, url: 'https://old.invalid', anonKey: 'synthetic-key', familyId };
const oldScope = `${old.url}/${familyId}`;
const input = { endpoint: 'https://test.invalid/sync', invitation: `${device}.${'i'.repeat(43)}`, epoch, synthetic: true, confirmed: true };
const credentials = { access: `${device}.${'a'.repeat(43)}`, refresh: `${device}.${'b'.repeat(43)}`, accessUntil: 1000, refreshUntil: 2000 };
const profile = { id: 'local', name: 'Имя', birthDate: '2026-01-01', dueDate: '2026-01-01', gender: 'girl' as const };
const at = '2026-10-01T01:00:00.000Z';
const diaper = { id: 'one', type: 'diaper' as const, state: 'wet' as const, startTime: at, updatedAt: at };
const entry = (value: unknown, revision = 1): SyncEntry => ({ revision, device, value });

async function background() {
  let timers: unknown;
  const port: Parameters<typeof runAndroidFamilyJob>[0] = { onmessage: null, postMessage(text) {
    const { id, operation, value } = JSON.parse(text);
    const reply = (result: unknown) => port.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ id, value: result }) }));
    if (operation === 'readConfig' || operation === 'readDiary') {
      void Preferences.get({ key: operation === 'readConfig' ? CONFIG_KEY : 'baby-tracker.v1' }).then(r => reply(r.value));
    } else if (operation === 'writeDiary') void Preferences.set({ key: 'baby-tracker.v1', value }).then(() => reply(null));
    else if (operation === 'updateTimers') { timers = value; reply(null); }
    else if (operation === 'preparationStatus') reply({ device, generation: 1 });
    else if (operation !== 'finish') reply(null);
  } };
  await runAndroidFamilyJob(port);
  return timers;
}

describe('Переходный обмен на вымышленных данных', () => {
  let storage: StorageService, sync: SyncService;
  let server: SyncResponse, source: SyncResponse, writable: boolean, revoked: boolean;
  let cycles: Record<string, string>;
  let requests: { op: string; entries?: Record<string, SyncEntry>; since?: number }[];
  let archive: Map<string, string>;
  async function restart() {
    TestBed.resetTestingModule(); TestBed.configureTestingModule({});
    storage = TestBed.inject(StorageService); await storage.ready();
    sync = TestBed.inject(SyncService); await sync.ready();
  }
  beforeEach(async () => {
    await Preferences.remove({ key: CONFIG_KEY }); await Preferences.remove({ key: 'baby-tracker.v1' });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.spyOn(YANDEX_TEST_ENDPOINTS, 'includes').mockImplementation(url => url === input.endpoint);
    // jsdom lacks IndexedDB; exercise the real diary writes and separate vault boundary.
    archive = new Map();
    vi.spyOn(YandexVault.prototype, 'save').mockImplementation(async (id, value) => { archive.set(id, JSON.stringify(value)); });
    vi.spyOn(YandexVault.prototype, 'load').mockImplementation(async id => JSON.parse(archive.get(id)!));
    vi.spyOn(YandexVault.prototype, 'forgetSession').mockImplementation(async id => { archive.delete(`session:${id}`); });
    server = { version: 0, entries: {} }; source = { version: 0, entries: {} };
    writable = false; revoked = false; cycles = {}; requests = [];
    getSession.mockReset().mockResolvedValue({ data: { session: {} } });
    legacy.mockReset().mockResolvedValue(undefined).mockImplementation(async () => ({ data: source }));
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)); requests.push(body);
      if (revoked) return Response.json({ error: 'unauthorized' }, { status: 401 });
      const policy = { scope, epoch, mode: writable ? 'writable' : 'readOnly' };
      if (body.op === 'activate') return Response.json({ ...credentials, ...policy, cycles });
      return Response.json({ ...policy, ...server, confirmation: 'primary-only', next: null });
    }));
    await restart();
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  async function pause() {
    await sync.transition('pause', input);
    await sync.transition('invite', input);
  }
  async function enable() {
    await pause(); await sync.transition('compare', input); writable = true; await sync.transition('enable', input);
  }
  async function historical() {
    await sync.saveConfig(old);
    await storage.configureSupabaseSync(oldScope);
    await storage.saveEvent(diaper); await storage.deleteEvent(diaper.id);
    const sent = storage.supabaseCheckpoint()!.pending;
    source = { version: 7, entries: sent };
    await storage.mergeSupabase(oldScope, 0, sent, source);
  }

  it('скачивает только проверенный журнал через явное подтверждение в настройках PWA', async () => {
    await storage.saveProfile(profile); await historical();
    const original = await Preferences.get({ key: 'baby-tracker.v1' });
    const config = await Preferences.get({ key: CONFIG_KEY });
    const download = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      download(this.download);
    });
    const createUrl = vi.fn((_blob: Blob) => 'blob:source');
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL(blob: Blob) { return createUrl.call(null, blob); }
      static override revokeObjectURL() {}
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    const fixture = TestBed.createComponent(SettingsPage);
    fixture.detectChanges();
    const section: HTMLElement = fixture.nativeElement.querySelector('details details');
    const button = section.querySelector('ion-button')!;
    button.click();
    expect(legacy).not.toHaveBeenCalled();
    section.querySelector('input')!.click(); fixture.detectChanges();
    button.click();
    await vi.waitFor(() => expect(download).toHaveBeenCalledWith('lulio-source.json'));
    const rpc = ['exchange_tracker_family', { target_family: familyId, since_version: 0, incoming: {} }];
    expect(legacy.mock.calls).toEqual([rpc, rpc]);
    expect(JSON.parse(await createUrl.mock.calls[0][0].text())).toEqual({ sourceScope: oldScope, source, recheck: source });
    expect(await Preferences.get({ key: 'baby-tracker.v1' })).toEqual(original);
    expect(await Preferences.get({ key: CONFIG_KEY })).toEqual(config);
    expect(fixture.componentInstance.sourceConsent().confirmed).toBe(false);
  });

  it('на паузе читает старую семью из защищённого архива без активации и повторного входа', async () => {
    await historical(); await sync.transition('pause', input); await restart();
    getSession.mockResolvedValueOnce({ data: { session: null } });
    await expect(sync.exportMigrationSource()).rejects.toThrow('source');
    expect(legacy).not.toHaveBeenCalled();
    expect(JSON.parse(await sync.exportMigrationSource())).toEqual({ sourceScope: oldScope, source, recheck: source });
    expect(sync.phase()).toBe('paused'); expect(sync.config().enabled).toBe(false);
    expect(requests).toEqual([]);
  });

  it('отклоняет неполный или изменившийся ответ и не публикует правку между чтениями', async () => {
    await historical();
    legacy.mockResolvedValueOnce({ data: { version: 7, entries: {} } });
    await expect(sync.exportMigrationSource()).rejects.toThrow('conflict');
    legacy.mockResolvedValueOnce({ data: source }).mockResolvedValueOnce({ data: { ...source, version: 8 } });
    await expect(sync.exportMigrationSource()).rejects.toThrow('mismatch');
    legacy.mockResolvedValueOnce({ data: source }).mockResolvedValueOnce({ data: { ...source, entries: {
      ...source.entries, 'event:extra': entry(null, 9),
    } } });
    await expect(sync.exportMigrationSource()).rejects.toThrow('mismatch');
    legacy.mockImplementationOnce(async () => { await storage.saveEvent(diaper); return { data: source }; });
    await expect(sync.exportMigrationSource()).rejects.toThrow('source');
    legacy.mockClear();
    await expect(sync.exportMigrationSource()).rejects.toThrow('pending');
    expect(legacy).not.toHaveBeenCalled();
    expect(storage.supabaseCheckpoint()?.pending['event:one'].value).toEqual(diaper);
  });

  it('не включает в снимок лишние поля и похожие на ключи значения', async () => {
    await historical();
    legacy.mockResolvedValueOnce({ data: { ...source, profile } });
    await expect(sync.exportMigrationSource()).rejects.toThrow('source');
    const extra = { 'event:one': entry({ ...diaper, note: 'sb_secret_synthetic' }, Date.now() + 1000) };
    await storage.mergeSupabase(oldScope, 7, {}, { version: 8, entries: extra });
    source = { version: 8, entries: { ...source.entries, ...extra } };
    await expect(sync.exportMigrationSource()).rejects.toThrow('source');
  });

  it('не загружает локальный дневник и не создаёт пустую семью вместо старого журнала', async () => {
    await storage.saveEvent(diaper);
    await expect(sync.transition('pause', input)).rejects.toThrow('журнал');
    await expect(sync.transition('pause', { ...input, endpoint: 'https://other.invalid/' })).rejects.toThrow('адрес');
    expect(requests).toEqual([]);
    await historical(); await pause();
    await expect(sync.transition('compare', input)).rejects.toThrow('совпадают');
    expect(storage.syncDocument()?.entries['event:one'].value).toBeNull();
    expect(storage.supabaseCheckpoint()?.version).toBe(7);
    await restart(); expect(sync.phase()).toBe('paused');
    await expect(storage.saveEvent(diaper)).rejects.toThrow('сверка');
    await expect(sync.saveConfig(old)).rejects.toThrow('запрещена');
    const before = requests.length;
    await background();
    expect(requests).toHaveLength(before);
    expect(requests.at(-1)).toMatchObject({ since: 0, entries: {}, epoch: null });
    expect(legacy.mock.calls.every(([name, args]) => name === 'exchange_tracker_family' && !Object.keys(args.incoming).length)).toBe(true);
  });

  it('не допускает вход с очередью, таймером, без подтверждения', async () => {
    await expect(sync.transition('pause', { ...input, synthetic: false })).rejects.toThrow('Подтвердите');
    await historical(); await storage.saveEvent(diaper);
    await expect(sync.transition('pause', input)).rejects.toThrow('неотправленные');
    await storage.update(data => ({ ...data, activeTimers: { sleepTimer: { id: crypto.randomUUID(), startedAt: at, isNightSleep: true }, breastTimer: null } }));
    await storage.mergeSupabase(oldScope, 7, storage.supabaseCheckpoint()!.pending, { version: 8, entries: {} });
    await expect(sync.transition('pause', input)).rejects.toThrow('таймеры');
    await expect(sync.exportMigrationSource()).rejects.toThrow('timers');
    expect(requests).toEqual([]);
  });

  it('сохраняет профиль, удаления и цикл при прямой и обратной сверке, не вступает в семью заново', async () => {
    await storage.saveProfile(profile); await historical();
    const anchorId = `wake:${crypto.randomUUID()}`, id = await sleepCycleId(oldScope, anchorId);
    const value = { id, scope: oldScope, anchorId, anchorAt: at, anchorRevision: 'untouched', suppressedAt: at };
    cycles = { [anchorId]: id };
    const facts = { [`suppression:${id}`]: entry(value), [`preparation:${id}`]: entry(null) };
    await storage.mergeSupabase(oldScope, 7, {}, { version: 8, entries: facts });
    source = { version: 8, entries: { ...source.entries, ...facts } };
    server = { version: 2, entries: { ...source.entries, [`suppression:${id}`]: entry({ ...value, scope }) } };
    await pause(); await sync.transition('compare', input); await restart();
    expect(sync.phase()).toBe('compared');
    expect(storage.sleepCycleSuppressions()[0]).toEqual({ ...value, scope });
    expect(storage.profile()).toEqual(profile);
    expect(storage.yandexCheckpoint()).toEqual({ scope, version: 2, pending: {} });
    expect(JSON.stringify(requests)).not.toContain(familyId);
    writable = true;
    await expect(sync.transition('enable', { ...input, epoch: crypto.randomUUID() })).rejects.toThrow('поколение');
    await sync.transition('enable', input); await sync.transition('stop', input); writable = false;
    const newer = entry(diaper, Date.now() + 10000);
    server = { version: 3, entries: { ...server.entries, 'event:one': newer } };
    await expect(sync.transition('reverse', input)).rejects.toThrow('совпадают');
    server = { version: 3, entries: storage.syncDocument()!.entries };
    await sync.transition('reverse', input); await restart();
    expect(sync.phase()).toBe('reversed');
    await expect(sync.transition('return', { ...input, confirmed: false })).rejects.toThrow('Подтвердите');
    await sync.transition('return', input);
    expect(storage.syncDocument()).toEqual({ scope: oldScope, entries: source.entries });
    expect(sync.phase()).toBe('returned'); expect(storage.supabaseCheckpoint()?.version).toBe(8);
    expect(legacy.mock.calls.every(([name]) => name === 'exchange_tracker_family')).toBe(true);
  });

  it('после перезапуска чистой установки принимает таймер в фоне, при отзыве останавливается без перехода на Supabase', async () => {
    await enable(); await restart();
    expect(storage.syncDocument()?.entries).toEqual({});
    const timer = { id: crypto.randomUUID(), startedAt: at, isNightSleep: false };
    server = { version: 1, entries: { sleepTimer: entry(timer) } };
    expect(await background()).toMatchObject({ sleepWake: { startedAt: Date.parse(at) } });
    await storage.refresh(); expect(storage.activeTimers().sleepTimer).toEqual(timer);
    await storage.saveEvent(diaper); revoked = true;
    await background(); await restart();
    expect(sync.phase()).toBe('stopped'); expect(sync.pending()).toBe(1);
    const count = requests.length; await background(); expect(requests).toHaveLength(count);
    expect(legacy).not.toHaveBeenCalled();
    expect(await storage.exportBackup()).not.toContain(credentials.refresh);
    expect((await Preferences.get({ key: 'baby-tracker.v1' })).value).not.toContain(credentials.access);
    expect([...archive.values()].some(text => text.includes(credentials.refresh))).toBe(false);
  });

  it('не снимает последующую правку, не теряет историю после primary-only и не возвращает завершённый таймер', async () => {
    await enable(); await storage.saveEvent(diaper);
    const first = storage.yandexCheckpoint()!, t = storage.transfer()!;
    const head = t.history;
    await storage.deleteEvent(diaper.id);
    const timerId = crypto.randomUUID();
    const remote = { scope, epoch, mode: 'writable' as const, version: 1, entries: { ...first.pending,
      sleepTimer: entry({ id: timerId, startedAt: at, isNightSleep: true }, 5), [`event:${timerId}`]: entry(null, 6) } };
    await storage.mergeYandex(t, first, remote, {});
    await restart();
    expect(storage.activeTimers().sleepTimer).toBeNull(); expect(storage.events()).toEqual([]);
    const next = storage.yandexCheckpoint()!;
    expect(next.pending['event:one'].value).toBeNull(); expect(next.version).toBe(1);
    expect(JSON.parse(archive.get(head)!).changes['event:one'].value).toEqual(diaper);
    await expect(storage.mergeYandex(t, first, remote, {})).rejects.toThrow('stale');
    const before = storage.yandexCheckpoint();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('disk'); });
    await expect(storage.mergeYandex(storage.transfer()!, next, { ...remote, version: 2, entries: next.pending }, {})).rejects.toThrow('disk');
    expect(storage.yandexCheckpoint()).toEqual(before);
    await sync.transition('stop', input);
    await expect(sync.transition('reverse', input)).rejects.toThrow('исходную');
    await expect(sync.transition('enable', input)).rejects.toThrow('версия');
    expect(storage.yandexCheckpoint()).toEqual(before);
    server = { version: 1, entries: remote.entries };
    await sync.transition('enable', input);
    expect(sync.phase()).toBe('active');
    expect(storage.yandexCheckpoint()).toEqual(before);
  });

  it('при потере сети сохраняет удаление и версию после перезапуска, затем доставляет удаление', async () => {
    await enable(); await storage.saveEvent(diaper); await storage.deleteEvent(diaper.id);
    const sent = storage.yandexCheckpoint()!;
    const offline = vi.fn(async () => { throw new TypeError('offline'); });
    vi.stubGlobal('fetch', offline);
    await background(); await restart();
    expect(storage.yandexCheckpoint()).toEqual(sent);
    expect(sent.pending['event:one'].value).toBeNull();
    expect(sync.phase()).toBe('active');
    const after = storage.transfer()!.retryAt!;
    vi.spyOn(Date, 'now').mockReturnValue(after + 1);
    const received: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      received.push(JSON.parse(String(init.body)));
      return Response.json({ scope, epoch, mode: 'writable', version: 1, entries: sent.pending, next: null, confirmation: 'primary-only' });
    });
    await background(); await restart();
    expect(received).toEqual([expect.objectContaining({ since: 0, entries: sent.pending })]);
    expect(storage.yandexCheckpoint()).toEqual({ scope, version: 1, pending: {} });
    expect(legacy).not.toHaveBeenCalled();
  });

  it('обновляет один сеанс между ручным и фоновым обменом и не отправляет данные из скрытой PWA', async () => {
    await enable(); await storage.saveEvent(diaper);
    const sent = storage.yandexCheckpoint()!.pending;
    const oldCount = requests.length;
    await expect(sync.synchronizeNow()).rejects.toThrow();
    expect(requests.length).toBe(oldCount);
    let refreshes = 0, written = false;
    const next = { ...credentials, access: `${device}.${'c'.repeat(43)}`, refresh: `${device}.${'d'.repeat(43)}` };
    const policy = { scope, epoch, mode: 'writable' };
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const token = new Headers(init.headers).get('X-Lulio-Device-Authorization');
      if (body.op === 'refresh') {
        refreshes++;
        return Response.json({ ...policy, ...next, cycles: {} });
      }
      if (token !== next.access) return Response.json({ error: 'expired' }, { status: 401 });
      if (body.entries['event:one']) written = true;
      return Response.json({ ...policy, confirmation: 'primary-only', next: null, version: 1, entries: body.since ? {} : sent });
    }));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await Promise.all([sync.synchronizeNow(), background()]);
    await storage.refresh();
    expect(refreshes).toBe(1); expect(written).toBe(true);
    expect(storage.yandexCheckpoint()).toEqual({ scope, version: 1, pending: {} });
    expect(legacy).not.toHaveBeenCalled();
  });

  it('после бюджетного отказа не вызывает сеть ни из Android, ни вручную; сверяет новое поколение до публикации', async () => {
    await enable();
    await storage.saveEvent(diaper);
    const first = storage.yandexCheckpoint()!;
    const denied = vi.fn(async () => Response.json({ error: 'budget-paused' }, { status: 423 }));
    vi.stubGlobal('fetch', denied);
    await background();
    await restart();
    expect(storage.transfer()).toMatchObject({ reason: 'budget-paused', phase: 'stopped', budgetEpoch: epoch });
    expect(storage.yandexCheckpoint()).toEqual(first);
    await storage.saveEvent({ ...diaper, id: 'two' });
    const saved = storage.yandexCheckpoint()!;
    expect(Object.keys(saved.pending)).toEqual(['event:one', 'event:two']);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await background();
    await expect(sync.synchronizeNow()).rejects.toThrow('бюджету');
    for (const action of ['enable', 'invite', 'compare', 'return', 'forget'] as const) {
      await expect(sync.transition(action, input)).rejects.toThrow('бюджету');
    }
    await expect(sync.transition('resume', { ...input, confirmed: false })).rejects.toThrow('Подтвердите');
    await sync.transition('resume', input);
    expect(sync.enabled()).toBe(false);
    await expect(sync.transition('enable', input)).rejects.toThrow('поколение');
    expect(denied).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const next = { ...input, epoch: crypto.randomUUID() };
    const packets: { entries: unknown; since: number }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)); packets.push(body);
      const writing = Object.keys(body.entries).length > 0;
      return Response.json({ scope, mode: 'writable', epoch: next.epoch, confirmation: 'primary-only', next: null,
        version: writing ? 1 : 0, entries: body.entries });
    }));
    await expect(sync.transition('enable', { ...next, epoch: crypto.randomUUID() })).rejects.toThrow('поколение');
    await sync.transition('enable', next);
    expect(packets.map(p => p.entries)).toEqual([{}, {}]);
    expect(storage.yandexCheckpoint()).toEqual(saved);
    await background(); await restart();
    expect(packets.at(-1)).toMatchObject({ entries: saved.pending, since: 0 });
    expect(storage.yandexCheckpoint()).toEqual({ scope, pending: {}, version: 1 });
    expect(storage.events()).toHaveLength(2);
  });

  it('повторяет только местную запись паузы после ошибки хранилища', async () => {
    await enable(); await storage.saveEvent(diaper);
    const denied = vi.fn(async () => new Response(null, { status: 423 }));
    vi.stubGlobal('fetch', denied);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('disk'); });
    await expect(TestBed.inject(YandexSync).synchronize(storage.transfer()!)).rejects.toThrow('budget-paused');
    await restart(); await background(); await restart();
    expect(storage.transfer()?.reason).toBe('budget-paused');
    expect(sync.pending()).toBe(1);
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it('не позволяет вручную повторять активацию после отказа по бюджету', async () => {
    await sync.transition('pause', input);
    const denied = vi.fn(async () => new Response(null, { status: 423 }));
    vi.stubGlobal('fetch', denied);
    await expect(sync.transition('invite', input)).rejects.toThrow('бюджету');
    await restart();
    await expect(sync.transition('invite', input)).rejects.toThrow('бюджету');
    expect(denied).toHaveBeenCalledTimes(1);
    expect(storage.transfer()).toMatchObject({ phase: 'paused', reason: 'budget-paused', scope: null });
  });

  it('останавливает автоматические попытки при смене поколения, не подтверждая очередь', async () => {
    await enable(); await storage.saveEvent(diaper);
    writable = false;
    await expect(TestBed.inject(YandexSync).synchronize(storage.transfer()!)).rejects.toThrow('stale');
    await restart(); expect(sync.phase()).toBe('stopped'); expect(sync.pending()).toBe(1);
    expect(storage.yandexCheckpoint()?.version).toBe(0);
  });
});
