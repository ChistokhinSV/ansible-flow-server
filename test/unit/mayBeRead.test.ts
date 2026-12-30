// AFD-558: an input that only a role or a template reads is not said to be unread.
import type { FlowNode } from '@ansible-flow/core/flow/types';
import { expect, it } from 'vitest';
import { mayBeRead } from '../../src/server/launch/routes';

const node = (kind: string, ref: string, params = {}) =>
  ({ impl: { kind, ref, params } }) as unknown as FlowNode;
const debug = node('module', 'ansible.builtin.debug', { msg: 'hi' });

it('names what may read an input that no step names', () => {
  const role = node('role', 'ntp');
  const template = node('module', 'ansible.builtin.template', { src: 'ntp.conf.j2' });
  expect(mayBeRead('No step reads it · default 3', [debug, role])).toBe(
    'No step names it, but the role ntp may read it · default 3',
  );
  expect(mayBeRead('No step reads it, though a run must give it', [role, template])).toBe(
    'No step names it, but the role ntp or 1 more may read it',
  );
  // Nothing else could read it; and a sentence that says who reads it stays.
  expect(mayBeRead('No step reads it', [debug])).toBe('No step reads it');
  expect(mayBeRead('Read by Configure', [role])).toBe('Read by Configure');
});
