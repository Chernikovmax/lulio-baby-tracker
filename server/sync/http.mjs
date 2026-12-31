import { check, Failure } from './auth.mjs';

const origins = ['https://lulio.website.yandexcloud.net', 'https://localhost'];
const allowed = ['content-type', 'x-lulio-device-authorization'];
export const requestLimit = 192 * 1024;
export const responseLimit = 96 * 1024;
// Allow for JSON escaping inside the platform envelope. Never truncate a transfer.
export const transferLimit = 1024 * 1024;

// Require the compact JSON.stringify wire form. This rejects duplicate keys,
// lossy JS numeric conversions and noncanonical staged manifests before storage.
export function decode(text) {
  let data;
  try {
    data = JSON.parse(text);
    check(JSON.stringify(data) === text);
  } catch { throw new Failure(400, 'json'); }
  check(data && typeof data === 'object' && !Array.isArray(data));
  return data;
}

// The pilot is a fixed UTC window, not a billing cutoff. No rollover or client override.
export function monthlyPilot() {
  const { SYNC_ENABLED, SYNC_PILOT_START, SYNC_PAUSED } = process.env;
  if (SYNC_ENABLED !== 'true' || (SYNC_PAUSED !== undefined && SYNC_PAUSED !== 'false') ||
      !/^\d{4}-\d{2}-\d{2}$/.test(SYNC_PILOT_START)) return false;
  const start = Date.parse(`${SYNC_PILOT_START}T00:00:00Z`);
  const now = Date.now();
  return now >= start && now < start + 31 * 86400000 && new Date(start).toISOString().slice(0, 10) === SYNC_PILOT_START;
}

// Local budget simulations still require a durable reservation instead.
export function budgeted(connect, reserve) {
  return async operation => {
    let admitted = false;
    try { admitted = await reserve?.() === true; }
    catch { /* No durable decision, no database access. */ }
    check(admitted, 423, 'budget-paused');
    return connect(operation);
  };
}

export async function endpoint(event, browser, send) {
  const out = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8',
    Vary: 'Origin', 'X-Content-Type-Options': 'nosniff' };
  function respond(statusCode, body) { return { statusCode, headers: out, body }; }
  try {
    const headers = Object.create(null);
    for (const [key, value] of Object.entries(event.headers ?? {})) {
      const name = key.toLowerCase();
      check(!Object.hasOwn(headers, name) && typeof value === 'string');
      headers[name] = value;
    }
    if (browser) {
      check(origins.includes(headers.origin), 403, 'origin');
      out['Access-Control-Allow-Origin'] = headers.origin;
      out['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
      out['Access-Control-Allow-Headers'] = 'Content-Type, X-Lulio-Device-Authorization';
      if (event.httpMethod === 'OPTIONS') {
        check(headers['access-control-request-method'] === 'POST' &&
          (headers['access-control-request-headers'] ?? '').split(',').every(h => allowed.includes(h.toLowerCase().trim())), 403, 'cors');
        return respond(204, '');
      }
    } else check(headers.origin === undefined, 403, 'origin');
    check(event.httpMethod === 'POST', 405, 'method');
    check(/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers['content-type']), 415, 'content-type');
    check(!event.isBase64Encoded && typeof event.body === 'string');
    check(Buffer.byteLength(event.body) <= (browser ? requestLimit : transferLimit), 413, 'size');
    const body = decode(event.body);
    const data = await send(body, headers['x-lulio-device-authorization']);
    const json = JSON.stringify(data);
    check(Buffer.byteLength(json) <= (browser ? responseLimit : transferLimit), 413, 'size');
    return respond(200, json);
  } catch (cause) {
    const error = cause instanceof Failure ? cause : new Failure(503, 'unavailable', 5);
    if (error.retry) out['Retry-After'] = String(error.retry);
    if (out['Access-Control-Allow-Origin']) out['Access-Control-Expose-Headers'] = 'Retry-After';
    return respond(error.status, JSON.stringify({ error: error.message }));
  }
}
