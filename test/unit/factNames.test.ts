// AFS-573: which facts the code of a module can answer with; undefined: any.
import { expect, it } from 'vitest';
import { factNames } from '../../src/server/launch/factNames';

it('the names a module has written for its facts', () => {
  for (const [code, names] of [
    ["m.exit_json(changed=False, ansible_facts={'ntp_state': 'ok'})", ['ntp_state']],
    [
      'm.exit_json(ansible_facts=dict(ntp_state=run(m), ntp_peers=[a for a in b]))',
      ['ntp_state', 'ntp_peers'],
    ],
    [
      "facts = {}\nfacts['ntp_state'] = v\nif facts:\n  m.exit_json(ansible_facts=facts)",
      ['ntp_state'],
    ],
    [
      "facts = dict(a=1)\nfacts.update(b=2)\nfacts.update({'c': 3})\nm.exit_json(ansible_facts=facts)",
      ['a', 'b', 'c'],
    ],
    [
      "r = dict(changed=False, ansible_facts=dict())\nr['ansible_facts']['a'] = 1\nm.exit_json(**r)",
      ['a'],
    ],
    ["result['ansible_facts'] = {'a': {n: 1 for n in x}}\nm.exit_json(**result)", ['a']],
    ["m.exit_json(ansible_facts={'a': 1} if v else {})", ['a']],
    [
      "RETURN = '''\nansible_facts:\n  description: any\n'''\n# ansible_facts of it\nm.exit_json(changed=True)",
      [],
    ],
    ['echo \'{"changed": false, "ansible_facts": {"a": "x"}}\'', ['a']],
    [
      "ansible_facts = {'a': 1}\nansible_facts['b'] = 2\nm.exit_json(ansible_facts=ansible_facts)",
      ['a', 'b'],
    ],
  ] as const)
    expect(factNames(code), code).toEqual(names);
  for (const code of [
    'm.exit_json(ansible_facts={key: value})',
    "m.exit_json(ansible_facts={'a': 1, **more})",
    'm.exit_json(ansible_facts={k: v for k, v in x})',
    'm.exit_json(ansible_facts=read(m))',
    'm.exit_json(ansible_facts=dict(pairs))',
    "facts = {}\nfacts[m.params['name']] = v\nm.exit_json(ansible_facts=facts)",
    'facts = {}\nfill(facts)\nm.exit_json(ansible_facts=facts)',
    'facts = json.loads(out)\nm.exit_json(ansible_facts=facts)',
    "facts = {'a': 1}\nfacts.update(more)\nm.exit_json(ansible_facts=facts)",
    "facts = {'a': 1} | more\nm.exit_json(ansible_facts=facts)",
    'def main(facts):\n  m.exit_json(ansible_facts=facts)',
    "result['ansible_facts'][name] = 1",
    'm.exit_json(**json.load(f))',
    'data = json.loads(out)\nm.exit_json(changed=False, **data)',
    'echo {\\"ansible_facts\\": $1}',
  ])
    expect(factNames(code), code).toBeUndefined();
});
