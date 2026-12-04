// AFS-199: what makes an OpenAPI 3.1 document good, checked in CI: the rules of the specification
// a tool reading it (Scalar, a client generator) trips over, without a dependency of its own. Each
// schema of the document must compile as JSON Schema 2020-12 (the dialect OpenAPI 3.1 writes), and
// each reference must name something there.
import { Ajv2020 } from 'ajv/dist/2020.js';

type Json = Record<string, unknown>;
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const STATUS = /^([1-5]\d\d|[1-5]XX|default)$/;
const COMPONENT_KEY = /^[a-zA-Z0-9.\-_]+$/;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** Everything wrong with the document, one line each; none: it is good. */
export function openApiProblems(doc: Json): string[] {
  const problems: string[] = [];
  const say = (where: string, what: string) => problems.push(`${where}: ${what}`);
  if (typeof doc.openapi !== 'string' || !/^3\.1\.\d+$/.test(doc.openapi))
    say('openapi', 'is not 3.1.x');
  const info = doc.info as Json | undefined;
  if (!isObject(info) || typeof info.title !== 'string' || typeof info.version !== 'string')
    say('info', 'needs a title and a version');
  for (const [i, server] of ((doc.servers as Json[]) ?? []).entries())
    if (typeof server?.url !== 'string') say(`servers[${i}]`, 'has no url');

  const components = (doc.components ?? {}) as Json;
  const schemes = (components.securitySchemes ?? {}) as Json;
  for (const kind of Object.keys(components))
    for (const key of Object.keys((components[kind] as Json) ?? {}))
      if (!COMPONENT_KEY.test(key)) say(`components.${kind}.${key}`, 'is not a good component key');
  const securityOf = (where: string, list: unknown) => {
    for (const need of (list as Json[]) ?? [])
      for (const name of Object.keys(need))
        if (!(name in schemes)) say(where, `security names ${name}, which is not a scheme`);
  };
  securityOf('security', doc.security);

  // Every reference names something in the document.
  const text = JSON.stringify(doc);
  for (const [, path] of text.matchAll(/"\$ref":"#\/([^"]+)"/g)) {
    let at: unknown = doc;
    for (const part of (path as string).split('/'))
      at = isObject(at) ? at[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined;
    if (at === undefined) say(`#/${path}`, 'is referred to and is not there');
  }

  const ids = new Set<string>();
  const paths = (doc.paths ?? {}) as Record<string, Json>;
  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith('/')) say(path, 'does not start with /');
    const templated = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] as string);
    for (const [method, value] of Object.entries(item)) {
      const where = `${method.toUpperCase()} ${path}`;
      if (!METHODS.includes(method)) {
        say(where, 'is not an HTTP method');
        continue;
      }
      const op = value as Json;
      if (typeof op.operationId === 'string') {
        if (ids.has(op.operationId)) say(where, `operationId ${op.operationId} is used twice`);
        ids.add(op.operationId);
      }
      const params = (op.parameters ?? []) as Json[];
      const seen = new Set<string>();
      for (const p of params) {
        const key = `${p.in} ${p.name}`;
        if (!['query', 'header', 'path', 'cookie'].includes(p.in as string))
          say(where, `parameter ${p.name} is in ${p.in}`);
        if (typeof p.name !== 'string' || !p.name) say(where, 'a parameter has no name');
        if (seen.has(key)) say(where, `parameter ${key} twice`);
        seen.add(key);
        if (!isObject(p.schema) && !isObject(p.content))
          say(where, `parameter ${p.name}: no schema`);
        if (p.in === 'path') {
          if (p.required !== true) say(where, `path parameter ${p.name} is not required`);
          if (!templated.includes(p.name as string))
            say(where, `path parameter ${p.name} is not in the path`);
        }
      }
      for (const name of templated)
        if (!seen.has(`path ${name}`)) say(where, `{${name}} has no path parameter`);
      if (op.requestBody !== undefined) {
        const content = (op.requestBody as Json).content;
        if (!isObject(content) || !Object.keys(content).length)
          say(where, 'a request body without content');
      }
      const responses = op.responses as Json | undefined;
      if (!isObject(responses) || !Object.keys(responses).length) say(where, 'has no responses');
      for (const [status, answer] of Object.entries(responses ?? {})) {
        if (!STATUS.test(status)) say(where, `response ${status} is not a status`);
        const a = answer as Json;
        if (typeof a.$ref !== 'string' && typeof a.description !== 'string')
          say(where, `response ${status} has no description`);
        for (const [type, media] of Object.entries((a.content as Json) ?? {}))
          if (!isObject((media as Json).schema))
            say(where, `response ${status} ${type}: no schema`);
      }
      if (op.tags !== undefined && !(op.tags as unknown[]).every((t) => typeof t === 'string'))
        say(where, 'a tag is not a name');
      securityOf(where, op.security);
    }
  }

  // Every schema compiles as JSON Schema 2020-12.
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  ajv.addSchema({ $id: 'afs', components });
  for (const name of Object.keys((components.schemas as Json) ?? {}))
    try {
      ajv.getSchema(`afs#/components/schemas/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`);
    } catch (e) {
      say(`components.schemas.${name}`, (e as Error).message);
    }
  return problems;
}
