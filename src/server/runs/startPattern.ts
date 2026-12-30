// The `hosts:` of the plays a run starts on, as the server's designer version writes them: a list of
// one device was joined to its bare name, which Ansible cuts at blanks and colons ("core 01" ran on
// the group core). A newer designer writes them right, and nothing here matches then.

const START = /\{\{ (\w+) if \1 is string else \1 \| join\(','\) \}\}/g;
const WAITING = /\{\{ groups\['(\w+)'\] \| default\(\[\]\) \| join\(','\) or 'afd_no_hosts' \}\}/g;
const CARRIED = "{{ (afd_carried | default({})) | list | join(',') or 'afd_no_hosts' }}";

/** The generated files with patterns that keep a lone device's name whole. */
export function wholeNames<T extends { text: string }>(files: readonly T[]): T[] {
  return files.map((f) => ({
    ...f,
    text: f.text
      .replace(
        START,
        (_all, n: string) =>
          `{{ ${n} if ${n} is string else ${n} | join(',') ~ (',' if ${n} | length == 1 and (${n}[0] | string in groups['all'] or ' ' in ${n}[0] | string | trim) else '') }}`,
      )
      .replace(
        WAITING,
        (_all, g: string) => `{{ '${g}' if groups['${g}'] | default([]) else 'afd_no_hosts' }}`,
      )
      .replaceAll(
        CARRIED,
        () =>
          "{{ (afd_carried | default({})) | list | join(',') ~ ',' if afd_carried | default({}) else 'afd_no_hosts' }}",
      ),
  }));
}
