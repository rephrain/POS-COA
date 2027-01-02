import { API_PREFIX } from '@pos/shared';
import type { FastifyInstance } from 'fastify';

/** The web app loads everything from its own address, so nothing else may run or be reached. */
const CONTENT_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  // A receipt sets the size of its paper this way. Styles cannot send anything out, because nothing
  // may be loaded from elsewhere.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HEADERS = {
  'content-security-policy': CONTENT_POLICY,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
};

/** Tells browsers what the pages may do. Register first, so errors get the headers too. */
export function registerHeaders(app: FastifyInstance, { https }: { https: boolean }): void {
  app.addHook('onRequest', (request, reply, done) => {
    reply.headers(HEADERS);
    // For a year, and only this address, because others on the same domain are not ours.
    if (https) reply.header('strict-transport-security', 'max-age=31536000');
    // A register is shared, and the next person must not find these in the browser.
    if (request.url.startsWith(API_PREFIX)) reply.header('cache-control', 'no-store');
    done();
  });
}
