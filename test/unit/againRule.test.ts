// R7S-2, R7S-3: the whole table of who may run what again: every person, what the run's commit is
// now, the mode asked, all or only its failed hosts. The guide has the same table (runs.md).
import { describe, expect, it } from 'vitest';
import {
  type AgainAsked,
  type Asker,
  againRule,
  type Standing,
} from '../../src/server/actions/pinned';

const MODES = ['check', 'real'] as const;
const STANDINGS: Standing[] = ['now', 'branch', 'once', 'other'];
/** What the rule answers: no, yes, or yes when it is what they could launch now. */
const said = (who: Asker, standing: Standing, asked: AgainAsked) => {
  const r = againRule(who, standing, asked);
  return r.ok ? (r.held ? 'as now' : 'yes') : 'no';
};

describe('who may run what again', () => {
  for (const was of MODES)
    for (const mode of MODES)
      for (const form of [undefined, ...MODES])
        for (const onlyFailed of [true, false]) {
          const asked = { was, mode, onlyFailed, ...(form ? { form } : {}) };
          const same = was === mode;
          it(`ran ${was}, asked ${mode}, form ${form ?? 'none'}, ${onlyFailed ? 'failed hosts' : 'all'}`, () => {
            for (const s of STANDINGS) {
              expect(said('changes', s, asked), `changes ${s}`).toBe('yes');
              const own = onlyFailed && same;
              const operates = {
                now: own ? 'yes' : 'as now',
                branch: own ? 'yes' : same || mode === 'check' ? 'as now' : 'no',
                once: own ? 'yes' : 'no',
                other: 'no',
              }[s];
              expect(said('operates', s, asked), `operates ${s}`).toBe(operates);
              const byForm = same && mode === form && s !== 'other' && (s !== 'once' || onlyFailed);
              expect(said('form', s, asked), `form ${s}`).toBe(byForm ? 'as now' : 'no');
              // At a commit they cannot launch, nothing new of step by step either.
              if (s === 'once') expect(said('operates', s, { ...asked, step: true })).toBe('no');
              expect(said('form', s, { ...asked, step: true })).toBe('no');
              expect(said('form', s, { ...asked, newest: true })).toBe('no');
              expect(said('operates', s, { ...asked, newest: true })).toBe('as now');
            }
          });
        }
});
