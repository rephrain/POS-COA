import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import { isReadOnlyError, isTextError, type Database } from '@pos/db';
import { API_PREFIX, healthSchema, type ApiError, type Role } from '@pos/shared';
import { sql } from 'drizzle-orm';
import fastify, { type FastifyError } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { registerAccess, suspendedError } from './access.ts';
import { Downloads } from './downloads.ts';
import { AppError } from './errors.ts';
import { registerHeaders } from './headers.ts';
import { registerAccounting } from './modules/accounting/routes.ts';
import { registerCatalog } from './modules/catalog/routes.ts';
import { registerInventory } from './modules/inventory/routes.ts';
import { registerIdentity, type IdentityOptions } from './modules/identity/routes.ts';
import type { Session } from './modules/identity/sessions.ts';
import { registerPurchasing } from './modules/purchasing/routes.ts';
import { registerReporting } from './modules/reporting/routes.ts';
import { registerSales } from './modules/sales/routes.ts';
import { registerPlatform } from './modules/tenancy/platform.ts';
import { registerTenancy } from './modules/tenancy/routes.ts';

export interface Auth {
  tenantId: string;
  userId: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set from the session only, never from request input. Null when signed out. */
    auth: Auth | null;
    /** The signed-in session, even when two-factor or a company is still missing. */
    session: Session | null;
  }
}

interface Options {
  db: Database;
  /** 32 bytes that encrypt stored two-factor secrets. */
  secretKey: Buffer;
  /** Turn off only for local HTTP. */
  secureCookies?: boolean;
  mailer: IdentityOptions['mailer'];
  publicUrl: string;
  /** Directory of the built web app. Omit to serve only the API. */
  webRoot?: string;
  /**
   * Addresses of the proxy in front of the app, such as `uniquelocal`. The limits on signing in
   * then count visitors by the address it reports. Never set this if people can reach the app
   * without the proxy, because they could invent an address.
   */
  trustProxy?: string;
  logger?: boolean;
}

export async function buildApp({
  db,
  secretKey,
  secureCookies = true,
  mailer,
  publicUrl,
  webRoot,
  trustProxy,
  logger = false,
}: Options) {
  const app = fastify({ logger, trustProxy: trustProxy ?? false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('auth', null);
  app.decorateRequest('session', null);
  registerHeaders(app, { https: secureCookies });
  registerAccess(app);

  app.setErrorHandler<FastifyError | AppError>((cause, request, reply) => {
    const error = isReadOnlyError(cause)
      ? suspendedError()
      : isTextError(cause) ? new AppError('validation', 'The text has a character that cannot be stored') : cause;
    if (error instanceof AppError) {
      const { status, code, message, details } = error;
      return reply.status(status).send({ code, message, details } satisfies ApiError);
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.status(400).send({
        code: 'validation',
        message: 'The request is not valid',
        details: error.validation.map((issue) => ({
          path: `${error.validationContext ?? 'request'}${issue.instancePath}`,
          message: issue.message,
        })),
      } satisfies ApiError);
    }
    // Errors raised by Fastify itself, such as malformed JSON.
    if (error.statusCode && error.statusCode < 500) {
      const body: ApiError = { code: error.code.toLowerCase(), message: error.message };
      return reply.status(error.statusCode).send(body);
    }
    request.log.error(error);
    return reply
      .status(500)
      .send({ code: 'internal', message: 'Something went wrong' } satisfies ApiError);
  });

  if (webRoot) await app.register(fastifyStatic, { root: webRoot });
  app.setNotFoundHandler((request, reply) => {
    const isPage = request.method === 'GET' && !request.url.startsWith('/api/');
    if (webRoot && isPage) return reply.sendFile('index.html');
    return reply.status(404).send({ code: 'not_found', message: 'Not found' } satisfies ApiError);
  });

  await app.register(swagger, {
    openapi: { info: { title: 'POS API', version: '1' } },
    transform: jsonSchemaTransform,
  });
  app.get(`${API_PREFIX}/openapi.json`, { config: { access: 'public' }, schema: { hide: true } }, () => app.swagger());

  app.get(
    `${API_PREFIX}/health`,
    { config: { access: 'public' }, schema: { response: { 200: healthSchema } } },
    async () => {
      await db.execute(sql`SELECT 1`);
      return { status: 'ok' as const };
    },
  );

  const downloads = new Downloads();
  registerAccounting(app, db);
  registerCatalog(app, db);
  registerInventory(app, db);
  registerPurchasing(app, db);
  registerSales(app, db);
  registerReporting(app, db, downloads);
  registerTenancy(app, db);
  registerPlatform(app, { db, mailer, publicUrl, downloads });
  await registerIdentity(app, { db, secretKey, secureCookies, mailer, publicUrl });

  return app;
}
