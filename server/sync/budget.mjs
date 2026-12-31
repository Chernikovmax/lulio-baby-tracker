import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// Offline rehearsal only. Never use a Function's local filesystem as a shared ledger.
const dimensions = ['calls', 'compute', 'ru', 'storage', 'egress', 'logs', 'metrics'];
const month = time => new Date(time).toISOString().slice(0, 7);
const amount = n => Number.isSafeInteger(n) && n >= 0;

function forecast(sample, state, now) {
  const time = sample?.observedAt;
  if (!amount(time) || time > now || now - time > 60_000 || time < state.observedAt ||
      month(time) !== month(now) || !sample.bounds || Object.keys(sample.bounds).length !== dimensions.length) return;
  const warning = [], stop = [], reserved = {}, used = {};
  for (const key of dimensions) {
    const line = sample.bounds[key];
    if (!line) return;
    const { allowance, shared, reserve, consumed, lag, ongoing, maximum } = line;
    if (![allowance, shared, reserve, consumed, lag, ongoing, maximum].every(amount) ||
        !reserve || !maximum || (key === 'storage' && !ongoing)) return;
    const available = allowance - shared - reserve;
    used[key] = Math.max(consumed, state.used[key] ?? 0);
    // Do not refund failed calls or assume that delayed readings include our reservations.
    reserved[key] = (state.reserved[key] ?? 0) + maximum;
    const projected = used[key] + reserved[key] + lag + ongoing;
    if (available <= 0 || !Number.isSafeInteger(projected * 10) || !Number.isSafeInteger(available * 9)) return;
    if (projected * 10 >= available * 7) warning.push(key);
    if (projected * 10 >= available * 9) stop.push(key);
  }
  return { warning, stop, reserved, used };
}

function initial(period) {
  return { period, observedAt: 0, reserved: {}, used: {}, acknowledged: [], pause: 'initial', ticket: randomUUID() };
}

// One local file per simulated billing account, shared by both devices and the operator.
export class LocalBudget {
  #db;
  constructor(path) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notices (ticket TEXT PRIMARY KEY, detail TEXT NOT NULL);`);
    this.#db.prepare('INSERT OR IGNORE INTO budget VALUES(1, ?)').run(JSON.stringify(initial(month(Date.now()))));
  }

  close() { this.#db.close(); }

  #read() { return JSON.parse(this.#db.prepare('SELECT state FROM budget WHERE id=1').get().state); }

  inspect() {
    const notices = this.#db.prepare('SELECT detail FROM notices ORDER BY rowid').all().map(row => JSON.parse(row.detail));
    return { state: this.#read(), notices };
  }

  reserve(sample) { return this.#decide(sample, null); }

  resume(sample, ticket) {
    if (!ticket) return false;
    return this.#decide(sample, ticket);
  }

  #decide(sample, ticket) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now(), period = month(now);
      let state = this.#read();
      const resuming = ticket !== null;
      if (state.undelivered && resuming && ticket === state.ticket) {
        this.#db.prepare('INSERT INTO notices VALUES(?, ?)').run(ticket, JSON.stringify(state.undelivered));
        delete state.undelivered;
      }
      if (resuming ? !state.pause || ticket !== state.ticket || sample?.observedAt <= state.observedAt : state.pause) {
        this.#db.exec('ROLLBACK');
        return false;
      }
      const changed = state.period !== period;
      if (changed && resuming && period > state.period) state = initial(period);
      const next = state.period === period ? forecast(sample, state, now) : undefined;
      if (resuming && !changed) {
        state.acknowledged = [...new Set([...state.acknowledged, ...(state.warning ?? [])])];
      }
      if (next) {
        state.observedAt = sample.observedAt;
        state.used = next.used;
      }
      const warning = next?.warning.filter(k => !state.acknowledged.includes(k)) ?? [];
      const pause = state.period !== period ? 'month' : !next ? 'unknown' : next.stop.length ? 'limit' : warning.length ? 'warning' : null;
      if (pause) {
        const id = randomUUID();
        const notice = { ticket: id, at: now, period, pause, warning, stop: next?.stop ?? [] };
        Object.assign(state, { pause, ticket: id, warning });
        try {
          this.#db.prepare('INSERT INTO notices VALUES(?, ?)').run(id, JSON.stringify(notice));
        } catch {
          // Keep the stop and the undelivered warning together if the journal alone failed.
          state.undelivered = notice;
        }
      } else {
        Object.assign(state, { pause: null, ticket: null, warning: [] });
        if (!resuming) state.reserved = next.reserved;
      }
      this.#db.prepare('UPDATE budget SET state=? WHERE id=1').run(JSON.stringify(state));
      this.#db.exec('COMMIT');
      return !pause;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}
