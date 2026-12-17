import { Component, inject, input, output, signal } from '@angular/core';
import { form, FormField, required } from '@angular/forms/signals';
import { IonAlert, IonButton, IonContent, IonHeader, IonModal, IonTitle, IonToolbar } from '@ionic/angular';
import { grams, growthMetrics, growthWarning } from '../../../../core/models/growth';
import type { GrowthEvent } from '../../../../core/models/tracker.models';
import { StorageService } from '../../../../core/services/storage.service';
import { localDateTime } from '../../../local-date-time';
import { RussianSheetDirective } from '../russian-sheet.directive';

function fields(event: GrowthEvent | null) {
  return {
    date: event ? localDateTime(new Date(event.startTime)) : localDateTime(),
    weightGrams: event?.weightKg === undefined ? '' : String(grams(event.weightKg)),
    heightCm: String(event?.heightCm ?? ''),
    headCm: String(event?.headCm ?? ''),
    chestCm: String(event?.chestCm ?? ''),
    note: event?.note ?? '',
  };
}

@Component({
  selector: 'app-growth-modal',
  imports: [IonAlert, IonButton, IonContent, IonHeader, IonModal, IonTitle, IonToolbar, FormField, RussianSheetDirective],
  template: `
    @let title = event() ? 'Изменить измерение' : 'Новое измерение';
    <ion-modal appRussianSheet aria-label="Измерение малыша" [isOpen]="isOpen()" [breakpoints]="[0, 0.55, 0.9]" [initialBreakpoint]="0.9" [expandToScroll]="false" [canDismiss]="!pending()" (willPresent)="prepare()" (didDismiss)="closed.emit()">
      <ng-template>
        <ion-header><ion-toolbar><ion-title>{{ title }}</ion-title><ion-button slot="end" fill="clear" [disabled]="pending()" (click)="closed.emit()">Закрыть</ion-button></ion-toolbar></ion-header>
        <ion-content>
          <form (submit)="$event.preventDefault(); save()" novalidate>
            <p id="growth-hint">Заполните хотя бы один показатель. Вес укажите в целых граммах, например 7290.</p>
            <label for="growth-date">Дата и время измерения</label>
            <input id="growth-date" type="datetime-local" step="60" [formField]="growthForm.date" [readOnly]="pending()">
            <label for="growth-weight">Вес, г</label>
            <input id="growth-weight" type="text" inputmode="numeric" [formField]="growthForm.weightGrams" aria-describedby="growth-hint" [readOnly]="pending()">
            <label for="growth-height">Рост, см</label>
            <input id="growth-height" type="text" inputmode="decimal" [formField]="growthForm.heightCm" [readOnly]="pending()">
            <label for="growth-head">Окружность головы, см</label>
            <input id="growth-head" type="text" inputmode="decimal" [formField]="growthForm.headCm" [readOnly]="pending()">
            <label for="growth-chest">Обхват в груди, см</label>
            <input id="growth-chest" type="text" inputmode="decimal" [formField]="growthForm.chestCm" [readOnly]="pending()">
            <label for="growth-note">Заметка</label>
            <textarea id="growth-note" rows="2" [formField]="growthForm.note" [readOnly]="pending()"></textarea>
            @if (error()) { <p class="error" role="alert">{{ error() }}</p> }
            <ion-button type="submit" expand="block" [disabled]="pending()">{{ pending() ? 'Сохранение…' : event() ? 'Сохранить изменения' : 'Сохранить измерение' }}</ion-button>
            @if (event()) {
              <ion-button type="button" color="danger" fill="outline" expand="block" [disabled]="pending()" (click)="deleting.set(true)">Удалить измерение</ion-button>
            }
          </form>
        </ion-content>
      </ng-template>
    </ion-modal>
    <ion-alert [isOpen]="deleting()" header="Удалить измерение?" message="Все показатели и заметка этой записи будут удалены."
      [buttons]="deleteButtons" (didDismiss)="onDeleteDismiss($event.detail.role)" />
    <ion-alert [isOpen]="!!warning()" header="Значения выросли более чем вдвое" [message]="warning()"
      [buttons]="warningButtons" (didDismiss)="onWarningDismiss($event.detail.role)" />`,
  styles: [`form{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;padding:20px 18px 32px}p{margin:0 0 8px;color:var(--ion-color-medium)}label{font-weight:600}input,textarea{font:inherit;min-height:52px;padding:12px;color:var(--ion-text-color);background:var(--ion-background-color);border:1px solid var(--ion-color-medium);border-radius:12px;box-sizing:border-box;width:100%;min-width:0}input:focus-visible,textarea:focus-visible{outline:2px solid var(--ion-color-primary);outline-offset:3px}.error{color:var(--ion-color-danger)}ion-button{min-height:52px;margin-top:12px}`],
})
export class GrowthModalComponent {
  readonly isOpen = input(false);
  readonly event = input<GrowthEvent | null>(null);
  readonly closed = output<void>();
  private readonly storage = inject(StorageService);
  readonly model = signal(fields(null));
  readonly growthForm = form(this.model, path => required(path.date));
  readonly pending = signal(false);
  readonly error = signal('');
  readonly warning = signal('');
  readonly deleting = signal(false);
  readonly deleteButtons = [{ text: 'Отмена', role: 'cancel' }, { text: 'Удалить', role: 'destructive' }];
  readonly warningButtons = [{ text: 'Исправить', role: 'cancel' }, { text: 'Всё равно сохранить', role: 'confirm' }];

  prepare(): void {
    this.growthForm().reset(fields(this.event()));
    this.error.set('');
  }

  async onWarningDismiss(role?: string): Promise<void> {
    const warning = this.warning();
    this.warning.set('');
    if (role === 'confirm' && warning) await this.save(warning);
  }

  async onDeleteDismiss(role?: string): Promise<void> {
    this.deleting.set(false);
    if (role === 'destructive' && this.event()) await this.persist(null);
  }

  async save(confirmed = ''): Promise<void> {
    if (this.pending() || this.warning()) return;
    this.error.set('');
    const original = this.event();
    const value = this.model();
    const initial = fields(original);
    const time = new Date(value.date);
    if (!Number.isFinite(time.getTime()) || time.getTime() > Date.now() || localDateTime(time) !== value.date) {
      this.error.set('Укажите корректные дату и время не в будущем.'); return;
    }
    const startTime = original && value.date === initial.date ? original.startTime : time.toISOString();
    const next: GrowthEvent = {
      ...original, id: original?.id ?? crypto.randomUUID(), type: 'growth', startTime, updatedAt: new Date().toISOString(),
      note: value.note === initial.note ? original?.note : value.note.trim() || undefined,
    };
    for (const { key, label } of growthMetrics) {
      const field = key === 'weightKg' ? 'weightGrams' : key;
      const raw = value[field].trim();
      if (raw === initial[field]) continue;
      if (!raw) { delete next[key]; continue; }
      const number = Number(raw.replace(',', '.'));
      if (key === 'weightKg') {
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(number) || number <= 0) {
          this.error.set('Укажите вес в целых граммах больше нуля.'); return;
        }
        next.weightKg = number / 1000;
      } else {
        if (!/^\d+(?:[.,]\d+)?$/.test(raw) || !Number.isFinite(number) || number <= 0) {
          this.error.set(`${label}: укажите положительное число в сантиметрах.`); return;
        }
        next[key] = number;
      }
    }
    if (!growthMetrics.some(({ key }) => next[key] !== undefined)) {
      this.error.set('Заполните хотя бы один показатель.'); return;
    }
    await this.persist(next, confirmed);
  }

  private async persist(next: GrowthEvent | null, confirmed = ''): Promise<void> {
    if (this.pending()) return;
    const original = this.event();
    this.pending.set(true);
    this.error.set('');
    try {
      await this.storage.update(data => {
        const index = original ? data.events.findIndex(item => item.id === original.id) : -1;
        if (original) {
          const current = data.events[index];
          if (!current) throw new Error('Измерение уже удалено. Закройте окно и проверьте историю.');
          if (current.type !== 'growth' || current.updatedAt !== original.updatedAt) throw new Error('Измерение уже изменено. Откройте его заново.');
        }
        if (!next) return { ...data, events: data.events.filter((_, i) => i !== index) };
        if (original && next.startTime === original.startTime && next.note === original.note &&
          growthMetrics.every(({ key }) => next[key] === original[key])) return data;
        const warning = growthWarning(data.events, next, original);
        if (warning && warning !== confirmed) {
          this.warning.set(warning);
          return data;
        }
        if (!original) return { ...data, events: [...data.events, next] };
        const events = data.events.slice();
        events[index] = next;
        return { ...data, events };
      });
      if (!this.warning()) this.closed.emit();
    } catch (reason) {
      this.error.set(reason instanceof Error ? reason.message : 'Не удалось изменить измерения. Попробуйте ещё раз.');
    } finally { this.pending.set(false); }
  }
}
