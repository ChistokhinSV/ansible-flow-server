// Collection search (AFS-90): Galaxy's keyword search lists in no order of match and finds nothing
// for a dotted name, so a full name is looked up by namespace and name and results are ranked here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { galaxyClient, galaxyServer, rankCollections } from '../../src/server/environments/galaxy';

const found = (...names: string[]) => names.map((name) => ({ name, version: '1.0.0' }));

describe('rankCollections', () => {
  it('puts the collection named by the word before ones matched by description or tags', () => {
    const ranked = rankCollections(
      'fortios',
      found('fortinet.fortiswitch', 'fortinet.fortios', 'jiex19.fortios'),
    );
    expect(ranked.map((c) => c.name)).toEqual([
      'fortinet.fortios',
      'jiex19.fortios',
      'fortinet.fortiswitch',
    ]);
  });

  it('puts the name as typed first and lists each collection once', () => {
    const ranked = rankCollections(
      'fortinet.fortios',
      found('lix_fortinet.fortios', 'fortinet.fortiswitch', 'fortinet.fortios', 'fortinet.fortios'),
    );
    expect(ranked.map((c) => c.name)).toEqual([
      'fortinet.fortios',
      'lix_fortinet.fortios',
      'fortinet.fortiswitch',
    ]);
  });
});

describe('the collection server', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is given to a build as ansible-galaxy takes it, never with a sign-in or shell text', () => {
    expect(galaxyServer('https://galaxy.ansible.com')).toBeUndefined();
    expect(galaxyServer('https://galaxy.ansible.com/')).toBeUndefined();
    expect(galaxyServer('https://hub.example.com/api/galaxy')).toBe(
      'https://hub.example.com/api/galaxy/',
    );
    expect(galaxyServer("https://dana:pw@hub.example.com/a'$(id)?t=1#x")).toBe(
      'https://hub.example.com/a%27$(id)/',
    );
  });

  it('is asked for versions under its own API path, page by page', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      const first = !url.includes('offset');
      const next = first ? `${new URL(url).pathname}?limit=100&offset=100` : null;
      return Response.json({ data: [{ version: first ? '2.0.0' : '1.0.0' }], links: { next } });
    });
    const index = 'v3/plugin/ansible/content/published/collections/index/corp/netops/versions/';
    for (const [address, api] of [
      ['https://hub.example.com/api/galaxy/', 'https://hub.example.com/api/galaxy/'],
      ['https://galaxy.example.net', 'https://galaxy.example.net/api/'],
    ] as const) {
      asked.length = 0;
      expect(await galaxyClient(address).versions('corp.netops')).toEqual(['2.0.0', '1.0.0']);
      expect(asked).toEqual([`${api}${index}?limit=100`, `${api}${index}?limit=100&offset=100`]);
    }
  });
});

describe('galaxyClient search', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubGalaxy(answer: (q: URLSearchParams) => string[]) {
    const asked: URLSearchParams[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const q = new URL(url).searchParams;
      asked.push(q);
      const data = answer(q).map((full) => {
        const [namespace, name] = full.split('.');
        return { collection_version: { namespace, name, version: '2.0.0' } };
      });
      return new Response(JSON.stringify({ data }), { status: 200 });
    });
    return asked;
  }

  it('finds namespace.name by its namespace and name, not only by keywords', async () => {
    const asked = stubGalaxy((q) =>
      q.get('namespace') === 'fortinet' && q.get('name') === 'fortios' ? ['fortinet.fortios'] : [],
    );
    const result = await galaxyClient('https://galaxy.example.net').search?.('fortinet.fortios');
    expect(result?.map((c) => c.name)).toEqual(['fortinet.fortios']);
    expect(asked.map((q) => q.get('keywords')).filter(Boolean)).toEqual(['fortinet fortios']);
  });

  it('keeps what one lookup found when the other fails, and fails when all do', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      new URL(url).searchParams.has('keywords')
        ? new Response('', { status: 502 })
        : new Response(
            JSON.stringify({
              data: [{ collection_version: { namespace: 'a', name: 'fortios', version: '1.0.0' } }],
            }),
          ),
    );
    const client = galaxyClient('https://galaxy.example.net');
    expect((await client.search?.('fortios'))?.map((c) => c.name)).toEqual(['a.fortios']);
    await expect(client.search?.('two words')).rejects.toThrow(/answered 502/);
  });
});
