import type { z } from 'zod';
import type { roleSchema } from './identity.ts';

export type Role = z.infer<typeof roleSchema>;

/** Who may do what, from the permission table in docs/spec.md. */
export const PERMISSIONS = {
  /** Sell, run one's own shift and draft returns. */
  sell: ['owner', 'manager', 'cashier'],
  /** Approve returns and void sales. */
  approve_reversals: ['owner', 'manager'],
  /** Record what customers pay on their invoices. */
  receive_payments: ['owner', 'accountant', 'manager'],
  view_items: ['owner', 'accountant', 'manager', 'cashier'],
  /** View partners, purchasing and stock. */
  view_operations: ['owner', 'accountant', 'manager'],
  /** Change items, partners, purchasing and stock. Paying suppliers is separate. */
  manage_operations: ['owner', 'manager'],
  pay_suppliers: ['owner', 'accountant'],
  /** Journals, money entries, periods, tax and bank. */
  manage_accounting: ['owner', 'accountant'],
  view_reports: ['owner', 'accountant'],
  /** Users and company settings. */
  administer: ['owner'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, permission: Permission): boolean {
  const roles: readonly Role[] = PERMISSIONS[permission];
  return roles.includes(role);
}
