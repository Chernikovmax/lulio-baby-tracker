import { DatabaseSync } from 'node:sqlite';

// No network, IAM, production configuration or alternate runtime path. A single
// SQLite connection serializes transactions; this does not simulate YDB aborts.
export function local(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE documents (kind TEXT, id TEXT, payload TEXT, PRIMARY KEY(kind, id));
    CREATE TABLE journal (family TEXT, k TEXT, v INTEGER, payload TEXT, PRIMARY KEY(family, k));`);
  const tx = {
    get(table, id) {
      const row = db.prepare('SELECT payload FROM documents WHERE kind=? AND id=?').get(table, id);
      return row ? JSON.parse(row.payload) : null;
    },
    put(table, id, value) {
      db.prepare('INSERT OR REPLACE INTO documents VALUES (?, ?, ?)').run(table, id, JSON.stringify(value));
    },
    scan(family, after) {
      return db.prepare('SELECT k, v, payload FROM journal WHERE family=? AND (? IS NULL OR k>?) ORDER BY k LIMIT 64')
        .all(family, after, after).map(row => ({ key: row.k, version: row.v, entry: JSON.parse(row.payload) }));
    },
    current(family, keys) {
      const rows = db.prepare('SELECT k, payload FROM journal WHERE family=? AND k IN (SELECT value FROM json_each(?))')
        .all(family, JSON.stringify(keys));
      return new Map(rows.map(row => [row.k, JSON.parse(row.payload)]));
    },
    changes(family, version, after, exclude) {
      return db.prepare(`SELECT k, v, payload FROM journal WHERE family=? AND (v>? OR (?!='' AND v=? AND k>?))
        AND k NOT IN (SELECT value FROM json_each(?)) ORDER BY v, k LIMIT 33`)
        .all(family, version, after, version, after, JSON.stringify(exclude))
        .map(row => ({ key: row.k, version: row.v, entry: JSON.parse(row.payload) }));
    },
    publish(family, rows) {
      const write = db.prepare('INSERT OR REPLACE INTO journal VALUES (?, ?, ?, ?)');
      for (const { key, version, entry } of rows) write.run(family, key, version, JSON.stringify(entry));
    },
  };
  let tail = Promise.resolve();
  return {
    db,
    transaction(fn) {
      const result = tail.then(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const value = await fn(tx);
          db.exec('COMMIT');
          return value;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      });
      tail = result.catch(() => {});
      return result;
    },
  };
}
