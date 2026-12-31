import { auditLog, type Transaction } from '@pos/db';
import type { Auth } from './app.ts';

interface Change {
  /** What happened, such as `create`, `update` or `void`. */
  action: string;
  /** The table of the changed record. */
  entity: string;
  entityId: string;
  /** Never include password hashes, tokens or other secrets. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** Records changes in the same transaction, so neither exists without the other. */
export async function writeAudit(tx: Transaction, auth: Auth, ...changes: Change[]): Promise<void> {
  await tx
    .insert(auditLog)
    .values(changes.map((change) => ({ tenantId: auth.tenantId, userId: auth.userId, ...change })));
}
