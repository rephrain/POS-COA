import { withTenant } from '@pos/db';
import { users } from '@pos/db/platform';
import {
  API_PREFIX,
  completeSignupSchema,
  lookUpSignupSchema,
  requestSignupSchema,
  signupDetailsSchema,
} from '@pos/shared';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError } from '../../errors.ts';
import { provisionTenant } from '../tenancy/provision.ts';
import { activateUser } from './password.ts';
import { RateLimiter, visitor } from './rate-limit.ts';
import type { IdentityOptions } from './routes.ts';
import { findToken, issueToken, useToken } from './tokens.ts';

const WINDOW = 15 * 60_000;

/**
 * Signing up starts with an email address and continues from a link sent to it. Without that
 * proof, someone could register another person's address and receive their later invitations.
 */
export function registerSignup(
  root: FastifyInstance,
  { db, mailer, publicUrl }: IdentityOptions,
): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const perAddress = new RateLimiter(30, WINDOW);
  const perAccount = new RateLimiter(5, WINDOW);

  async function sendLink(email: string) {
    const token = await db.transaction(async (tx) => {
      await tx.insert(users).values({ email, status: 'invited' }).onConflictDoNothing();
      const [user] = await tx.select().from(users).where(eq(users.email, email)).for('update');
      if (!user || user.status === 'disabled') return null;
      return (await issueToken(tx, user.id, { purpose: 'signup' })).token;
    });
    if (!token) return;
    await mailer.send({
      to: email,
      subject: 'Create your company on POS',
      text: [
        `To create your company, open this link within 1 day:\n${publicUrl}/create-company#${token}`,
        'If you did not ask for this, ignore this email. Nothing has been created.',
      ].join('\n\n'),
    });
  }

  app.post(
    `${API_PREFIX}/signup`,
    { config: { access: 'public' }, schema: { body: requestSignupSchema } },
    (request, reply) => {
      const { email } = request.body;
      perAddress.hit(visitor(request));
      perAccount.hit(`${visitor(request)} ${email}`);
      // Not awaited: neither the answer nor its timing may reveal whether the account exists.
      sendLink(email).catch((error: unknown) => {
        request.log.error(error, 'Signup email failed');
      });
      return reply.status(204).send();
    },
  );

  app.post(
    `${API_PREFIX}/signup/lookup`,
    {
      config: { access: 'public' },
      schema: { body: lookUpSignupSchema, response: { 200: signupDetailsSchema } },
    },
    async (request) => {
      perAddress.hit(visitor(request));
      const { userId } = await findToken(db, request.body.token, 'signup');
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) throw new Error('Signup has no user');
      return { email: user.email, needsPassword: user.status === 'invited' };
    },
  );

  // Does not sign in, so two-factor still applies to someone who already has an account.
  app.post(
    `${API_PREFIX}/signup/complete`,
    { config: { access: 'public' }, schema: { body: completeSignupSchema } },
    async (request, reply) => {
      perAddress.hit(visitor(request));
      const { token, password, company } = request.body;
      const { rows } = await db.execute<{ id: string }>(sql`SELECT uuidv7() AS id`);
      const tenantId = rows[0]?.id;
      if (!tenantId) throw new Error('No tenant ID');

      await withTenant(db, tenantId, async (tx) => {
        const { user } = await useToken(tx, token, 'signup');
        if (user.status === 'disabled') throw new AppError('forbidden', 'This account is disabled');
        await activateUser(tx, user, password);
        await provisionTenant(tx, { tenantId, userId: user.id, role: 'owner' }, company);
      });
      return reply.status(204).send();
    },
  );
}
