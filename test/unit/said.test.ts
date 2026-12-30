// What a script or another server says outside a run is shown without the secrets it was given,
// also a line of one, or one written another way; ordinary words stay.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { netboxChannel, zabbixChannel } from '../../src/server/notify/replies';
import { hideSaid, secretShower } from '../../src/server/secrets/said';
import { post } from '../../src/server/stream/otlp';

const PEM = [
  '-----BEGIN PRIVATE KEY-----',
  'ZmljdGlvbmFsLWtleS1saW5lLW9uZQ',
  'ZmljdGlvbmFsLWtleS1saW5lLXR3bw',
  'x8=',
  '-----END PRIVATE KEY-----',
  '',
].join('\n');
const LINE = PEM.split('\n')[1] as string;

describe('hideSaid', () => {
  it('hides a secret of several lines indented, by one line, on one line and in a repr', () => {
    const said = (text: string) => hideSaid(text, [PEM]);
    expect(said(`before\n${PEM.trim().replace(/^/gm, '   ')}\nafter`)).toBe(
      'before\n   ********\nafter',
    );
    expect(said(`bad key: ${LINE}!`)).toBe('bad key: ********!');
    expect(said(PEM.split('\n').join(' '))).not.toContain('ZmljdG');
    expect(said(`ValueError: ${JSON.stringify(PEM)}`)).toBe('ValueError: "********"');
    // What only says that a key comes is no secret.
    expect(said('expected -----BEGIN PRIVATE KEY-----')).toContain('BEGIN PRIVATE KEY');
  });

  it('hides it as JSON, Python, a URL, a shell and HTML write it', () => {
    const secret = "Größe's <pass> 7/€";
    for (const form of [
      "Gr\\u00f6\\u00dfe's <pass> 7/\\u20ac",
      "Gr\\u00F6\\u00DFe's <pass> 7/\\u20AC",
      "Gr\\xf6\\xdfe\\'s <pass> 7/\\u20ac",
      "Gr\\xc3\\xb6\\xc3\\x9fe's <pass> 7/\\xe2\\x82\\xac",
      'Gr%C3%B6%C3%9Fe%27s%20%3Cpass%3E%207/%E2%82%AC',
      encodeURIComponent(secret),
      `Größe'"'"'s <pass> 7/€`,
      'Größe&#39;s &lt;pass&gt; 7/€',
      "Größe's <pass>\n    7/€",
    ])
      expect(hideSaid(`x ${form} y`, [secret]), form).toBe('x ******** y');
  });

  it('leaves ordinary text: short lines, names and blanks of a secret', () => {
    const config = 'users:\n- name: dana\n  password: Fict1onal\nyes\n}\nnetwork:\n';
    const text = 'Error: yes } users: network: dana could not be read, line 3';
    expect(hideSaid(text, [config])).toBe(text);
    // The value a line names is one alone.
    expect(hideSaid('refused Fict1onal', [config])).toBe('refused ********');
    expect(hideSaid('a b', ['', undefined, null, 'a', '   \n  '])).toBe('a b');
  });

  it('says which values of an inventory show one', () => {
    const shows = secretShower([PEM, 'ams1', '12345']);
    expect(shows(PEM)).toBe(true);
    expect(shows({ motd: ['x', `key ${LINE}`] })).toBe(true);
    expect(shows('ams1')).toBe(true);
    expect(shows(12345)).toBe(true);
    expect(shows('rack ams1-r2')).toBe(false);
    expect(shows({ site: 'ber1', on: true, none: null })).toBe(false);
  });
});

describe('a server that quotes what it was sent', () => {
  const echo = async <T>(use: (address: string) => Promise<T>): Promise<T> => {
    const server = http.createServer((q, r) => {
      r.statusCode = q.url?.endsWith('.php') ? 200 : 400;
      const message = `no such token ${String(q.headers.authorization).split(' ').pop()}`;
      r.end(JSON.stringify({ detail: message, error: { message } }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      return await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.close();
    }
  };
  const token = 'fictional-token-9d2e';

  it('is shown without it: a collector, NetBox and Zabbix', () =>
    echo(async (address) => {
      const headers = { authorization: `Bearer ${token}` };
      const posted = await post(address, '/v1/logs', {}, { headers });
      expect(posted.error).toContain('no such token ********');
      const message = { subject: 's', text: 't', payload: {} };
      const delivery = { id: '1', event: 'run.ended' };
      const netbox = await netboxChannel(async () => ({ address, token }), 'afs').send(
        'c|dcim.device:1',
        message,
        delivery,
      );
      expect(netbox).toMatchObject({ ok: false, error: 'HTTP 400: no such token ********' });
      const zabbix = await zabbixChannel(
        async () => ({ address: `${address}/api.php`, token }),
        'afs',
      ).send('c|event:1', message, delivery);
      expect(zabbix).toMatchObject({ ok: false, error: 'Zabbix: no such token ********' });
    }));
});
