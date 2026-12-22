// AFS-408: operations and actions became operations in 1.4, and their routes went with
// the old words (the owner's decision: no aliases). A client made for the old routes, such as an
// older VS Code extension or a script that starts an action with a token, would read "Nothing at
// ..." and learn nothing. This says where each old address went. Only the link pasted into other
// systems (/a/<id>) kept its address.

/**
 * Each old route, as a pattern, with the route that stands in its place: at /api/v2, the API a
 * client should move to (AFS-435). Order matters.
 */
const MOVED: [RegExp, string][] = [
  [/^\/api\/v1\/projects\/([^/]+)\/launch-configs$/, '/api/v2/projects/$1/operations'],
  [/^\/api\/v1\/launch-configs\/([^/]+)\/action(\/.*)?$/, '/api/v2/operations/$1/publication$2'],
  [/^\/api\/v1\/launch-configs(\/.*)?$/, '/api/v2/operations$1'],
  [/^\/api\/v1\/actions(\/.*)?$/, '/api/v2/operations/published$1'],
  [/^\/api\/v1\/workspaces\/([^/]+)\/actions$/, '/api/v2/workspaces/$1/published-operations'],
  [/^\/api\/v1\/(workspaces|groups)\/([^/]+)\/action-grants$/, '/api/v2/$1/$2/operation-grants'],
];

/** Where an address of before 1.4 went, or undefined for any other address. */
export function movedTo(path: string): string | undefined {
  for (const [old, now] of MOVED) if (old.test(path)) return path.replace(old, now);
  return undefined;
}

/** What a client on an old route is told (410 Gone). */
export function movedReply(path: string, now: string) {
  return {
    error: 'gone',
    message: `Launch configurations and actions are operations since Ansible Flow Server 1.4: ${path} is now ${now}. A client made for the old address (an older VS Code extension, a script) needs its newer version or the new address`,
    movedTo: now,
  };
}
