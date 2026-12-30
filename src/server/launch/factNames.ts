// AFS-573: the names of the facts the code of a module can answer with. Only what is written there as
// a name counts as known: a map with its keys, `dict(...)`, or a variable that only gets such. A
// name that is put together when it runs, or code that is not followed here, can give any.
import { masked } from './jinja';

const DOCS = /^\s*(?:(?:DOCUMENTATION|EXAMPLES|RETURN)\s*=\s*)?r?("""|''')[\s\S]*?\1/gm;
const COMMENTS = /^\s*#.*$|\s#[^'"\n]*$/gm;
const TEXT = `\\\\?['"]`;
/** Reads a map and changes nothing in it. */
const READS = /^\s*\.\s*(get|items|keys|values|copy|pop)\s*\(/;
/** A name among words, not as a text. */
const word = (name: string) =>
  new RegExp(`(?<![\\w.'"])${name.replace('.', '\\.')}(?![\\w'"])`, 'g');

/** What the bracket at the start of `code` holds, in parts, and what follows it. */
function inside(code: string): { parts: string[]; rest: string } | undefined {
  const mask = masked(code);
  const parts: string[] = [];
  let depth = 0;
  let from = 1;
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i] as string;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if (!depth || (depth === 1 && c === ',')) {
      parts.push(code.slice(from, i));
      from = i + 1;
      if (!depth) return { parts: parts.filter((p) => p.trim()), rest: code.slice(from) };
    }
  }
  return undefined;
}

/** The facts this code can answer with; undefined: any. */
export function factNames(text: string): string[] | undefined {
  const code = text.replace(DOCS, '').replace(COMMENTS, '');
  const out = new Set<string>();
  const seen = new Set<string>();

  /** The names in a value; false: not all are written there. */
  const value = (at: string): boolean => {
    const start = at.trimStart();
    const map = start.startsWith('{');
    let rest: string;
    if (map || /^dict\s*\(/.test(start)) {
      const got = inside(map ? start : start.replace(/^dict\s*/, ''));
      if (!got) return false;
      const key = map ? new RegExp(`^\\s*(${TEXT})(\\w+)\\1\\s*:`) : /^(\s*)(\w+)\s*=(?!=)/;
      for (const part of got.parts) {
        const name = key.exec(part)?.[2];
        if (!name) return false;
        out.add(name);
      }
      rest = got.rest;
    } else {
      const name = /^(?:None\b|\[\s*\]|(?:self\.)?[A-Za-z_]\w*(?!\w*\s*[.([\w]))/.exec(start)?.[0];
      if (!name) return false;
      if (!/^(None|\[)/.test(name) && !variable(name)) return false;
      rest = start.slice(name.length);
    }
    const other = /^\s*if\b[^\n]*?\belse\b/.exec(rest);
    if (other) return value(rest.slice(other[0].length));
    return /^\s*($|[,)\]};\n]|\\?['"])/.test(rest) || /^[ \t]*\r?\n/.test(rest);
  };

  /** Everything the code gives this variable. */
  const variable = (name: string): boolean => {
    if (seen.has(name)) return true;
    seen.add(name);
    for (const m of code.matchAll(word(name))) {
      const before = code.slice(0, m.index);
      const after = code.slice(m.index + name.length);
      const set = /^\s*(?::[^=\n]+)?=(?!=)/.exec(after);
      const item = /^\s*(?:\[|\.\s*setdefault\s*\()\s*(['"])(\w+)\1\s*[\],]/.exec(after);
      const more = /^\s*\.\s*update\s*(?=\()/.exec(after);
      if (set) {
        if (!value(after.slice(set[0].length))) return false;
      } else if (item) out.add(item[2] as string);
      else if (more) {
        const got = inside(after.slice(more[0].length));
        const one = got?.parts.length === 1 && /^\s*(\{|dict\b)/.test(got.parts[0] as string);
        if (!got || !value(one ? (got.parts[0] as string) : `dict(${got.parts.join(',')})`))
          return false;
      } else if (
        !READS.test(after) &&
        // Where it is given as the facts, or only looked at.
        !/(?:\bansible_facts\\?['"]?\s*\]?\s*[=:]|\b(?:return|if|not|in|len\s*\())\s*$/.test(before)
      )
        return false;
    }
    return true;
  };

  // An answer that is read from somewhere can have facts of any name.
  if (/\bexit_json\s*\(\s*\*\*\s*(?!(?:self\.)?\w+\s*[,)])/.test(code)) return undefined;
  for (const [, name] of code.matchAll(
    /\b(\w+)\s*=(?!=)[^\n]*\b(?:json\.loads?|\w*\.?safe_load|literal_eval|from_json)\s*\(/g,
  ))
    if (new RegExp(`\\bexit_json\\s*\\([^)]*\\*\\*\\s*${name}\\b`).test(code)) return undefined;
  for (const m of code.matchAll(/\bansible_facts\b/g)) {
    const before = code.slice(0, m.index);
    const after = code.slice(m.index + m[0].length);
    const rest = after.replace(/^\\?['"]\s*\]?/, '');
    const quoted = rest !== after;
    // Asked for, taken away, or the value of a use that is followed by its name.
    if (/(?:\bpop\s*\(\s*|\bdel\s[^\n]*)\\?['"]$/.test(before) || /^\s*(not\s+)?in\b/.test(rest))
      continue;
    if (!quoted && (/(?:[=:]|\breturn)\s*$/.test(before) || READS.test(rest))) continue;
    const set = /^\s*[=:](?!=)/.exec(rest);
    const item = /^\s*(?:,\s*\{\s*\}\s*\)\s*)?\[\s*(['"])(\w+)\1\s*\]/.exec(rest);
    if (item) out.add(item[2] as string);
    else if (/^\s*\.\s*update\s*\(/.test(rest)) {
      const got = inside(rest.slice(rest.indexOf('(')));
      if (got?.parts.length !== 1 || !value(got.parts[0] as string)) return undefined;
    } else if (!set || !value(rest.slice(set[0].length))) return undefined;
  }
  return [...out];
}
