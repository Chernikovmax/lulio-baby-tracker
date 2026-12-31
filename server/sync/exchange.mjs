import { createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { newerEntry } from '../../src/app/core/models/sync.models.ts';
import { check, digest, minute } from './auth.mjs';
import { responseLimit } from './http.mjs';
import { registers } from './registers.mjs';

function sign(ctx, payload) {
  return createHmac('sha256', ctx.session.pageKey).update(payload).digest('base64url');
}

function resume(ctx, next, version) {
  const [payload, tag, ...extra] = next.split('.');
  check(!extra.length && /^[\w-]{43}$/.test(tag) && timingSafeEqual(Buffer.from(tag), Buffer.from(sign(ctx, payload))), 409, 'restart');
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  check(data.family === ctx.family && data.epoch === ctx.policy.epoch && data.version === version &&
    data.until > ctx.now, 409, 'restart');
  return data;
}

async function page(ctx, version, cursor, winners) {
  const { scope, mode, epoch } = ctx.policy;
  const response = { scope, mode, epoch, version, entries: {}, next: null, confirmation: 'primary-only' };
  if (cursor.changed === version && !cursor.key) return response;
  const rows = await ctx.tx.changes(ctx.family, cursor.changed, cursor.key, winners.map(row => row.key));
  // The old prefix is at most 33 rows. All winners sort after it, at version+1.
  rows.push(...winners);
  let bytes = Buffer.byteLength(JSON.stringify(response));
  for (let i = 0; i < rows.length; i++) {
    const { key, entry } = rows[i];
    bytes += Buffer.byteLength(JSON.stringify(key)) + Buffer.byteLength(JSON.stringify(entry)) + 2;
    if (i === 32 || bytes > responseLimit - 4096) {
      check(i > 0, 413, 'record');
      const last = rows[i - 1];
      const payload = Buffer.from(JSON.stringify({ family: ctx.family, epoch, version, changed: last.version,
        key: last.key, until: cursor.until })).toString('base64url');
      response.next = `${payload}.${sign(ctx, payload)}`;
      break;
    }
    response.entries[key] = entry;
  }
  registers(response.entries, scope);
  check(Buffer.byteLength(JSON.stringify(response)) <= responseLimit, 413, 'size');
  return response;
}

async function loadParts(ctx, body, batch) {
  const entries = Object.create(null);
  for (const [index, hash] of body.manifest.entries()) {
    const part = await ctx.tx.get('parts', `${ctx.id}:${index}`);
    check(part?.batch === batch && part.expires > ctx.now && digest(JSON.stringify(part.entries)) === hash, 409, 'incomplete');
    registers(part.entries, body.scope);
    for (const [key, entry] of Object.entries(part.entries)) {
      check(!Object.hasOwn(entries, key), 409, 'duplicate');
      entries[key] = entry;
    }
  }
  return entries;
}

async function selectWinners(ctx, entries, head) {
  const keys = Object.keys(entries);
  if (!keys.length) return [];
  const current = await ctx.tx.current(ctx.family, keys);
  const winners = [];
  for (const key of keys) {
    const entry = entries[key];
    const old = current.get(key);
    if (old && entry.revision === old.revision && entry.device === old.device) {
      check(isDeepStrictEqual(old.value, entry.value), 409, 'conflict');
    } else if (!old || newerEntry(old, entry) === entry) {
      check(Number.isSafeInteger(head + 1), 409, 'exhausted');
      winners.push({ key, entry, version: head + 1 });
    }
  }
  // YDB orders Utf8 by bytes, not UTF-16 code units or the server locale.
  return winners.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
}

export async function exchange(ctx, body) {
  const { tx, family, policy, now } = ctx;
  const head = await tx.get('heads', family);
  check(Number.isSafeInteger(head) && head >= 0, 503, 'unavailable');
  if (body.op === 'page') return page(ctx, head, resume(ctx, body.next, head), []);
  check(body.scope === policy.scope, 409, 'scope');
  check(body.since <= head, 409, 'cursor');
  if (body.op !== 'exchange' || Object.keys(body.entries).length) {
    check(policy.mode === 'writable', 409, 'read-only');
    check(body.epoch === policy.epoch, 409, 'stale');
  }
  let entries = body.entries;
  if (body.op !== 'exchange') {
    const batch = digest(JSON.stringify([family, policy.epoch, body.since, body.manifest]));
    if (body.op === 'stage') {
      const expires = now + 15 * minute;
      await tx.put('parts', `${ctx.id}:${body.index}`, { batch, expires, entries });
      return { staged: body.index, expires };
    }
    entries = await loadParts(ctx, body, batch);
  }
  for (const { value } of Object.values(entries)) {
    if (value?.anchorId && Object.hasOwn(policy.cycles, value.anchorId)) {
      check(policy.cycles[value.anchorId] === value.id, 409, 'cycle');
    }
  }
  const winners = await selectWinners(ctx, entries, head);
  const version = winners.length ? head + 1 : head;
  const result = await page(ctx, version, { changed: body.since, key: '', until: now + 10 * minute }, winners);
  if (winners.length) {
    await tx.publish(family, winners);
    await tx.put('heads', family, version);
  }
  return result;
}
