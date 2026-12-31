import { ASSISTANT_UUID, sleepCycleId, type SleepCycle } from '../models/sleep-assistant.models';
import { isRecord } from '../models/tracker.models';
import { isSyncEntries, type SyncDocument, type SyncResponse } from '../models/sync.models';
import { YANDEX_TEST_ENDPOINTS } from './yandex-endpoints';

type Entries = SyncDocument['entries'];
type Mode = 'writable' | 'readOnly';
interface Policy { scope: string; epoch: string; mode: Mode }
export interface YandexSession extends Policy {
  access: string; refresh: string; accessUntil: number; refreshUntil: number; cycles: Record<string, string>;
}
export interface Snapshot extends Policy, SyncResponse {}
const utf8 = new TextEncoder();
const bytes = (text: string) => utf8.encode(text).length;
const requestLimit = 192 * 1024;
const responseLimit = 96 * 1024;
export const uuid = (s: unknown): s is string => typeof s === 'string' && ASSISTANT_UUID.test(s) && s[14] === '4';
const credential = (s: unknown): s is string => typeof s === 'string' && uuid(s.slice(0, 36)) && /^\.[\w-]{43}$/.test(s.slice(36));
const mode = (s: unknown) => s === 'writable' || s === 'readOnly';
export class ExchangeFailure extends Error {
  constructor(readonly code: string, readonly retryAfter = 0) { super(code); }
}
export function ensure(condition: unknown, code = 'invalid'): asserts condition {
  if (!condition) throw new ExchangeFailure(code);
}
export function approved(endpoint: string): boolean {
  if (!YANDEX_TEST_ENDPOINTS.includes(endpoint) || /[?#]/.test(endpoint)) return false;
  try {
    const url = new URL(endpoint);
    return url.href === endpoint && url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
  return isRecord(a) && isRecord(b) && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
}
export function hasTransferCredential(text: string): boolean {
  return /(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|sb_(?:secret|publishable)_|bearer\s|[\da-f-]{36}\.[\w-]{43})/i.test(text);
}
export function validCycles(v: unknown): v is Record<string, string> {
  return isRecord(v) && Object.entries(v).every(([anchor, id]) => /^(sleep|wake):.+$/.test(anchor) &&
    typeof id === 'string' && ASSISTANT_UUID.test(id)) && new Set(Object.values(v)).size === Object.keys(v).length;
}
const fields: Record<string, string[]> = {
  sleep: ['isNightSleep', 'pauses', 'tags'], breastfeeding: ['leftDurationSec', 'rightDurationSec', 'lastSide'],
  bottle: ['content', 'volumeMl'], solids: ['food', 'amountGrams'], pumping: ['volumeMl', 'side'],
  diaper: ['state'], growth: ['weightKg', 'heightCm', 'headCm', 'chestCm'],
  sleepTimer: ['id', 'startedAt', 'isNightSleep', 'pausedAt', 'pauses'],
  breastTimer: ['startedAt', 'activeSide', 'currentSideStartedAt', 'pausedAt', 'accumulatedLeftSec', 'accumulatedRightSec', 'lastActiveSide'],
};
export function validateEntries(entries: unknown, scope: string): asserts entries is Entries {
  ensure(isSyncEntries(entries));
  for (const [key, entry] of Object.entries(entries)) {
    ensure(Object.keys(entry).length === 3 && !/[\u0000-\u001f\ud800-\udfff]/u.test(key));
    ensure(bytes(key) <= 256 && bytes(JSON.stringify(entry)) <= 16384, 'size');
    const item = entry.value as Record<string, unknown> | null;
    if (!item) continue;
    if (/^(preparation|suppression):/.test(key)) ensure(item['scope'] === scope, 'scope');
    const allowed = key.startsWith('event:') ? ['id', 'type', 'startTime', 'endTime', 'note', 'updatedAt', ...fields[String(item['type'])]] : fields[key];
    if (allowed) ensure(Object.keys(item).every(name => allowed.includes(name)));
    if (Array.isArray(item['pauses'])) ensure(item['pauses'].every(pause => Object.keys(pause).length === 2));
  }
}

/** Preserve observed anchors for reverse transfer, including subsequently deleted cycles. */
export async function cycleMap(entries: Entries, scope: string, known: Record<string, string>): Promise<Record<string, string>> {
  const result = { ...known };
  for (const [key, entry] of Object.entries(entries)) {
    if (!/^(preparation|suppression):/.test(key) || !entry.value) continue;
    const { anchorId, id } = entry.value as SleepCycle;
    ensure((result[anchorId] ?? await sleepCycleId(scope, anchorId)) === id, 'cycle');
    result[anchorId] = id;
  }
  ensure(validCycles(result), 'cycle');
  return result;
}

async function post(endpoint: string, token: string, body: object): Promise<Record<string, unknown>> {
  ensure(approved(endpoint), 'endpoint');
  ensure(credential(token), 'unauthorized');
  const text = JSON.stringify(body);
  ensure(bytes(text) <= requestLimit, 'size');
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 20000);
  try {
    const response = await fetch(endpoint, { method: 'POST', body: text, cache: 'no-store', redirect: 'error',
      credentials: 'omit', referrerPolicy: 'no-referrer', signal: abort.signal,
      headers: { 'Content-Type': 'application/json', 'X-Lulio-Device-Authorization': token } });
    if (response.status === 423) throw new ExchangeFailure('budget-paused');
    const retry = Number(response.headers.get('Retry-After'));
    if (response.status === 429 || response.status === 503) throw new ExchangeFailure('offline',
      Number.isSafeInteger(retry) && retry > 0 ? retry * 1000 : 0);
    const reader = response.body?.getReader();
    ensure(reader);
    let length = 0, raw = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > responseLimit) { abort.abort(); throw new ExchangeFailure('size'); }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
    const data: unknown = JSON.parse(raw);
    ensure(isRecord(data) && JSON.stringify(data) === raw);
    if (response.status === 401) throw new ExchangeFailure(data['error'] === 'expired' ? 'expired' : 'unauthorized');
    if (response.status === 409) {
      const code = data['error'];
      ensure(typeof code === 'string' && ['restart','incomplete','stale','read-only','cursor','scope','cycle','duplicate','conflict','exhausted'].includes(code));
      throw new ExchangeFailure(code);
    }
    ensure(response.status === 200, response.status === 413 ? 'size' : 'invalid');
    return data;
  } catch (error) {
    if (error instanceof ExchangeFailure) throw error;
    throw new ExchangeFailure(error instanceof SyntaxError ? 'invalid' : 'offline');
  } finally { clearTimeout(timeout); }
}

// Activation and refresh consume their credentials. Never replay an ambiguous response.
export async function issue(endpoint: string, token: string, previous?: YandexSession): Promise<YandexSession> {
  const data = await post(endpoint, token, { op: previous ? 'refresh' : 'activate' });
  const { access, refresh, accessUntil, refreshUntil, scope, cycles, epoch, mode: state } = data;
  ensure(Object.keys(data).length === 8 && credential(access) && credential(refresh) && access !== refresh &&
    access.slice(0, 36) === token.slice(0, 36) && refresh.slice(0, 36) === token.slice(0, 36) &&
    Number.isSafeInteger(accessUntil) && Number.isSafeInteger(refreshUntil) && Number(refreshUntil) > Number(accessUntil) &&
    uuid(scope) && uuid(epoch) && mode(state) && validCycles(cycles) && bytes(JSON.stringify(cycles)) <= 48 * 1024);
  if (previous) ensure(scope === previous.scope && same(cycles, previous.cycles) && previous.access !== access && previous.refresh !== refresh, 'scope');
  return data as unknown as YandexSession;
}

async function digest(entries: Entries): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', utf8.encode(JSON.stringify(entries)));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function partsFor(entries: Entries, envelope: object): Entries[] {
  const parts: Entries[] = [];
  const overhead = bytes(JSON.stringify({ ...envelope, op: 'stage', index: 0, manifest: Array(8).fill('0'.repeat(43)), entries: {} }));
  let size = overhead, count = 0;
  for (const [key, entry] of Object.entries(entries)) {
    const cost = bytes(JSON.stringify(key)) + bytes(JSON.stringify(entry)) + 2;
    if (!count || count === 128 || size + cost > requestLimit) {
      ensure(parts.length < 8, 'size');
      parts.push({}); size = overhead; count = 0;
    }
    parts[parts.length - 1][key] = entry;
    count++; size += cost;
  }
  return parts;
}

/** Caller holds the installation-wide exchange lock, not the diary lock. */
export async function exchange(endpoint: string, session: YandexSession, epoch: string | null, since: number,
  entries: Entries, rotate: (session: YandexSession) => Promise<void>): Promise<Snapshot> {
  const scope = session.scope;
  validateEntries(entries, scope);
  const count = Object.keys(entries).length;
  ensure(uuid(scope) && Number.isSafeInteger(since) && since >= 0 && (uuid(epoch) || (!count && epoch === null)));
  const base = { scope, epoch, since };
  const direct = { ...base, op: 'exchange', entries };
  const parts = count > 128 || bytes(JSON.stringify(direct)) > requestLimit ? partsFor(entries, base) : [];
  const manifest = await Promise.all(parts.map(digest));
  let refreshed = false, staged = false, retries = 0, restarts = 0;
  async function send(body: object) {
    for (;;) {
      try { return await post(endpoint, session.access, body); }
      catch (error) {
        if (!(error instanceof ExchangeFailure) || error.code !== 'offline' || retries >= 2 || error.retryAfter > 60000) throw error;
        const wait = Math.max(error.retryAfter, 500 * 2 ** retries++ + Math.random() * 250);
        await new Promise(resolve => setTimeout(resolve, wait));
      }
    }
  }
  for (;;) {
    try {
      if (!staged) {
        for (const [index, part] of parts.entries()) {
          const ack = await send({ ...base, op: 'stage', manifest, index, entries: part });
          ensure(ack['staged'] === index && Number.isSafeInteger(ack['expires']) && Object.keys(ack).length === 2);
        }
        staged = true;
      }
      let page = await send(parts.length ? { ...base, op: 'commit', manifest } : direct);
      const version = page['version'], state = page['mode'], generation = page['epoch'];
      ensure(typeof version === 'number' && Number.isSafeInteger(version) && version >= since && mode(state) && uuid(generation));
      if (epoch) ensure(state === 'writable' && generation === epoch, 'stale');
      const accumulated: Entries = {};
      const continuations = new Set<string>();
      let total = 0;
      for (;;) {
        const { entries: rows, next } = page;
        ensure(Object.keys(page).length === 7 && page['scope'] === scope && page['mode'] === state && page['epoch'] === generation &&
          page['version'] === version && page['confirmation'] === 'primary-only');
        validateEntries(rows, scope);
        const keys = Object.keys(rows);
        ensure(keys.length <= 32 && (version === since ? !keys.length && next === null : keys.length > 0));
        total += bytes(JSON.stringify(rows));
        ensure(total <= 8 * 1024 * 1024, 'size');
        for (const key of keys) {
          ensure(!Object.hasOwn(accumulated, key), 'duplicate');
          accumulated[key] = rows[key];
        }
        if (next === null) return { scope, epoch: generation, mode: state, version, entries: accumulated };
        ensure(typeof next === 'string' && next.length > 0 && next.length <= 4096 && !continuations.has(next));
        continuations.add(next);
        page = await send({ op: 'page', next });
      }
    } catch (error) {
      if (!(error instanceof ExchangeFailure)) throw error;
      if (error.code === 'expired' && !refreshed) {
        refreshed = true;
        session = await issue(endpoint, session.refresh, session);
        await rotate(session);
        if (epoch) ensure(session.mode === 'writable' && session.epoch === epoch, 'stale');
        continue;
      }
      if (!['restart', 'incomplete'].includes(error.code) || ++restarts > 2) throw error;
      if (error.code === 'incomplete') staged = false;
    }
  }
}
