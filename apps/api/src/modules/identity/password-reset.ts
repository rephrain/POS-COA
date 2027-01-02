import { users } from '@pos/db/platform';
import { API_PREFIX, requestPasswordResetSchema, resetPasswordSchema, type Language } from '@pos/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { passwordResetMail } from '../../mail-texts.ts';
import { hashPassword } from './password.ts';
import { RateLimiter, visitor } from './rate-limit.ts';
import type { IdentityOptions } from './routes.ts';
import { revokeUserSessions } from './sessions.ts';
import { issueToken, useToken } from './tokens.ts';

const WINDOW = 15 * 60_000;

export function registerPasswordReset(
  root: FastifyInstance,
  { db, mailer, publicUrl }: IdentityOptions,
): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const perAddress = new RateLimiter(30, WINDOW);
  const perAccount = new RateLimiter(5, WINDOW);

  async function sendLink(email: string, language: Language) {
    const token = await db.transaction(async (tx) => {
      const [user] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.email, email), eq(users.status, 'active')))
        .for('update');
      return user && (await issueToken(tx, user.id, { purpose: 'password_reset' })).token;
    });
    if (!token) return;
    await mailer.send({ to: email, ...passwordResetMail(language, `${publicUrl}/reset-password#${token}`) });
  }

  app.post(
    `${API_PREFIX}/password-reset`,
    { config: { access: 'public' }, schema: { body: requestPasswordResetSchema } },
    (request, reply) => {
      const { email, language } = request.body;
      perAddress.hit(visitor(request));
      perAccount.hit(`${visitor(request)} ${email}`);
      // Not awaited: neither the answer nor its timing may reveal whether the account exists.
      sendLink(email, language).catch((error: unknown) => {
        request.log.error(error, 'Password reset email failed');
      });
      return reply.status(204).send();
    },
  );

  // Does not sign in, so two-factor still applies afterwards.
  app.post(
    `${API_PREFIX}/password-reset/confirm`,
    { config: { access: 'public' }, schema: { body: resetPasswordSchema } },
    async (request, reply) => {
      const { token, password } = request.body;
      perAddress.hit(visitor(request));
      await db.transaction(async (tx) => {
        const { user } = await useToken(tx, token, 'password_reset');
        const passwordHash = await hashPassword(password);
        await tx.update(users).set({ passwordHash }).where(eq(users.id, user.id));
        await revokeUserSessions(tx, user.id);
      });
      return reply.status(204).send();
    },
  );
}
