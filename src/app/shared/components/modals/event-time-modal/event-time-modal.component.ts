import { Component, inject, input, output, signal } from '@angular/core';
import { disabled, form, FormField, min, required } from '@angular/forms/signals';
import { IonButton, IonContent, IonHeader, IonModal, IonTitle, IonToolbar } from '@ionic/angular';
import { isAnyTrackerEvent, type AnyTrackerEvent, type BottleContent, type BreastSide, type DiaperState } from '../../../../core/models/tracker.models';
import { BOTTLE_CONTENT_OPTIONS } from '../../../../core/services/bottle-preferences.service';
import { StorageService } from '../../../../core/services/storage.service';
import { RussianSheetDirective } from '../russian-sheet.directive';

function localTimestamp(value: string): string {
  const date = new Date(value);
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
}

const optionalNumber = (raw: string) => raw.trim() ? Number(raw.trim().replace(',', '.')) : undefined;

function eventFields(event: AnyTrackerEvent | null) {
  return {
    startTime: event ? localTimestamp(event.startTime) : '',
    endTime: event?.endTime ? localTimestamp(event.endTime) : '',
    note: event?.note ?? '',
    sleepType: event?.type === 'sleep' && event.isNightSleep ? 'night' : 'day',
    leftMinutes: event?.type === 'breastfeeding' ? Math.round(event.leftDurationSec / 60) : 0,
    rightMinutes: event?.type === 'breastfeeding' ? Math.round(event.rightDurationSec / 60) : 0,
    lastSide: (event?.type === 'breastfeeding' ? event.lastSide : 'left') as BreastSide,
    bottleContent: (event?.type === 'bottle' ? event.content : 'formula') as BottleContent,
    volumeMl: event?.type === 'bottle' || event?.type === 'pumping' ? event.volumeMl : null,
    food: event?.type === 'solids' ? event.food : '',
    amountGrams: event?.type === 'solids' ? event.amountGrams ?? null : null,
    pumpingSide: (event?.type === 'pumping' ? event.side : 'both') as BreastSide | 'both',
    diaperState: (event?.type === 'diaper' ? event.state : 'wet') as DiaperState,
    weightKg: event?.type === 'growth' ? String(event.weightKg ?? '') : '',
    heightCm: event?.type === 'growth' ? String(event.heightCm ?? '') : '',
    headCm: event?.type === 'growth' ? String(event.headCm ?? '') : '',
  };
}

@Component({
  selector: 'app-event-time-modal',
  imports: [IonModal, IonHeader, IonToolbar, IonTitle, IonContent, IonButton, FormField, RussianSheetDirective],
  template: `
    <ion-modal appRussianSheet aria-label="Редактировать событие" [isOpen]="event() !== null" [breakpoints]="[0, 0.55, 0.9]" [initialBreakpoint]="0.9" [expandToScroll]="false" [backdropDismiss]="!pending()" [canDismiss]="!pending()" (willPresent)="prepare()" (didDismiss)="closed.emit()">
      <ng-template>
        <ion-header><ion-toolbar><ion-title>Редактировать событие</ion-title><ion-button slot="end" fill="clear" [disabled]="pending()" (click)="closed.emit()">Закрыть</ion-button></ion-toolbar></ion-header>
        <ion-content class="sheet-content">
          <form class="panel" (submit)="$event.preventDefault(); save()" novalidate>
            <label>{{ event()?.endTime ? 'Начало' : 'Время события' }}<input type="datetime-local" step="60" [formField]="timeForm.startTime"></label>
            @if (event()?.endTime && event()?.type !== 'breastfeeding') {
              <label>Окончание<input type="datetime-local" step="60" [formField]="timeForm.endTime"></label>
            }
            @switch (event()?.type) {
              @case ('sleep') {
                <label>Тип сна<select [formField]="timeForm.sleepType"><option value="day">Дневной сон</option><option value="night">Ночной сон</option></select></label>
              }
              @case ('breastfeeding') {
                <label>Левая грудь, минут<input type="number" step="1" [formField]="timeForm.leftMinutes"></label>
                <label>Правая грудь, минут<input type="number" step="1" [formField]="timeForm.rightMinutes"></label>
                <label>Последняя грудь<select [formField]="timeForm.lastSide"><option value="left">Левая</option><option value="right">Правая</option></select></label>
                <p>Если изменить начало или длительность, окончание пересчитается: начало плюс время у обеих грудей, без пауз.</p>
              }
              @case ('bottle') {
                <label>Содержимое<select [formField]="timeForm.bottleContent">
                  @for (option of bottleContentOptions; track option.id) { <option [value]="option.id">{{ option.label }}</option> }
                </select></label>
                <label>Объём, мл<input type="number" [formField]="timeForm.volumeMl"></label>
              }
              @case ('solids') {
                <label>Продукт<input [formField]="timeForm.food"></label>
                <label>Количество, г<input type="number" step="any" [formField]="timeForm.amountGrams"></label>
              }
              @case ('pumping') {
                <label>Грудь<select [formField]="timeForm.pumpingSide"><option value="left">Левая</option><option value="right">Правая</option><option value="both">Обе</option></select></label>
                <label>Объём, мл<input type="number" step="any" [formField]="timeForm.volumeMl"></label>
              }
              @case ('diaper') {
                <label>Тип подгузника<select [formField]="timeForm.diaperState"><option value="wet">Мокрый</option><option value="dirty">Грязный</option><option value="mixed">Смешанный</option></select></label>
              }
              @case ('growth') {
                <label>Вес, кг<input type="text" inputmode="decimal" [formField]="timeForm.weightKg"></label>
                <label>Рост, см<input type="text" inputmode="decimal" [formField]="timeForm.heightCm"></label>
                <label>Окружность головы, см<input type="text" inputmode="decimal" [formField]="timeForm.headCm"></label>
              }
            }
            <label>Заметка<textarea rows="2" [formField]="timeForm.note"></textarea></label>
            @if (error()) { <p class="error" role="alert">{{ error() }}</p> }
            <ion-button type="button" expand="block" [disabled]="pending()" (click)="save()">{{ pending() ? 'Сохраняем…' : 'Сохранить изменения' }}</ion-button>
          </form>
        </ion-content>
      </ng-template>
    </ion-modal>`,
  styles: [`.sheet-content{--padding-bottom:24px}.panel{padding:20px 18px;display:grid;gap:16px}label{display:grid;gap:8px;font-weight:600}input,select,textarea{box-sizing:border-box;min-width:0;width:100%;font:inherit;padding:13px;border-radius:12px;border:1px solid var(--ion-color-medium);background:var(--ion-background-color);color:var(--ion-text-color);min-height:52px}p{margin:0}.error{color:var(--ion-color-danger)}ion-button{min-height:52px}`],
})
export class EventTimeModalComponent {
  readonly event = input<AnyTrackerEvent | null>(null);
  readonly closed = output<void>();
  private readonly storage = inject(StorageService);
  readonly pending = signal(false);
  readonly error = signal('');
  readonly bottleContentOptions = BOTTLE_CONTENT_OPTIONS;
  readonly timeModel = signal(eventFields(null));
  readonly timeForm = form(this.timeModel, path => {
    disabled(path, { when: this.pending });
    required(path.startTime); min(path.leftMinutes, 0); min(path.rightMinutes, 0);
  });

  prepare(): void {
    this.timeForm().reset(eventFields(this.event()));
    this.error.set('');
  }

  async save(): Promise<void> {
    const event = this.event();
    if (!event || this.pending()) return;
    const value = this.timeModel();
    const initial = eventFields(event);
    const changedStart = value.startTime !== initial.startTime;
    const changedEnd = value.endTime !== initial.endTime;
    const start = Date.parse(changedStart ? value.startTime : event.startTime);
    const changedLeft = value.leftMinutes !== initial.leftMinutes;
    const changedRight = value.rightMinutes !== initial.rightMinutes;
    const changedBreastTiming = event.type === 'breastfeeding' && (changedStart || changedLeft || changedRight);
    const left = event.type === 'breastfeeding' && !changedLeft ? event.leftDurationSec : Math.round(Number(value.leftMinutes)) * 60;
    const right = event.type === 'breastfeeding' && !changedRight ? event.rightDurationSec : Math.round(Number(value.rightMinutes)) * 60;
    if (changedBreastTiming && (!Number.isFinite(left) || !Number.isFinite(right) || value.leftMinutes < 0 || value.rightMinutes < 0 || left + right <= 0)) {
      this.error.set('Укажите неотрицательное время у каждой груди; сумма должна быть больше нуля.'); return;
    }
    const end = changedBreastTiming ? start + (left + right) * 1000 : event.endTime ? Date.parse(changedEnd ? value.endTime : event.endTime) : null;
    if (!Number.isFinite(start) || (end !== null && !Number.isFinite(end))) {
      this.error.set('Укажите корректные дату и время.'); return;
    }
    if (end !== null && (changedStart || changedEnd || changedBreastTiming) && end <= start) {
      this.error.set('Окончание должно быть позже начала.'); return;
    }
    if (start > Date.now() || (end !== null && end > Date.now())) {
      this.error.set('Время не может быть в будущем.'); return;
    }
    this.pending.set(true);
    this.error.set('');
    try {
      await this.storage.update(data => {
        const index = data.events.findIndex(item => item.id === event.id);
        const current = data.events[index];
        if (!current) throw new Error('Запись уже удалена. Закройте окно и проверьте историю.');
        if (current.type !== event.type || current.updatedAt !== event.updatedAt) throw new Error('Запись уже изменена. Откройте её заново.');
        const base = {
          startTime: changedStart ? new Date(start).toISOString() : event.startTime,
          ...(end !== null ? { endTime: !changedEnd && !changedBreastTiming ? event.endTime : new Date(end).toISOString() } : {}),
          note: value.note === initial.note ? event.note : value.note.trim() || undefined,
        };
        let updated;
        switch (current.type) {
          case 'sleep': {
            const pauses = (changedStart || changedEnd) && current.pauses && end !== null ? current.pauses.flatMap(pause => {
              const from = Math.max(start, Date.parse(pause.startTime)), to = Math.min(end, Date.parse(pause.endTime));
              return to > from ? [{ startTime: new Date(from).toISOString(), endTime: new Date(to).toISOString() }] : [];
            }) : current.pauses;
            updated = { ...current, ...base, pauses, isNightSleep: value.sleepType === 'night' };
            break;
          }
          case 'breastfeeding': {
            let lastSide = value.lastSide;
            const changedSelectedSide = lastSide !== initial.lastSide || (lastSide === 'left' ? changedLeft : changedRight);
            if (changedSelectedSide && (lastSide === 'left' ? left : right) === 0 && left + right > 0) {
              lastSide = left > 0 ? 'left' : 'right';
            }
            updated = { ...current, ...base, leftDurationSec: left, rightDurationSec: right, lastSide };
            break;
          }
          case 'bottle':
            if (value.volumeMl === null || !Number.isFinite(value.volumeMl) || (value.volumeMl !== initial.volumeMl && (value.volumeMl < 5 || value.volumeMl > 500))) throw new Error('Объём должен быть от 5 до 500 мл.');
            updated = { ...current, ...base, content: value.bottleContent, volumeMl: value.volumeMl };
            break;
          case 'solids':
            if (!value.food.trim() || (value.amountGrams !== null && value.amountGrams <= 0)) throw new Error('Укажите продукт и, если нужно, положительное количество.');
            updated = { ...current, ...base, food: value.food === initial.food ? current.food : value.food.trim(), amountGrams: value.amountGrams ?? undefined };
            break;
          case 'pumping':
            if (value.volumeMl === null || value.volumeMl < 0) throw new Error('Укажите неотрицательный объём.');
            updated = { ...current, ...base, volumeMl: value.volumeMl, side: value.pumpingSide };
            break;
          case 'diaper':
            updated = { ...current, ...base, state: value.diaperState };
            break;
          case 'growth':
            updated = { ...current, ...base, weightKg: optionalNumber(value.weightKg), heightCm: optionalNumber(value.heightCm), headCm: optionalNumber(value.headCm) };
            if (!isAnyTrackerEvent(updated)) throw new Error('Укажите хотя бы одно измерение. Значения должны быть положительными числами.');
            break;
        }
        if (!isAnyTrackerEvent(updated)) throw new Error('Проверьте значения полей события.');
        if (JSON.stringify(updated) === JSON.stringify(current)) return data;
        const events = data.events.slice();
        events[index] = { ...updated, updatedAt: new Date().toISOString() };
        return { ...data, events };
      });
      this.closed.emit();
    } catch (reason) {
      this.error.set(reason instanceof Error ? reason.message : 'Не удалось сохранить изменения. Попробуйте ещё раз.');
    } finally {
      this.pending.set(false);
    }
  }
}
