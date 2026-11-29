import { InjectionToken } from '@angular/core';
import { createApplication } from '@angular/platform-browser';
import type { PreparationStatus, TimerNotificationPlugin } from '@baby-tracker/timer-notification';

interface JobPort {
  postMessage(message: string): void;
  onmessage: ((event: MessageEvent<string>) => void) | null;
}

export const ANDROID_FAMILY_JOB = new InjectionToken<{
  readConfig(): Promise<string | null>;
  readDiary(): Promise<string | null>;
  writeDiary(snapshot: string): Promise<void>;
}>('Android family synchronization job');

export function androidFamilyJobPort(): JobPort | undefined {
  if (location.origin !== 'https://localhost' || location.pathname !== '/__lulio_family_sync__') return;
  return (window as Window & { LulioFamilySync?: JobPort }).LulioFamilySync;
}

export async function runAndroidFamilyJob(port: JobPort): Promise<void> {
  let id = 0;
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  port.onmessage = ({ data }) => {
    const reply = JSON.parse(data) as { id: number; value?: unknown; error?: string };
    const request = waiting.get(reply.id);
    if (!request) return;
    waiting.delete(reply.id);
    if (reply.error) request.reject(new Error(reply.error));
    else request.resolve(reply.value);
  };
  const call = <T>(operation: string, value?: unknown): Promise<T> =>
    new Promise((resolve, reject) => {
      const requestId = ++id;
      waiting.set(requestId, { resolve: result => resolve(result as T), reject });
      port.postMessage(JSON.stringify({ id: requestId, operation, value }));
    });
  try {
    if (!navigator.locks) return;
    const [{ SyncService }, { StorageService }, { WakeWindowService }, { liveTimerState },
      { SleepForecastService }, { reconcilePreparationReminder }] = await Promise.all([
      import('./sync.service'), import('./storage.service'), import('./wake-window.service'), import('./timer-notification.service'),
      import('./sleep-forecast.service'), import('./preparation-reminder.service'),
    ]);
    let diaryChanged = false;
    const app = await createApplication({ providers: [{ provide: ANDROID_FAMILY_JOB, useValue: {
      readConfig: () => call<string | null>('readConfig'),
      readDiary: () => call<string | null>('readDiary'),
      writeDiary: async (snapshot: string) => {
        await call<void>('writeDiary', snapshot);
        diaryChanged = true;
      },
    } }] });
    try {
      if (await app.injector.get(SyncService).syncInBackground()) {
        const storage = app.injector.get(StorageService);
        await storage.withCommittedSnapshot(async () => {
          await call<void>('updateTimers', liveTimerState(
            storage.activeTimers(), app.injector.get(WakeWindowService).lastSleepEnd(),
          ));
          if (diaryChanged) await reconcilePreparationReminder(storage, app.injector.get(SleepForecastService).forecast(), {
            preparationStatus: () => call<PreparationStatus>('preparationStatus'),
            preparationReconcile: (options: Parameters<TimerNotificationPlugin['preparationReconcile']>[0]) =>
              call<PreparationStatus>('preparationReconcile', options),
          });
        });
      }
    } finally { app.destroy(); }
  } catch {
    // The durable outbox is retried on the next scheduled run or when the app opens.
  } finally {
    port.postMessage(JSON.stringify({ id: ++id, operation: 'finish' }));
  }
}
