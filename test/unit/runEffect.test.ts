// AFS-439: what is known of each device's effect after a run, apart from what Ansible reported.
// The rule is the designer's (AFD-476); its contract's cases hold for the pinned designer, so the
// server's host lines say what the designer says.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contractDir } from '@ansible-flow/assets';
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { EFFECTS, type Effect, effectText, hostEffects } from '@ansible-flow/core/run/effect';
import type { RunSummary } from '@ansible-flow/core/run/events';
import type { HostOutcome } from '@ansible-flow/core/run/outcome';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const contract = JSON.parse(readFileSync(join(contractDir, 'effect.json'), 'utf8')) as {
  codes: { code: string; says: string }[];
  flow: string;
  cases: {
    name: string;
    mode: 'check' | 'real';
    summary: Record<string, Record<string, unknown> | undefined>;
    host: { outcome: HostOutcome['outcome']; step?: string } & Partial<HostOutcome>;
    effect: Effect;
  }[];
};
const doc = parse(readFileSync(join(contractDir, contract.flow), 'utf8')) as FlowDocument;
const id = (key: string) => {
  const node = doc.nodes.find((n) => n.key === key);
  if (!node) throw new Error(`no step ${key}`);
  return node.id;
};
const byId = (byKey: Record<string, unknown> | undefined) =>
  byKey && Object.fromEntries(Object.entries(byKey).map(([k, v]) => [id(k), v]));

describe('AFS-439: the effect on each device (the designer contract, effect.json)', () => {
  it('has the codes and words the API and the pages use', () => {
    expect(contract.codes.map((c) => c.code)).toEqual([...EFFECTS]);
    expect(contract.codes.map((c) => effectText(c.code as Effect))).toEqual(
      contract.codes.map((c) => c.says),
    );
  });

  for (const c of contract.cases)
    it(c.name, () => {
      const s = c.summary;
      const summary = {
        outcome: {},
        failures: [],
        unreachable: [],
        hosts: ['fw-01'],
        stoppedEarly: false,
        nodes: byId(s.nodes) ?? {},
        ...(s.changed ? { changed: byId(s.changed) } : {}),
        ...(s.skipped ? { skipped: byId(s.skipped) } : {}),
        ...(s.timings ? { timings: byId(s.timings) } : {}),
      } as RunSummary;
      const { step, ...rest } = c.host;
      const host = {
        name: 'fw-01',
        ...rest,
        ...(step ? { step: { id: id(step), key: step, title: step } } : {}),
      };
      expect(hostEffects(doc, summary, c.mode)(host)).toBe(c.effect);
    });
});
