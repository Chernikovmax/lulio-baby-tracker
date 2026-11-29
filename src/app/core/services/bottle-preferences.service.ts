import { Service, computed, resource, signal } from '@angular/core';
import { Preferences } from '@capacitor/preferences';
import type { BottleContent } from '../models/tracker.models';

const CONTENT_KEY = 'baby-tracker-bottle-content';
export const BOTTLE_CONTENT_OPTIONS = [
  { id: 'breast_milk', label: 'Грудное молоко' },
  { id: 'formula', label: 'Смесь' },
  { id: 'water', label: 'Вода' },
] as const satisfies readonly { id: BottleContent; label: string }[];

@Service()
export class BottlePreferencesService {
  private readonly stored = resource({
    loader: async (): Promise<BottleContent> => {
      const { value } = await Preferences.get({ key: CONTENT_KEY });
      return BOTTLE_CONTENT_OPTIONS.find(option => option.id === value)?.id ?? 'formula';
    },
  });
  readonly selected = computed(() => this.stored.hasValue() ? this.stored.value() : 'formula');
  readonly loading = this.stored.isLoading;
  readonly loadError = this.stored.error;
  readonly saving = signal(false);
  readonly error = signal('');

  retry(): void { this.stored.reload(); }

  async select(content: BottleContent): Promise<void> {
    if (this.loading() || this.loadError() || this.saving() || content === this.selected()) return;
    this.error.set('');
    this.saving.set(true);
    try {
      await Preferences.set({ key: CONTENT_KEY, value: content });
      this.stored.value.set(content);
    } catch {
      this.error.set('Не удалось сохранить выбор на устройстве. Попробуйте ещё раз.');
    } finally {
      this.saving.set(false);
    }
  }
}
