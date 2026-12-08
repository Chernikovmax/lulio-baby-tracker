import { Service, computed, resource, signal } from '@angular/core';
import { Preferences } from '@capacitor/preferences';
import { nightStartRangeMinutes } from '../models/sleep-routine.models';

const KEY = 'baby-tracker.night-period';
const DEFAULT_PERIOD = { from: '20:00', to: '08:00' };
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

@Service()
export class NightPeriodService {
  private readPromise?: Promise<typeof DEFAULT_PERIOD>;
  private readonly stored = resource({ loader: () => this.read() });
  readonly period = computed(() => this.stored.hasValue() ? this.stored.value() : DEFAULT_PERIOD);
  readonly loading = this.stored.isLoading;
  readonly loadError = this.stored.error;
  readonly saving = signal(false);
  readonly error = signal('');
  private readonly bounds = computed(() => {
    const { from, to } = this.period();
    return { from: minutes(from), to: minutes(to) };
  });

  isNightAt(instant: number): boolean {
    const date = new Date(instant);
    const now = date.getHours() * 60 + date.getMinutes();
    const { from, to } = this.bounds();
    return from < to ? now >= from && now < to : now >= from || now < to;
  }

  private read(): Promise<typeof DEFAULT_PERIOD> {
    return this.readPromise ??= Preferences.get({ key: KEY }).then(({ value }) => {
      const [from, to, extra] = value?.split('/') ?? [];
      return from && to && extra === undefined && nightStartRangeMinutes(from, to) !== null ? { from, to } : DEFAULT_PERIOD;
    });
  }

  async ready(): Promise<void> {
    if (this.stored.hasValue()) return;
    try {
      const period = await this.read();
      if (!this.stored.hasValue()) this.stored.value.set(period);
    } catch { /* The resource exposes the read error in settings; classification uses the default. */ }
  }

  retry(): void {
    this.readPromise = undefined;
    this.stored.reload();
  }

  async save(period: { from: string; to: string }): Promise<boolean> {
    if (this.loading() || this.loadError() || this.saving()) return false;
    this.error.set('');
    if (nightStartRangeMinutes(period.from, period.to) === null) {
      this.error.set('Укажите два разных времени начала и конца ночи.');
      return false;
    }
    this.saving.set(true);
    try {
      await Preferences.set({ key: KEY, value: `${period.from}/${period.to}` });
      this.stored.value.set(period);
      return true;
    } catch {
      this.error.set('Не удалось сохранить период ночи. Попробуйте ещё раз.');
      return false;
    } finally { this.saving.set(false); }
  }
}
