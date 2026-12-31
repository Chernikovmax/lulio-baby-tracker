import { readFileSync } from 'node:fs';
import { shape } from './auth.mjs';
import { decode } from './http.mjs';
import { migrate } from './migration.mjs';

try {
  if (process.stdin.isTTY || process.stdout.isTTY) throw new Error();
  const read = path => decode(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)).trim());
  const [action, ...files] = process.argv.slice(2);
  const input = read(0);
  if (files.length) {
    if (action !== 'prepare' || files.length > 2) throw new Error();
    shape(input, 'sourceScope', 'source', 'recheck');
    input.target = read(files[0]);
    input.cycles = files.length === 2 ? read(files[1]) : {};
  }
  process.stdout.write(JSON.stringify(await migrate(action, input)));
} catch {
  process.stderr.write('Перенос остановлен. Проверьте формат, источник, соответствия и равенство снимков.\n');
  process.exitCode = 1;
}
