// AFS-569: what still uses a name an inventory no longer has, as the API and the pages say it.
export interface NamedBy {
  operation: { id: string; name: string; project: string; workspace: string };
  /** One of its schedules, else the operation itself. */
  schedule?: { id: string; name: string };
  /** In its form. */
  form?: boolean;
  /** Where, in words: "its limit". */
  where: string;
  /** It runs a commit of its own: the old inventory until it is updated. */
  pinned?: boolean;
}
export interface StillNamed {
  name: string;
  kind: 'group' | 'host';
  now?: string;
  by: NamedBy[];
}
