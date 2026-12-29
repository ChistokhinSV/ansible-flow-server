// What a merge says it lost of a flow's wires, whatever the designer that merged it: read from the
// texts. A colleague grouped steps into a subflow while the draft put a step between them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type FlowCommand, planCommand } from '@ansible-flow/core/flow/commands';
import { createIdFactory } from '@ansible-flow/core/flow/ids';
import type { FlowNode } from '@ansible-flow/core/flow/types';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { wiresLeftOut } from '../../src/server/drafts/mergeCheck';

const BASE = readFileSync(join(__dirname, '../fixtures/hello.flow.yaml'), 'utf8');
const PING = '01M6GPM979RJPCDJ0XFF22GBSV';
const FACTS = '01M6GPM99KC9TX091MCH61REQV';
const HELLO = '01M6GPM9B1D563X8PKD5041JHV';
const AFTER_PING = '01M6GPM97W4B2AMEW6HFHXRBCG';
const newId = createIdFactory();
const run = (text: string, command: FlowCommand) => planCommand(text, command, { newId }).text;
const nodesOf = (text: string) => parse(text).nodes as FlowNode[];

const grouped = run(BASE, { kind: 'extractSubflow', nodes: [PING, FACTS], title: 'Look first' });
const inserted = run(BASE, {
  kind: 'addNode',
  type: 'task',
  title: 'Wait a moment',
  insertOn: AFTER_PING,
});
const wait = nodesOf(inserted).find((n) => n.title === 'Wait a moment') as FlowNode;

describe('wiresLeftOut (R4T5-1)', () => {
  it('a wire that leaves by the port of a new subflow is still there', () => {
    expect(wiresLeftOut(BASE, BASE, grouped, grouped)).toEqual([]);
    expect(wiresLeftOut(BASE, grouped, BASE, grouped)).toEqual([]);
    // The step went into the group with the two it stands between.
    const doc = parse(grouped);
    const sub = doc.nodes.find((n: FlowNode) => n.title === 'Look first').subflow;
    const old = sub.edges.find((e: { from: { node: string } }) => e.from.node === PING);
    sub.nodes.push(wait);
    sub.edges = sub.edges.filter((e: unknown) => e !== old);
    for (const [from, to] of [
      [PING, wait.id],
      [wait.id, FACTS],
    ])
      sub.edges.push({
        id: newId(),
        from: { node: from, port: 'ok_hosts' },
        to: { node: to, port: 'in' },
      });
    expect(wiresLeftOut(BASE, inserted, grouped, stringify(doc))).toEqual([]);
  });

  it('a wire that leads nowhere in the result is named by its steps', () => {
    const doc = parse(grouped);
    doc.nodes.push(wait);
    const lost = wiresLeftOut(BASE, inserted, grouped, stringify(doc));
    expect(lost).toContain(
      `the wire from "Check the host answers" (ok_hosts) to "Wait a moment" would be gone`,
    );
    expect(lost.join()).not.toMatch(/[0-9A-HJKMNP-TV-Z]{26}/);
  });

  it('an open fail port one grouped and the other wired is not lost', () => {
    const at = (e: { from: { node: string; port: string } }) => `${e.from.node}.${e.from.port}`;
    const doc = parse(BASE);
    doc.edges = doc.edges.filter((e: never) => at(e) !== `${FACTS}.failed_hosts`);
    const open = stringify(doc);
    const group = run(open, { kind: 'extractSubflow', nodes: [PING, FACTS], title: 'Look first' });
    const wired = run(open, {
      kind: 'connect',
      from: { node: FACTS, port: 'failed_hosts' },
      to: { node: HELLO, port: 'in' },
    });
    const merged = parse(group);
    const sub = merged.nodes.find((n: FlowNode) => n.title === 'Look first');
    sub.ports = [...(sub.ports ?? []), 'facts_failed'];
    sub.subflow.boundary.outputs.facts_failed = [{ node: FACTS, port: 'failed_hosts' }];
    merged.edges.push({
      id: newId(),
      from: { node: sub.id, port: 'facts_failed' },
      to: { node: HELLO, port: 'in' },
    });
    expect(wiresLeftOut(open, group, wired, stringify(merged))).toEqual([]);
    // Without that port the new wire is gone, and said so.
    expect(wiresLeftOut(open, group, wired, group)).toEqual([
      expect.stringMatching(/ \(failed_hosts\) to ".+" would be gone$/),
    ]);
  });

  it('an answer that cuts the wire both versions had is said, one side having cut it is not', () => {
    const cut = (text: string) => {
      const doc = parse(text);
      doc.edges = doc.edges.filter(
        (e: { from: { node: string; port: string } }) =>
          e.from.node !== HELLO || e.from.port !== 'ok_hosts',
      );
      return stringify(doc);
    };
    const asked = [{ id: 'x', kind: 'wire' as const, label: 'Say hello', node: HELLO }];
    // Asked about or not: both versions went on from this step.
    expect(wiresLeftOut(BASE, inserted, BASE, cut(inserted), asked)).toEqual([
      expect.stringMatching(/^the wire from "Say hello" \(ok_hosts\) to ".+" would be gone$/),
    ]);
    expect(wiresLeftOut(BASE, cut(inserted), BASE, cut(inserted))).toEqual([]);
    // A step gone from the middle with its wires: no wire to name, the line is cut all the same.
    const doc = parse(inserted);
    doc.nodes = doc.nodes.filter((n: FlowNode) => n.id !== HELLO);
    doc.edges = doc.edges.filter(
      (e: { from: { node: string }; to: { node: string } }) =>
        e.from.node !== HELLO && e.to.node !== HELLO,
    );
    expect(wiresLeftOut(BASE, inserted, BASE, stringify(doc), asked)).toEqual([
      'the main line would no longer reach an end step',
    ]);
  });
});
