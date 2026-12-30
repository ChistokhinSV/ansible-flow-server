// AFS-568: commits the project's source no longer has: on every tab of the project until somebody
// says that they read it, and on its Branches tab for as long as the server keeps them.
import { useState } from 'react';
import {
  type CommitsLost,
  KEPT_DAYS,
  type LostWaits,
  lostWords,
  newestWords,
} from '../server/projects/lostTypes';
import { refProblem } from '../server/projects/refName';
import { api, type Project } from './api';
import { Link } from './router';
import { Field, Fold, Form, messageOf, refuse, Time } from './ui';

export type LostHere = CommitsLost & { waits?: LostWaits };

/** Before a run: it takes the older state of a branch. `project`: its page, for who may open it. */
export const OlderState = ({
  lost,
  project,
}: {
  lost?: Pick<CommitsLost, 'branch' | 'count'> | undefined;
  project?: string | undefined;
}) =>
  lost ? (
    <p className="notice warn" role="note" data-commits-lost>
      {lostWords(lost)}: this runs the older state of {lost.branch}.
      {project && (
        <>
          {' '}
          The <Link to={project}>project's page</Link> has what is gone.
        </>
      )}
    </p>
  ) : null;

/** The question before an address is taken that has not all the commits. */
export const loseQuestion = (lost: Pick<CommitsLost, 'branch' | 'count' | 'commits'>[]): string =>
  `The repository at this address does not have all the commits of this project: ${lost
    .map(
      (l) => `${l.branch} would lose ${l.count}${l.commits.length ? ` (${newestWords(l)})` : ''}`,
    )
    .join(
      '; ',
    )}. Runs would take the older state. The server keeps the commits for ${KEPT_DAYS} days.`;

function One({
  lost,
  project,
  mayChange,
  onChanged,
}: {
  lost: LostHere;
  project: Project;
  mayChange: boolean;
  onChanged(): void;
}) {
  const [making, setMaking] = useState(false);
  const [name, setName] = useState(`recovered-${lost.branch}-${lost.from.slice(0, 7)}`);
  const [made, setMade] = useState<string>();
  const [error, setError] = useState<string>();
  const read = async () => {
    setError(undefined);
    try {
      await api.lostCommitsSeen(project.id, lost.id);
      onChanged();
    } catch (e) {
      setError(messageOf(e));
    }
  };
  const { runs, drafts, pinned } = lost.waits ?? {};
  return (
    <div className="lost-commits" data-lost={lost.branch}>
      <p>
        <strong>{lostWords(lost)}.</strong> It was at <code>{lost.from.slice(0, 12)}</code>
        {lost.to ? (
          <>
            {' '}
            and is at <code>{lost.to.slice(0, 12)}</code> since <Time at={lost.at} />.
          </>
        ) : (
          <>
            , and the source has no such branch since <Time at={lost.at} />.
          </>
        )}{' '}
        {lost.readdressedBy
          ? `${lost.readdressedBy} changed the project's address or its credential just before.`
          : 'Somebody forced a push there, or the git server was put back to an older copy.'}
      </p>
      <ul className="plain">
        {lost.commits.map((c) => (
          <li key={c.commit}>
            <code>{c.commit.slice(0, 8)}</code> {c.subject}{' '}
            <span className="muted">
              {c.author}
              {c.savedBy ? `, saved here by ${c.savedBy}` : ''}
            </span>
          </li>
        ))}
        {lost.count > lost.commits.length && (
          <li className="muted">and {lost.count - lost.commits.length} more</li>
        )}
      </ul>
      {runs?.map((r) => (
        <p key={r.id}>
          <Link to={`/runs/${encodeURIComponent(r.id)}`}>
            {r.flow} #{r.number}
          </Link>{' '}
          {r.waiting ? 'waits for a decision' : 'goes on'} with one of these commits.
        </p>
      ))}
      {!!drafts?.length && <p>Drafts that began from them: {drafts.join(', ')}.</p>}
      {!!pinned?.length && <p>Set to one of them, and still running it: {pinned.join(', ')}.</p>}
      {lost.runs && lost.to && !lost.seen && (
        <p>
          Runs take the older state of {lost.branch} now. Schedules, signed links and service
          accounts start no real run of it until somebody says here that they read this.
        </p>
      )}
      {lost.seen && (
        <p className="muted">
          Read by {lost.seen.by}, <Time at={lost.seen.at} />.
        </p>
      )}
      {made && (
        <p role="status">
          The branch <code>{made}</code> has them now. Merge it into {lost.branch} for runs to take
          them.
        </p>
      )}
      {error && (
        <p className="bad-text" role="alert">
          {error}
        </p>
      )}
      {mayChange && !making && (
        <div className="actions">
          {!made && (
            <button type="button" onClick={() => setMaking(true)}>
              Make a branch from them
            </button>
          )}
          {!lost.seen && (
            <button type="button" onClick={() => void read()}>
              I have read this
            </button>
          )}
        </div>
      )}
      {making && (
        <Form
          submit="Make the branch"
          onCancel={() => setMaking(false)}
          onSubmit={async () => {
            const why = refProblem(name.trim());
            if (why) refuse('name', why);
            await api.createBranch(project.id, { name: name.trim(), from: lost.from });
            setMade(name.trim());
            setMaking(false);
            onChanged();
          }}
        >
          <Field
            label="Name of the branch"
            name="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            autoFocus
          />
        </Form>
      )}
    </div>
  );
}

export function LostCommits({
  lost,
  project,
  mayChange,
  all,
  onChanged,
}: {
  lost: LostHere[];
  project: Project;
  mayChange: boolean;
  /** Those that were read too (the Branches tab). */
  all: boolean;
  onChanged(): void;
}) {
  const open = lost.filter((l) => !l.seen);
  const read = all ? lost.filter((l) => l.seen) : [];
  const one = (l: LostHere) => (
    <One key={l.id} lost={l} project={project} mayChange={mayChange} onChanged={onChanged} />
  );
  return (
    <>
      {open.length > 0 && (
        <section className="notice warn" aria-label="Commits gone from the source">
          {open.map(one)}
        </section>
      )}
      {read.length > 0 && (
        <section className="panel" aria-label="Commits the server still keeps">
          <Fold summary={`Commits gone from the source, kept here (${read.length})`}>
            {read.map(one)}
          </Fold>
        </section>
      )}
    </>
  );
}
