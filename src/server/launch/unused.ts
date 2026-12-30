// AFS-571: values an operation keeps for inputs its flow no longer has. Left out without a word,
// the run would take the flow's own default in their place: it is stopped before it starts, and
// the pages say which value it is and take it away or move it.

/** A kept value the flow has no use for. */
export interface UnusedValue {
  name: string;
  /**
   * `gone`: the flow has no such input. `secret`: it is a secret input now, which takes no start
   * value. `plain`: it is no secret any more, and only a secret takes a stored value.
   */
  why: 'gone' | 'secret' | 'plain';
  /** A stored secret input; else a start value. */
  stored?: true;
}

export function unusedValues(
  fields: readonly { name: string; secret?: boolean }[],
  inputs: Readonly<Record<string, unknown>>,
  stored: readonly string[],
): UnusedValue[] {
  const byName = new Map(fields.map((f) => [f.name, f]));
  return [
    ...Object.keys(inputs).flatMap((name): UnusedValue[] => {
      const field = byName.get(name);
      if (!field) return [{ name, why: 'gone' }];
      return field.secret && !stored.includes(name) ? [{ name, why: 'secret' }] : [];
    }),
    ...stored.flatMap((name): UnusedValue[] => {
      const field = byName.get(name);
      if (!field) return [{ name, why: 'gone', stored: true }];
      return !field.secret && !(name in inputs) ? [{ name, why: 'plain', stored: true }] : [];
    }),
  ];
}

/** Why it stops a run, in words; `commit`: when the run is of a commit of its own. */
export function unusedWords(value: UnusedValue, operation: string, commit?: string): string {
  const { why, stored } = value;
  const name = value.name.slice(0, 60);
  const at = commit ? ` at commit ${commit.slice(0, 12)}` : '';
  const what = `The operation ${operation} keeps a ${stored ? 'stored value' : 'start value'} for ${name}`;
  if (why === 'secret')
    return `${what}, which is a secret input${at} and takes none: remove it and store the value on the launch form`;
  if (why === 'plain')
    return `${what}, which is not a secret input${at}: remove it and give it as a start value`;
  return `${what}, and its flow has no such input${at}: remove it, or move it to another input, on the operation's Launch tab`;
}
