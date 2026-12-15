// What a search finds (AFS-69). Types only, so the web application uses them without the server.

export type SearchKind =
  | 'workspace'
  | 'project'
  | 'flow'
  | 'operation'
  // AFS-207: a published operation one may run.
  | 'published-operation'
  | 'run'
  | 'environment'
  | 'user'
  | 'group'
  // AFS-200: a setting of the server (administrators).
  | 'setting'
  // AFS-366 (R3E1-1): a page of the app menu (Inbox, Credentials of a workspace).
  | 'page';

export interface SearchHit {
  kind: SearchKind;
  title: string;
  /** Where it is, in a line: workspace/project, file, state. */
  detail: string;
  /** The page it opens. */
  to: string;
  /** AFS-139: when it happened (a run: when it was made), shown in the viewer's time zone. */
  at?: string;
}
