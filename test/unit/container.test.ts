// AFS-464: the `docker run` client ends, the container does not (the engine is played: helpers/engine).
import { describe, expect, it } from 'vitest';
import { containerOutput, engineCli, followContainer } from '../../src/server/runs/container';
import { FakeEngine } from './helpers/engine';

const soon = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function going() {
  const engine = new FakeEngine();
  engine.status = 'running';
  const lines: string[] = [];
  const away: (string | null)[] = [];
  const run = followContainer(
    { command: 'docker', args: ['run', '--rm', '--name', 'afd-run-1', 'img', 'sh'] } as never,
    {},
    (l) => lines.push(l),
    {
      label: 'afs.job=1',
      cli: engine,
      waits: [2],
      engine: (a) => away.push(a ? a.why : null),
    },
  );
  let ended: { code: number | undefined } | undefined;
  void run.exit.then((code) => {
    ended = { code };
  });
  return {
    engine,
    run,
    lines,
    away,
    ended: () => ended,
    task: () => lines.filter((l) => l.startsWith('TASK')),
  };
}

describe("a run's container is followed to its real end (AFS-464)", () => {
  it('goes on with the container when its connection breaks, its output joined once', async () => {
    const r = going();
    r.engine.print('TASK 1\nTASK 2\nTAS');
    r.engine.cut();
    r.engine.print('K 3\n');
    await soon();
    expect(r.ended()).toBeUndefined();
    r.engine.print('TASK 4\n');
    // A second break, and more lines nobody heard.
    r.engine.cut(1);
    r.engine.print('TASK 5\nTASK 6\n');
    await soon();
    expect(r.ended()).toBeUndefined();
    r.engine.exits(2);
    expect(await r.run.exit).toBe(2);
    expect(r.task()).toEqual([1, 2, 3, 4, 5, 6].map((n) => `TASK ${n}`));
    expect(r.engine.status).toBe('none');
  });

  it('says nothing of the end while the engine is away, then takes the real one', async () => {
    const r = going();
    r.engine.print('TASK 1\n');
    r.engine.away = true;
    r.engine.cut();
    await soon();
    expect(r.ended()).toBeUndefined();
    expect(r.away).toEqual(['Cannot connect to the Docker daemon']);
    expect(r.lines.join('\n')).toContain('Ansible may still be running');
    // It ended well with nobody there.
    r.engine.print('TASK 2\n');
    r.engine.exits(0);
    r.engine.away = false;
    expect(await r.run.exit).toBe(0);
    expect(r.task()).toEqual(['TASK 1', 'TASK 2']);
    expect(r.away.at(-1)).toBeNull();
  });

  it('is stopped only when the engine shows no container any more', async () => {
    const r = going();
    r.engine.away = true;
    r.run.terminate();
    await soon();
    expect(r.ended()).toBeUndefined();
    r.engine.away = false;
    expect(await r.run.exit).toBe(137);
    expect(r.engine.status).toBe('none');
  });

  it('is left as it is when the server stops and the engine is still away', async () => {
    const r = going();
    r.engine.away = true;
    r.engine.cut();
    await soon();
    r.run.leave();
    expect(await r.run.exit).toBeUndefined();
    expect(r.run.left).toBe(true);
    expect(r.engine.status).toBe('running');
  });

  it('ends as before when nothing broke, or when the container never started', async () => {
    const well = going();
    well.engine.print('TASK 1\n');
    well.engine.print('a warning\n', 'err');
    well.engine.exits(2);
    expect(await well.run.exit).toBe(2);
    expect(well.lines).toEqual(['TASK 1', 'a warning']);
    // The engine must keep the end for whoever asks: no --rm, and a label of this run alone.
    expect(well.engine.ran.join(' ')).toBe('run --label afs.job=1 --name afd-run-1 img sh');

    for (const status of ['none', 'created'] as const) {
      const r = going();
      r.engine.status = status;
      r.engine.cut(125);
      expect(await r.run.exit).toBe(125);
      expect(r.engine.status).toBe('none');
      expect(r.away).toEqual([]);
    }
  });

  it('waits for the end also when the engine keeps no output that can be read', async () => {
    const r = going();
    r.engine.readsLogs = false;
    r.engine.print('TASK 1\n');
    r.engine.cut(undefined);
    await soon();
    expect(r.ended()).toBeUndefined();
    expect(r.lines.filter((l) => l.includes('cannot be read'))).toHaveLength(1);
    r.engine.exits(4);
    expect(await r.run.exit).toBe(4);
  });

  it('starts a real program with its input, and says when there is none', async () => {
    const lines: string[] = [];
    const cli = engineCli(process.execPath);
    const got = cli.start(
      [
        '-e',
        "process.stdin.on('data', (d) => process.stdout.write(d + process.env.EXTRA + '\\n')); process.stdin.on('end', () => process.exit(3))",
      ],
      { out: (c) => lines.push(c.toString().trim()), err: () => undefined },
      { env: { EXTRA: 'x', IN: 'value' }, input: ['IN'] },
    );
    expect(await got.exit).toBe(3);
    expect(lines.join('')).toContain(Buffer.from('value').toString('base64'));
    const none = engineCli('no-such-engine-here').start([], { out: () => {}, err: () => {} });
    expect(await none.exit).toBe('missing');
  });
});

describe("a short container's output has a limit that ends the container", () => {
  /** A client as `docker run` is while its container ignores the signal it passes on. */
  const DEAF = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
  const output = (script: string, o: { maxBytes?: number; failing?: number } = {}) => {
    let removes = 0;
    const said = containerOutput(process.execPath, ['-e', script], {
      env: { AFS_TEST: 'given' },
      timeoutMs: 2_000,
      maxBytes: o.maxBytes ?? 1024 * 1024,
      waits: [1, 1],
      remove: async () => {
        if (++removes <= (o.failing ?? 0)) throw new Error('the engine is busy');
      },
    });
    return { said, removes: () => removes };
  };

  it('too long: the client is killed and the container removed before it is told', async () => {
    const deaf = output(DEAF, { failing: 1 });
    const started = Date.now();
    await expect(deaf.said).rejects.toThrow(/took longer than .* and was stopped$/);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(deaf.removes()).toBe(2);
    // An engine that cannot do it: said, not left out.
    await expect(output(DEAF, { failing: 9 }).said).rejects.toThrow(
      /container could not be removed: the engine is busy/,
    );
  });

  it('too much: the same, and what it printed in time is its output', async () => {
    const flood = output(`${DEAF} process.stdout.write('x'.repeat(3e6));`);
    await expect(flood.said).rejects.toThrow(/^The answer is larger than 1 MiB$/);
    expect(flood.removes()).toBe(1);
    const good = output('process.stdout.write(process.env.AFS_TEST)');
    expect(await good.said).toBe('given');
    expect(good.removes()).toBe(0);
    await expect(output("console.error('no such plugin'); process.exit(4)").said).rejects.toThrow(
      /^no such plugin$/,
    );
  });
});
