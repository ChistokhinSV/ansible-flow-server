// AFS-569: what still uses a name that a change of an inventory takes away, with where to change it.
import { Fragment } from 'react';
import type { NamedBy, StillNamed as Still } from '../server/inventory/stillNamedTypes';
import { Link } from './router';

const enc = encodeURIComponent;
const addressOf = ({ operation: o, schedule }: NamedBy) =>
  `/w/${enc(o.workspace)}/${enc(o.project)}/launch/${enc(o.id)}/${schedule ? 'schedules' : 'settings'}`;

/** One line for each operation, with its own places and its schedules on it. */
const byOperation = (by: NamedBy[]) => {
  const lines = new Map<string, NamedBy[]>();
  for (const b of by) lines.set(b.operation.id, [...(lines.get(b.operation.id) ?? []), b]);
  return [...lines.values()];
};

export function StillNamed({ names, saved }: { names?: Still[] | undefined; saved?: boolean }) {
  if (!names?.length) return null;
  return (
    <div className="notice warn inv-problems" role="note" data-still-named>
      {names.map((n) => (
        <div key={`${n.kind}:${n.name}`}>
          <p>
            These still use the {n.kind} <code>{n.name}</code>
            {n.now ? (
              <>
                {' '}
                ({saved ? 'now' : 'to be'} <code>{n.now}</code>)
              </>
            ) : null}
            . Their runs {saved ? 'do not find' : 'will not find'} it until they are changed too:
          </p>
          <ul>
            {byOperation(n.by).map((places) => (
              <li key={places[0]?.operation.id}>
                {places.map((b, i) => (
                  <Fragment key={`${b.schedule?.id ?? ''}:${b.where}`}>
                    {i > 0 && '; '}
                    {(i === 0 || b.schedule) && (
                      <>
                        <Link to={addressOf(b)}>{b.schedule?.name ?? b.operation.name}</Link>
                        {b.schedule ? `, a schedule of ${b.operation.name}` : ''}:{' '}
                      </>
                    )}
                    {b.where}
                    {b.pinned ? ' (it runs an older commit: from its next update on)' : ''}
                  </Fragment>
                ))}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
