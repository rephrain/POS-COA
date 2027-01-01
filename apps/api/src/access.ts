import { API_PREFIX, can, type Permission } from '@pos/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Auth } from './app.ts';
import { AppError } from './errors.ts';

/**
 * Who may call a route:
 * - `public`: anyone
 * - `session`: anyone with a session, even before two-factor or choosing a company
 * - `platform`: platform administrators
 * - a permission: members of the current company whose role has it
 */
export type Access = 'public' | 'session' | 'platform' | Permission;

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: Access;
  }
}

/** What people get to see when they try to change something in a suspended company. */
export const suspendedError = () =>
  new AppError('forbidden', 'This company is suspended, so nothing can be changed', { code: 'suspended' });

function assertAccess({ session, auth, method }: FastifyRequest, access: Access): void {
  if (access === 'public') return;
  if (!session && !auth) throw new AppError('unauthenticated', 'Sign in to continue');
  if (access === 'session') return;

  if (access === 'platform') {
    // Administrators need no company, but must have finished two-factor.
    const signedIn = session?.state.status === 'ready' || session?.state.status === 'tenant_required';
    if (signedIn && session.isPlatformAdmin) return;
  } else {
    if (!auth) {
      throw new AppError('forbidden', 'Finish signing in to continue', {
        code: session?.state.status ?? 'forbidden',
      });
    }
    if (can(auth.role, access)) {
      // withTenant makes PostgreSQL refuse changes too. This gives a clear answer before any work.
      const reads = method === 'GET' || method === 'HEAD';
      if (session?.state.tenant?.suspended && !reads) throw suspendedError();
      return;
    }
  }
  throw new AppError('forbidden', 'You do not have permission to do this');
}

/** Enforces `config.access` on every API route. The app does not start if a route lacks it. */
export function registerAccess(app: FastifyInstance): void {
  app.addHook('onRoute', ({ url, method, config }) => {
    if (url.startsWith(API_PREFIX) && !config?.access) {
      throw new Error(`Route ${String(method)} ${url} must declare config.access`);
    }
  });
  // Runs after sign-in is resolved and before the body is read.
  app.addHook('preParsing', (request, _reply, payload, done) => {
    const { url, config } = request.routeOptions;
    if (url?.startsWith(API_PREFIX)) {
      if (!config.access) throw new Error(`Route ${url} has no access rule`);
      assertAccess(request, config.access);
    }
    done(null, payload);
  });
}

/** The current user and company, in routes that need a permission. */
export function requireAuth({ auth }: FastifyRequest): Auth {
  if (!auth) throw new AppError('unauthenticated', 'Sign in to continue');
  return auth;
}

export const idParams = z.object({ id: z.uuid() });
