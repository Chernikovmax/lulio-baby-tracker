import { TestBed } from '@angular/core/testing';
import { Preferences } from '@capacitor/preferences';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnyTrackerEvent } from '../../../../core/models/tracker.models';
import { ActiveTimerService } from '../../../../core/services/active-timer.service';
import { BottlePreferencesService } from '../../../../core/services/bottle-preferences.service';
import { StorageService } from '../../../../core/services/storage.service';
import { FeedingModalComponent } from './feeding-modal.component';

describe('Ручное грудное кормление', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-21T12:00:00Z'));
    await Preferences.remove({ key: 'baby-tracker.v1' });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it('вычисляет окончание по сумме минут с переходом через полночь и не меняет текущий таймер', async () => {
    TestBed.configureTestingModule({});
    const storage = TestBed.inject(StorageService);
    await storage.ready();
    const timers = TestBed.inject(ActiveTimerService);
    await timers.startBreastfeeding('left');
    const running = structuredClone(timers.breastTimer());
    const component = TestBed.createComponent(FeedingModalComponent).componentInstance;
    const start = new Date(2026, 9, 20, 23, 50).getTime();
    const end = new Date(2026, 9, 21, 0, 15).getTime();
    component.manualModel.update(value => ({ ...value, startTime: '2026-10-20T23:50', leftMinutes: 15, rightMinutes: 10, lastSide: 'right', note: ' Ночное кормление ' }));
    await component.saveManualBreast();
    const backup = JSON.parse(await storage.exportBackup());
    expect(backup.events).toEqual([expect.objectContaining({ type: 'breastfeeding', startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString(), leftDurationSec: 900, rightDurationSec: 600, lastSide: 'right', note: 'Ночное кормление' })]);
    expect(timers.breastTimer()).toEqual(running);
  });

  it.each([
    { leftMinutes: 0, rightMinutes: 0, lastSide: 'left' as const },
    { leftMinutes: -1, rightMinutes: 10, lastSide: 'right' as const },
    { leftMinutes: 1.5, rightMinutes: 10, lastSide: 'right' as const },
    { leftMinutes: 15, rightMinutes: 0, lastSide: 'right' as const },
  ])('не сохраняет некорректные длительности или последнюю грудь: %j', async durations => {
    TestBed.configureTestingModule({});
    const storage = TestBed.inject(StorageService);
    await storage.ready();
    const component = TestBed.createComponent(FeedingModalComponent).componentInstance;
    component.manualModel.set({ startTime: '2026-10-20T23:50', ...durations, note: '' });
    await component.saveManualBreast();
    expect(storage.events()).toEqual([]);
    expect(component.error()).not.toBe('');
  });

  it('отклоняет рассчитанное окончание в будущем, но сохраняет кормление, закончившееся сейчас', async () => {
    TestBed.configureTestingModule({});
    const storage = TestBed.inject(StorageService);
    await storage.ready();
    const component = TestBed.createComponent(FeedingModalComponent).componentInstance;
    const start = new Date(2026, 9, 21, 10, 0);
    vi.setSystemTime(new Date(2026, 9, 21, 10, 15));
    component.manualModel.set({ startTime: '2026-10-21T10:00', leftMinutes: 10, rightMinutes: 6, lastSide: 'right', note: '' });
    await component.saveManualBreast();
    expect(storage.events()).toEqual([]);
    expect(component.error()).toContain('окончание');
    component.manualModel.update(value => ({ ...value, rightMinutes: 5 }));
    await component.saveManualBreast();
    expect(storage.events()).toEqual([expect.objectContaining({
      startTime: start.toISOString(),
      endTime: new Date(2026, 9, 21, 10, 15).toISOString(),
      leftDurationSec: 600,
      rightDurationSec: 300,
    })]);
  });
});

describe('Объём бутылочки', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it('запоминает выбор устройства, но не заменяет его содержимым отдельной бутылочки', async () => {
    const key = 'baby-tracker-bottle-content';
    await Preferences.remove({ key });
    try {
      const fixture = TestBed.createComponent(FeedingModalComponent);
      const preferences = TestBed.inject(BottlePreferencesService);
      await fixture.whenStable();
      fixture.componentInstance.prepare();
      expect(fixture.componentInstance.bottleForm.content().value()).toBe('formula');
      await preferences.select('water');

      TestBed.resetTestingModule();
      const restarted = TestBed.createComponent(FeedingModalComponent);
      restarted.componentInstance.prepare();
      await restarted.whenStable();
      const content = restarted.componentInstance.bottleForm.content().value;
      expect(content()).toBe('water');
      content.set('breast_milk');
      restarted.componentInstance.prepare();
      expect(content()).toBe('water');
    } finally {
      await Preferences.remove({ key });
    }
  });

  it('ранжирует историю за месяц и заполняет свободные места без повторов', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 30, 12));
    const recent = new Date(2026, 10, 1, 12).toISOString();
    const older = new Date(2026, 9, 30, 11, 59).toISOString();
    const future = new Date(2026, 11, 1, 12).toISOString();
    const events: AnyTrackerEvent[] = [140, 85, 85, 95].map((volumeMl, index) => ({
      id: String(index), type: 'bottle', content: 'formula', volumeMl, startTime: recent, updatedAt: recent,
    }));
    events.push(
      { id: 'old', type: 'bottle', content: 'formula', volumeMl: 200, startTime: older, updatedAt: recent },
      { id: 'future', type: 'bottle', content: 'formula', volumeMl: 210, startTime: future, updatedAt: recent },
      { id: 'pumping', type: 'pumping', side: 'both', volumeMl: 220, startTime: recent, updatedAt: recent },
    );
    TestBed.configureTestingModule({ providers: [{ provide: StorageService, useValue: { events: () => events } }] });
    const component = TestBed.createComponent(FeedingModalComponent).componentInstance;
    component.setTab('bottle');
    expect(component.bottlePresets()).toEqual([85, 140, 95, 180, 120, 70]);

    vi.setSystemTime(new Date(2026, 11, 2, 12));
    component.setTab('breastfeeding');
    component.setTab('bottle');
    expect(component.bottlePresets()).toEqual([210, 180, 140, 120, 70, 60]);
  });

  it('открывает форму без объёма, применяет готовые значения и ограничивает шаг', () => {
    TestBed.configureTestingModule({});
    const component = TestBed.createComponent(FeedingModalComponent).componentInstance;
    component.prepare();
    expect(component.bottleForm.volumeMl().value()).toBeNull();
    component.adjustVolume(-5);
    expect(component.bottleForm.volumeMl().value()).toBeNull();
    component.adjustVolume(10);
    expect(component.bottleForm.volumeMl().value()).toBe(10);
    component.setVolume(140);
    component.adjustVolume(5);
    component.adjustVolume(-10);
    expect(component.bottleForm.volumeMl().value()).toBe(135);
    component.setVolume(10);
    component.adjustVolume(-10);
    expect(component.bottleForm.volumeMl().value()).toBe(5);
    component.setVolume(495);
    component.adjustVolume(10);
    expect(component.bottleForm.volumeMl().value()).toBe(500);
    component.prepare();
    expect(component.bottleForm.volumeMl().value()).toBeNull();
  });
});
