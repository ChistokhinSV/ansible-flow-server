// AFS-575: an operation published at one commit and launched at a newer one keeps one set of start
// values for both. What is unused is worked out at both commits, so each tab says when the values
// fit only one of them, and settling it for the newest never undoes itself at the published one:
// from there the only way on is Update to latest.
import type { UnusedValue } from '../server/launch/unused';
import { ApiError, answerLost, api } from './api';
import { ask } from './confirm';
import { Link } from './router';
import { useLoad } from './ui';
import { UnusedValues } from './unusedValues';

type Fields = readonly { name: string; secret?: boolean }[];
interface Fit {
  fields: Fields;
  unused: UnusedValue[];
}

/** The address of Settings with what Update to latest brings opened (actions.tsx). */
export const UPDATE_LATEST = 'update-latest';

const short = (commit: string) => commit.slice(0, 12);
const namesOf = (values: readonly UnusedValue[]) => values.map((u) => u.name).join(', ');

/** How the kept values fit the flow at a commit; undefined: the flow cannot be read there. */
async function fitAt(config: string, commit: string): Promise<Fit | undefined> {
  const fitOf = (form: { fields: Fields; unused?: UnusedValue[] }): Fit => ({
    fields: form.fields,
    unused: form.unused ?? [],
  });
  try {
    return fitOf(await api.launchForm(config, { commit }));
  } catch (e) {
    if (answerLost(e)) throw e;
    const form = e instanceof ApiError ? (e.details.form as Partial<Fit> | undefined) : undefined;
    return form?.fields ? fitOf(form as Fit) : undefined;
  }
}

/** What a press on the newest commit's values does to the published form; undefined: nothing. */
function pressAsks(
  published: string,
  fit: Fit | undefined,
  value: UnusedValue,
  to?: string,
): string | undefined {
  // Stopped already: this press does not stop it.
  if (fit?.unused.length) return undefined;
  const what = to
    ? `Move the start value for ${value.name} to ${to}?`
    : `Remove the ${value.stored ? 'stored value' : 'start value'} for ${value.name}?`;
  const runs = `Its published form runs commit ${short(published)}`;
  if (!fit)
    return `${what} ${runs}, whose flow could not be read: it is not known whether the form still runs after this.`;
  if (to && !fit.fields.some((f) => f.name === to && !f.secret))
    return `${what} ${runs}, whose flow has no start value ${to}. Its published form then waits for Update to latest: nobody can run it until then.`;
  return `${what} ${runs}, whose flow takes ${value.name}: it would run without this value, or not at all when it needs one.`;
}

export function OperationValues({
  config,
  name,
  inputs,
  form,
  published,
  settings,
  mayChange,
  onChanged,
}: {
  config: string;
  name: string;
  inputs: Record<string, unknown>;
  /** The flow as the tab shows it. */
  form: { commit?: string; fields: Fields; unused?: UnusedValue[] | undefined };
  /** The commit its form is pinned to, when it is. */
  published?: string | undefined;
  /** The operation's Settings. */
  settings: string;
  mayChange: boolean;
  onChanged(): void;
}) {
  const asks = mayChange && !!published;
  const both = useLoad(async () => {
    if (!asks) return undefined;
    const { latest } = await api.publicationUpdate(config);
    if (latest === published) return { latest, same: true as const };
    const [old, next] = await Promise.all([
      fitAt(config, published),
      latest ? fitAt(config, latest) : undefined,
    ]);
    return { latest, old, next };
  }, [config, published, asks, form.commit]);
  const values = { config, name, inputs, mayChange };
  const settled = () => {
    both.reload();
    onChanged();
  };
  if (!asks || both.data?.same)
    return (
      <UnusedValues {...values} unused={form.unused} fields={form.fields} onChanged={settled} />
    );
  if (!both.data)
    return (
      <>
        <UnusedValues
          {...values}
          unused={form.unused}
          fields={form.fields}
          waiting
          onChanged={settled}
        />
        {both.error && (
          <p className="notice warn" role="status" data-published-unread>
            Whether the start values fit its published form is not known: {both.error}{' '}
            <button type="button" onClick={both.reload}>
              Read again
            </button>
          </p>
        )}
      </>
    );
  const { latest, old, next } = both.data;
  const update = <Link to={`${settings}#${UPDATE_LATEST}`}>Update to latest</Link>;
  // The flow is gone from the branch, say: only the published form runs, so its commit counts.
  if (!next)
    return (
      <UnusedValues
        {...values}
        unused={old?.unused}
        fields={old?.fields ?? []}
        at={`the published commit ${short(published)}`}
        onChanged={settled}
      />
    );
  const stopped = old?.unused ?? [];
  const elsewhere =
    form.commit === latest || form.commit === published
      ? []
      : (form.unused ?? []).filter((u) => !next.unused.some((n) => n.name === u.name));
  return (
    <>
      <UnusedValues
        {...values}
        unused={next.unused}
        fields={next.fields}
        at={`the newest commit ${short(latest as string)}`}
        before={async (value, to) => {
          const question = pressAsks(published, old, value, to);
          return (
            !question || ask(question, { yes: to ? `Move it to ${to}` : `Remove ${value.name}` })
          );
        }}
        onChanged={settled}
      />
      {stopped.length > 0 ? (
        <p className="notice warn" role="status" data-published-stopped>
          Its published form does not run: it is at commit <code>{short(published)}</code>, whose
          flow does not take the {stopped.length === 1 ? 'value' : 'values'} kept for{' '}
          {namesOf(stopped)}.{' '}
          {next.unused.length
            ? 'Settle the values above, then use '
            : `They fit the newest commit ${short(latest as string)}: it runs again after `}
          {update}.
        </p>
      ) : next.unused.length > 0 && old ? (
        <p className="notice info" role="status" data-published-waits>
          Its published form still runs, at commit <code>{short(published)}</code>, whose flow takes
          these values. Once they are changed for the newest commit, it needs {update}.
        </p>
      ) : !old ? (
        <p className="notice warn" role="status" data-published-unread>
          Whether its published form still runs is not known: the flow at its commit{' '}
          <code>{short(published)}</code> could not be read. {update} moves it to the newest one.
        </p>
      ) : null}
      {elsewhere.length > 0 && (
        <p className="notice warn" role="status" data-unused-elsewhere>
          The flow at the commit chosen here does not take the values kept for {namesOf(elsewhere)},
          so it cannot be launched there. They fit the newest commit.
        </p>
      )}
    </>
  );
}
