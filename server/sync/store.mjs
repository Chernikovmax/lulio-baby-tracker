import { Uint64 } from '@ydbjs/value/primitive';

// The driver also waits for discovery inside retryTransaction, under this signal.
export function ydbStore(client) {
  return {
    transaction: fn => client.retryTransaction({
      isolation: 'serializableReadWrite', signal: AbortSignal.timeout(12_000),
      idempotent: false, retry: { budget: 2 },
    }, tx => fn(new YdbTransaction(tx))),
  };
}

// Only these constants become YQL identifiers. Every value is a bound parameter.
const tables = { access: 'SyncAccess', state: 'SyncState', heads: 'SyncHeads', parts: 'SyncParts' };

class YdbTransaction {
  constructor(tx) { this.tx = tx; }

  async rows(yql, parameters) {
    const { resultSets } = await this.tx.execute(yql, parameters);
    if (resultSets.length !== 1 || resultSets[0].truncated) throw new Error('Incomplete result');
    return resultSets[0].rows;
  }

  async get(table, id) {
    const rows = await this.rows(`DECLARE $id AS Utf8;
      SELECT payload FROM ${tables[table]} WHERE id = $id;`, { id });
    return rows.length ? JSON.parse(rows[0].payload) : null;
  }

  async put(table, id, value) {
    const params = { id, payload: JSON.stringify(value) };
    if (table === 'parts') {
      await this.tx.execute(`DECLARE $id AS Utf8; DECLARE $payload AS Utf8; DECLARE $expires AS Uint64;
        UPSERT INTO SyncParts (id, payload, expires) VALUES ($id, $payload, $expires);`,
      { ...params, expires: new Uint64(BigInt(value.expires)) });
    } else {
      await this.tx.execute(`DECLARE $id AS Utf8; DECLARE $payload AS Utf8;
        UPSERT INTO ${tables[table]} (id, payload) VALUES ($id, $payload);`, params);
    }
  }

  // The primary key scan also sees orphaned rows with a corrupt change version.
  async scan(family, after) {
    const rows = await this.rows(`DECLARE $family AS Utf8;
      ${after === null ? '' : 'DECLARE $after AS Utf8;'}
      SELECT register_key, changed, payload FROM SyncEntries
      WHERE family = $family ${after === null ? '' : 'AND register_key > $after'}
      ORDER BY register_key LIMIT 64;`, { family, ...(after !== null && { after }) });
    return rows.map(row => ({ key: row.register_key, version: Number(row.changed), entry: JSON.parse(row.payload) }));
  }

  async current(family, keys) {
    const rows = await this.rows(`DECLARE $family AS Utf8; DECLARE $keys AS List<Utf8>;
      SELECT register_key, payload FROM SyncEntries
      WHERE family = $family AND register_key IN $keys;`, { family, keys });
    return new Map(rows.map(row => [row.register_key, JSON.parse(row.payload)]));
  }

  async changes(family, version, after, exclude) {
    // Read the old prefix before any UPSERT. The winning suffix belongs to a
    // strictly later version; the service appends it in the same transaction.
    const rows = await this.rows(`DECLARE $family AS Utf8; DECLARE $version AS Int64;
      ${after ? 'DECLARE $after AS Utf8;' : ''} DECLARE $exclude AS List<Utf8>;
      SELECT family, changed, register_key, payload FROM SyncEntries VIEW by_change
      WHERE family = $family AND ${after ? '(changed, register_key) > ($version, $after)' : 'changed > $version'}
        AND register_key NOT IN $exclude
      ORDER BY family, changed, register_key LIMIT 33;`,
    { family, version: BigInt(version), ...(after && { after }), exclude: exclude.length ? exclude : [''] });
    return rows.map(row => ({ key: row.register_key, version: Number(row.changed), entry: JSON.parse(row.payload) }));
  }

  async publish(family, winners) {
    // The SDK infers optional struct members from an array of plain objects.
    const rows = winners.map(({ key, entry, version }) => ({ family, register_key: key,
      changed: BigInt(version), payload: JSON.stringify(entry) }));
    await this.tx.execute(`DECLARE $rows AS List<Struct<changed:Int64?, family:Utf8?, payload:Utf8?, register_key:Utf8?>>;
      UPSERT INTO SyncEntries (family, register_key, changed, payload)
      SELECT Unwrap(family), Unwrap(register_key), Unwrap(changed), Unwrap(payload) FROM AS_TABLE($rows);`, { rows });
  }
}
