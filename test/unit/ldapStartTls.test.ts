// StartTLS as the real client does it, against a small directory of our own: the certificate is
// checked for the address of the directory, and a password goes over the encrypted connection only.
import { createServer, type Server, type Socket } from 'node:net';
import {
  createSecureContext,
  getCACertificates,
  setDefaultCACertificates,
  TLSSocket,
} from 'node:tls';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ldapConnect } from '../../src/server/auth/ldap/client';
import { certificateRequest } from '../../src/server/tls/certificates';
import { type TestAuthority, testAuthority } from './helpers/ca';

const PASSWORD = 'b1nd-me-not';

describe('StartTLS to a directory', () => {
  let authority: TestAuthority;
  let server: Server | undefined;
  /** What came over a connection before it was encrypted. */
  let plain = '';

  beforeAll(async () => {
    authority = await testAuthority();
    setDefaultCACertificates([...getCACertificates('default'), authority.certificate]);
  });
  afterEach(() => {
    server?.close();
    plain = '';
  });

  /** An LDAP answer "success" to the message of `request`, by its response tag. */
  const success = (request: Buffer, tag: number) =>
    Buffer.from([0x30, 0x0c, 0x02, 0x01, request[4] as number, tag, 7, 10, 1, 0, 4, 0, 4, 0]);

  /** A directory with a certificate for `names` that answers every bind with success. */
  const directory = async (names: string[]) => {
    const { request, key } = await certificateRequest({ names });
    const secureContext = createSecureContext({ key, cert: await authority.sign(request) });
    server = createServer((socket: Socket) => {
      socket.on('error', () => undefined);
      const first = (data: Buffer) => {
        plain += data.toString('latin1');
        if (!data.includes('1.3.6.1.4.1.1466.20037')) return;
        socket.off('data', first);
        socket.write(success(data, 0x78));
        const secure = new TLSSocket(socket, { isServer: true, secureContext });
        secure.on('error', () => undefined);
        secure.on('data', (d: Buffer) => d[5] === 0x60 && secure.write(success(d, 0x61)));
      };
      socket.on('data', first);
    });
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    return port;
  };
  const connect = async (url: string) => {
    const connection = await ldapConnect({ url, startTls: true });
    try {
      await connection.bind('cn=reader,dc=example,dc=com', PASSWORD);
    } finally {
      await connection.close();
    }
  };

  it('to an address checks the certificate for that address, not for localhost', async () => {
    const good = await directory(['127.0.0.1']);
    await connect(`ldap://127.0.0.1:${good}`);
    expect(plain).not.toContain(PASSWORD);
    server?.close();
    const wrong = await directory(['localhost']);
    await expect(connect(`ldap://127.0.0.1:${wrong}`)).rejects.toThrow(/127\.0\.0\.1/);
  });

  it('to a name checks the certificate for that name', async () => {
    await connect(`ldap://localhost:${await directory(['localhost'])}`);
    server?.close();
    const wrong = await directory(['ldap.example.com']);
    await expect(connect(`ldap://localhost:${wrong}`)).rejects.toThrow(/localhost/);
  });
});
