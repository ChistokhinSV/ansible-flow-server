// AFD-560: a number stays the one Ansible or a person gave: over an approval, from a launch form to
// the run, and in a run again. With the designer's engine as it is pinned.
import type { FlowDocument } from '@ansible-flow/core/flow/types';
import { launchVarsJson } from '@ansible-flow/core/run/launchVars';
import { segmentInputs, segmentOutcome } from '@ansible-flow/node/run/segments';
import { describe, expect, it } from 'vitest';
import {
  exactNumber,
  forEngine,
  keepNumbers,
  readExact,
  rounded,
  shownNumbers,
} from '../../src/server/launch/numbers';
import { givenValue, valueText } from '../../src/server/launch/values';
import { hide } from '../../src/server/runs/hide';
import { maskEvents, secretTexts } from '../../src/server/runs/hideRun';

const ID = '664280945037056789';
const doc = { flow: { inputs: {} } } as unknown as FlowDocument;
const stored = (value: unknown) => JSON.parse(JSON.stringify(value)) as Record<string, unknown>;

describe('numbers JavaScript would change', () => {
  const facts = `{"version":17.0,"id":${ID},"ratio":1.5,"n":3,"odd":[NaN,-Infinity,-0.0,1e400],"text":"17.0"}`;
  const events = `{"event":"stats","custom":{"afd_hostsets":{"g":["sw-01"]},"afd_carried":{"sw-01":${facts}}}}\n`;
  const over = (secrets: string[]) =>
    segmentOutcome(
      { name: 'start', file: 'x.yml', gate: 'g' } as never,
      maskEvents(keepNumbers(events), (t) => hide(t, secrets)),
    );

  it('reach the part after an approval as the part before it had them', () => {
    const carried = stored(over(['another-secret']).carried);
    const vars = launchVarsJson(doc, forEngine(segmentInputs({}, carried, 'approved')));
    expect(vars).toContain(facts.replace('"text":"17.0"', '"text":{"__ansible_unsafe":"17.0"}'));
  });

  it('are taken out whole when they are a secret', () => {
    expect(over([ID]).carried).toMatchObject({ afd_carried: { 'sw-01': { id: '********' } } });
    expect(secretTexts([exactNumber(ID)])).toEqual([ID]);
  });

  it('typed at a launch, reach Ansible as typed', () => {
    const vars = (type: string, text: string, read: unknown) =>
      launchVarsJson(doc, forEngine(stored({ x: readExact(type, text, read) })));
    expect(vars('integer', ` ${ID} `, Number(ID))).toBe(`{"x":${ID}}`);
    expect(vars('integer', '12', 12)).toBe('{"x":12}');
    expect(vars('list', `[17.0, ${ID}]`, [17, Number(ID)])).toBe(`{"x":[17.0,${ID}]}`);
    expect(vars('dict', '{"v": 17.0, "n": 1}', { v: 17, n: 1 })).toBe('{"x":{"v":17.0,"n":1}}');
    expect(readExact('list', 'a, b', ['a', 'b'])).toEqual(['a', 'b']);
  });

  it('are the same in a run again, and shown as their digits', () => {
    for (const had of [exactNumber(ID), [exactNumber('17.0'), 2], { v: exactNumber('17.0') }]) {
      const text = valueText(stored({ had }).had);
      expect(text).not.toContain('\u0000');
      expect(givenValue('any', text, text, [had])).toEqual(had);
    }
    expect(givenValue('any', '17.0', '17.0', [17])).toBe(exactNumber('17.0'));
    expect(shownNumbers({ v: [exactNumber(ID)] })).toEqual({ v: [ID] });
  });

  it('sent as a JSON number, are known to be another one already', () => {
    expect(rounded({ ids: [JSON.parse(ID)] })).toBe(true);
    expect(rounded({ ids: [1, 1.5, ID, null] })).toBe(false);
  });
});
