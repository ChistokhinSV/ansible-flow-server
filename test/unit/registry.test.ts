// AFS-571: which image a part of a run after an approval may start in when its registry is away.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pullForPart, RegistryAway } from '../../src/server/runs/registry';

const ID = 'a'.repeat(64);
const DIGEST = 'b'.repeat(64);
const OTHER = 'c'.repeat(64);
const IMAGE = 'registry.example.net/ee/team:1';
const signIn = {
  name: 'team',
  host: 'registry.example.net',
  username: 'robot',
  password: 'pull-word',
};

/** An engine that answers `login`, `pull` and `image` with these. */
const part = (says: { login?: string; pull?: string; ids?: string }, ranIn: string[]) => {
  const answers: Record<string, string | undefined> = { login: says.login, pull: says.pull };
  return pullForPart(
    'docker',
    IMAGE,
    signIn,
    join(mkdtempSync(join(tmpdir(), 'afs-reg-')), 'in'),
    ranIn,
    async (_, args) => {
      const verb = args.find((a) => ['login', 'pull', 'image'].includes(a)) as string;
      if (verb === 'image') return { code: says.ids ? 0 : 1, said: says.ids ?? 'No such image' };
      const said = answers[verb];
      return { code: said ? 1 : 0, said: said ?? '' };
    },
  );
};
const here = `sha256:${ID} registry.example.net/ee/team@sha256:${DIGEST}\n`;
const refused =
  'Error response from daemon: Get "https://registry.example.net/v2/": dial tcp 192.0.2.7:443: connect: connection refused';

describe('the image of a part after an approval (AFS-571)', () => {
  it('is pulled as for the first part when the registry answers', async () => {
    const got = await part({ ids: here }, [OTHER]);
    expect(got).toMatchObject({ ids: [ID, DIGEST], line: expect.stringMatching(/image pulled$/) });
  });

  it.each([
    ['the sign-in', { login: refused }],
    [
      'the pull',
      { pull: 'Get "https://registry.example.net/v2/": net/http: TLS handshake timeout' },
    ],
  ])('is the very image that is there when %s gets no answer', async (_, says) => {
    // Another engine keeps another id of the same image: the digest says it.
    const got = await part({ ...says, ids: here }, [OTHER, DIGEST]);
    expect(got.line).toMatch(/^(Signing in|The image could not).*goes on in the image its part/);
  });

  it.each([
    ['another image has the name now', { login: refused, ids: here }, [OTHER], /is not the one/],
    ['the image is gone', { login: refused }, [ID], /not on this machine any more/],
    ['it is the first part', { login: refused, ids: here }, [], /connection refused/],
    [
      'the registry refuses the sign-in',
      { login: 'unauthorized: incorrect username or password', ids: here },
      [ID],
      /unauthorized/,
    ],
    [
      'the registry refuses the image',
      { pull: 'pull access denied, repository does not exist (timeout)', ids: here },
      [ID],
      /denied/,
    ],
  ])('starts nothing when %s', async (_, says, ranIn, why) => {
    await expect(part(says, ranIn)).rejects.toThrow(why);
  });

  it('tells a registry that is away from one that refuses', async () => {
    await expect(part({ login: refused }, [])).rejects.toBeInstanceOf(RegistryAway);
    await expect(part({ login: 'unauthorized' }, [])).rejects.not.toBeInstanceOf(RegistryAway);
  });
});
