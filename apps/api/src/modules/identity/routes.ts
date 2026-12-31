import cookie from '@fastify/cookie';
import type { Database } from '@pos/db';
import { sessions, users } from '@pos/db/platform';
import {
  API_PREFIX,
  chooseTenantSchema,
  loginSchema,
  sessionSchema,
  totpCodeSchema,
  totpSetupSchema,
} from '@pos/shared';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError } from '../../errors.ts';
import { verifyPassword } from './password.ts';
import { RateLimiter } from './rate-limit.ts';
import { createSession, loadSession, revokeSession, type Session } from './sessions.ts';
import { base32, matchTotp, newTotpSecret, openSecret, sealSecret, totpUri } from './totp.ts';

interface Options {
  db: Database;
  secretKey: Buffer;
  secureCookies: boolean;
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
  { db, secretKey, secureCookies }: Options,
): Promise<void> {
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
      request.auth = { tenantId: tenant.id, userId: request.session.userId };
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
    { schema: { body: loginSchema, ...sessionResponse } },
    async (request, reply) => {
      const { email, password } = request.body;
      const account = `${request.ip} ${email}`;
      loginPerAddress.hit(request.ip);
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

  app.post(`${API_PREFIX}/logout`, async (request, reply) => {
    if (request.session) await revokeSession(db, request.session.id);
    return reply.clearCookie(cookieName, cookieOptions).status(204).send();
  });

  app.get(
    `${API_PREFIX}/session`,
    { schema: sessionResponse },
    (request) => requireSession(request).state,
  );

  app.put(
    `${API_PREFIX}/session/tenant`,
    { schema: { body: chooseTenantSchema, ...sessionResponse } },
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

  // Starts setup. The secret takes effect only when /totp/verify accepts a first code.
  app.post(
    `${API_PREFIX}/totp`,
    { schema: { response: { 200: totpSetupSchema } } },
    async (request) => {
      const { userId, state } = requireSession(request);
      const secret = newTotpSecret();
      const updated = await db
        .update(users)
        .set({ totpSecret: sealSecret(secretKey, userId, secret) })
        .where(and(eq(users.id, userId), isNull(users.totpEnabledAt)))
        .returning({ id: users.id });
      if (updated.length === 0) {
        throw new AppError('conflict', 'Two-factor sign-in is already on');
      }
      return { secret: base32(secret), uri: totpUri(secret, state.email) };
    },
  );

  app.post(
    `${API_PREFIX}/totp/verify`,
    { schema: { body: totpCodeSchema, ...sessionResponse } },
    async (request) => {
      const session = requireSession(request);
      codesPerUser.hit(session.userId);

      await db.transaction(async (tx) => {
        const [user] = await tx
          .select()
          .from(users)
          .where(eq(users.id, session.userId))
          .for('update');
        if (!user?.totpSecret) {
          throw new AppError('conflict', 'Two-factor sign-in is not set up');
        }
        const secret = openSecret(secretKey, user.id, user.totpSecret);
        const step = matchTotp(secret, request.body.code);
        const accepted = step === null ? [] : await tx
          .update(users)
          .set({ totpLastStep: step, totpEnabledAt: user.totpEnabledAt ?? sql`now()` })
          .where(
            and(
              eq(users.id, user.id),
              or(isNull(users.totpLastStep), lt(users.totpLastStep, step)),
            ),
          )
          .returning({ id: users.id });
        if (accepted.length === 0) {
          throw new AppError('unauthenticated', 'The code is incorrect or was already used', {
            code: 'invalid_code',
          });
        }
        await tx
          .update(sessions)
          .set({ totpVerifiedAt: sql`now()` })
          .where(eq(sessions.id, session.id));
      });
      codesPerUser.reset(session.userId);
      return currentState(request.cookies[cookieName]);
    },
  );
}
