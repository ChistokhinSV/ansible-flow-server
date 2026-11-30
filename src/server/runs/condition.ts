// AFS-310: a pause point's condition is a Jinja expression the debug engine evaluates per host at
// the step's gate. One that cannot parse there ("inventory_hostname ==") never matches and says so
// only in the Debug Console, late: it is refused when it is saved. This is not Jinja's parser
// (the server has none): it catches what cannot be an expression in any case, an unclosed quote
// or bracket, and an operator with nothing after it, and lets the rest through to the engine.
import { normalPoints, type PointSpec } from '@ansible-flow/core/run/step';

/** Operators that take something after them. */
const BINARY = new Set([
  '==',
  '!=',
  '<=',
  '>=',
  '<',
  '>',
  '+',
  '-',
  '*',
  '**',
  '/',
  '//',
  '%',
  '~',
  '|',
  '.',
  'and',
  'or',
  'not',
  'in',
  'is',
]);
/** Of those, the ones that may also open an expression (`not x`, `-1`). */
const PREFIX = new Set(['not', '-', '+']);
const CLOSES: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const OPERATOR = /^(?:\*\*|\/\/|==|!=|<=|>=|[<>+\-*/%~|.,:=!])/;
const WORD = /^[A-Za-z_][A-Za-z0-9_]*/;
const NUMBER = /^\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?/;

/** Why a condition cannot be a Jinja expression, in words; undefined when it may be one. */
export function conditionProblem(text: string): string | undefined {
  const tokens: string[] = [];
  const open: string[] = [];
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const c = text[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) return `The quote ${c} is not closed`;
      tokens.push('value');
      i = j + 1;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      open.push(c);
      tokens.push(c);
      i++;
      continue;
    }
    if (c in CLOSES) {
      if (open.pop() !== CLOSES[c]) return `${c} closes nothing that is open`;
      const before = tokens.at(-1);
      if (before && BINARY.has(before)) return `${before} has nothing after it`;
      tokens.push(c);
      i++;
      continue;
    }
    const word = WORD.exec(rest)?.[0] ?? NUMBER.exec(rest)?.[0];
    if (word) {
      tokens.push(BINARY.has(word) ? word : 'value');
      i += word.length;
      continue;
    }
    const op = OPERATOR.exec(rest)?.[0];
    if (!op) return `${c} cannot be in a Jinja expression`;
    // `=` names a filter's argument (default(value=1)); `!` alone is nothing.
    if (op === '!') return '! is not an operator here (!= compares, not negates)';
    const before = tokens.at(-1);
    // Two operators in a row: only `not`, a sign, or `is not` / `not in` may follow one.
    if (before && BINARY.has(before) && !PREFIX.has(op)) return `${before} is followed by ${op}`;
    if (!before && BINARY.has(op) && !PREFIX.has(op)) return `It starts with ${op}`;
    tokens.push(op);
    i += op.length;
  }
  if (open.length) return `${open.at(-1)} is not closed`;
  const last = tokens.at(-1);
  if (last && (BINARY.has(last) || last === ',' || last === ':'))
    return `It ends with ${last}: something must follow it`;
  return undefined;
}

/** A refusal for the first pause point whose condition cannot parse; undefined when none. */
export function pointsProblem(points: readonly PointSpec[] | undefined): string | undefined {
  for (const p of normalPoints([...(points ?? [])])) {
    if (typeof p === 'string' || !p.condition?.trim()) continue;
    const why = conditionProblem(p.condition);
    if (why) return `The pause point's condition does not parse: ${why}.`;
  }
  return undefined;
}
