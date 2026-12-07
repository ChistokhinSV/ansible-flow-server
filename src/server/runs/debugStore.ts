// AFS-179 (ADR-0038 §1): what the debugger looked at in a debug run's pauses, kept with the run.
// The run's answers to `scopes`, `watch` and a scope opened (`vars` at its root; AFS-249) (masked by the engine before they left the run) are
// kept per pause, at most 1 MB per run, and go with the run (retention, a project deleted). A run
// that ended can then show what its pauses held.

import { randomUUID } from 'node:crypto';
import type { InspectAnswer, VarScope } from '@ansible-flow/core/run/step';
import type { Kysely } from 'kysely';
import type { Schema } from '../db/schema';

/** At most this much kept per run (the answers' JSON). */
export const MAX_DEBUG_BYTES = 1024 * 1024;

/** The ops whose answers are kept. */
export const KEPT_OPS = ['scopes', 'watch', 'vars'] as const;
export type KeptOp = (typeof KEPT_OPS)[number];

export interface DebugEntry {
  op: KeptOp;
  host?: string;
  exprs?: string[];
  /** vars: the scope opened (its first page of variables, with their values). */
  scope?: VarScope;
  answer: InspectAnswer;
  at: string;
}

export interface DebugPause {
  pause: string;
  node: string;
  /** The step's play ("[key] Title"). */
  play?: string;
  entries: DebugEntry[];
}

/**
 * Keeps an answer of a pause (one per op, host and expressions: a later one replaces it, where it was); false
 * when the run's 1 MB is used up (nothing more is kept).
 */
// Entries kept in the same millisecond (scopes, then a watch) came back in random id order: the
// time each one is kept with never goes back nor repeats in this process, so they keep their order.
let lastKept = 0;
const keptAt = (now: Date): string => {
  lastKept = Math.max(now.getTime(), lastKept + 1);
  return new Date(lastKept).toISOString();
};

export async function keepDebug(
  db: Kysely<Schema>,
  run: string,
  at: { pause: string; node: string; play?: string },
  entry: Omit<DebugEntry, 'at'>,
  now = new Date(),
): Promise<boolean> {
  const answerJson = JSON.stringify(entry.answer);
  const key = `${entry.op}|${entry.host ?? ''}|${JSON.stringify(entry.exprs ?? [])}${entry.scope ? `|${entry.scope}` : ''}`;
  const size = Buffer.byteLength(answerJson);
  const same = await db
    .selectFrom('run_debug')
    .select(['id', 'size'])
    .where('run_id', '=', run)
    .where('pause_id', '=', at.pause)
    .where('entry_key', '=', key)
    .executeTakeFirst();
  const used = await db
    .selectFrom('run_debug')
    .select((eb) => eb.fn.sum<number | string | null>('size').as('total'))
    .where('run_id', '=', run)
    .executeTakeFirst();
  const total = Number(used?.total ?? 0) - (same?.size ?? 0);
  if (total + size > MAX_DEBUG_BYTES) return false;
  // AFS-258: a later answer replaces the earlier one in its place: the pause keeps the time it was
  // first looked at (a pause shows when it paused, not when it was last looked at). The values of a
  // pause do not change while it waits, so which answer is newer does not matter.
  if (same) {
    await db
      .updateTable('run_debug')
      .set({ answer_json: answerJson, size, play: at.play ?? null })
      .where('id', '=', same.id)
      .execute();
    return true;
  }
  await db
    .insertInto('run_debug')
    .values({
      id: randomUUID(),
      run_id: run,
      pause_id: at.pause,
      node: at.node,
      play: at.play ?? null,
      entry_key: key,
      op: entry.op,
      host: entry.host ?? null,
      // A scope opened is kept in the expressions' place (a vars entry has none).
      exprs_json: entry.exprs
        ? JSON.stringify(entry.exprs)
        : entry.scope
          ? JSON.stringify({ scope: entry.scope })
          : null,
      answer_json: answerJson,
      size,
      created_at: keptAt(now),
    })
    .execute();
  return true;
}

/** What a run's pauses showed, pause by pause in the order they came. */
export async function debugKept(db: Kysely<Schema>, run: string): Promise<DebugPause[]> {
  const rows = await db
    .selectFrom('run_debug')
    .selectAll()
    .where('run_id', '=', run)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  const pauses = new Map<string, DebugPause>();
  for (const row of rows) {
    let pause = pauses.get(row.pause_id);
    if (!pause) {
      pause = {
        pause: row.pause_id,
        node: row.node,
        ...(row.play ? { play: row.play } : {}),
        entries: [],
      };
      pauses.set(row.pause_id, pause);
    }
    const said = row.exprs_json ? (JSON.parse(row.exprs_json) as unknown) : undefined;
    pause.entries.push({
      op: row.op as DebugEntry['op'],
      ...(row.host ? { host: row.host } : {}),
      ...(Array.isArray(said) ? { exprs: said as string[] } : {}),
      ...(said && !Array.isArray(said) && typeof said === 'object' && 'scope' in said
        ? { scope: (said as { scope: VarScope }).scope }
        : {}),
      answer: JSON.parse(row.answer_json) as InspectAnswer,
      at: row.created_at,
    });
  }
  return [...pauses.values()];
}

/** Removes what a run's pauses kept (the run goes). */
export async function dropDebug(db: Kysely<Schema>, runs: string[]): Promise<void> {
  if (runs.length) await db.deleteFrom('run_debug').where('run_id', 'in', runs).execute();
}

/**
 * AFS-179, AFS-249: keeps what a debug run's pause answered when it is worth keeping (scopes,
 * watches, a scope opened at its first page), wherever the run goes: the built-in worker keeps it
 * as it asks, the server keeps a remote worker's answer as it arrives (AFS-333). False: not kept.
 */
export function keepInspected(
  db: Kysely<Schema>,
  run: string,
  ask: {
    op: string;
    host?: string;
    exprs?: string[];
    scope?: VarScope;
    path?: unknown[];
    start?: number;
  },
  pause: { id: string; node: string; play?: string } | undefined,
  answer: InspectAnswer,
): Promise<boolean> {
  const { op } = ask;
  const opened = op === 'vars' && !!ask.scope && !ask.path?.length && !ask.start;
  if (!pause || answer.error || answer.gone || !(op === 'scopes' || op === 'watch' || opened))
    return Promise.resolve(false);
  return keepDebug(
    db,
    run,
    { pause: pause.id, node: pause.node, ...(pause.play ? { play: pause.play } : {}) },
    {
      op: op as KeptOp,
      ...(ask.host ? { host: ask.host } : {}),
      ...(ask.exprs ? { exprs: ask.exprs } : {}),
      ...(opened && ask.scope ? { scope: ask.scope } : {}),
      answer,
    },
  );
}
