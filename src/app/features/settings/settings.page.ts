import { Component, effect, inject, linkedSignal, signal } from '@angular/core';
import { disabled, form, FormField, max, min, required, validate } from '@angular/forms/signals';
import { IonButton, IonContent, IonHeader, IonTitle, IonToolbar } from '@ionic/angular';
import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import type { BabyProfile } from '../../core/models/tracker.models';
import { isIsoDate, isTrackerBackup } from '../../core/models/tracker.models';
import { BOTTLE_CONTENT_OPTIONS, BottlePreferencesService } from '../../core/services/bottle-preferences.service';
import { StorageService } from '../../core/services/storage.service';
import { NightPeriodService } from '../../core/services/night-period.service';
import { YANDEX_TEST_ENDPOINTS } from '../../core/services/yandex-endpoints';
import { failureMessage, type TransferAction } from '../../core/services/yandex-sync.service';
import { SyncService } from '../../core/services/sync.service';
import { TimerNotificationService } from '../../core/services/timer-notification.service';
import { PwaService } from '../../core/services/pwa.service';
import { ThemeService } from '../../core/services/theme.service';
import { isSleepRoutine, type SleepRoutine } from '../../core/models/sleep-routine.models';
import { PreparationReminderService } from '../../core/services/preparation-reminder.service';
import { WebReminderSettingsComponent } from '../../shared/components/web-reminder-settings.component';

const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

@Component({
  selector: 'app-settings-page',
  imports: [IonButton, IonContent, IonHeader, IonTitle, IonToolbar, FormField, WebReminderSettingsComponent],
  templateUrl: './settings.page.html',
  styleUrl: './settings.page.scss',
})
export class SettingsPage {
  readonly storage = inject(StorageService);
  readonly sync = inject(SyncService);
  readonly timerNotifications = inject(TimerNotificationService);
  readonly preparationReminders = inject(PreparationReminderService);
  readonly pwa = inject(PwaService);
  readonly theme = inject(ThemeService);
  readonly bottlePreferences = inject(BottlePreferencesService);
  readonly bottleContentOptions = BOTTLE_CONTENT_OPTIONS;
  readonly nightPeriod = inject(NightPeriodService);
  readonly nightPeriodModel = linkedSignal(() => ({ ...this.nightPeriod.period() }));
  readonly nightPeriodSaved = signal(false);
  readonly nightPeriodForm = form(this.nightPeriodModel, path => {
    disabled(path, { when: () => this.nightPeriod.loading() || this.nightPeriod.saving() || !!this.nightPeriod.loadError() });
  });
  readonly routineModel = signal({
    timeZone: '', nightStartFrom: '20:00', nightStartTo: '21:00', daytimeNaps: 3,
    dayPreparationMinutes: 10, nightPreparationMinutes: 20, assistantEnabled: false,
  });
  readonly routineForm = form(this.routineModel, path => {
    disabled(path, () => this.routineSaving() || this.storage.isLoading() || !!this.storage.error());
    required(path.timeZone);
    min(path.daytimeNaps, 0); max(path.daytimeNaps, 12);
    min(path.dayPreparationMinutes, 0); max(path.dayPreparationMinutes, 180);
    min(path.nightPreparationMinutes, 0); max(path.nightPreparationMinutes, 180);
    validate(path, ({ value }) => isSleepRoutine({ version: 1, ...value() }) ? null :
      { kind: 'routine', message: 'Выберите часовой пояс IANA, разные границы ночи, целое число снов 0–12 и подготовку 0–180 минут.' });
  });
  readonly routineSaving = signal(false);
  readonly routineMessage = signal('');
  readonly routineError = signal('');
  private routineSnapshot = '';
  readonly model = signal<Pick<BabyProfile, 'name' | 'birthDate' | 'dueDate' | 'gender'>>({ name: '', birthDate: today(), dueDate: today(), gender: 'boy' });
  readonly profileForm = form(this.model, path => {
    required(path.name); required(path.birthDate); required(path.dueDate);
    disabled(path, () => this.saving() || this.loading());
  });
  readonly endpoints = YANDEX_TEST_ENDPOINTS;
  readonly transferModel = signal({ endpoint: this.endpoints[0] ?? '', invitation: '', epoch: '', synthetic: false, confirmed: false });
  readonly transferForm = form(this.transferModel, path => {
    disabled(path, { when: () => this.syncSaving() || this.sync.isLoading() });
  });
  readonly failureMessage = failureMessage;
  readonly syncModel = signal({ enabled: false, url: '', anonKey: '', familyId: '' });
  readonly syncForm = form(this.syncModel, path => {
    disabled(path, () => this.syncSaving() || this.sync.isLoading());
  });
  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly syncSaving = signal(false);
  readonly importing = signal(false);
  readonly exportBusy = signal(false);
  readonly sourceConsent = signal({ confirmed: false });
  readonly sourceForm = form(this.sourceConsent);
  readonly sourceMessage = signal('');
  readonly profileMessage = signal('');
  readonly profileError = signal('');
  readonly backupMessage = signal('');
  readonly backupError = signal('');
  readonly syncMessage = signal('');
  readonly syncError = signal('');
  readonly confirmImport = signal(false);
  private readonly pendingBackup = signal<string | null>(null);
  private hydrated = false;
  private syncHydrated = false;
  constructor() {
    effect(() => {
      if (this.storage.isLoading()) return;
      if (this.storage.error()) {
        this.loading.set(false);
        this.profileError.set('Не удалось загрузить сохранённый профиль.');
        return;
      }
      if (this.hydrated) return;
      const profile = this.storage.profile();
      if (profile) this.model.set({ name: profile.name, birthDate: profile.birthDate, dueDate: profile.dueDate, gender: profile.gender });
      this.hydrated = true;
      this.loading.set(false);
    });
    effect(() => {
      if (this.sync.isLoading()) return;
      const config = this.sync.config();
      if (!this.syncHydrated) {
        this.syncModel.set({ ...config });
        this.syncHydrated = true;
      }
    });
    effect(() => {
      const routine = this.storage.sleepRoutine();
      const snapshot = JSON.stringify(routine);
      if (snapshot === this.routineSnapshot) return;
      this.routineSnapshot = snapshot;
      if (routine) {
        const { version: _version, ...settings } = routine;
        this.routineModel.set(settings);
      } else {
        this.routineModel.update(value => ({ ...value, timeZone: '', assistantEnabled: false }));
      }
    });
  }

  get maxDate(): string { return today(); }

  async changeBottleContent(select: HTMLSelectElement): Promise<void> {
    const option = this.bottleContentOptions.find(option => option.id === select.value);
    if (option) await this.bottlePreferences.select(option.id);
    select.value = this.bottlePreferences.selected();
  }

  async saveNightPeriod(): Promise<void> {
    this.nightPeriodSaved.set(false);
    this.nightPeriodSaved.set(await this.nightPeriod.save(this.nightPeriodModel()));
  }

  async saveRoutine(): Promise<void> {
    if (this.routineSaving() || this.storage.isLoading() || this.storage.error()) return;
    this.routineMessage.set(''); this.routineError.set('');
    const routine: SleepRoutine = { version: 1, ...this.routineModel() };
    if (!isSleepRoutine(routine)) {
      this.routineError.set('Проверьте часовой пояс IANA (например Europe/Moscow), разные границы ночи, число снов 0–12 и подготовку 0–180 целых минут.');
      return;
    }
    this.routineSaving.set(true);
    try {
      await this.storage.saveSleepRoutine(routine);
      this.routineMessage.set('Режим сохранён. Уведомления не включены.');
    } catch {
      this.routineError.set('Не удалось сохранить режим. Изменения остались в форме — попробуйте ещё раз.');
    } finally { this.routineSaving.set(false); }
  }


  async saveProfile(): Promise<void> {
    if (this.saving() || this.loading()) return;
    this.profileError.set(''); this.profileMessage.set('');
    const value = this.model();
    if (!value.name.trim() || !isIsoDate(value.birthDate) || !isIsoDate(value.dueDate) || value.birthDate > today()) {
      this.profileError.set('Проверьте имя, дату рождения и предполагаемую дату родов. Дата рождения не может быть в будущем.');
      return;
    }
    this.saving.set(true);
    try {
      const profile: BabyProfile = { id: this.storage.profile()?.id ?? crypto.randomUUID(), name: value.name.trim(), birthDate: value.birthDate, dueDate: value.dueDate, gender: value.gender };
      await this.storage.saveProfile(profile);
      this.profileMessage.set('Профиль сохранён.');
    } catch {
      this.profileError.set('Не удалось сохранить профиль. Изменения остались в форме — попробуйте ещё раз.');
    } finally { this.saving.set(false); }
  }

  private downloadJson(name: string, json: string): void {
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    try {
      const link = document.createElement('a');
      link.href = url; link.download = name; link.click();
    } finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
  }

  async exportSource(): Promise<void> {
    if (!this.pwa.web || !this.sourceConsent().confirmed || this.syncSaving() || this.sync.pending()) return;
    this.sourceConsent.set({ confirmed: false });
    this.sourceMessage.set(''); this.syncSaving.set(true);
    try {
      const json = await this.sync.exportMigrationSource();
      this.downloadJson('lulio-source.json', json);
      this.sourceMessage.set('Снимки совпали. Проверьте сохранение файла в защищённой папке.');
    } catch {
      this.sourceMessage.set('Снимок не получен. Проверьте сеанс, очередь, таймеры и совпадение журнала с сервером. Переносить данные нельзя.');
    } finally { this.syncSaving.set(false); }
  }

  async exportBackup(): Promise<void> {
    if (this.exportBusy()) return;
    this.backupError.set(''); this.backupMessage.set(''); this.exportBusy.set(true);
    try {
      const json = await this.storage.exportBackup();
      const name = `baby-tracker-backup-${today()}.json`;
      if (Capacitor.isNativePlatform()) {
        const { uri } = await Filesystem.writeFile({ path: name, data: json, directory: Directory.Cache, encoding: Encoding.UTF8 });
        try {
          await Share.share({ title: 'Резервная копия дневника', files: [uri] });
          this.backupMessage.set('Резервная копия передана в выбранное приложение.');
        } catch (error) {
          if (!(error instanceof Error && error.message === 'Share canceled')) throw error;
        }
        return;
      }
      this.downloadJson(name, json);
      this.backupMessage.set('Резервная копия сохранена.');
    } catch {
      this.backupError.set('Не удалось подготовить резервную копию.');
    } finally { this.exportBusy.set(false); }
  }

  async chooseBackup(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    this.backupError.set(''); this.backupMessage.set('');
    if (!file) return;
    if (!file.name.toLocaleLowerCase().endsWith('.json')) { this.backupError.set('Выберите файл резервной копии в формате JSON.'); return; }
    this.importing.set(true);
    try {
      const json = await file.text();
      const parsed: unknown = JSON.parse(json);
      if (!isTrackerBackup(parsed)) throw new Error('invalid');
      this.pendingBackup.set(json);
      this.confirmImport.set(true);
    } catch {
      this.backupError.set('Файл повреждён или имеет неподдерживаемый формат резервной копии. Данные не изменены.');
    } finally { this.importing.set(false); }
  }

  cancelImport(): void { this.pendingBackup.set(null); this.confirmImport.set(false); }

  async replaceFromBackup(): Promise<void> {
    const json = this.pendingBackup();
    if (!json || this.importing()) return;
    this.importing.set(true); this.backupError.set(''); this.backupMessage.set('');
    try {
      await this.storage.importBackup(json);
      const profile = this.storage.profile();
      this.model.set(profile ? { name: profile.name, birthDate: profile.birthDate, dueDate: profile.dueDate, gender: profile.gender } : { name: '', birthDate: '', dueDate: '', gender: 'boy' });
      const routine = this.storage.sleepRoutine();
      if (routine) {
        const { version: _version, ...settings } = routine;
        this.routineModel.set(settings);
      } else {
        this.routineModel.update(value => ({ ...value, timeZone: '', assistantEnabled: false }));
      }
      this.routineError.set(''); this.routineMessage.set('');
      this.backupMessage.set('Резервная копия восстановлена.');
      this.cancelImport();
    } catch {
      this.backupError.set('Не удалось восстановить резервную копию. Текущие данные сохранены.');
    } finally { this.importing.set(false); }
  }

  async changeTransfer(action: TransferAction): Promise<void> {
    if (this.syncSaving()) return;
    this.syncSaving.set(true);
    this.syncError.set(''); this.syncMessage.set('');
    const input = this.transferModel();
    this.transferModel.set({ ...input, invitation: '', confirmed: false, epoch: '' });
    try {
      await this.sync.transition(action, input);
      this.syncModel.set({ ...this.sync.config() });
    } catch {
      // Only SyncService publishes sanitized errors; never render a request or a token.
      if (!this.sync.error()) this.syncError.set('Не удалось изменить режим обмена.');
    } finally { this.syncSaving.set(false); }
  }

  createFamilyId(): void {
    this.syncModel.update(config => ({ ...config, familyId: crypto.randomUUID() }));
  }

  async saveSync(): Promise<void> {
    if (this.syncSaving()) return;
    this.syncError.set(''); this.syncMessage.set(''); this.syncSaving.set(true);
    try {
      await this.sync.saveConfig(this.syncModel());
      this.syncMessage.set('Настройки семейной синхронизации сохранены.');
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      this.syncError.set(message || 'Не удалось сохранить настройки синхронизации. Проверьте адрес, ключ и идентификатор семьи.');
    } finally { this.syncSaving.set(false); }
  }
}
