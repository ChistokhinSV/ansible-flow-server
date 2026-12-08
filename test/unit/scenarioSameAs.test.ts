import { describe, expect, it } from 'vitest';
import { sameAsOf } from '../../src/server/scenarios/checks';

describe('the commit a reused scenario verdict names', () => {
  it('is the commit the verdict was checked at', () => {
    expect(sameAsOf({ commit_id: 'a1', same_as: null }, 'b2')).toBe('a1');
    expect(sameAsOf({ commit_id: 'b2', same_as: 'a1' }, 'c3')).toBe('a1');
  });

  it('is never the commit it is reused at (AFS-359)', () => {
    // Its own commit, checked again: "same as" itself would say nothing.
    expect(sameAsOf({ commit_id: 'a1', same_as: null }, 'a1')).toBeNull();
    // A verdict carried forward from a1 and then read back at a1.
    expect(sameAsOf({ commit_id: 'b2', same_as: 'a1' }, 'a1')).toBeNull();
  });
});
