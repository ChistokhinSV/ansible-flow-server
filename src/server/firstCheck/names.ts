// AFS-308: the name of a first check's operation, worked out the same on the sheet and
// on the server: the sheet said "Rollback (check)" while the server made "Rollback (check 2)".

/** "<name> (check)", or "(check 2)", "(check 3)" … when that name is taken in the project. */
export function freeConfigName(name: string, taken: readonly string[]): string {
  const has = new Set(taken);
  let out = `${name} (check)`;
  for (let n = 2; has.has(out); n++) out = `${name} (check ${n})`;
  return out;
}

/**
 * AFS-413: an operation made to keep, not a first check: "<name>", or "<name> 2", "<name> 3" …
 * when that name is taken in the project.
 */
export function freeOperationName(name: string, taken: readonly string[]): string {
  const has = new Set(taken);
  let out = name;
  for (let n = 2; has.has(out); n++) out = `${name} ${n}`;
  return out;
}
