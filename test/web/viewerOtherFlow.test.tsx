// @vitest-environment jsdom
// AFS-575: the flow's page (viewer.ts itself, with a stand-in for the canvas) and the flow's newest
// run, which ran on a branch whose flow has other steps: it is not drawn on this flow.
import { waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({
  messages: [] as { type: string; run?: { id: string; environment?: string } | null }[],
}));
vi.mock('@ansible-flow/designer/index.css', () => ({}));
vi.mock('@ansible-flow/designer', () => ({
  mount: (
    _root: unknown,
    options: {
      transport: {
        post(m: unknown): void;
        subscribe(l: (m: (typeof seen.messages)[number]) => void): () => void;
      };
    },
  ) => {
    options.transport.subscribe((m) => seen.messages.push(m));
    options.transport.post({ type: 'ready' });
    return { setTheme: () => undefined, update: () => undefined };
  },
}));
const lab = {
  id: 'r23',
  number: 23,
  mode: 'check',
  state: 'succeeded',
  createdAt: '2026-11-18T00:44:00.000Z',
  commit: 'b'.repeat(40),
  ref: 'lab',
  flow: { version: 1 },
  hosts: { total: 2, failed: 0 },
};
vi.mock('../../src/web/liveStream', () => ({
  LiveStream: class {
    constructor(options: { url(): string; on: Record<string, (data: unknown) => void> }) {
      if (!options.url().includes('/runs/')) return;
      setTimeout(() => {
        options.on.run?.(lab);
        options.on.view?.({ id: 'x', mode: 'check', state: 'done', startedAt: lab.createdAt });
      }, 0);
    }
    close() {}
  },
}));

const step = (module: string) => ({
  id: '01J00000000000000000000001',
  key: 'banner',
  type: 'action',
  title: 'Set the banner',
  impl: { module },
});
const flowWith = (module: string) => ({
  docVersion: 1,
  doc: { format: 2, flow: { name: 'banner', version: 1 }, nodes: [step(module)], edges: [] },
});
let onLab: string;
beforeEach(() => {
  seen.messages = [];
  vi.resetModules();
  document.body.innerHTML = '<div id="root"></div>';
  window.history.replaceState(null, '', '/viewer?project=p1&path=flows/banner.flow.yaml');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const answer = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status });
      if (url.includes('/flows/view'))
        return url.includes(`commit=${'b'.repeat(40)}`)
          ? answer({ commit: 'b'.repeat(40), snapshot: flowWith(onLab) })
          : answer({ commit: 'a'.repeat(40), snapshot: flowWith('cisco.ios.ios_banner') });
      if (url.includes('/access')) return answer({ admin: false, workspace: 'ro', flows: [] });
      if (url.includes('/runs?')) return answer([lab]);
      return answer({}, 404);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const drawn = () => seen.messages.filter((m) => m.type === 'run' && m.run);

it('does not draw it, and says which branch and commit it ran', async () => {
  onLab = 'cisco.ios.ios_facts';
  await import('../../src/web/viewer');
  await waitFor(
    () =>
      expect(document.querySelector('.viewer-run-bar:not([hidden])')?.textContent).toMatch(
        /^Run #23 is not drawn here: it ran another version of this flow \(branch lab, commit bbbbbbbbbbbb\)/,
      ),
    { timeout: 5_000 },
  );
  expect(drawn()).toEqual([]);
});

it('draws a run of a branch with the same steps, with its branch and commit', async () => {
  onLab = 'cisco.ios.ios_banner';
  await import('../../src/web/viewer');
  await waitFor(() => expect(drawn()).toHaveLength(1), { timeout: 5_000 });
  expect(drawn()[0]?.run).toMatchObject({
    id: 'r23',
    environment: 'branch lab, commit bbbbbbbbbbbb',
  });
  expect(document.querySelector('.viewer-run-bar:not([hidden])')).toBeNull();
});
