import { readFileSync } from 'node:fs';
import { LocalBudget } from './budget.mjs';

// Operator only. No listener, credentials, cloud API, or automatic acknowledgement.
const [file, action, ticket] = process.argv.slice(2);
if (!file || !['inspect', 'reserve', 'resume'].includes(action) || (action === 'resume') !== !!ticket) {
  throw new Error('node budget-local.mjs FILE inspect | reserve | resume TICKET');
}
const budget = new LocalBudget(file);
try {
  if (action !== 'inspect') {
    let sample;
    try { sample = JSON.parse(readFileSync(0, 'utf8')); }
    catch { /* Missing or unreadable input must pause a running ledger. */ }
    const allowed = action === 'resume' ? budget.resume(sample, ticket) : budget.reserve(sample);
    if (!allowed) process.exitCode = 1;
  }
  console.log(JSON.stringify(budget.inspect(), null, 2));
} finally { budget.close(); }
