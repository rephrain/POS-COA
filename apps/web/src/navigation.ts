import type { Permission } from '@pos/shared';
import type { IconName } from './icons.tsx';
import { t } from './language.ts';

interface Place {
  path: string;
  name: string;
  /** Who sees it. Everyone when it is left out. */
  needs?: Permission;
}
interface Group {
  id: string;
  name: string;
  icon: IconName;
  places: Place[];
}

/** The menu, grouped by what people do in a shop. */
export const GROUPS: Group[] = [
  {
    id: 'selling', name: t`Selling`, icon: 'selling', places: [
      { path: '/sales', name: t`Sales` },
      { path: '/sales-returns', name: t`Sales returns` },
      { path: '/invoices', name: t`Invoices`, needs: 'view_operations' },
      { path: '/customer-receipts', name: t`Customer payments`, needs: 'view_operations' },
      { path: '/customers', name: t`Customers`, needs: 'view_operations' },
      { path: '/shifts', name: t`Shifts`, needs: 'view_operations' },
    ],
  },
  {
    id: 'buying', name: t`Buying`, icon: 'buying', places: [
      { path: '/purchase-orders', name: t`Purchase orders`, needs: 'view_operations' },
      { path: '/goods-receipts', name: t`Goods receipts`, needs: 'view_operations' },
      { path: '/supplier-bills', name: t`Supplier bills`, needs: 'view_operations' },
      { path: '/supplier-payments', name: t`Supplier payments`, needs: 'view_operations' },
      { path: '/purchase-returns', name: t`Purchase returns`, needs: 'view_operations' },
      { path: '/suppliers', name: t`Suppliers`, needs: 'view_operations' },
    ],
  },
  {
    id: 'inventory', name: t`Inventory#menu`, icon: 'inventory', places: [
      { path: '/items', name: t`Items` },
      { path: '/stock', name: t`Stock`, needs: 'view_operations' },
      { path: '/stock-counts', name: t`Stock counts`, needs: 'view_operations' },
      { path: '/transfers', name: t`Transfers`, needs: 'view_operations' },
      { path: '/units', name: t`Units and categories`, needs: 'manage_operations' },
      { path: '/warehouses', name: t`Warehouses`, needs: 'manage_operations' },
    ],
  },
  {
    id: 'accounting', name: t`Accounting`, icon: 'accounting', places: [
      { path: '/money-entries', name: t`Money entries`, needs: 'manage_accounting' },
      { path: '/journals', name: t`Journals`, needs: 'manage_accounting' },
      { path: '/settlements', name: t`Settlements`, needs: 'manage_accounting' },
      { path: '/bank-reconciliation', name: t`Bank reconciliation`, needs: 'manage_accounting' },
      { path: '/tax-settlements', name: t`Tax settlements`, needs: 'manage_accounting' },
      { path: '/periods', name: t`Periods`, needs: 'manage_accounting' },
      { path: '/year-end', name: t`Year-end`, needs: 'manage_accounting' },
      { path: '/accounts', name: t`Accounts`, needs: 'manage_accounting' },
      { path: '/tax-codes', name: t`Tax codes`, needs: 'manage_accounting' },
      { path: '/payment-methods', name: t`Payment methods`, needs: 'manage_accounting' },
    ],
  },
  {
    id: 'company', name: t`Company`, icon: 'company', places: [
      { path: '/alerts', name: t`Alerts`, needs: 'view_operations' },
      { path: '/opening-balances', name: t`Opening balances`, needs: 'view_operations' },
      { path: '/import', name: t`Import`, needs: 'manage_operations' },
      { path: '/company-settings', name: t`Company settings`, needs: 'administer' },
      { path: '/users', name: t`Users`, needs: 'administer' },
    ],
  },
];

/** The group and place of an address, such as Inventory and Stock for a stock card. */
export function placeOf(pathname: string): { group?: Group; place?: Place } {
  const start = `/${pathname.split('/')[1] ?? ''}`;
  for (const group of GROUPS) {
    const place = group.places.find(({ path }) => path === start);
    if (place) return { group, place };
  }
  return {};
}
