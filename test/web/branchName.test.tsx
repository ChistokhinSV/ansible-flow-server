// AFS-357 R1E2-10: a new branch's name is judged while it is typed, as the other forms do.
import { describe, expect, it } from 'vitest';
import { branchNameProblem } from '../../src/web/pages';

describe("a new branch's name", () => {
  const branches = [{ name: 'main' }, { name: 'feature/ntp-servers' }];
  it('says what git refuses, or a name taken, and nothing for a good or empty one', () => {
    expect(branchNameProblem('', branches)).toEqual({});
    expect(branchNameProblem('feature/dns', branches)).toEqual({});
    expect(branchNameProblem('main', branches)).toEqual({
      problem: 'There is a branch main already',
    });
    expect(branchNameProblem('bad..name', branches).problem).toBeTruthy();
  });
});
