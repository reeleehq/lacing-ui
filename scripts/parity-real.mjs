#!/usr/bin/env node
// Run the mock-parity table (tests/parity/parity.ts) against a real lacing server, the other half
// of `tests/mock-parity.test.ts` (reeleehq/lacing-ui#16). Each case creates its own tiers and
// annotations under fresh names, so point it only at a server whose data is disposable: a local
// `uvicorn lacing.server:app` (in-memory store by default), or lacing's CI.
//
// Usage: node scripts/parity-real.mjs http://127.0.0.1:8000
// Exit 0 when every case answers as the table says, 1 otherwise (each difference printed).
import { runParity } from '../tests/parity/parity.ts';

const base = (process.argv[2] ?? process.env.LACING_URL ?? '').replace(/\/$/, '');
if (!base) {
  console.error('Usage: node scripts/parity-real.mjs <lacing server base URL> (or LACING_URL)');
  process.exit(2);
}
const results = await runParity(base);
let failed = 0;
for (const r of results) {
  console.log(`${r.failures.length ? 'FAIL' : 'ok  '} ${r.name}`);
  for (const f of r.failures) console.log(`       ${f}`);
  if (r.failures.length) failed += 1;
}
console.log(`${results.length - failed}/${results.length} cases as the table says`);
process.exit(failed ? 1 : 0);
