import { TestBed } from '@angular/core/testing';
import { Preferences } from '@capacitor/preferences';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClockService } from '../../../../core/services/clock.service';
import { NightPeriodService } from '../../../../core/services/night-period.service';
import { WakeWindowService } from '../../../../core/services/wake-window.service';
import { StorageService } from '../../../../core/services/storage.service';
import { SleepModalComponent } from './sleep-modal.component';

vi.mock('@capacitor/preferences', async importOriginal => {
  const { Preferences: original } = await importOriginal<{ Preferences: typeof Preferences }>();
  return { Preferences: { get: (options: { key: string }) => original.get(options), set: original.set, remove: original.remove } };
});

describe('Тип сна в таймере', () => {
  const nightPeriodKey = 'baby-tracker.night-period';
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await Preferences.remove({ key: nightPeriodKey });
    await Preferences.remove({ key: 'baby-tracker.v1' });
    TestBed.configureTestingModule({});
    await TestBed.inject(StorageService).ready();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Preferences.remove({ key: nightPeriodKey });
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it.each([
    [19, 59, false],
    [20, 0, true],
    [23, 59, true],
    [0, 0, true],
    [7, 59, true],
    [8, 0, false],
  ])('при открытии в %i:%i запускает сон с ночным признаком %s', async (hour, minute, isNightSleep) => {
    const now = new Date(2026, 9, 23, hour, minute);
    vi.setSystemTime(now);
    TestBed.inject(ClockService).refresh();
    const component = TestBed.createComponent(SleepModalComponent).componentInstance;
    component.prepare();
    await component.start();
    expect(component.timer.sleepTimer()).toEqual(expect.objectContaining({ isNightSleep, startedAt: now.toISOString() }));
  });

  it('после перезапуска применяет сохранённый период к фактическому началу таймера и к бодрствованию', async () => {
    const fixture = TestBed.createComponent(SleepModalComponent);
    const preferences = TestBed.inject(NightPeriodService);
    await fixture.whenStable();
    expect(await preferences.save({ from: '22:30', to: '06:15' })).toBe(true);
    expect(await preferences.save({ from: '05:00', to: '05:00' })).toBe(false);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    const now = new Date(2026, 9, 23, 6, 15);
    vi.setSystemTime(now);
    const restarted = TestBed.createComponent(SleepModalComponent);
    await restarted.whenStable();
    const component = restarted.componentInstance;
    component.prepare();
    expect(TestBed.inject(WakeWindowService).isNight()).toBe(false);
    component.minutesAgo.set(1);
    await component.start();
    expect(component.timer.sleepTimer()).toMatchObject({ isNightSleep: true, startedAt: new Date(2026, 9, 23, 6, 14).toISOString() });
  });

  it.each(['timer', 'manual'] as const)('не сохраняет %s по умолчанию до загрузки периода ночи', async mode => {
    vi.setSystemTime(new Date(2026, 9, 23, 12));
    // The test toolchain targets ES2022, without Promise.withResolvers.
    let release!: () => void;
    const delayedRead = new Promise<{ value: string }>(resolve => { release = () => resolve({ value: '11:00/13:00' }); });
    const get = Preferences.get.bind(Preferences);
    vi.spyOn(Preferences, 'get').mockImplementation(options => options.key === nightPeriodKey ? delayedRead : get(options));
    const component = TestBed.createComponent(SleepModalComponent).componentInstance;
    const storage = TestBed.inject(StorageService);
    component.prepare();
    component.manualModel.set({ startTime: '2026-10-23T11:00', endTime: '2026-10-23T11:30', note: '' });
    const saving = mode === 'timer' ? component.start() : component.saveManual();
    try {
      await storage.whenIdle();
      expect(storage.activeTimers().sleepTimer).toBeNull();
      expect(storage.events()).toEqual([]);
    } finally { release(); await saving; }
    expect(mode === 'timer' ? storage.activeTimers().sleepTimer : storage.events()[0]).toMatchObject({ isNightSleep: true });
  });

  it('выбирает тип ручного сна по времени начала записи, а не сохранения', async () => {
    vi.setSystemTime(new Date(2026, 9, 23, 12));
    const fixture = TestBed.createComponent(SleepModalComponent);
    await fixture.whenStable();
    expect(await TestBed.inject(NightPeriodService).save({ from: '04:00', to: '06:00' })).toBe(true);
    const component = fixture.componentInstance;
    component.prepare();
    component.manualModel.set({ startTime: '2026-10-23T04:00', endTime: '2026-10-23T05:30', note: '' });
    await component.saveManual();
    expect(TestBed.inject(StorageService).events()).toEqual([expect.objectContaining({ type: 'sleep', isNightSleep: true })]);
  });

  it('сохраняет ручной выбор при запуске, а при повторном открытии и возвращении в таймер выбирает тип по времени', async () => {
    const now = new Date(2026, 9, 23, 21, 0);
    vi.setSystemTime(now);
    TestBed.inject(ClockService).refresh();
    const fixture = TestBed.createComponent(SleepModalComponent);
    await fixture.whenStable();
    const component = fixture.componentInstance;
    component.prepare();
    component.nightOverride.set(false);
    await component.start();
    expect(component.timer.sleepTimer()?.isNightSleep).toBe(false);
    component.prepare();
    expect(component.timer.sleepTimer()?.isNightSleep).toBe(false);
    expect(component.night()).toBe(true);
    component.nightOverride.set(false);
    component.setTab('manual');
    component.setTab('timer');
    expect(component.night()).toBe(true);
  });
});
