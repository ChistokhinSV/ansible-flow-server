// AFS-199, AFS-245: the OpenAPI document is whole and its schemas are good JSON Schema: each one
// compiles, each reference names a schema that is there, and every route has its answer in the
// document. The MCP tools are on the same page, each with its input schema.
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { headingOf, mcpSection, openApi, ROUTES } from '../../src/server/api/catalog';
import { SCHEMAS } from '../../src/server/api/schemas';
import { mcpTools } from '../../src/server/mcp/routes';
import { openApiProblems } from './helpers/openapiCheck';

const routes = Object.keys(ROUTES).map((key) => {
  const [method, url] = key.split(' ') as [string, string];
  return { method, url };
});
const doc = openApi(routes) as {
  servers: { url: string }[];
  components: { schemas: Record<string, unknown> };
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
};

describe('the OpenAPI document', () => {
  it('sends to the address it was read from', () => {
    expect(doc.servers[0]?.url).toBe('/');
  });

  it('has good schemas, and every reference is to one that is there', () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    ajv.addSchema({ $id: 'afs', components: doc.components });
    const text = JSON.stringify(doc.paths);
    for (const [, name] of text.matchAll(/"#\/components\/schemas\/([^"]+)"/g))
      expect(doc.components.schemas, name).toHaveProperty(name as string);
    for (const name of Object.keys(SCHEMAS))
      expect(() => ajv.getSchema(`afs#/components/schemas/${name}`), name).not.toThrow();
    for (const [path, methods] of Object.entries(doc.paths))
      for (const [method, op] of Object.entries(methods))
        for (const [status, answer] of Object.entries(op.responses)) {
          const schema = (answer as { content?: Record<string, { schema?: unknown }> }).content?.[
            'application/json'
          ]?.schema;
          if (!schema) continue;
          const local = JSON.parse(
            JSON.stringify(schema).replaceAll('"#/components/', '"afs#/components/'),
          );
          expect(() => ajv.compile(local), `${method} ${path} ${status}`).not.toThrow();
        }
  });

  it('says what every route returns', () => {
    for (const [key, route] of Object.entries(ROUTES)) {
      const [method, url] = key.split(' ') as [string, string];
      const op = doc.paths[url.replace(/:([A-Za-z_]+)/g, '{$1}')]?.[method.toLowerCase()];
      expect(op, key).toBeDefined();
      const statuses = Object.keys(op?.responses ?? {});
      expect(statuses, key).toContain('4XX');
      // AFS-245: every route, a new one too, says what it answers. The only answers that are not
      // 2xx are the OIDC sign-in's redirects (302): the browser is sent on, there is no body.
      expect(route.returns, `${key}: give it \`returns\` in api/catalog.ts`).toBeDefined();
      const ok = route.returns && 'redirect' in route.returns ? /^302$/ : /^2\d\d$/;
      expect(
        statuses.some((s) => ok.test(s)),
        key,
      ).toBe(true);
      expect(statuses, key).not.toContain('default');
    }
    const redirects = Object.entries(ROUTES)
      .filter(([, r]) => r.returns && 'redirect' in r.returns)
      .map(([k]) => k);
    expect(redirects).toEqual([
      'GET /api/v1/auth/oidc/:key/start',
      'GET /api/v1/auth/oidc/:key/callback',
    ]);
  });

  it('is a good OpenAPI 3.1 document', () => {
    expect(openApiProblems(doc as never)).toEqual([]);
  });
});

describe('the MCP tools on the API reference (AFS-199)', () => {
  const info = (doc as unknown as { info: { description: string } }).info;

  it('lists every tool /mcp has, with its input schema as a model', () => {
    const tools = mcpTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['flow_list', 'run_launch', 'approval_decide', 'run_step', 'inbox']),
    );
    expect(info.description).toMatch(/^## MCP tools$/m);
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const tool of tools) {
      expect(info.description, tool.name).toContain(`- **\`${tool.name}\`** (`);
      const model = doc.components.schemas[`mcp.${tool.name}`] as Record<string, unknown>;
      expect(model, tool.name).toMatchObject({ type: 'object', title: `mcp.${tool.name}` });
      expect(model, tool.name).not.toHaveProperty('$schema');
      expect(() => ajv.compile(model), tool.name).not.toThrow();
    }
    // The tools a token sees only when made to allow them say so.
    expect(info.description).toMatch(
      /\*\*`approval_decide`\*\* \(changes; listed only for a token that allows approvals\)/,
    );
    expect(info.description).toMatch(
      /\*\*`run_step`\*\* \(changes; listed only for a token that allows run control\)/,
    );
  });

  it('keeps a tool to one line of the list: a line end in its description does not end it', () => {
    const { text } = mcpSection([
      {
        name: 'fw_check',
        title: 'Check fw-01',
        description: 'Reads a | b\nand c',
        readOnly: true,
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    expect(text.split('\n').at(-1)).toBe('- **`fw_check`** (reads): Reads a | b and c');
  });
});

describe('operation headings (AFS-255)', () => {
  it('are a few words without backticks; the whole text is the description', () => {
    expect(
      headingOf(
        'Runs, newest first; filters project, flow, `limit` and `before` (the last run) for paging',
      ),
    ).toBe('Runs, newest first');
    expect(headingOf('The pause points of a flow (`path`)')).toBe('The pause points of a flow');
    expect(headingOf('Launch: the run goes in the queue')).toBe(
      'Launch: the run goes in the queue',
    );
    const doc = openApi(
      Object.keys(ROUTES).map((k) => {
        const [method, url] = k.split(' ');
        return { method, url, schema: {} };
      }) as never,
    ) as { paths: Record<string, Record<string, { summary: string; description: string }>> };
    const runs = doc.paths['/api/v1/runs']?.get;
    expect(runs?.summary).toBe('Runs, newest first');
    expect(runs?.description).toMatch(/`limit`/);
    expect(runs?.description).toMatch(/Who: signed in\.$/);
    // AFS-566: read access alone decides nothing.
    expect(doc.paths['/api/v1/runs/{id}/approvals/{node}']?.post?.description).toMatch(
      /Who: who may decide it \(/,
    );
    for (const path of Object.values(doc.paths))
      for (const op of Object.values(path)) expect(op.summary).not.toContain('`');
  });
});
