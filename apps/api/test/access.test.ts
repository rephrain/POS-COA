import { randomUUID } from 'node:crypto';
import { auditLog, withTenant } from '@pos/db';
import { createTenant, createTestDatabase } from '@pos/db/testing';
import { PERMISSIONS, roleSchema, type Permission, type Role } from '@pos/shared';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Access } from '../src/access.ts';
import { buildApp, type Auth } from '../src/app.ts';
import { writeAudit } from '../src/audit.ts';
import type { Session } from '../src/modules/identity/sessions.ts';

// Typed by hand from the table in docs/spec.md. Do not derive it from the code.
//                      owner  accountant  manager  cashier
const MATRIX: Record<Permission, [boolean, boolean, boolean, boolean]> = {
  sell:                [true,  false,      true,    true],
  approve_reversals:   [true,  false,      true,    false],
  view_items:          [true,  true,       true,    true],
  view_operations:     [true,  true,       true,    false],
  manage_operations:   [true,  false,      true,    false],
  pay_suppliers:       [true,  true,       false,   false],
  manage_accounting:   [true,  true,       false,   false],
  view_reports:        [true,  true,       false,   false],
  administer:          [true,  false,      false,   false],
};
const ROLES: Role[] = ['owner', 'accountant', 'manager', 'cashier'];
const permissions = Object.keys(PERMISSIONS) as Permission[];

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let auth: Auth | null;
let session: Session | null;

beforeAll(async () => {
  database = await createTestDatabase();
  app = await buildApp({ db: database.db, secretKey: Buffer.alloc(32) });
  // Stands in for the session lookup, which identity.test.ts covers.
  app.addHook('onRequest', (request, _reply, done) => {
    request.auth = auth;
    request.session = session;
    done();
  });
  for (const access of [...permissions, 'session', 'platform', 'public'] satisfies Access[]) {
    app.get(`/api/v1/test/${access}`, { config: { access } }, () => ({ ok: true }));
  }
});
afterAll(async () => {
  await app.close();
  await database.close();
});
beforeEach(() => {
  auth = null;
  session = null;
});

const call = (access: Access) => app.inject(`/api/v1/test/${access}`);

function sessionWith(status: Session['state']['status'], isPlatformAdmin = false): Session {
  return {
    id: randomUUID(),
    userId: randomUUID(),
    isPlatformAdmin,
    recovered: false,
    state: { status, email: 'a@example.com', tenant: null, tenants: [] },
  };
}

test('the matrix covers every role and permission', () => {
  expect(ROLES).toEqual(roleSchema.options);
  expect(Object.keys(MATRIX).sort()).toEqual([...permissions].sort());
});

test.each(
  permissions.flatMap((permission) =>
    ROLES.map((role, i) => ({ role, permission, allowed: MATRIX[permission][i] === true })),
  ),
)('$role on $permission: $allowed', async ({ role, permission, allowed }) => {
  auth = { tenantId: randomUUID(), userId: randomUUID(), role };
  const response = await call(permission);
  expect(response.statusCode).toBe(allowed ? 200 : 403);
  if (!allowed) expect(response.json()).toMatchObject({ code: 'forbidden' });
});

test('signed-out callers reach only public routes', async () => {
  for (const access of [...permissions, 'session', 'platform'] satisfies Access[]) {
    expect((await call(access)).statusCode).toBe(401);
  }
  expect((await call('public')).statusCode).toBe(200);
});

test.each(['totp_setup_required', 'totp_required', 'tenant_required'] as const)(
  'a session at %s is told what is missing',
  async (status) => {
    session = sessionWith(status);
    const response = await call('view_items');
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: status });
    expect((await call('session')).statusCode).toBe(200);
  },
);

test('platform administrators manage the platform but have no company access', async () => {
  session = sessionWith('tenant_required', true);
  expect((await call('platform')).statusCode).toBe(200);
  for (const permission of permissions) expect((await call(permission)).statusCode).toBe(403);
});

test('platform routes refuse company owners and administrators without two-factor', async () => {
  auth = { tenantId: randomUUID(), userId: randomUUID(), role: 'owner' };
  session = sessionWith('ready');
  expect((await call('platform')).statusCode).toBe(403);
  auth = null;
  for (const status of ['totp_required', 'totp_setup_required'] as const) {
    session = sessionWith(status, true);
    expect((await call('platform')).statusCode).toBe(403);
  }
});

test('access is refused before the request body is checked', async () => {
  const other = await buildApp({ db: database.db, secretKey: Buffer.alloc(32) });
  other.post('/api/v1/test/post', { config: { access: 'administer' } }, () => ({ ok: true }));
  const response = await other.inject({
    method: 'POST',
    url: '/api/v1/test/post',
    headers: { 'content-type': 'application/json' },
    body: '{broken',
  });
  expect(response.statusCode).toBe(401);
  await other.close();
});

test('a route without an access rule cannot be registered', async () => {
  const other = await buildApp({ db: database.db, secretKey: Buffer.alloc(32) });
  expect(() => other.get('/api/v1/test/open', () => 'data')).toThrow('must declare config.access');
  await other.close();
});

test('the audit log records who changed what, for one company only', async () => {
  const [a, b] = [await createTenant(database.db), await createTenant(database.db)];
  const entityId = randomUUID();
  const change = { action: 'update', entity: 'items', entityId };
  await withTenant(database.db, a.tenantId, (tx) =>
    writeAudit(tx, { ...a, role: 'owner' }, { ...change, before: { price: '1' }, after: { price: '2' } }),
  );
  const read = (tenantId: string) =>
    withTenant(database.db, tenantId, (tx) => tx.select().from(auditLog));
  expect(await read(a.tenantId)).toMatchObject([
    { ...change, userId: a.userId, before: { price: '1' }, after: { price: '2' } },
  ]);
  expect(await read(b.tenantId)).toEqual([]);

  const asB = withTenant(database.db, b.tenantId, (tx) =>
    writeAudit(tx, { ...a, role: 'owner' }, change),
  );
  await expect(asB).rejects.toMatchObject({
    cause: { message: expect.stringContaining('row-level security') as string },
  });
});

test('an audit entry disappears when its change is rolled back', async () => {
  const a = await createTenant(database.db);
  const failed = withTenant(database.db, a.tenantId, async (tx) => {
    await writeAudit(tx, { ...a, role: 'owner' }, {
      action: 'create',
      entity: 'items',
      entityId: randomUUID(),
    });
    throw new Error('later step failed');
  });
  await expect(failed).rejects.toThrow('later step failed');
  const rows = await withTenant(database.db, a.tenantId, (tx) => tx.select().from(auditLog));
  expect(rows).toEqual([]);
});

test.each(["UPDATE audit_log SET action = 'x'", 'DELETE FROM audit_log', 'TRUNCATE audit_log'])(
  'the app cannot run %s',
  async (statement) => {
    const { tenantId } = await createTenant(database.db);
    await expect(
      withTenant(database.db, tenantId, (tx) => tx.execute(statement)),
    ).rejects.toMatchObject({ cause: { message: 'permission denied for table audit_log' } });
  },
);
