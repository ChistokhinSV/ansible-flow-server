// A Python package of an environment: what pip takes, checked in no time whatever it is.
import { expect, it } from 'vitest';
import { DEFAULT_BASE, DEFAULT_CORE, specProblems } from '../../src/server/environments/dockerfile';

const accepts = (requirement: string) =>
  specProblems({
    baseImage: DEFAULT_BASE,
    ansibleCore: DEFAULT_CORE,
    collections: [],
    python: [requirement],
    system: [],
  }).length === 0;

it('takes the requirements pip takes, and no option, address or command', () => {
  for (const good of [
    'netaddr',
    'netaddr>=1.3',
    'jmespath == 1.0.*',
    'ansible-pylibssh[extra,more] ~= 1!1.2 , != 1.2.1, <2',
    'pynetbox>=7,',
  ])
    expect(accepts(good), good).toBe(true);
  for (const bad of [
    '',
    '--index-url=x',
    'a b',
    'a; curl x',
    'a @ https://example.com/a',
    'a>',
    'a,',
  ])
    expect(accepts(bad), bad).toBe(false);
});

it('refuses a long wrong one at once (AFS-571)', () => {
  const started = performance.now();
  for (const part of ['!', '1!1', '>1 ', '>1,'])
    expect(accepts(`a>${part.repeat(25)};`), part).toBe(false);
  expect(performance.now() - started).toBeLessThan(500);
});
