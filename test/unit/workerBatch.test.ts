// AFS-571: what of a batch is in the output already when it comes again.
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { alone, BatchOutput } from '../../src/server/workers/batch';

const root = mkdtempSync(join(tmpdir(), 'afs-batch-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const file = (text = '') => {
  const path = join(root, `${++n}.log`);
  if (text) writeFileSync(path, text);
  return path;
};

it('writes the rest of a batch that was cut off, at any byte, after what came since', async () => {
  const texts = ['TASK [ä]\n', 'ok: [fw-01]\n'];
  const whole = Buffer.from(texts.join(''));
  for (let cut = 0; cut <= whole.length; cut++) {
    const out = file('before\n');
    await BatchOutput.begin(out, 'a', 4);
    appendFileSync(out, whole.subarray(0, cut));
    // Killed there. The batch comes again, twice.
    for (let i = 0; i < 2; i++) {
      const again = await BatchOutput.begin(out, 'a', 4);
      for (const t of texts) await again.write(t);
    }
    expect(readFileSync(out, 'utf8')).toBe(`before\n${whole}`);
  }
});

it('knows a batch by its attempt: the same text of another one is written', async () => {
  const out = file();
  for (const [attempt, seq] of [
    ['a', 1],
    ['b', 1],
    ['b', 2],
  ] as const)
    expect(await (await BatchOutput.begin(out, attempt, seq)).write('ok\n')).toBe(true);
  expect(readFileSync(out, 'utf8')).toBe('ok\nok\nok\n');
});

it('keeps one batch at a time, also after a server that was killed in one', async () => {
  const out = file();
  let end = () => {};
  const first = alone(out, () => new Promise<string>((r) => (end = () => r('first'))));
  await new Promise((r) => setTimeout(r, 50));
  expect(await alone(out, async () => 'second')).toBeUndefined();
  end();
  expect(await first).toBe('first');
  writeFileSync(`${out}.lock`, '');
  expect(await alone(out, async () => 'third')).toBeUndefined();
  const old = new Date(Date.now() - 120_000);
  utimesSync(`${out}.lock`, old, old);
  expect(await alone(out, async () => 'fourth')).toBe('fourth');
});
