// AFS-310: a pause point's condition is checked before it is kept or sent: what cannot be a Jinja
// expression at all is refused in words; what may be one is left to the debug engine.
import { describe, expect, it } from 'vitest';
import { conditionProblem } from '../../src/server/runs/condition';

describe('a pause condition', () => {
  it('refuses what cannot parse, saying why', () => {
    expect(conditionProblem('inventory_hostname ==')).toBe(
      'It ends with ==: something must follow it',
    );
    expect(conditionProblem('inventory_hostname == ((')).toBe('( is not closed');
    expect(conditionProblem('vlan_id == 210)')).toBe(') closes nothing that is open');
    expect(conditionProblem("inventory_hostname == 'fw-01")).toBe("The quote ' is not closed");
    expect(conditionProblem('== 210')).toBe('It starts with ==');
    expect(conditionProblem('vlan_id == == 210')).toBe('== is followed by ==');
    expect(conditionProblem('(vlan_id >)')).toBe('> has nothing after it');
    expect(conditionProblem('vlan_id ! 210')).toMatch(/^! is not an operator/);
    expect(conditionProblem('vlan_id and')).toBe('It ends with and: something must follow it');
  });
  it('lets through what Jinja may take', () => {
    for (const ok of [
      'vlan_id == 210',
      'inventory_hostname in groups["edge"]',
      "inventory_hostname is not match('^sw-')",
      'not (vlan_id > 200 or vlan_id < -1)',
      "facts.ansible_hostname | default('x', true) != 'fw-01'",
      'vlans[1:] | length >= 2',
      "{'a': 1}['a'] == 1",
      'value if flag else other',
      '2 ** 3 // 2 % 3 == 1',
      "'a \\' b' ~ name",
    ])
      expect(conditionProblem(ok), ok).toBeUndefined();
  });
});
