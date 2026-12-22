// AFS-434 (ADR-0044): the 2.0 contract fixtures in test/contract/ are what the designer and the
// server build against. These checks keep them true to the code they describe: a route the
// facade serves existed in 1.3.1, every moved route says where it went and that route exists,
// and the outcome codes and Run again sets are the ones the server answers today.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ROUTES } from '../../src/server/api/catalog';
import { movedTo } from '../../src/server/api/moved';
import { ANSWERS } from '../../src/server/api/schemas';
import { HOST_CHOICES } from '../../src/server/runs/hostSets';

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`../contract/${name}`, import.meta.url), 'utf8')) as T;

type Route = { method: string; v131: string; now: string };
const v131 = new Set(fixture<{ routes: string[] }>('v1.3.1-routes.json').routes);
const moved = fixture<{ routes: Route[] }>('moved-routes.json').routes;
const facade = fixture<{ routes: { method: string; path: string }[] }>('v1-facade.json').routes;
const now = new Set(
  Object.keys(ROUTES)
    .filter((k) => / \/api\/v1\//.test(k))
    .map((k) => k.replace(' /api/v1/', ' /')),
);
const sample = (path: string) => path.replace(/:[a-z]+/g, 'x1');

describe('2.0 contract fixtures', () => {
  it('1.3.1 described 233 routes, and the 33 that left are exactly the moved ones', () => {
    expect(v131.size).toBe(233);
    const left = [...v131].filter((r) => !now.has(r)).sort();
    expect(left).toEqual(moved.map((r) => `${r.method} ${r.v131}`).sort());
  });

  it('each moved route answers with its stand-in, and the stand-in is served', () => {
    for (const r of moved) {
      expect(movedTo(`/api/v1${sample(r.v131)}`), r.v131).toBe(`/api/v2${sample(r.now)}`);
      expect(now.has(`${r.method} ${r.now}`), `${r.method} ${r.now}`).toBe(true);
    }
  });

  it('every route the v1 facade serves was a 1.3.1 route', () => {
    expect(facade).toHaveLength(14);
    for (const r of facade) expect(v131.has(`${r.method} ${r.path}`), r.path).toBe(true);
  });

  it('the outcome codes are the ones a host outcome answers', () => {
    const { codes } = fixture<{ codes: string[] }>('outcomes.json');
    const host = (ANSWERS.runHosts as { properties: { hosts: { items: HostSchema } } }).properties
      .hosts.items;
    expect(host.properties.outcome.enum).toEqual(codes);
  });

  it('every Run again host set of today is named as reasons', () => {
    const { v14HostSets } = fixture<{ v14HostSets: Record<string, unknown> }>(
      'relaunch-reasons.json',
    );
    expect(Object.keys(v14HostSets).sort()).toEqual([...HOST_CHOICES, 'not-finished'].sort());
  });
});

type HostSchema = { properties: { outcome: { enum: string[] } } };
