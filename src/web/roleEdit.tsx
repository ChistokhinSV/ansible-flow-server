// AFS-404: a role edited as a flow (Open as flow on roles/<name> in Files, Edit Role as Flow on a
// role step). The page opens the role's draft at once and shows it on the designer's canvas with
// the draft bar of a flow's draft: Save writes the role's own files, Discard drops the draft, and
// Check… runs the role through a step of its own with any operation's inventory and hosts.
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { atLeast, useProjectAccess } from './access';
import { api, type Draft } from './api';
import { AWAY_WORDS } from './draftWords';
import {
  type Activity,
  addActivity,
  coAuthorWords,
  DraftBar,
  DraftInfo,
  unsentWords,
  useHeldCanvas,
} from './flow';
import { launchAddress } from './launch';
import { Link, navigate } from './router';
import { useSaveKey } from './saveKey';
import type { ThemeChoice } from './theme';
import { Breadcrumb, messageOf, PageHead, ProjectName, useLoad, WorkspaceName } from './ui';

type Person = {
  login: string;
  name: string;
  tabs?: number;
  saving?: boolean;
  discarding?: boolean;
};

/** The address of a role's editor: roles/<name> (or a folder's roles/<name>). */
export const roleEditAddress = (workspace: string, project: string, dir: string) =>
  `/w/${workspace}/${project}/role/${dir}`;

/** A role folder: roles/<name>, at the top or in a folder (as the server takes it). */
export const ROLE_FOLDER = /^(?:[^/]+\/)*roles\/[A-Za-z0-9_.-]+$/;

export function RoleEditPage({
  me,
  workspace,
  project: key,
  dir,
  theme,
}: {
  me: { login: string; name?: string; admin?: boolean };
  workspace: string;
  project: string;
  dir: string;
  theme: ThemeChoice;
}) {
  const found = useLoad(
    async () => (await api.projects(workspace)).find((p) => p.key === key),
    [workspace, key],
  );
  const project = found.data;
  const access = useProjectAccess(project?.id);
  const configs = useLoad(
    async () => (project ? api.launchConfigs(project.id) : []),
    [project?.id],
  );
  const name = dir.slice(dir.lastIndexOf('/') + 1);
  const [draft, setDraft] = useState<Draft>();
  const [problem, setProblem] = useState<string>();
  const [said, setSaid] = useState<ReactNode>();
  const [ended, setEnded] = useState<ReactNode>();
  const [people, setPeople] = useState<Person[]>([]);
  const [edits, setEdits] = useState<Activity[]>([]);
  const [changed, setChanged] = useState<boolean>();
  const [tools, setTools] = useState<HTMLElement | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const over = useRef(false);
  const saveNow = useRef<() => void>(() => undefined);
  useSaveKey(draft ? () => saveNow.current() : undefined);
  const tab = useRef(
    globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random()}`,
  ).current;
  const mayEdit = !!access.data && (access.data.admin || atLeast(access.data.workspace, 'rw'));

  // The role's draft is the page: opened (or made) once the project and the access are known.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per role, project and Edit again
  useEffect(() => {
    if (!project || !mayEdit || draft || ended) return;
    let gone = false;
    api.openRoleDraft(project.id, dir).then(
      (d) => {
        if (gone) return;
        setDraft(d);
        if (d.notes?.length) setSaid(d.notes.join(' '));
      },
      (e: unknown) => !gone && setProblem(messageOf(e)),
    );
    return () => {
      gone = true;
    };
  }, [project?.id, dir, mayEdit, !!ended]);

  const finish = (words?: ReactNode) => {
    over.current = true;
    setDraft(undefined);
    setPeople([]);
    setEnded(words ?? 'You stopped editing the role.');
  };
  const done = useRef(finish);
  done.current = finish;

  // biome-ignore lint/correctness/useExhaustiveDependencies: another role is another page (keyed)
  useEffect(() => {
    const heard = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as {
        type?: string;
        by?: string;
        people?: Person[];
        steps?: string[];
        changed?: boolean;
        what?: string;
        mine?: boolean;
        here?: boolean;
        away?: boolean;
        commit?: string;
        coAuthors?: string[];
        unsent?: boolean;
        fields?: string[];
        path?: string;
      } | null;
      // A role step in this role (another role it runs): that role's page.
      if (data?.type === 'afs-draft-open-role' && data.path && data.path !== dir)
        navigate(roleEditAddress(workspace, key, data.path));
      if (data?.type === 'afs-draft-people') setPeople(data.people ?? []);
      if (data?.type === 'afs-draft-edit' && data.by) {
        const by = data.by;
        const what = data.what ?? `changed ${data.steps?.join(', ') || 'the role'}`;
        setEdits((e) => addActivity(e, { by, what, at: new Date().toISOString() }));
      }
      if (data?.type === 'afs-draft-changed') setChanged(!!data.changed);
      if (data?.type === 'afs-draft-saved')
        done.current(
          <>
            {data.mine
              ? 'You saved the role in another tab'
              : `${data.by ?? 'Someone'} saved the role`}
            {data.commit ? (
              <>
                {' '}
                as <code>{data.commit.slice(0, 12)}</code>
              </>
            ) : null}
            {coAuthorWords(data.coAuthors)}.{unsentWords(data)}
          </>,
        );
      if (data?.type === 'afs-draft-gone' && !data.here)
        done.current(
          data.away
            ? AWAY_WORDS
            : data.mine
              ? 'You discarded the draft in another tab.'
              : `${data.by ?? 'Someone'} discarded the draft.${unsentWords(data)}`,
        );
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  }, []);

  const files = `/w/${workspace}/${key}/files?path=${encodeURIComponent(dir)}`;
  const viewer =
    draft &&
    `/viewer.html?draft=${encodeURIComponent(draft.id)}&tab=${encodeURIComponent(tab)}&theme=${
      theme === 'system' ? 'auto' : theme
    }`;
  const canvas = useHeldCanvas({ key: draft?.id ?? '', src: viewer || '' }, !!draft);
  return (
    <div className="flow-page">
      <div className="flow-head">
        <Breadcrumb>
          <Link to="/workspaces">Workspaces</Link> /{' '}
          <Link to={`/w/${workspace}`}>
            <WorkspaceName workspace={workspace} />
          </Link>{' '}
          /{' '}
          <Link to={`/w/${workspace}/${key}`}>
            <ProjectName workspace={workspace} project={key} />
          </Link>{' '}
          / <Link to={files}>{dir}</Link>
        </Breadcrumb>
        <PageHead title={`Role ${name}`}>
          {draft ? <span className="draft-tools" ref={setTools} /> : null}
          {draft && project ? (
            <DraftInfo
              draft={draft}
              branch={project.gitRef}
              link={(c) => <code>{c.slice(0, 12)}</code>}
            />
          ) : null}
        </PageHead>
        {draft ? (
          <DraftBar
            draft={draft}
            title={`role ${name}`}
            me={me.login}
            myName={me.name || me.login}
            tools={tools}
            tab={tab}
            frame={() => stage.current?.querySelector('iframe') ?? null}
            people={people.filter((p) => p.login !== me.login)}
            myTabs={people.find((p) => p.login === me.login)?.tabs ?? 1}
            edits={edits}
            news={said}
            {...(changed !== undefined ? { changed } : {})}
            onDone={(words) => finish(words)}
            ended={over}
            // Any operation lends its inventory and hosts: the check runs the role, not its flow.
            checks={(configs.data ?? []).map((c) => ({
              id: c.id,
              name: c.name,
              to: launchAddress(workspace, key, c.id),
            }))}
            saveNow={saveNow}
            link={(c) => <code>{c.slice(0, 12)}</code>}
          />
        ) : null}
      </div>
      {ended ? (
        <div className="card">
          <p role="status">{ended}</p>
          <p className="actions">
            <Link to={files}>Back to {dir}</Link>
            <button
              type="button"
              onClick={() => {
                over.current = false;
                setEnded(undefined);
                setSaid(undefined);
                setEdits([]);
                setChanged(undefined);
              }}
            >
              Edit again
            </button>
          </p>
        </div>
      ) : problem ? (
        <div className="card">
          <p className="error" role="alert">
            {problem}
          </p>
          <p className="actions">
            <Link to={files}>Back to {dir}</Link>
          </p>
        </div>
      ) : project && !access.loading && !mayEdit ? (
        <div className="card">
          <p>Editing a role needs rw on the workspace.</p>
          <p className="actions">
            <Link to={files}>Back to {dir}</Link>
          </p>
        </div>
      ) : !viewer ? (
        <p className="muted" role="status">
          Opening the role…
        </p>
      ) : (
        <div className="flow-stage" ref={stage}>
          <iframe
            key={canvas.key}
            className="flow-frame"
            src={canvas.src}
            title={`The role ${name} as a flow, on the designer's canvas`}
          />
        </div>
      )}
    </div>
  );
}

/** AFS-404: the draft canvas's Edit Role as Flow: the role's page, from what the server found. */
export function openRolePage(workspace: string, project: string, dir: string): void {
  navigate(roleEditAddress(workspace, project, dir));
}
