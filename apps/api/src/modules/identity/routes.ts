import cookie from '@fastify/cookie';
import type { Database, Transaction } from '@pos/db';
import { sessions, users } from '@pos/db/platform';
import {
  API_PREFIX,
  chooseTenantSchema,
  loginSchema,
  recoverySchema,
  sessionSchema,
  totpCodeSchema,
  totpSetupSchema,
} from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError } from '../../errors.ts';
import type { Mailer } from '../../mail.ts';
import { registerPasswordReset } from './password-reset.ts';
import { verifyPassword } from './password.ts';
import { RateLimiter, visitor } from './rate-limit.ts';
import { hashRecoveryCode, newRecoveryCodes } from './recovery.ts';
import {
  createSession,
  loadSession,
  revokeSession,
  revokeUserSessions,
  type Session,
} from './sessions.ts';
import { registerSignup } from './signup.ts';
import { registerUsers } from './users.ts';
import { base32, matchTotp, newTotpSecret, openSecret, sealSecret, totpUri } from './totp.ts';

export interface IdentityOptions {
  db: Database;
  secretKey: Buffer;
  secureCookies: boolean;
  mailer: Mailer;
  /** Address of the web app for links in emails, without a trailing slash. */
  publicUrl: string;
}

const MINUTES = 60_000;

/** Refuses state-changing requests that another website made the browser send. */
function assertSameOrigin({ method, headers }: FastifyRequest): void {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  const site = headers['sec-fetch-site'];
  const { origin } = headers;
  let allowed: boolean;
  if (typeof site === 'string') allowed = site === 'same-origin' || site === 'none';
  // Older browsers send only Origin. Clients that send neither are not browsers.
  else allowed = !origin || (URL.canParse(origin) && new URL(origin).host === headers.host);
  if (!allowed) throw new AppError('forbidden', 'Cross-site requests are not allowed');
}

export function requireSession(request: FastifyRequest): Session {
  if (!request.session) throw new AppError('unauthenticated', 'Sign in to continue');
  return request.session;
}

export async function registerIdentity(
  root: FastifyInstance,
  options: IdentityOptions,
): Promise<void> {
  const { db, secretKey, secureCookies } = options;
  const app = root.withTypeProvider<ZodTypeProvider>();
  const cookieName = secureCookies ? '__Host-session' : 'session';
  const cookieOptions = {
    path: '/',
    httpOnly: true,
    secure: secureCookies,
    sameSite: 'strict',
  } as const;

  const loginPerAddress = new RateLimiter(100, 15 * MINUTES);
  // Includes the address, so a stranger cannot lock someone out by guessing their password.
  const loginPerAccount = new RateLimiter(10, 15 * MINUTES);
  const codesPerUser = new RateLimiter(10, 15 * MINUTES);
  const requestsPerTenant = new RateLimiter(1200, MINUTES);

  await root.register(cookie);
  root.addHook('onRequest', async (request) => {
    // The matched route, because the raw URL may be written in an encoded form.
    if (!request.routeOptions.url?.startsWith(API_PREFIX)) return;
    assertSameOrigin(request);
    const token = request.cookies[cookieName];
    if (!token) return;
    request.session = await loadSession(db, token);
    const tenant = request.session?.state.tenant;
    if (request.session && tenant) {
      requestsPerTenant.hit(tenant.id);
      request.auth = {
        tenantId: tenant.id,
        userId: request.session.userId,
        role: tenant.role,
      };
    }
  });

  /** The session after a change made in this request. */
  async function currentState(token: string | undefined) {
    const session = token ? await loadSession(db, token) : null;
    if (!session) throw new AppError('unauthenticated', 'Sign in to continue');
    return session.state;
  }

  const sessionResponse = { response: { 200: sessionSchema } };

  app.post(
    `${API_PREFIX}/login`,
    {
      config: { access: 'public' },
      schema: { body: loginSchema, ...sessionResponse },
    },
    async (request, reply) => {
      const { email, password } = request.body;
      const account = `${visitor(request)} ${email}`;
      loginPerAddress.hit(visitor(request));
      loginPerAccount.hit(account);

      const [user] = await db.select().from(users).where(eq(users.email, email));
      const valid = await verifyPassword(password, user?.passwordHash);
      if (!user || !valid || user.status !== 'active') {
        throw new AppError('unauthenticated', 'Email or password is incorrect', {
          code: 'invalid_credentials',
        });
      }
      loginPerAccount.reset(account);

      if (request.session) await revokeSession(db, request.session.id);
      const token = await createSession(db, user.id);
      reply.setCookie(cookieName, token, cookieOptions);
      return currentState(token);
    },
  );

  app.post(`${API_PREFIX}/logout`, { config: { access: 'public' } }, async (request, reply) => {
    if (request.session) await revokeSession(db, request.session.id);
    return reply.clearCookie(cookieName, cookieOptions).status(204).send();
  });

  app.get(
    `${API_PREFIX}/session`,
    {
      config: { access: 'session' },
      schema: sessionResponse,
    },
    (request) => requireSession(request).state,
  );

  app.put(
    `${API_PREFIX}/session/tenant`,
    {
      config: { access: 'session' },
      schema: { body: chooseTenantSchema, ...sessionResponse },
    },
    async (request) => {
      const session = requireSession(request);
      const { tenantId } = request.body;
      if (!session.state.tenants.some(({ id }) => id === tenantId)) {
        throw new AppError('forbidden', 'You do not have access to this company');
      }
      await db.update(sessions).set({ tenantId }).where(eq(sessions.id, session.id));
      return currentState(request.cookies[cookieName]);
    },
  );

  /** Locks the user, so two sessions cannot use the same code or finish setup at once. */
  async function lockUser(tx: Transaction, userId: string) {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    if (!user) throw new AppError('unauthenticated', 'Sign in to continue');
    return user;
  }

  const invalidCode = () =>
    new AppError('unauthenticated', 'The code is incorrect or was already used', {
      code: 'invalid_code',
    });

  // Starts setup. It is kept on the session until /totp/verify accepts a first code.
  app.post(
    `${API_PREFIX}/totp`,
    {
      config: { access: 'session' },
      schema: { response: { 200: totpSetupSchema } },
    },
    async (request) => {
      const session = requireSession(request);
      const { userId, state } = session;
      const secret = newTotpSecret();
      const recoveryCodes = newRecoveryCodes();
      await db.transaction(async (tx) => {
        const user = await lockUser(tx, userId);
        if (user.totpEnabledAt && !session.recovered) {
          throw new AppError('conflict', 'Two-factor sign-in is already on');
        }
        await tx
          .update(sessions)
          .set({
            pendingTotpSecret: sealSecret(secretKey, userId, secret),
            pendingRecoveryCodes: recoveryCodes.map((code) =>
              hashRecoveryCode(secretKey, userId, code),
            ),
          })
          .where(eq(sessions.id, session.id));
      });
      return { secret: base32(secret), uri: totpUri(secret, state.email), recoveryCodes };
    },
  );

  app.post(
    `${API_PREFIX}/totp/verify`,
    {
      config: { access: 'session' },
      schema: { body: totpCodeSchema, ...sessionResponse },
    },
    async (request) => {
      const session = requireSession(request);
      const { userId } = session;
      codesPerUser.hit(userId);

      await db.transaction(async (tx) => {
        const user = await lockUser(tx, userId);
        const verified = { totpVerifiedAt: sql`now()` };

        if (user.totpSecret && !session.recovered) {
          const secret = openSecret(secretKey, userId, user.totpSecret);
          const step = matchTotp(secret, request.body.code);
          if (step === null || step <= (user.totpLastStep ?? 0)) throw invalidCode();
          await tx.update(users).set({ totpLastStep: step }).where(eq(users.id, userId));
          await tx.update(sessions).set(verified).where(eq(sessions.id, session.id));
          return;
        }

        const [pending] = await tx.select().from(sessions).where(eq(sessions.id, session.id));
        if (!pending?.pendingTotpSecret || !pending.pendingRecoveryCodes) {
          throw new AppError('conflict', 'Start two-factor setup first');
        }
        const secret = openSecret(secretKey, userId, pending.pendingTotpSecret);
        const step = matchTotp(secret, request.body.code);
        if (step === null) throw invalidCode();
        await tx
          .update(users)
          .set({
            totpSecret: pending.pendingTotpSecret,
            totpEnabledAt: sql`now()`,
            totpLastStep: step,
            recoveryCodeHashes: pending.pendingRecoveryCodes,
          })
          .where(eq(users.id, userId));
        await tx
          .update(sessions)
          .set({
            ...verified,
            recoveredAt: null,
            pendingTotpSecret: null,
            pendingRecoveryCodes: null,
          })
          .where(eq(sessions.id, session.id));
        // The old authenticator may be in someone else's hands.
        if (session.recovered) await revokeUserSessions(tx, userId, session.id);
      });
      codesPerUser.reset(userId);
      return currentState(request.cookies[cookieName]);
    },
  );

  // Uses up one recovery code. The user must then set up a new authenticator to get access.
  app.post(
    `${API_PREFIX}/totp/recover`,
    {
      config: { access: 'session' },
      schema: { body: recoverySchema, ...sessionResponse },
    },
    async (request) => {
      const session = requireSession(request);
      const { userId } = session;
      codesPerUser.hit(userId);

      await db.transaction(async (tx) => {
        const user = await lockUser(tx, userId);
        const hash = hashRecoveryCode(secretKey, userId, request.body.code);
        const remaining = user.recoveryCodeHashes.filter((stored) => !stored.equals(hash));
        if (remaining.length === user.recoveryCodeHashes.length) throw invalidCode();
        await tx.update(users).set({ recoveryCodeHashes: remaining }).where(eq(users.id, userId));
        await tx
          .update(sessions)
          .set({ recoveredAt: sql`now()` })
          .where(eq(sessions.id, session.id));
      });
      codesPerUser.reset(userId);
      return currentState(request.cookies[cookieName]);
    },
  );

  registerPasswordReset(root, options);
  registerUsers(root, options);
  registerSignup(root, options);
}
