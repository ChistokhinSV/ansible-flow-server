// The thread the levels of flows are laid out in (autoLayout.ts beside it asks). Built as a file of
// its own, dist/layoutWorker.js; the tests start this one, so it imports packages only.
import { parentPort } from 'node:worker_threads';
import { autoPositions, layoutLevel } from '@ansible-flow/node/autoLayout';

parentPort?.on('message', async ({ kind, level, layout }) => {
  try {
    const positions =
      kind === 'auto' ? await autoPositions(level, layout) : await layoutLevel(level);
    parentPort?.postMessage({ positions });
  } catch (e) {
    parentPort?.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
});
