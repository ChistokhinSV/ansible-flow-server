// Reads the service's settings file as systemd reads an EnvironmentFile (AFS-567), for the
// ansible-flow-server command and install.sh. A shell reads it by other rules: with `&`, `$` or `#`
// in a value the command got other settings than the service, and worked on another database.
//   node env-file.cjs <file>          every setting, as `export` lines for a shell's eval
//   node env-file.cjs <file> <NAME>   the value of one, nothing when it is not set
// The rules are systemd's own (parse_env_file_internal in src/basic/env-file.c): quotes and
// backslashes as described there, `#` and `;` begin a comment only at the start of a line, and
// nothing is expanded.
const { readFileSync } = require('node:fs');

const isNewline = (c) => c === '\n' || c === '\r';
const isBlank = (c) => c === ' ' || c === '\t' || isNewline(c);
/** What a backslash takes its meaning from inside double quotes. */
const ESCAPED = '"\\`$';

/** The settings of the text, and notes on what systemd does not take. */
function parse(text) {
  const settings = new Map();
  const notes = [];
  let state = 'start';
  let key = '';
  let value = '';
  // How much of the value stays when the blanks at its end go; -1: all of it.
  let keep = -1;
  let line = 1;
  let keyLine = 1;

  const push = () => {
    const name = key.replace(/[ \t]+$/, '');
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      settings.set(name, state === 'value' && keep >= 0 ? value.slice(0, keep) : value);
    else
      notes.push(`line ${keyLine}: not a setting's name, so the service does not take it either`);
    key = '';
    value = '';
  };

  for (const c of text) {
    const newline = isNewline(c);
    switch (state) {
      case 'start':
        if (c === '#' || c === ';') state = 'comment';
        else if (!isBlank(c)) {
          state = 'key';
          key = c;
          keyLine = line;
        }
        break;
      case 'key':
        if (newline) {
          notes.push(`line ${keyLine}: it has no "=", so the service does not take it either`);
          state = 'start';
        } else if (c === '=') {
          state = 'before';
          keep = -1;
        } else key += c;
        break;
      // Before the value, and after a quoted part of it.
      case 'before':
        if (newline) {
          push();
          state = 'start';
        } else if (c === "'") state = 'single';
        else if (c === '"') state = 'double';
        else if (c === '\\') state = 'escape';
        else if (!isBlank(c)) {
          state = 'value';
          value += c;
        }
        break;
      case 'value':
        if (newline) {
          push();
          state = 'start';
        } else if (c === '\\') {
          state = 'escape';
          keep = -1;
        } else {
          if (!isBlank(c)) keep = -1;
          else if (keep < 0) keep = value.length;
          value += c;
        }
        break;
      case 'escape':
        state = 'value';
        if (!newline) value += c;
        break;
      case 'single':
        if (c === "'") state = 'before';
        else value += c;
        break;
      case 'double':
        if (c === '"') state = 'before';
        else if (c === '\\') state = 'double-escape';
        else value += c;
        break;
      case 'double-escape':
        state = 'double';
        if (ESCAPED.includes(c)) value += c;
        else if (c !== '\n') value += `\\${c}`;
        break;
      case 'comment':
        if (c === '\\') state = 'comment-escape';
        else if (newline) state = 'start';
        break;
      case 'comment-escape':
        if (newline)
          notes.push(
            `line ${line}: a comment ends with a backslash, and systemd before 254 takes the next line for a part of it. Take the backslash away`,
          );
        state = newline ? 'start' : 'comment';
        break;
    }
    if (c === '\n') line++;
  }
  // The last line without its end. (A comment or a name alone is no setting.)
  if (!['start', 'key', 'comment', 'comment-escape'].includes(state)) push();
  return { settings, notes };
}

const [file, wanted] = process.argv.slice(2);
try {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    readFileSync(file),
  );
  // systemd refuses the whole file then, and the service does not start.
  if (text.includes('\0')) throw new Error('it has a NUL character');
  const { settings, notes } = parse(text);
  if (wanted) process.stdout.write(settings.get(wanted) ?? '');
  else {
    // Never the line itself: it may hold a password.
    for (const note of notes) process.stderr.write(`${file}, ${note}\n`);
    const quoted = (v) => `'${v.replaceAll("'", "'\\''")}'`;
    for (const [name, value] of settings) process.stdout.write(`export ${name}=${quoted(value)}\n`);
  }
} catch (e) {
  const why = e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'it is not UTF-8 text' : e.message;
  process.stderr.write(
    `The settings cannot be read, and the service cannot read them either: ${file}: ${why}\n`,
  );
  process.exitCode = 1;
}
