#!/usr/bin/env node
// AFS-434 (ADR-0044): the REST routes a release described, as "METHOD /path" with the /api/v1
// prefix left out, read from its API catalog (the keys before NEEDS). The 2.0 contract fixtures
// keep the 1.3.1 list; this makes it again from the tag:
//
//   node scripts/contract-routes.mjs v1.3.1 > test/contract/v1.3.1-routes.json
//   node scripts/contract-routes.mjs            (the working tree)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ref = process.argv[2];
const file = 'src/server/api/catalog.ts';
const text = ref
  ? execFileSync('git', ['show', `${ref}:${file}`], { encoding: 'utf8', maxBuffer: 1 << 26 })
  : readFileSync(file, 'utf8');
const head = text.split('const NEEDS')[0] ?? '';
const routes = new Set();
for (const m of head.matchAll(/^\s+'(GET|POST|PUT|PATCH|DELETE) \/api\/v1(\/[^' ]*)'\s*:/gm))
  routes.add(`${m[1]} ${m[2]}`);
const sorted = [...routes].sort((a, b) => {
  const [ma, pa] = a.split(' ');
  const [mb, pb] = b.split(' ');
  return pa === pb ? ma.localeCompare(mb) : pa.localeCompare(pb);
});
process.stdout.write(
  `${JSON.stringify({ ref: ref ?? 'working tree', routes: sorted }, null, 2)}\n`,
);
