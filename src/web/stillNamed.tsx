// R6T7-7: what still uses a name that a change of an inventory takes away, with where to change it.
import type { NamedBy, StillNamed as Still } from '../server/inventory/stillNamedTypes';
import { Link } from './router';

const enc = encodeURIComponent;
const addressOf = ({ operation: o, schedule }: NamedBy) =>
  `/w/${enc(o.workspace)}/${enc(o.project)}/launch/${enc(o.id)}/${schedule ? 'schedules' : 'settings'}`;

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
            {n.by.map((b) => (
              <li key={`${b.operation.id}:${b.schedule?.id ?? ''}:${b.where}`}>
                <Link to={addressOf(b)}>{b.schedule?.name ?? b.operation.name}</Link>
                {b.schedule ? `, a schedule of ${b.operation.name}` : ''}: {b.where}
                {b.pinned ? ' (it runs an older commit: from its next update on)' : ''}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
