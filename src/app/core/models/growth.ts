import type { AnyTrackerEvent, GrowthEvent } from './tracker.models';

export const growthMetrics = [
  { key: 'weightKg', label: 'Вес', unit: 'г' },
  { key: 'heightCm', label: 'Рост', unit: 'см' },
  { key: 'headCm', label: 'Окружность головы', unit: 'см' },
  { key: 'chestCm', label: 'Обхват в груди', unit: 'см' },
] as const;

export function grams(kg: number): number {
  return Math.round(kg * 1000);
}

export function compareGrowth(a: GrowthEvent, b: GrowthEvent): number {
  return Date.parse(a.startTime) - Date.parse(b.startTime) ||
    Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || a.id.localeCompare(b.id);
}

export function growthWarning(events: readonly AnyTrackerEvent[], next: GrowthEvent, original: GrowthEvent | null): string {
  const warnings: string[] = [];
  for (const { key, label, unit } of growthMetrics) {
    const value = next[key];
    if (value === undefined || (original?.startTime === next.startTime && original[key] === value)) continue;
    let previous: GrowthEvent | undefined;
    for (const item of events) {
      if (item.type !== 'growth' || item.id === next.id || item[key] === undefined || compareGrowth(item, next) >= 0) continue;
      if (!previous || compareGrowth(item, previous) > 0) previous = item;
    }
    const prior = previous?.[key];
    if (prior === undefined || value <= 2 * prior) continue;
    const display = (n: number) => (key === 'weightKg' ? grams(n) : n).toLocaleString('ru-RU');
    warnings.push(`${label}: ${display(prior)} → ${display(value)} ${unit}`);
  }
  return warnings.join('; ');
}
