import { TestBed } from '@angular/core/testing';
import { Preferences } from '@capacitor/preferences';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnyTrackerEvent, BreastfeedingEvent, SleepEvent } from '../../../../core/models/tracker.models';
import { StorageService } from '../../../../core/services/storage.service';
import { EventTimeModalComponent } from './event-time-modal.component';

const sleep: SleepEvent = {
  id: 'sleep', type: 'sleep', startTime: '2026-10-20T22:00:12.345Z', endTime: '2026-10-21T08:00:34.567Z',
  isNightSleep: true, note: 'В кроватке', tags: ['crib'], updatedAt: '2026-10-21T08:00:34.567Z',
};
const local = (value: string) => {
  const date = new Date(value);
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
};

async function setup(event: AnyTrackerEvent = sleep) {
  TestBed.configureTestingModule({});
  const storage = TestBed.inject(StorageService);
  await storage.ready();
  await storage.saveEvent(event);
  const fixture = TestBed.createComponent(EventTimeModalComponent);
  fixture.componentRef.setInput('event', event);
  const modal = fixture.componentInstance;
  modal.prepare();
  return { storage, modal };
}

describe('Редактирование сохранённых событий', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-23T12:00:00Z'));
    await Preferences.remove({ key: 'baby-tracker.v1' });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('исправляет забытый сон через полночь и восстанавливает ту же запись после перезапуска', async () => {
    const { modal } = await setup();
    expect(modal.timeModel().startTime).toBe(local('2026-10-20T22:00:00Z'));
    expect(modal.timeModel().endTime).toBe(local('2026-10-21T08:00:00Z'));
    modal.timeModel.update(value => ({ ...value, endTime: local('2026-10-21T06:00:12.345Z') }));
    await modal.save();
    expect(modal.error()).toBe('');
    TestBed.resetTestingModule();
    const restored = TestBed.inject(StorageService);
    await restored.ready();
    expect(restored.events()).toEqual([{ ...sleep, endTime: '2026-10-21T06:00:00.000Z', updatedAt: '2026-10-23T12:00:00.000Z' }]);
  });

  it('не меняет версию сна при сохранении без правок', async () => {
    const { storage, modal } = await setup();
    await modal.save();
    expect(storage.events()).toStrictEqual([sleep]);
  });

  it('при правке заметки сохраняет последнюю грудь, даже если таймер записал для неё 0 секунд', async () => {
    const event: BreastfeedingEvent = { id: 'feeding', type: 'breastfeeding', startTime: '2026-10-23T10:00:00Z', endTime: '2026-10-23T10:05:00Z',
      leftDurationSec: 300, rightDurationSec: 0, lastSide: 'right', updatedAt: '2026-10-23T10:05:00Z' };
    const { storage, modal } = await setup(event);
    modal.timeForm.note().value.set('Исправлено');
    await modal.save();
    expect(storage.events()).toEqual([{ ...event, note: 'Исправлено', updatedAt: '2026-10-23T12:00:00.000Z' }]);
  });

  it('меняет дневной сон на ночной, не меняя время, паузы и метки', async () => {
    const event: SleepEvent = { ...sleep, isNightSleep: false, pauses: [{ startTime: '2026-10-21T01:00:00Z', endTime: '2026-10-21T01:30:00Z' }] };
    const { storage, modal } = await setup(event);
    modal.timeForm.sleepType().value.set('night');
    modal.timeForm.note().value.set('');
    await modal.save();
    expect(storage.events()).toEqual([{ ...event, note: undefined, isNightSleep: true, updatedAt: '2026-10-23T12:00:00.000Z' }]);
  });

  it('исправляет последнюю грудь, не округляя длительность и не удаляя паузу из интервала', async () => {
    const event: BreastfeedingEvent = { id: 'feeding', type: 'breastfeeding', startTime: '2026-10-23T10:00:01.000Z', endTime: '2026-10-23T10:30:02.000Z',
      leftDurationSec: 301, rightDurationSec: 302, lastSide: 'right', updatedAt: '2026-10-23T10:30:02.000Z' };
    const { storage, modal } = await setup(event);
    modal.timeForm.lastSide().value.set('left');
    await modal.save();
    expect(storage.events()).toEqual([{ ...event, lastSide: 'left', updatedAt: '2026-10-23T12:00:00.000Z' }]);
  });

  const common = { id: 'event', startTime: '2026-10-23T10:00:01Z', updatedAt: '2026-10-23T10:00:01Z' };
  const changes = [
    [{ ...common, type: 'bottle', content: 'formula', volumeMl: 40 }, { bottleContent: 'water', volumeMl: 60 }, { content: 'water', volumeMl: 60 }],
    [{ ...common, type: 'diaper', state: 'wet' }, { diaperState: 'mixed' }, { state: 'mixed' }],
    [{ ...common, type: 'growth', weightKg: 4, heightCm: 52 }, { weightKg: '', heightCm: '54,5', headCm: '36' }, { weightKg: undefined, heightCm: 54.5, headCm: 36 }],
    [{ ...common, type: 'pumping', side: 'left', volumeMl: 10 }, { pumpingSide: 'both', volumeMl: 40 }, { side: 'both', volumeMl: 40 }],
    [{ ...common, type: 'solids', food: 'Яблоко', amountGrams: 10 }, { food: 'Груша', amountGrams: null }, { food: 'Груша', amountGrams: undefined }],
  ] as const satisfies readonly (readonly [AnyTrackerEvent, object, Partial<AnyTrackerEvent>])[];

  it.each(changes)('сохраняет поля события и заметку под исходным ID (%#)', async (event, patch, expected) => {
    const { storage, modal } = await setup(event);
    modal.timeModel.update(value => ({ ...value, ...patch, note: 'Исправлено' }));
    await modal.save();
    expect(storage.events()).toEqual([{ ...event, ...expected, note: 'Исправлено', updatedAt: '2026-10-23T12:00:00.000Z' }]);
  });

  it('сокращает забытое кормление с часа до времени у каждой груди и восстанавливает исправленную запись', async () => {
    const feeding: BreastfeedingEvent = { id: 'feeding', type: 'breastfeeding',
      startTime: '2026-10-23T10:00:00.000Z', endTime: '2026-10-23T11:00:00.000Z',
      leftDurationSec: 3000, rightDurationSec: 600, lastSide: 'right', note: 'Забыли таймер', updatedAt: '2026-10-23T11:00:00.000Z' };
    const { storage, modal } = await setup(feeding);
    modal.timeModel.update(value => ({ ...value, leftMinutes: 5, rightMinutes: 0 }));
    await modal.save();
    expect(modal.error()).toBe('');
    const expected = { ...feeding, leftDurationSec: 300, rightDurationSec: 0, lastSide: 'left', endTime: '2026-10-23T10:05:00.000Z', updatedAt: '2026-10-23T12:00:00.000Z' };
    expect(storage.events()).toEqual([expected]);
    TestBed.resetTestingModule();
    const restored = TestBed.inject(StorageService);
    await restored.ready();
    expect(restored.events()).toEqual([expected]);
  });

  it('округляет длительности до целых минут при открытии и сохранении кормления', async () => {
    const feeding: BreastfeedingEvent = { id: 'feeding', type: 'breastfeeding',
      startTime: '2026-10-23T10:00:00.000Z', endTime: '2026-10-23T11:00:00.000Z',
      leftDurationSec: 1050, rightDurationSec: 740, lastSide: 'right', updatedAt: '2026-10-23T11:00:00.000Z' };
    const { storage, modal } = await setup(feeding);
    expect(modal.timeModel()).toMatchObject({ leftMinutes: 18, rightMinutes: 12 });
    modal.timeModel.update(value => ({ ...value, leftMinutes: 17.5, rightMinutes: 12.49 }));
    await modal.save();
    expect(modal.error()).toBe('');
    expect(storage.events()).toEqual([{ ...feeding, leftDurationSec: 1080, rightDurationSec: 720,
      endTime: '2026-10-23T10:30:00.000Z', updatedAt: '2026-10-23T12:00:00.000Z' }]);
  });

  it.each([[0, 0], [0.49, 0.49], [-1, 5], [5, -1], [-0.1, 5], [5, -0.1], [NaN, 5], [121, 0]])(
    'не меняет кормление при недопустимой длительности %s / %s', async (leftMinutes, rightMinutes) => {
      const feeding: BreastfeedingEvent = { id: 'feeding', type: 'breastfeeding',
        startTime: '2026-10-23T10:00:00.000Z', endTime: '2026-10-23T11:00:00.000Z',
        leftDurationSec: 3000, rightDurationSec: 600, lastSide: 'right', updatedAt: '2026-10-23T11:00:00.000Z' };
      const { storage, modal } = await setup(feeding);
      modal.timeModel.update(value => ({ ...value, leftMinutes, rightMinutes }));
      await modal.save();
      expect(modal.error()).not.toBe('');
      expect(storage.events()).toEqual([feeding]);
    },
  );

  it('обрезает паузы сна по исправленным границам, не возвращая их в длительность', async () => {
    const pausedSleep: SleepEvent = { ...sleep, pauses: [{ startTime: '2026-10-21T03:00:00.000Z', endTime: '2026-10-21T04:00:00.000Z' }] };
    const { storage, modal } = await setup(pausedSleep);
    modal.timeModel.update(value => ({ ...value, endTime: local('2026-10-21T03:30:00.000Z') }));
    await modal.save();
    expect(modal.error()).toBe('');
    expect(storage.events()[0]).toMatchObject({ endTime: '2026-10-21T03:30:00.000Z',
      pauses: [{ startTime: '2026-10-21T03:00:00.000Z', endTime: '2026-10-21T03:30:00.000Z' }] });
  });

  it.each(['', '2026-10-20T22:00:12.345Z', '2026-10-20T21:00:00Z', '2026-10-24T12:00:00Z'])(
    'не меняет сохранённый сон при недопустимом окончании %s', async end => {
      const { storage, modal } = await setup();
      modal.timeModel.update(value => ({ ...value, endTime: end ? local(end) : '' }));
      await modal.save();
      expect(modal.error()).not.toBe('');
      expect(storage.events()).toEqual([sleep]);
    },
  );

  it('сохраняет введённое время после ошибки записи и позволяет повторить сохранение', async () => {
    const { storage, modal } = await setup();
    const endTime = local('2026-10-21T06:00:00Z');
    modal.timeModel.update(value => ({ ...value, endTime }));
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('Нет места'); });
    await modal.save();
    expect(modal.error()).toBe('Нет места');
    expect(modal.timeModel().endTime).toBe(endTime);
    expect(storage.events()).toEqual([sleep]);
    await modal.save();
    expect(storage.events()[0].endTime).toBe('2026-10-21T06:00:00.000Z');
  });

  it('не воскрешает запись, удалённую пока открыта форма', async () => {
    const { storage, modal } = await setup();
    await storage.deleteEvent(sleep.id);
    await modal.save();
    expect(modal.error()).toContain('уже удалена');
    expect(storage.events()).toEqual([]);
  });
});
