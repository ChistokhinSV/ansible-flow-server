// The arguments of a server tool, held to its input schema before the tool runs. An agent that
// sends `step: "true"` or a filter under another name means something by it: dropped, the run does
// not stop at its steps and the list is wider than asked. So anything the schema does not take is
// refused, in words the agent can act on. How large a number may be is left to the tool.

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  enum?: unknown[];
  anyOf?: Schema[];
  minItems?: number;
};

const typeOf = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;

const TYPE_WORDS: Record<string, string> = {
  string: 'text',
  boolean: 'true or false',
  integer: 'a whole number',
  number: 'a number',
  array: 'a list',
  object: 'an object',
};

/** What a schema takes, in a few words. */
function takes(s: Schema): string {
  if (s.anyOf) return s.anyOf.map(takes).join(', or ');
  if (s.enum) return `one of ${s.enum.join(', ')}`;
  const type = [s.type ?? []].flat().map((t) => TYPE_WORDS[t] ?? t);
  if (s.type === 'array' && s.items) {
    const item = s.items.enum ? takes(s.items) : s.items.type === 'string' ? 'text' : undefined;
    return `a list${item ? ` of ${item}` : ''}${s.minItems ? ` with at least ${s.minItems}` : ''}`;
  }
  return type.join(' or ');
}

function fits(v: unknown, s: Schema): boolean {
  if (s.anyOf) return s.anyOf.some((o) => fits(v, o));
  if (s.type) {
    const is = typeOf(v);
    const types = [s.type].flat();
    if (!types.includes(is) && !(is === 'integer' && types.includes('number'))) return false;
  }
  if (s.enum && !s.enum.includes(v)) return false;
  if (Array.isArray(v))
    return (
      v.length >= (s.minItems ?? 0) && (!s.items || v.every((i) => fits(i, s.items as Schema)))
    );
  return true;
}

/** What is wrong with a tool's arguments; undefined: nothing. The value is not repeated. */
export function argumentProblem(
  schema: Record<string, unknown>,
  input: Record<string, unknown>,
): string | undefined {
  const s = schema as Schema;
  const known = s.properties ?? {};
  const names = Object.keys(known);
  for (const name of Object.keys(input))
    if (!Object.hasOwn(known, name))
      return `Unknown argument ${name.slice(0, 60)}: ${names.length ? `it takes ${names.join(', ')}` : 'it takes none'}`;
  for (const name of s.required ?? [])
    if (input[name] === undefined) return `${name} is needed: ${takes(known[name] ?? {})}`;
  for (const [name, value] of Object.entries(input)) {
    const own = known[name] as Schema;
    if (!fits(value, own)) return `${name} must be ${takes(own)}`;
    // A map of texts (a launch's inputs): each value, by its name.
    const each = own.additionalProperties;
    if (each && typeof each === 'object')
      for (const [key, v] of Object.entries(value as object))
        if (!fits(v, each)) return `${name}.${key.slice(0, 60)} must be ${takes(each)}`;
  }
  return undefined;
}
