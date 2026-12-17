import { TestBed } from '@angular/core/testing';
import { Preferences } from '@capacitor/preferences';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrowthEvent } from '../../../../core/models/tracker.models';
import { StorageService } from '../../../../core/services/storage.service';
import { StatsPage } from '../../../../features/stats/stats.page';
import { GrowthModalComponent } from './growth-modal.component';

function measurement(id: string, day: number, values: Partial<GrowthEvent>): GrowthEvent {
  const startTime = new Date(2026, 9, day, 9, 15, 23).toISOString();
  return { id, type: 'growth', startTime, updatedAt: startTime, ...values };
}

async function setup(events: GrowthEvent[] = [], original: GrowthEvent | null = null) {
  TestBed.configureTestingModule({});
  const storage = TestBed.inject(StorageService);
  await storage.ready();
  for (const event of events) await storage.saveEvent(event);
  const fixture = TestBed.createComponent(GrowthModalComponent);
  fixture.componentRef.setInput('event', original);
  const modal = fixture.componentInstance;
  modal.prepare();
  const page = TestBed.runInInjectionContext(() => new StatsPage());
  return { storage, modal, page };
}

describe('Измерения малыша', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 23, 12, 35));
    await Preferences.remove({ key: 'baby-tracker.v1' });
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it('сохраняет первый вес в килограммах, отклоняет дробные граммы и будущее время', async () => {
    const { modal, storage } = await setup();
    modal.model.update(value => ({ ...value, weightGrams: '7,29' }));
    await modal.save();
    expect(modal.error()).toContain('целых граммах');
    modal.model.update(value => ({ ...value, weightGrams: '7290', date: '2026-10-23T12:36' }));
    await modal.save();
    expect(storage.events()).toEqual([]);
    modal.model.update(value => ({ ...value, date: '2026-10-23T12:35', heightCm: '54,5' }));
    await modal.save();
    expect(storage.events()).toMatchObject([{ weightKg: 7.29, heightCm: 54.5, startTime: new Date().toISOString() }]);
  });

  it('сохраняет обхват в груди отдельно и считает прибавку, пропуская записи без него', async () => {
    const { modal, storage, page } = await setup([
      measurement('грудь', 19, { chestCm: 39 }), measurement('голова', 20, { headCm: 36 }),
    ]);
    modal.model.update(value => ({ ...value, chestCm: '0' }));
    await modal.save();
    expect(modal.error()).toContain('Обхват в груди');
    modal.model.update(value => ({ ...value, chestCm: '40,5' }));
    await modal.save();
    expect(storage.events().at(-1)).toMatchObject({ chestCm: 40.5 });
    expect(page.growthHistory()[0].measurements).toMatchObject([
      { label: 'Обхват в груди', value: '40,5 см', gain: '+1,5 см к предыдущему' },
    ]);
  });

  it('исправляет 7290 кг без миграции, пересчитывает прибавку и удаляет только после подтверждения', async () => {
    const wrong = measurement('ошибка', 22, { weightKg: 7290, heightCm: 52 });
    const first = measurement('первое', 19, { weightKg: 7.2 });
    const { modal, storage, page } = await setup([wrong, first], wrong);
    expect(modal.model().weightGrams).toBe('7290000');
    modal.model.update(value => ({ ...value, weightGrams: '7290', date: '2026-10-21T11:03', note: 'Исправлено' }));
    await modal.save();
    expect(storage.events()).toMatchObject([{ id: wrong.id, weightKg: 7.29, heightCm: 52, note: 'Исправлено',
      startTime: new Date(2026, 9, 21, 11, 3).toISOString() }, first]);
    const row = page.growthHistory()[0];
    expect(row.measurements[0].value.replace(/\s/g, '')).toBe('7290г');
    expect(row.measurements[0].gain).toBe('+90 г к предыдущему');
    expect(row.date).toContain('11:03');
    const editor = TestBed.createComponent(GrowthModalComponent);
    editor.componentRef.setInput('event', row.event);
    await editor.componentInstance.onDeleteDismiss('cancel');
    expect(page.growthHistory()[0].event.id).toBe(wrong.id);
    await editor.componentInstance.onDeleteDismiss('destructive');
    expect(storage.events()).toEqual([first]);
  });

  it('проверяет скачки по каждому показателю за прошлую дату, не теряя ввод при отмене', async () => {
    const history = [measurement('позже', 22, { weightKg: 8, headCm: 40 }), measurement('вес', 19, { weightKg: 3.6 }),
      measurement('длина', 20, { heightCm: 40, headCm: 18, chestCm: 20 })];
    const { modal, storage } = await setup(history);
    modal.model.set({ date: '2026-10-21T09:00', weightGrams: '7201', heightCm: '80', headCm: '36.5', chestCm: '40.5', note: '' });
    await modal.save();
    expect(modal.warning()).toContain('Вес');
    expect(modal.warning()).toContain('Окружность головы');
    expect(modal.warning()).toContain('Обхват в груди');
    expect(modal.warning()).not.toContain('Рост');
    await modal.onWarningDismiss('cancel');
    expect(storage.events()).toEqual(history);
    expect(modal.model().weightGrams).toBe('7201');
    await modal.save();
    await modal.onWarningDismiss('confirm');
    expect(storage.events().at(-1)).toMatchObject({ weightKg: 7.201, heightCm: 80, headCm: 36.5, chestCm: 40.5 });
  });

  it('не предупреждает при правке заметки, уменьшении и ровно двукратном росте; разрешает убрать один показатель', async () => {
    const earlier = measurement('до', 19, { weightKg: 3.6, heightCm: 55, headCm: 35 });
    const old = measurement('после', 21, { weightKg: 7.4, heightCm: 60, headCm: 38 });
    const { modal, storage } = await setup([earlier, old], old);
    modal.model.update(value => ({ ...value, note: 'Утром' }));
    await modal.save();
    expect(storage.events()[1]).toMatchObject({ note: 'Утром', startTime: old.startTime });
    const editor = TestBed.createComponent(GrowthModalComponent);
    editor.componentRef.setInput('event', storage.events()[1]);
    const edit = editor.componentInstance;
    edit.prepare();
    edit.model.update(value => ({ ...value, weightGrams: '7200', heightCm: '20', headCm: '' }));
    await edit.save();
    expect(storage.events()[1]).toEqual({ ...old, note: 'Утром', weightKg: 7.2, heightCm: 20, headCm: undefined, updatedAt: new Date().toISOString() });
  });

  it('проверяет перенесённое измерение без сравнения с самим собой и не затирает чужую правку', async () => {
    const old = measurement('перенос', 20, { weightKg: 7.3 });
    const { modal, storage } = await setup([measurement('до', 19, { weightKg: 3 }), old], old);
    modal.model.update(value => ({ ...value, date: '2026-10-22T12:00' }));
    await modal.save();
    expect(modal.warning()).toContain('Вес');
    const remote = { ...old, weightKg: 7.1, updatedAt: new Date().toISOString() };
    await storage.saveEvent(remote);
    await modal.onWarningDismiss('confirm');
    expect(modal.error()).toContain('изменено');
    await modal.onDeleteDismiss('destructive');
    expect(storage.events().at(-1)).toEqual(remote);
  });
});
