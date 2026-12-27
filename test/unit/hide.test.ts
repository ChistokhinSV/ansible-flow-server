// AFS-499: what a run says never shows a secret, nor the base64 a module, a header or a manifest
// makes of it, and ordinary words stay as they are.
import { describe, expect, it } from 'vitest';
import { hide } from '../../src/server/runs/hide';
import { maskSummaries } from '../../src/server/runs/summaries';

const b64 = (text: string) => Buffer.from(text).toString('base64');
const SECRET = 'Fict1onal-pass';

describe('hide', () => {
  it('hides a secret as written, as JSON writes it, and in base64', () => {
    expect(hide(`a ${SECRET} b`, [SECRET])).toBe('a ******** b');
    expect(hide('"a\\"bcd"', ['a"bcd'])).toBe('"********"');
    expect(hide(`content: ${b64(SECRET)}.`, [SECRET])).toBe('content: ********.');
    // As `echo secret | base64` has it, and as a URL carries it.
    expect(hide(b64(`${SECRET}\n`), [SECRET])).toBe('********');
    const odd = 'x?>y?>~~~x?>';
    expect(hide(Buffer.from(odd).toString('base64url'), [odd])).toBe('********');
  });

  it('hides it in the base64 of a longer text, wherever it starts', () => {
    for (const before of ['', 'a', 'ab', 'dana:', 'netops:', 'user = "'])
      for (const after of ['', '\n', '"', ' and more']) {
        const said = hide(`auth ${b64(before + SECRET + after)} end`, [SECRET]);
        expect(said, `${before}|${after}`).toContain('********');
        const left = said.replace(/\*+/g, ' ').split(' ').filter(Boolean);
        for (const part of left)
          expect(Buffer.from(part, 'base64').toString(), part).not.toContain(SECRET.slice(3, 9));
        expect(said.startsWith('auth ') && said.endsWith(' end')).toBe(true);
      }
  });

  it('hides a long one that a command wrapped over several lines', () => {
    const key = Array.from({ length: 12 }, (_, i) => `line ${i} of a fictional key`).join('\n');
    for (const width of [64, 76]) {
      const lines = b64(key).match(new RegExp(`.{1,${width}}`, 'g')) ?? [];
      expect(lines.length).toBeGreaterThan(3);
      for (const line of lines) expect(hide(line, [key])).toBe('********');
    }
  });

  it('leaves ordinary text, and JSON readable', () => {
    // Four characters: only the whole base64 of it is hidden, never the few that always show.
    const said = `ok: [fw-01] ${b64('labour')} bGFi labs TASK [lab]`;
    expect(hide(said, ['labx'])).toBe(said);
    expect(hide(b64('labx'), ['labx'])).toBe('********');
    const json = JSON.stringify({ msg: `one\n${b64(SECRET)}\n\u001b[0mtwo`, n: 1 });
    expect(JSON.parse(hide(json, [SECRET]))).toEqual({
      msg: 'one\n********\n\u001b[0mtwo',
      n: 1,
    });
  });

  it('takes a secret learned while the run goes', () => {
    const secrets = ['first-secret'];
    hide('x', secrets);
    secrets.push(SECRET);
    expect(hide(b64(SECRET), secrets)).toBe('********');
  });

  it('hides it in what a failed task said, in the run a page shows', () => {
    const msg = `refused: ${b64(SECRET)}`;
    const view = maskSummaries(
      {
        summary: {
          problems: { A: { 'fw-01': { task: 'Push', status: 'failed', msg } } },
          failures: [{ host: 'fw-01', task: 'Push', msg }],
        },
      },
      (t) => hide(t, [SECRET]),
    );
    expect(JSON.stringify(view)).not.toContain(b64(SECRET));
    expect(view.summary.problems.A['fw-01']).toEqual({
      task: 'Push',
      status: 'failed',
      msg: 'refused: ********',
    });
    expect(view.summary.failures[0]?.host).toBe('fw-01');
  });
});
