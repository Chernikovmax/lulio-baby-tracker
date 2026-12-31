import { authorized } from './auth.mjs';
import { budgeted, endpoint, monthlyPilot } from './http.mjs';
import { exchange } from './exchange.mjs';
import { validate } from './registers.mjs';
import { withDatabase } from './ydb.mjs';

export function api(event, connect) {
  return endpoint(event, true, (body, credential) => {
    validate(body);
    return connect(store => authorized(store, credential, body.op, ctx => exchange(ctx, body)));
  });
}

export const handler = (event, context) => api(event, budgeted(fn => withDatabase(context, 'api', fn), monthlyPilot));
