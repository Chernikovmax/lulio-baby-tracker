import { Service } from '@angular/core';
import { ExchangeFailure } from './yandex-transport';

interface Envelope { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; cipher: ArrayBuffer }

/** Origin-private storage shared by the two Android WebViews. A non-exportable key
 * does not defend against hostile same-origin scripts or clearing the browser. */
@Service()
export class YandexVault {
  private async transact(id: string, value?: Envelope | null): Promise<Envelope | undefined> {
    return new Promise((resolve, reject) => {
      const failed = () => reject(new ExchangeFailure('vault'));
      const open = indexedDB.open('lulio-family-v1', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('private');
      open.onerror = open.onblocked = failed;
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction('private', value === undefined ? 'readonly' : 'readwrite');
          const store = tx.objectStore('private');
          const read = value === undefined ? store.get(id) : undefined;
          if (value === null) store.delete(id);
          else if (value) store.put(value, id);
          tx.oncomplete = () => resolve(read?.result);
          tx.onabort = failed;
        } catch { failed(); } finally { db.close(); }
      };
    });
  }

  async save(id: string, data: unknown): Promise<void> {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id) },
      key, new TextEncoder().encode(JSON.stringify(data)));
    await this.transact(id, { key, iv, cipher });
  }

  async load<T>(id: string): Promise<T> {
    try {
      const record = await this.transact(id);
      if (!record) throw new ExchangeFailure('vault');
      const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv, additionalData: new TextEncoder().encode(id) },
        record.key, record.cipher);
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch { throw new ExchangeFailure('vault'); }
  }

  async forgetSession(id: string): Promise<void> { await this.transact(`session:${id}`, null); }
}
