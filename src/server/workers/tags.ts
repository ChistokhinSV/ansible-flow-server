// A worker's tags (ADR-0041 §1): the rule the server holds them to, in one place, so the Register
// and Edit forms say a tag it would refuse while it is typed (AFS-370, R3E5-3). Values only.

/** A worker has at most this many tags. */
export const MAX_TAGS = 16;

/** A tag: 1 to 40 lower-case letters, digits, dots, colons, dashes or underscores. */
export const TAG = /^[a-z0-9][a-z0-9._:-]{0,39}$/;

/** Why `tag` (as typed, before it is lower-cased) is not a tag, or undefined. */
export function tagProblem(typed: string): string | undefined {
  const tag = typed.trim().toLowerCase();
  if (!tag || TAG.test(tag)) return undefined;
  return `"${tag.slice(0, 40)}" is not a tag: 1 to 40 lower-case letters, digits, dots, colons, dashes or underscores`;
}
