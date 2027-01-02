// Sign-in and the people who sign in, over HTTP.
//   /api/v1/setup              is a first administrator needed; make one (with the setup code)
//   /api/v1/session            sign in (POST), who am I (GET), sign out (DELETE)
//   /api/v1/session/password   change my password
//   /api/v1/users, /groups     administrators: people and groups

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { refuseChanged, WAS, type Was } from '../changedSince';
import type { Schema } from '../db/schema';
import type { Logger } from '../log';
import { getWorkspace } from '../projects/store';
import type { MasterKey } from '../secrets/masterKey';
import { ExternalError } from './external';
import { administrator, inSession, signedIn, tokenMayNot } from './guards';
import { DirectoryRefused, DirectoryUnavailable, type LdapSignIn } from './ldap/ldap';
import { registerLdap } from './ldap/routes';
import { FailureLimiter } from './limiter';
import { localSignIn, registerOidc } from './oidc/routes';
import { PASSWORD_MAX, passwordProblem, verifyPassword } from './passwords';
import {
  endSession,
  type SessionUser,
  sessionCookie,
  sessionUser,
  startSession,
  tokenOf,
} from './sessions';
import { createFirstAdmin, setupNeeded } from './setup';
import {
  createToken,
  listTokens,
  looksLikeToken,
  revokeToken,
  TOKEN_MAX_DAYS,
  tokenOfHeader,
  tokenUser,
} from './tokens';
import {
  accountByLogin,
  createGroup,
  createUser,
  deleteGroup,
  deleteUser,
  getGroup,
  getUser,
  listGroups,
  listUsers,
  loginsOf,
  normalLogin,
  setMembers,
  setPassword,
  UserError,
  updateGroup,
  updateUser,
} from './users';

declare module 'fastify' {
  interface FastifyRequest {
    /** The person signed in on this request, when its session is good. */
    user?: SessionUser;
    sessionToken?: string;
  }
}

export interface AuthDeps {
  db: Kysely<Schema>;
  /** The session cookie is marked for HTTPS only (always, unless the server speaks plain HTTP). */
  secureCookies: boolean;
  /** AFS-30: with the master key, people may also sign in with OIDC providers. */
  oidc?: { key: MasterKey; log: Logger; publicUrl?: string };
  /** AFS-31: and with LDAP or Active Directory directories, through the password form. */
  ldap?: LdapSignIn;
}

/** Five wrong passwords for a login, or thirty from an address, in fifteen minutes. */
const WINDOW_MS = 15 * 60 * 1000;

const STATUS: Record<UserError['code'], number> = {
  invalid: 400,
  not_found: 404,
  taken: 409,
  last_admin: 409,
};

const text = (max: number, min = 0) => ({ type: 'string', minLength: min, maxLength: max });
const optional = (max: number) => ({ type: ['string', 'null'], maxLength: max });
const body = (required: string[], properties: Record<string, unknown>) => ({
  body: { type: 'object', additionalProperties: false, required, properties },
});
const ID = { params: { type: 'object', properties: { id: text(64, 1) }, required: ['id'] } };

export function registerAuth(app: FastifyInstance, deps: AuthDeps): void {
  const { db } = deps;
  const byLogin = new FailureLimiter({ max: 5, windowMs: WINDOW_MS });
  const byAddress = new FailureLimiter({ max: 30, windowMs: WINDOW_MS });
  // AFS-473: apart from people's sign-ins: a script with an old token must not keep them out.
  const byTokenAddress = new FailureLimiter({ max: 30, windowMs: WINDOW_MS });

  app.decorateRequest('user', undefined);
  app.decorateRequest('sessionToken', undefined);

  /** 429 with how long to wait, when this login or this address has failed too often. */
  const tooMany = (reply: FastifyReply, ...waits: number[]) => {
    const wait = Math.max(...waits);
    if (wait <= 0) return false;
    reply
      .code(429)
      .header('retry-after', String(wait))
      .send({
        error: 'too_many_attempts',
        message:
          wait <= 1
            ? 'Too many attempts at once: try again in a moment'
            : `Too many wrong attempts: try again in ${Math.ceil(wait / 60)} minutes`,
        retryAfter: wait,
      });
    return true;
  };

  app.addHook('onRequest', async (request, reply) => {
    // A request that changes something must come from this server's own pages, not from another
    // site's: browsers name the page's origin, and it has to be the address that was asked.
    const origin = request.headers.origin;
    if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      let host: string | undefined;
      try {
        host = new URL(origin).host;
      } catch {}
      if (host !== request.headers.host)
        return reply
          .code(403)
          .send({ error: 'cross_site', message: 'This request came from another site' });
    }
    // AFS-499: health checks and the pages' own files ask for nobody. With the database away, a
    // browser's cookie must not turn them into a 500, or make them wait for it.
    const route = request.routeOptions.url;
    const forAnyone = route
      ? route === '/healthz' || route === '/readyz'
      : !/^\/(api|git|mcp)(\/|\?|$)/.test(request.url);
    if (forAnyone) return undefined;
    const token = tokenOf(request.headers.cookie);
    if (token) {
      request.user = await sessionUser(db, token);
      if (request.user) request.sessionToken = token;
    }
    // No session: a personal access token, as a bearer or as the password git sends.
    const access = request.user ? undefined : tokenOfHeader(request.headers.authorization);
    if (access && looksLikeToken(access)) {
      const address = `ip:${request.ip}`;
      request.user = await tokenUser(db, access);
      // A token that is not one counts as a wrong attempt: it must not be guessable. AFS-473: one
      // that is right goes through: a script with an old token must not stop the others behind
      // the same address.
      if (!request.user) {
        if (tooMany(reply, byTokenAddress.retryAfter(address))) return reply;
        byTokenAddress.fail(address);
        if (request.url.startsWith('/git/'))
          reply.header('www-authenticate', 'Basic realm="Ansible Flow Server"');
        return reply
          .code(401)
          .send({ error: 'unauthorized', message: 'The token is not valid, or is past its end' });
      }
    }
    // AFS-575: a page says whose it is. When somebody else has signed in in this browser since
    // (another tab), nothing is done in their name for the person the page still shows. Programs
    // send no such header.
    const shown = request.headers['x-afs-person'];
    if (request.user && typeof shown === 'string' && shown !== request.user.id) {
      const { name } = request.user;
      // The audit log must not say that they tried it.
      request.user = undefined;
      request.auditDetail = { ...request.auditDetail, page: 'of another person' };
      return reply
        .code(409)
        .header('x-afs-person', 'other')
        .send({
          error: 'other_person',
          message: `Nothing was done: ${name} is signed in in this browser now, and this page is another person's. Load the page again`,
        });
    }
    return undefined;
  });

  /** Runs a handler; what the rules refuse becomes its HTTP answer. */
  const answering =
    <R extends FastifyRequest>(handler: (request: R, reply: FastifyReply) => Promise<unknown>) =>
    async (request: R, reply: FastifyReply) => {
      try {
        return await handler(request, reply);
      } catch (e) {
        if (e instanceof UserError)
          return reply.code(STATUS[e.code]).send({ error: e.code, message: e.message });
        throw e;
      }
    };
  const signIn = async (request: FastifyRequest, reply: FastifyReply, userId: string) => {
    const token = await startSession(db, userId, {
      ip: request.ip,
      userAgent: request.headers['user-agent'],
    });
    reply.header('set-cookie', sessionCookie(token, deps.secureCookies));
  };
  const { oidc } = deps;
  if (oidc)
    registerOidc(app, {
      db,
      key: oidc.key,
      log: oidc.log,
      // Read each time: the address may be changed while the server runs.
      get publicUrl() {
        return oidc.publicUrl;
      },
      secureCookies: deps.secureCookies,
      signIn,
    });
  if (deps.oidc && deps.ldap) registerLdap(app, { db, key: deps.oidc.key, ldap: deps.ldap });
  // --- the first administrator

  app.get('/api/v1/setup', async () => ({ needed: await setupNeeded(db) }));

  type SetupBody = { code: string; login: string; name?: string; password: string; email?: string };
  app.post<{ Body: SetupBody }>(
    '/api/v1/setup',
    {
      schema: body(['code', 'login', 'password'], {
        code: text(64, 1),
        login: text(64, 1),
        name: text(200),
        password: text(PASSWORD_MAX, 1),
        email: text(320),
      }),
    },
    answering(async (request, reply) => {
      const address = `ip:${request.ip}`;
      if (tooMany(reply, byAddress.retryAfter(address))) return reply;
      const { code, ...input } = request.body;
      const checked = byAddress.begin(address);
      try {
        const user = await createFirstAdmin(db, code, { ...input, name: input.name ?? '' });
        request.log.info({ login: user.login }, 'The first administrator was made');
        await signIn(request, reply, user.id);
        return reply.code(201).send(user);
      } catch (e) {
        // A wrong code counts as a wrong attempt: it must not be guessable.
        if (e instanceof UserError && /setup code/.test(e.message)) byAddress.fail(address);
        throw e;
      } finally {
        checked();
      }
    }),
  );

  // --- the session

  type SignIn = { login: string; password: string };
  /** Checks a login and its password, and signs the person in. */
  const signInWith = async (
    request: FastifyRequest<{ Body: SignIn }>,
    reply: FastifyReply,
    login: string,
    account: Awaited<ReturnType<typeof accountByLogin>>,
    keys: readonly [string, string],
  ) => {
    // AFS-31: a login with no password here is a directory's to check (local accounts first).
    if (deps.ldap && !account?.password_hash) {
      let found: { userId: string; login: string } | undefined;
      try {
        found = await deps.ldap.authenticate(request.body.login, request.body.password);
      } catch (e) {
        // AFS-495: a directory that cannot be asked has not said the password is wrong. It is
        // not a wrong attempt either, or people stay locked out after it is back.
        if (e instanceof DirectoryUnavailable) {
          if (e.guessed) {
            byLogin.fail(keys[0]);
            byAddress.fail(keys[1]);
          }
          request.log.warn({ login, why: e.message }, 'Sign-in: a directory could not be asked');
          return reply.code(503).send({
            error: 'directory_unavailable',
            message:
              'The directory that checks your password could not be asked, so you are not signed in. This does not mean your password is wrong. Try again in a few minutes; if it goes on, tell an administrator',
          });
        }
        if (!(e instanceof DirectoryRefused) && !(e instanceof ExternalError)) throw e;
        request.log.warn({ login, why: (e as Error).message }, 'Sign-in refused by a directory');
      }
      if (found) {
        byLogin.clear(keys[0]);
        await signIn(request, reply, found.userId);
        request.log.info({ login: found.login }, 'Signed in with a directory');
        return getUser(db, found.userId);
      }
    }
    const right = await verifyPassword(request.body.password, account?.password_hash ?? null);
    if (!account || !right) {
      byLogin.fail(keys[0]);
      byAddress.fail(keys[1]);
      request.log.warn({ login }, 'Sign-in refused');
      // One answer for a wrong login and a wrong password.
      return reply
        .code(401)
        .send({ error: 'invalid_credentials', message: 'The login or the password is wrong.' });
    }
    // AFS-134: only whoever knows the password learns the account is disabled, and whom to ask.
    if (account.disabled === 1) {
      request.log.warn({ login }, 'Sign-in refused: the account is disabled');
      return reply.code(403).send({
        error: 'disabled',
        message: 'This account is disabled: ask an administrator to enable it',
      });
    }
    byLogin.clear(keys[0]);
    // AFS-30: when people sign in with a provider, passwords may be kept for administrators.
    if (account.is_admin !== 1 && (await localSignIn(db)) === 'admins') {
      request.log.warn({ login }, 'Sign-in with a password refused: providers only');
      return reply.code(403).send({
        error: 'provider_only',
        message: 'Sign in with your organisation’s sign-in on this page, not with a password',
      });
    }
    await signIn(request, reply, account.id);
    request.log.info({ login }, 'Signed in');
    return getUser(db, account.id);
  };

  app.post<{ Body: SignIn }>(
    '/api/v1/session',
    {
      schema: body(['login', 'password'], { login: text(64, 1), password: text(PASSWORD_MAX, 1) }),
    },
    async (request, reply) => {
      const login = normalLogin(request.body.login);
      const keys = [`login:${login}`, `ip:${request.ip}`] as const;
      const account = await accountByLogin(db, login);
      // AFS-584: a directory that does not answer holds each check for a while. People waiting for
      // it behind one address must not keep a local account out: that one is checked at once.
      const lane = deps.ldap && !account?.password_hash ? 'directory ' : '';
      const waits = [byLogin.retryAfter(keys[0]), byAddress.retryAfter(keys[1], Date.now(), lane)];
      if (tooMany(reply, ...waits)) return reply;
      const checked = [byLogin.begin(keys[0]), byAddress.begin(keys[1], lane)];
      try {
        return await signInWith(request, reply, login, account, keys);
      } finally {
        for (const done of checked) done();
      }
    },
  );

  app.get('/api/v1/session', async (request, reply) => {
    // AFS-144: the pages ask on every load whether anyone is signed in; a 401 there is logged as
    // an error by the browser, so they may ask for "nobody" as an empty answer instead.
    if (!request.user && request.headers['x-afs-session'] === 'optional')
      return reply.code(204).send();
    const me = signedIn(request, reply);
    return me ? getUser(db, me.id) : reply;
  });

  // AFS-29: a person changes their own name and email address; a webhook (the server calls the
  // address it is given) only an administrator. With a session: a token that leaked must not be
  // able to send someone's mail elsewhere.
  type ProfileBody = { name?: string; email?: string | null; webhookUrl?: string | null };
  app.patch<{ Body: ProfileBody }>(
    '/api/v1/session',
    {
      schema: body([], { name: text(200, 1), email: optional(320), webhookUrl: optional(2000) }),
    },
    answering(async (request, reply) => {
      const me = inSession(request, reply);
      if (!me) return reply;
      if (request.body.webhookUrl !== undefined && !me.admin)
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Only an administrator sets a webhook: the server calls the address it is given',
          field: 'webhookUrl',
        });
      const user = await updateUser(db, me.id, request.body);
      request.log.info(
        { login: me.login, changed: Object.keys(request.body).join(',') },
        'Own account changed',
      );
      return user;
    }),
  );

  app.delete('/api/v1/session', async (request, reply) => {
    if (request.sessionToken) await endSession(db, request.sessionToken);
    return reply
      .header('set-cookie', sessionCookie(undefined, deps.secureCookies))
      .code(204)
      .send();
  });

  app.put<{ Body: { current: string; password: string } }>(
    '/api/v1/session/password',
    {
      schema: body(['current', 'password'], {
        current: text(PASSWORD_MAX, 1),
        password: text(PASSWORD_MAX, 1),
      }),
    },
    answering(async (request, reply) => {
      const me = inSession(request, reply);
      if (!me) return reply;
      const key = `login:${me.login}`;
      if (tooMany(reply, byLogin.retryAfter(key))) return reply;
      const checked = byLogin.begin(key);
      let right = false;
      try {
        const account = await accountByLogin(db, me.login);
        right = await verifyPassword(request.body.current, account?.password_hash ?? null);
        if (!right) byLogin.fail(key);
      } finally {
        checked();
      }
      if (!right) {
        return reply
          .code(403)
          .send({ error: 'invalid_credentials', message: 'The current password is wrong' });
      }
      const problem = passwordProblem(request.body.password, me.login);
      if (problem) throw new UserError('invalid', problem);
      // The other sessions of this person end: whoever knew the old password is out.
      await setPassword(db, me.id, request.body.password, me.session);
      request.log.info({ login: me.login }, 'Password changed');
      return reply.code(204).send();
    }),
  );

  // --- my tokens

  app.get('/api/v1/tokens', async (request, reply) => {
    const me = signedIn(request, reply);
    return me ? listTokens(db, me.id) : reply;
  });

  type TokenBody = {
    name: string;
    expiresInDays?: number;
    readOnly?: boolean;
    workspace?: string;
    mcpApprovals?: boolean;
    mcpRunControl?: boolean;
  };
  const TOKEN_BODY = body(['name'], {
    name: text(100, 1),
    expiresInDays: { type: 'integer', minimum: 1, maximum: TOKEN_MAX_DAYS },
    readOnly: { type: 'boolean' },
    // AFS-24: an agent with the token may decide approvals over MCP.
    mcpApprovals: { type: 'boolean' },
    // AFS-177: an agent with the token may drive step-by-step runs over MCP (run_step).
    mcpRunControl: { type: 'boolean' },
    // A workspace's id or key: the token reaches that workspace only.
    workspace: text(64, 1),
  });
  /** What a token is made with, the workspace named by its id or its key, checked. */
  const tokenInput = async (input: TokenBody, request: FastifyRequest) => {
    const workspace = input.workspace ? await getWorkspace(db, input.workspace) : undefined;
    if (input.workspace && !workspace)
      throw new UserError('invalid', `No workspace ${input.workspace}`);
    // AFS-145: the audit says what the token reaches.
    request.auditDetail = { reaches: workspace ? workspace.key : 'every workspace' };
    return {
      name: input.name,
      days: input.expiresInDays,
      readOnly: input.readOnly,
      mcpApprovals: input.mcpApprovals,
      mcpRunControl: input.mcpRunControl,
      ...(workspace ? { workspace: workspace.id } : {}),
    };
  };

  app.post<{ Body: TokenBody }>(
    '/api/v1/tokens',
    { schema: TOKEN_BODY },
    answering(async (request, reply) => {
      // Not with a token: a token that leaked must not be able to make itself a successor.
      const me = inSession(request, reply);
      if (!me) return reply;
      const made = await createToken(db, me.id, await tokenInput(request.body, request));
      request.log.info({ login: me.login, name: made.info.name }, 'Access token made');
      // The token is in this answer and nowhere else, ever.
      return reply.code(201).send({ ...made.info, token: made.token });
    }),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/tokens/:id',
    { schema: ID },
    async (request, reply) => {
      const me = inSession(request, reply);
      if (!me) return reply;
      if (!(await revokeToken(db, me.id, request.params.id)))
        return reply.code(404).send({ error: 'not_found', message: 'No such token' });
      request.log.info({ login: me.login }, 'Access token revoked');
      return reply.code(204).send();
    },
  );

  // --- other people's tokens (administrators): seen and revoked; made only for a service
  // account, which has no session to make its own

  app.post<{ Params: { id: string }; Body: TokenBody }>(
    '/api/v1/users/:id/tokens',
    { schema: { ...ID, ...TOKEN_BODY } },
    answering(async (request, reply) => {
      const me = inSession(request, reply, true);
      if (!me) return reply;
      const account = await getUser(db, request.params.id);
      if (!account) return reply.code(404).send({ error: 'not_found', message: 'No such user' });
      if (!account.service)
        throw new UserError(
          'invalid',
          'Tokens are made by the person themself; administrators make them for service accounts only',
        );
      const made = await createToken(db, account.id, await tokenInput(request.body, request));
      request.log.info(
        { by: me.login, login: account.login, name: made.info.name },
        'Access token made for a service account',
      );
      return reply.code(201).send({ ...made.info, token: made.token });
    }),
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/users/:id/tokens',
    { schema: ID },
    async (request, reply) =>
      administrator(request, reply) ? listTokens(db, request.params.id) : reply,
  );

  app.delete<{ Params: { id: string; token: string } }>(
    '/api/v1/users/:id/tokens/:token',
    {
      schema: {
        params: {
          type: 'object',
          properties: { id: text(64, 1), token: text(64, 1) },
          required: ['id', 'token'],
        },
      },
    },
    async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      if (!(await revokeToken(db, request.params.id, request.params.token)))
        return reply.code(404).send({ error: 'not_found', message: 'No such token' });
      request.log.info({ by: me.login, user: request.params.id }, 'Access token revoked');
      return reply.code(204).send();
    },
  );

  // --- people (administrators)

  app.get('/api/v1/users', async (request, reply) =>
    administrator(request, reply) ? listUsers(db) : reply,
  );

  type NewUserBody = {
    login: string;
    name?: string;
    password?: string;
    email?: string;
    webhookUrl?: string;
    admin?: boolean;
    service?: boolean;
  };
  app.post<{ Body: NewUserBody }>(
    '/api/v1/users',
    {
      schema: body(['login'], {
        login: text(64, 1),
        name: text(200),
        password: text(PASSWORD_MAX, 1),
        email: text(320),
        webhookUrl: text(2000),
        admin: { type: 'boolean' },
        service: { type: 'boolean' },
      }),
    },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const input = request.body;
      // An account a leaked token made, and could sign in with, would outlive the token.
      if (input.password && tokenMayNot(request, reply, 'add a user with a password')) return reply;
      if (input.admin && tokenMayNot(request, reply, 'add an administrator')) return reply;
      const problem = input.password ? passwordProblem(input.password, input.login) : undefined;
      if (problem) throw new UserError('invalid', problem);
      const user = await createUser(db, { ...input, name: input.name ?? '' });
      request.log.info({ by: me.login, login: user.login, admin: user.admin }, 'User added');
      return reply.code(201).send(user);
    }),
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/users/:id',
    { schema: ID },
    async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      return (
        (await getUser(db, request.params.id)) ??
        reply.code(404).send({ error: 'not_found', message: 'No such user' })
      );
    },
  );

  type UserChangeBody = {
    name?: string;
    email?: string | null;
    webhookUrl?: string | null;
    admin?: boolean;
    disabled?: boolean;
    was?: Was;
  };
  app.patch<{ Params: { id: string }; Body: UserChangeBody }>(
    '/api/v1/users/:id',
    {
      schema: {
        ...ID,
        ...body([], {
          name: text(200),
          email: optional(320),
          webhookUrl: optional(2000),
          admin: { type: 'boolean' },
          disabled: { type: 'boolean' },
          was: WAS,
        }),
      },
    },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const { was, ...change } = request.body;
      const before = await getUser(db, request.params.id);
      if (
        change.admin &&
        before &&
        !before.admin &&
        tokenMayNot(request, reply, 'make someone an administrator')
      )
        return reply;
      // Their password works again, and the right it gives outlives the token.
      if (
        change.disabled === false &&
        before?.disabled &&
        before.admin &&
        change.admin !== false &&
        tokenMayNot(request, reply, 'enable an administrator again')
      )
        return reply;
      refuseChanged(
        'The account',
        was,
        was && before,
        ['name', 'email', 'webhookUrl', 'admin', 'disabled'],
        undefined,
        change,
      );
      const user = await updateUser(db, request.params.id, change);
      // What changed, by name: a webhook's address can be its secret.
      request.log.info(
        { by: me.login, login: user.login, changed: Object.keys(change).join(',') },
        'User changed',
      );
      return user;
    }),
  );

  app.put<{ Params: { id: string }; Body: { password: string } }>(
    '/api/v1/users/:id/password',
    { schema: { ...ID, ...body(['password'], { password: text(PASSWORD_MAX, 1) }) } },
    answering(async (request, reply) => {
      // Not with a token: one that leaked must not be able to give anyone a password it knows.
      const me = inSession(request, reply, true);
      if (!me) return reply;
      const user = await getUser(db, request.params.id);
      if (!user) throw new UserError('not_found', 'No such user');
      const problem = passwordProblem(request.body.password, user.login);
      if (problem) throw new UserError('invalid', problem);
      await setPassword(
        db,
        user.id,
        request.body.password,
        user.id === me.id ? me.session : undefined,
      );
      request.log.info({ by: me.login, login: user.login }, 'Password set by an administrator');
      return reply.code(204).send();
    }),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/users/:id',
    { schema: ID },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      if (request.params.id === me.id)
        throw new UserError('invalid', 'You cannot delete your own account');
      await deleteUser(db, request.params.id);
      request.log.info({ by: me.login, user: request.params.id }, 'User deleted');
      return reply.code(204).send();
    }),
  );

  // --- groups (administrators)

  app.get('/api/v1/groups', async (request, reply) =>
    administrator(request, reply) ? listGroups(db) : reply,
  );

  type GroupBody = { name: string; email?: string; webhookUrl?: string };
  app.post<{ Body: GroupBody }>(
    '/api/v1/groups',
    { schema: body(['name'], { name: text(64, 1), email: text(320), webhookUrl: text(2000) }) },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const group = await createGroup(db, request.body);
      request.log.info({ by: me.login, group: group.name }, 'Group added');
      return reply.code(201).send(group);
    }),
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/groups/:id',
    { schema: ID },
    async (request, reply) => {
      if (!administrator(request, reply)) return reply;
      return (
        (await getGroup(db, request.params.id)) ??
        reply.code(404).send({ error: 'not_found', message: 'No such group' })
      );
    },
  );

  type GroupChangeBody = {
    name?: string;
    email?: string | null;
    webhookUrl?: string | null;
    was?: Was;
  };
  app.patch<{ Params: { id: string }; Body: GroupChangeBody }>(
    '/api/v1/groups/:id',
    {
      schema: {
        ...ID,
        ...body([], {
          name: text(64, 1),
          email: optional(320),
          webhookUrl: optional(2000),
          was: WAS,
        }),
      },
    },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const { was, ...change } = request.body;
      refuseChanged(
        'The group',
        was,
        was && (await getGroup(db, request.params.id)),
        ['name', 'email', 'webhookUrl'],
        undefined,
        change,
      );
      const group = await updateGroup(db, request.params.id, change);
      request.log.info({ by: me.login, group: group.name }, 'Group changed');
      return group;
    }),
  );

  app.put<{ Params: { id: string }; Body: { users: string[]; was?: Was } }>(
    '/api/v1/groups/:id/members',
    {
      schema: {
        ...ID,
        ...body(['users'], {
          users: { type: 'array', maxItems: 10_000, items: text(64, 1) },
          // `{members: [...]}`: the logins the group had when it was read.
          was: WAS,
        }),
      },
    },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      const before = (await getGroup(db, request.params.id))?.members ?? [];
      const { was, users } = request.body;
      const asked = was && users.length ? await loginsOf(db, users) : [];
      refuseChanged('The group', was, { members: before }, ['members'], undefined, {
        members: asked,
      });
      const group = await setMembers(db, request.params.id, request.body.users);
      // AFS-141: the audit entry says who joined and who left, by login.
      request.auditDetail = {
        added: group.members.filter((login) => !before.includes(login)),
        removed: before.filter((login) => !group.members.includes(login)),
      };
      request.log.info(
        { by: me.login, group: group.name, members: group.members.length },
        'Group members set',
      );
      return group;
    }),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/groups/:id',
    { schema: ID },
    answering(async (request, reply) => {
      const me = administrator(request, reply);
      if (!me) return reply;
      await deleteGroup(db, request.params.id);
      request.log.info({ by: me.login, group: request.params.id }, 'Group deleted');
      return reply.code(204).send();
    }),
  );
}
