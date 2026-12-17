import type { AnyTrackerEvent, SleepEvent } from '../../core/models/tracker.models';
import { feedingEnd, sleepIntervals } from '../../core/models/tracker.models';

interface Interval { start: number; end: number; }
export interface PatternBlock { start: number; end: number; night: boolean; label: string; }
export interface PatternDay {
  start: number;
  label: string;
  blocks: PatternBlock[];
  feedings: { id: string; position: number; label: string }[];
  daySleepSec: number;
  nightSleepSec: number;
}
const timeFormat = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' });
const timeLabel = (time: number) => timeFormat.format(time);

function merge(intervals: Interval[]): Interval[] {
  const result: Interval[] = [];
  for (const interval of intervals.sort((a, b) => a.start - b.start)) {
    const last = result.at(-1);
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else result.push({ ...interval });
  }
  return result;
}

/** Local calendar days for boundaries; elapsed milliseconds for durations, wall time for chart positions. */
export function calculateStats(events: readonly AnyTrackerEvent[], today: number, period: number, now: number) {
  const date = new Date(today);
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate() - period + 1).getTime();
  const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
  const sleeps = events.filter((event): event is SleepEvent => event.type === 'sleep' && Date.parse(event.endTime) <= now);
  const categories = [false, true].map(night => ({
    night,
    intervals: merge(sleeps.filter(sleep => sleep.isNightSleep === night).flatMap(sleep => sleepIntervals(sleep.startTime, sleep.endTime, sleep.pauses))),
  }));
  const feedings: { id: string; type: string; time: number }[] = [];
  for (const event of events) {
    const completed = feedingEnd(event);
    if (!completed) continue;
    const time = Date.parse(completed);
    if (time >= start && time < end && time <= now) feedings.push({ id: event.id, type: event.type, time });
  }
  const days: PatternDay[] = [];
  for (let index = 0; index < period; index++) {
    const day = new Date(date.getFullYear(), date.getMonth(), date.getDate() - period + index + 1);
    const from = day.getTime();
    const to = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
    const position = (time: number) => {
      if (time <= from) return 0;
      if (time >= to) return 100;
      const local = new Date(time);
      return (local.getHours() * 60 + local.getMinutes() + local.getSeconds() / 60) / 1440 * 100;
    };
    const blocks: PatternBlock[] = [];
    let daySleepSec = 0, nightSleepSec = 0;
    for (const { night, intervals } of categories) {
      for (const interval of intervals) {
        const a = Math.max(interval.start, from), b = Math.min(interval.end, to);
        if (b <= a) continue;
        if (night) nightSleepSec += (b - a) / 1000;
        else daySleepSec += (b - a) / 1000;
        // A repeated hour on clock-change days may map backwards; keep the elapsed interval visible.
        const left = position(a), right = position(b);
        blocks.push({ start: Math.min(left, right), end: Math.max(left, right), night,
          label: `${night ? 'Ночной' : 'Дневной'} сон: ${timeLabel(a)}–${b === to ? '24:00' : timeLabel(b)}` });
      }
    }
    days.push({ start: from, label: dayFormat.format(day), blocks, daySleepSec, nightSleepSec,
      feedings: feedings.filter(({ time }) => time >= from && time < to).map(({ id, type, time }) => ({
        id, position: position(time),
        label: `${type === 'breastfeeding' ? 'Грудное кормление' : type === 'bottle' ? 'Бутылочка' : 'Прикорм'}: ${timeLabel(time)}`,
      })),
    });
  }
  const mergedSleeps = merge(sleeps.flatMap(sleep => sleepIntervals(sleep.startTime, sleep.endTime, sleep.pauses)));
  let dayWakeSec = 0, nightWakeSec = 0, dayWakeCount = 0, nightWakeCount = 0;
  const nightIntervals = categories[1].intervals;
  for (let index = 1; index < mergedSleeps.length; index++) {
    const sleep = mergedSleeps[index], previous = mergedSleeps[index - 1];
    if (sleep.start < start || sleep.start >= end || sleep.start <= previous.end) continue;
    const gap = (sleep.start - previous.end) / 1000;
    // Only waking between night-sleep intervals is nocturnal; bedtime and morning remain daytime.
    const night = nightIntervals.some(interval => interval.end === previous.end) &&
      nightIntervals.some(interval => interval.start === sleep.start);
    if (night) { nightWakeSec += gap; nightWakeCount++; }
    else { dayWakeSec += gap; dayWakeCount++; }
  }
  const sleepRecorded = days.some(day => day.blocks.length > 0);
  return { days,
    averageDayWakeSec: dayWakeCount ? dayWakeSec / dayWakeCount : null,
    averageNightWakeSec: nightWakeCount ? nightWakeSec / nightWakeCount : null,
    averageNightAwakenings: days.some(day => day.nightSleepSec > 0) ? nightWakeCount / period : null,
    averageDaySec: sleepRecorded ? days.reduce((sum, day) => sum + day.daySleepSec, 0) / period : null,
    averageNightSec: sleepRecorded ? days.reduce((sum, day) => sum + day.nightSleepSec, 0) / period : null,
    averageFeedings: days.reduce((sum, day) => sum + day.feedings.length, 0) / period,
  };
}
