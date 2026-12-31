import { withTenant, type Transaction } from '@pos/db';
import { memberships, tenants, users, userTokens } from '@pos/db/platform';
import {
  acceptInvitationSchema,
  API_PREFIX,
  invitationDetailsSchema,
  invitationSchema,
  inviteSchema,
  listResponseSchema,
  lookUpInvitationSchema,
  memberSchema,
  peopleQuerySchema,
  updateMemberSchema,
} from '@pos/shared';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { writeAudit } from '../../audit.ts';
import { AppError } from '../../errors.ts';
import { hashPassword } from './password.ts';
import { RateLimiter } from './rate-limit.ts';
import type { IdentityOptions } from './routes.ts';
import { findToken, issueToken, useToken } from './tokens.ts';

const idParams = z.object({ id: z.uuid() });

function requireAuth({ auth }: FastifyRequest) {
  if (!auth) throw new AppError('unauthenticated', 'Sign in to continue');
  return auth;
}

/** Filters and orders people by email, reading one extra row to know if there are more. */
const page = ({ cursor, q }: z.infer<typeof peopleQuerySchema>) =>
  and(
    cursor ? gt(users.email, cursor) : undefined,
    q ? sql`position(${q.toLowerCase()} in ${users.email}) > 0` : undefined,
  );

function toList<T extends { email: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.email ?? null) : null };
}

export function registerUsers(
  root: FastifyInstance,
  { db, mailer, publicUrl }: IdentityOptions,
): void {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const invitesPerTenant = new RateLimiter(50, 60 * 60_000);
  const linksPerAddress = new RateLimiter(100, 15 * 60_000);

  const memberColumns = {
    id: users.id,
    email: users.email,
    role: memberships.role,
    active: memberships.active,
    version: memberships.version,
  };

  app.get(
    `${API_PREFIX}/users`,
    {
      config: { access: 'administer' },
      schema: {
        querystring: peopleQuerySchema,
        response: { 200: listResponseSchema(memberSchema) },
      },
    },
    async (request) => {
      const { tenantId } = requireAuth(request);
      const { limit } = request.query;
      const rows = await db
        .select(memberColumns)
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(and(eq(memberships.tenantId, tenantId), page(request.query)))
        .orderBy(asc(users.email))
        .limit(limit + 1);
      return toList(rows, limit);
    },
  );

  app.patch(
    `${API_PREFIX}/users/:id`,
    {
      config: { access: 'administer' },
      schema: { params: idParams, body: updateMemberSchema, response: { 200: memberSchema } },
    },
    async (request) => {
      const auth = requireAuth(request);
      const { role, active, version } = request.body;
      return withTenant(db, auth.tenantId, async (tx) => {
        // One change at a time per company, so two owners cannot remove each other at once.
        await tx
          .select({ id: tenants.id })
          .from(tenants)
          .where(eq(tenants.id, auth.tenantId))
          .for('no key update');
        const target = and(
          eq(memberships.tenantId, auth.tenantId),
          eq(memberships.userId, request.params.id),
        );
        const [before] = await tx.select().from(memberships).where(target);
        if (!before) throw new AppError('not_found', 'User not found');
        if (before.version !== version) {
          throw new AppError('conflict', 'Someone else changed this user. Reload and try again', {
            code: 'stale_version',
          });
        }
        await tx
          .update(memberships)
          .set({ role, active, version: version + 1 })
          .where(target);
        await assertHasOwner(tx, auth.tenantId);
        await writeAudit(tx, auth, {
          action: 'update',
          entity: 'memberships',
          entityId: before.id,
          before: { role: before.role, active: before.active },
          after: { role, active },
        });
        const [after] = await tx
          .select(memberColumns)
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(target);
        if (!after) throw new Error('Updated membership not found');
        return after;
      });
    },
  );

  async function assertHasOwner(tx: Transaction, tenantId: string) {
    const [owner] = await tx
      .select({ id: users.id })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(
        and(
          eq(memberships.tenantId, tenantId),
          eq(memberships.role, 'owner'),
          eq(memberships.active, true),
          eq(users.status, 'active'),
        ),
      )
      .limit(1);
    if (!owner) {
      throw new AppError('business_rule', 'A company needs at least one active owner', {
        code: 'last_owner',
      });
    }
  }

  const pending = (tenantId: string) =>
    and(
      eq(userTokens.tenantId, tenantId),
      eq(userTokens.purpose, 'invitation'),
      isNull(userTokens.revokedAt),
    );

  // Expired invitations stay listed until they are sent again or cancelled.
  app.get(
    `${API_PREFIX}/invitations`,
    {
      config: { access: 'administer' },
      schema: {
        querystring: peopleQuerySchema,
        response: { 200: listResponseSchema(invitationSchema) },
      },
    },
    async (request) => {
      const { tenantId } = requireAuth(request);
      const { limit } = request.query;
      const rows = await db
        .select({
          id: userTokens.id,
          email: users.email,
          role: userTokens.role,
          expiresAt: userTokens.expiresAt,
        })
        .from(userTokens)
        .innerJoin(users, eq(users.id, userTokens.userId))
        .where(and(pending(tenantId), page(request.query)))
        .orderBy(asc(users.email))
        .limit(limit + 1);
      const list = rows.flatMap(({ role, expiresAt, ...row }) =>
        role ? [{ ...row, role, expiresAt: expiresAt.toISOString() }] : [],
      );
      return toList(list, limit);
    },
  );

  // Inviting the same person again replaces the earlier link.
  app.post(
    `${API_PREFIX}/invitations`,
    { config: { access: 'administer' }, schema: { body: inviteSchema } },
    async (request, reply) => {
      const auth = requireAuth(request);
      const { email, role } = request.body;
      invitesPerTenant.hit(auth.tenantId);

      const { token, company } = await withTenant(db, auth.tenantId, async (tx) => {
        await tx.insert(users).values({ email, status: 'invited' }).onConflictDoNothing();
        const [user] = await tx.select().from(users).where(eq(users.email, email)).for('update');
        const [tenant] = await tx.select().from(tenants).where(eq(tenants.id, auth.tenantId));
        if (!user || !tenant) throw new Error('User or tenant not found');
        const [member] = await tx
          .select({ active: memberships.active })
          .from(memberships)
          .where(and(eq(memberships.tenantId, auth.tenantId), eq(memberships.userId, user.id)));
        if (member) {
          throw new AppError(
            'conflict',
            member.active
              ? 'This person is already a user of this company'
              : 'This person was deactivated. Activate them in the user list',
            { code: 'already_member' },
          );
        }
        const issued = await issueToken(tx, user.id, {
          purpose: 'invitation',
          tenantId: auth.tenantId,
          role,
          createdBy: auth.userId,
        });
        await writeAudit(tx, auth, {
          action: 'invite',
          entity: 'user_tokens',
          entityId: issued.id,
          after: { email, role },
        });
        return { token: issued.token, company: tenant.name };
      });

      try {
        await mailer.send({
          to: email,
          subject: `Join ${company} on POS`,
          text: [
            `You are invited to join ${company} on POS as ${role}.`,
            `To accept, open this link within 7 days:\n${publicUrl}/accept-invitation#${token}`,
            'If you did not expect this, ignore this email.',
          ].join('\n\n'),
        });
      } catch (error) {
        request.log.error(error, 'Invitation email failed');
        throw new AppError('unavailable', 'The email could not be sent. Invite this person again', {
          code: 'email_failed',
        });
      }
      return reply.status(204).send();
    },
  );

  app.post(
    `${API_PREFIX}/invitations/:id/cancel`,
    { config: { access: 'administer' }, schema: { params: idParams } },
    async (request, reply) => {
      const auth = requireAuth(request);
      await withTenant(db, auth.tenantId, async (tx) => {
        const [cancelled] = await tx
          .update(userTokens)
          .set({ revokedAt: sql`now()` })
          .where(and(pending(auth.tenantId), eq(userTokens.id, request.params.id)))
          .returning({ id: userTokens.id });
        if (!cancelled) throw new AppError('not_found', 'Invitation not found');
        await writeAudit(tx, auth, {
          action: 'cancel',
          entity: 'user_tokens',
          entityId: cancelled.id,
        });
      });
      return reply.status(204).send();
    },
  );

  // Lookup and accept use POST, so the token stays out of URLs and logs.
  app.post(
    `${API_PREFIX}/invitations/lookup`,
    {
      config: { access: 'public' },
      schema: { body: lookUpInvitationSchema, response: { 200: invitationDetailsSchema } },
    },
    async (request) => {
      linksPerAddress.hit(request.ip);
      const invitation = await findToken(db, request.body.token, 'invitation');
      const [details] = await db
        .select({ company: tenants.name, email: users.email, status: users.status })
        .from(userTokens)
        .innerJoin(users, eq(users.id, userTokens.userId))
        .innerJoin(tenants, eq(tenants.id, userTokens.tenantId))
        .where(eq(userTokens.id, invitation.id));
      if (!details) throw new Error('Invitation has no user or tenant');
      const { status, ...rest } = details;
      return { ...rest, needsPassword: status === 'invited' };
    },
  );

  app.post(
    `${API_PREFIX}/invitations/accept`,
    { config: { access: 'public' }, schema: { body: acceptInvitationSchema } },
    async (request, reply) => {
      linksPerAddress.hit(request.ip);
      const { token, password } = request.body;
      // Read first, because the audit entry needs the tenant set for the whole transaction.
      const { tenantId } = await findToken(db, token, 'invitation');
      if (!tenantId) throw new Error('Invitation has no tenant');

      await withTenant(db, tenantId, async (tx) => {
        const { user, used } = await useToken(tx, token, 'invitation');
        if (!used.role || !used.createdBy) throw new Error('Invitation is incomplete');
        if (user.status === 'disabled') {
          throw new AppError('forbidden', 'This account is disabled');
        }
        if (user.status === 'invited') {
          if (!password) throw new AppError('validation', 'Choose a password');
          const passwordHash = await hashPassword(password);
          await tx
            .update(users)
            .set({ passwordHash, status: 'active' })
            .where(eq(users.id, user.id));
        } else if (password) {
          // An invitation must never change the password of an existing account.
          throw new AppError('validation', 'You already have a password. Sign in with it');
        }
        const [membership] = await tx
          .insert(memberships)
          .values({ tenantId, userId: user.id, role: used.role, createdBy: used.createdBy })
          .returning({ id: memberships.id });
        if (!membership) throw new Error('Membership was not created');
        await writeAudit(
          tx,
          { tenantId, userId: user.id, role: used.role },
          {
            action: 'create',
            entity: 'memberships',
            entityId: membership.id,
            after: { role: used.role, active: true },
          },
        );
      });
      return reply.status(204).send();
    },
  );
}
