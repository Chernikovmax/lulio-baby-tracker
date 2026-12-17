import { Component, computed, inject, signal } from '@angular/core';
import { IonButton, IonCard, IonContent, IonHeader, IonSegment, IonSegmentButton, IonText, IonTitle, IonToolbar } from '@ionic/angular';
import type { GrowthEvent } from '../../core/models/tracker.models';
import { compareGrowth, grams, growthMetrics } from '../../core/models/growth';
import { ClockService } from '../../core/services/clock.service';
import { StorageService } from '../../core/services/storage.service';
import { GrowthModalComponent } from '../../shared/components/modals/growth-modal/growth-modal.component';
import { DurationFormatPipe } from '../../shared/pipes/duration-format.pipe';
import { calculateStats } from './stats-calculations';

const averageFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const measurementFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
const gainFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3, signDisplay: 'exceptZero' });
const dateFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });

@Component({
  selector: 'app-stats-page',
  imports: [IonButton, IonCard, IonContent, IonHeader, IonSegment, IonSegmentButton, IonText, IonTitle, IonToolbar, DurationFormatPipe, GrowthModalComponent],
  templateUrl: './stats.page.html',
  styleUrl: './stats.page.scss',
})
export class StatsPage {
  readonly storage = inject(StorageService);
  private readonly clock = inject(ClockService);
  readonly period = signal(7);
  readonly growthEditor = signal<GrowthEvent | 'new' | null>(null);
  private readonly today = computed(() => {
    const now = new Date(this.clock.now());
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  });
  // Rounded up so a sleep finished seconds ago is already counted.
  private readonly minute = computed(() => Math.ceil(this.clock.now() / 60_000) * 60_000);
  readonly stats = computed(() => calculateStats(this.storage.events(), this.today(), this.period(), this.minute()));
  readonly feedingAverage = computed(() => averageFormat.format(this.stats().averageFeedings));
  readonly nightAwakeningAverage = computed(() => {
    const average = this.stats().averageNightAwakenings;
    return average === null ? '—' : averageFormat.format(average);
  });
  readonly growthHistory = computed(() => {
    const history = this.storage.events().filter((event): event is GrowthEvent => event.type === 'growth').sort(compareGrowth);
    const previous: Partial<Record<typeof growthMetrics[number]['key'], number>> = {};
    return history.map(event => {
      const measurements = growthMetrics.flatMap(({ key, label, unit }) => {
        const raw = event[key];
        if (raw === undefined) return [];
        const value = key === 'weightKg' ? grams(raw) : raw;
        const prior = previous[key];
        previous[key] = value;
        return [{ key, label, value: `${measurementFormat.format(value)} ${unit}`,
          gain: prior === undefined ? 'Первое измерение' : `${gainFormat.format(value - prior)} ${unit} к предыдущему`,
        }];
      });
      return { event, date: dateFormat.format(Date.parse(event.startTime)), measurements };
    }).reverse();
  });

  setPeriod(value: string | number | undefined): void {
    const period = Number(value);
    if (period === 7 || period === 14 || period === 30) this.period.set(period);
  }
}
