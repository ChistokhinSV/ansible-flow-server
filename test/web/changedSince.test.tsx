// AFS-575: a person's own changes made on somebody else's: what only one of them changed is kept.
import { expect, it } from 'vitest';
import { onTheirs, settingWords } from '../../src/web/changedSince';

it('takes theirs where nothing was changed here, and mine where it was', () => {
  expect(onTheirs('fw-01', 'fw-01', 'fw-02')).toBe('fw-02');
  expect(onTheirs('fw-03', 'fw-01', 'fw-01')).toBe('fw-03');
  expect(onTheirs('fw-03', 'fw-01', 'fw-02')).toBe('fw-03');
  // A form's empty text and a setting left out are one: untouched, theirs stays off.
  expect(onTheirs(null, undefined, { allow: ['edge'], max: 1 })).toEqual({
    allow: ['edge'],
    max: 1,
  });
  expect(onTheirs(true, true, undefined)).toBeUndefined();
});

it('makes the changes of a list and of a map one by one', () => {
  // Omar taken out there and Lina added here: Omar is not put back.
  expect(onTheirs(['omar', 'mia', 'lina'], ['omar', 'mia'], ['mia'])).toEqual(['mia', 'lina']);
  expect(
    onTheirs({ devices: 'fw-01', tag: 'b' }, { devices: 'fw-01', tag: 'a' }, { tag: 'a' }),
  ).toEqual({ tag: 'b' });
  const asked = (label: string, max?: number) => ({
    name: 'devices',
    label,
    ...(max ? { max } : {}),
  });
  expect(onTheirs([asked('Switch')], [asked('Device')], [asked('Device', 1)])).toEqual([
    asked('Switch', 1),
  ]);
});

it('keeps a value set to false, and one emptied, where there was none', () => {
  const opened = { devices: 'fw-01', note: 'n' };
  const mine = { devices: 'fw-01', note: '', write_mem: false };
  const merged = onTheirs(mine, opened, { ...opened, vlan: 77 });
  expect(merged).toEqual({ devices: 'fw-01', note: '', write_mem: false, vlan: 77 });
  expect(settingWords(merged)).toBe('devices: fw-01; note: (empty); vlan: 77; write_mem: false');
  // An unticked box of a form is no value of its own where nobody touched it.
  expect(onTheirs(false, undefined, true)).toBe(true);
});

it('keeps a list inside a map apart from the next value (AFS-575)', () => {
  expect(settingWords({ devices: ['h1', 'h2'], vlan: 31 })).toBe('devices: h1, h2; vlan: 31');
});

it('says a setting in words', () => {
  expect(settingWords(null)).toBe('none');
  expect(settingWords(false)).toBe('off');
  expect(settingWords([{ name: 'tag', label: 'Tag', max: 1 }])).toBe('Tag (max: 1)');
});
