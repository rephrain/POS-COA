import { can } from '@pos/shared';
import { useState } from 'react';
import { Link, Outlet, Route, Routes } from 'react-router';
import { Alerts } from './alerts.tsx';
import { Accounts, PaymentMethods, TaxCodes } from './accounting-setup.tsx';
import { Items, UnitsAndCategories, Warehouses } from './catalog.tsx';
import { Journals, MoneyEntries, Periods } from './entries.tsx';
import {
  AcceptInvitation,
  CreateCompany,
  ForgotPassword,
  ResetPassword,
  SignUp,
} from './email-links.tsx';
import { TaxSettlements, YearEnd } from './closing.tsx';
import { CompanySettings } from './company-settings.tsx';
import { Import, OpeningBalances } from './opening.tsx';
import { Customers, Suppliers } from './partners.tsx';
import { Platform } from './platform.tsx';
import { BankReconciliation, Settlements } from './banking.tsx';
import { SupplierBills } from './bills.tsx';
import { SupplierPayments } from './payments.tsx';
import { Sell } from './pos.tsx';
import { GoodsReceipts, PurchaseOrders } from './purchasing.tsx';
import { CustomerReceipts, Invoices } from './receivables.tsx';
import { BalanceSheetReport, LedgerReport, OtherReport, ProfitAndLossReport, TrialBalanceReport } from './reports.tsx';
import { PurchaseReturns } from './returns.tsx';
import { SalesReturns } from './sales-returns.tsx';
import { Sales } from './sales.tsx';
import { Shifts } from './shifts.tsx';
import { SessionGate, useSession } from './session.tsx';
import { StockCounts, Transfers } from './stock-documents.tsx';
import { StockCard, StockList } from './stock.tsx';
import { Users } from './users.tsx';

function Layout() {
  const { email, tenant, signOut, platformAdmin } = useSession();
  const [failed, setFailed] = useState(false);
  return (
    <>
      <header>
        <Link to="/" className="brand">{tenant.name}</Link>
        {can(tenant.role, 'sell') && <Link to="/sell">Sell</Link>}
        <Link to="/sales">Sales</Link>
        <Link to="/sales-returns">Sales returns</Link>
        <Link to="/items">Items</Link>
        {can(tenant.role, 'view_operations') && (
          <>
            <Link to="/alerts">Alerts</Link>
            <Link to="/shifts">Shifts</Link>
            <Link to="/stock">Stock</Link>
            <Link to="/customers">Customers</Link>
            <Link to="/invoices">Invoices</Link>
            <Link to="/customer-receipts">Customer payments</Link>
            <Link to="/suppliers">Suppliers</Link>
            <Link to="/purchase-orders">Purchase orders</Link>
            <Link to="/supplier-bills">Supplier bills</Link>
            <Link to="/supplier-payments">Supplier payments</Link>
            <Link to="/opening-balances">Opening balances</Link>
          </>
        )}
        {can(tenant.role, 'manage_operations') && (
          <>
            <Link to="/units">Units and categories</Link>
            <Link to="/warehouses">Warehouses</Link>
            <Link to="/import">Import</Link>
          </>
        )}
        {can(tenant.role, 'manage_accounting') && (
          <>
            <Link to="/settlements">Settlements</Link>
            <Link to="/bank-reconciliation">Bank reconciliation</Link>
            <Link to="/money-entries">Money entries</Link>
            <Link to="/journals">Journals</Link>
            <Link to="/tax-settlements">Tax settlements</Link>
            <Link to="/periods">Periods</Link>
            <Link to="/year-end">Year-end</Link>
            <Link to="/accounts">Accounts</Link>
            <Link to="/tax-codes">Tax codes</Link>
            <Link to="/payment-methods">Payment methods</Link>
          </>
        )}
        {can(tenant.role, 'view_reports') && <Link to="/reports/profit-and-loss">Reports</Link>}
        {can(tenant.role, 'administer') && (
          <>
            <Link to="/company-settings">Company settings</Link>
            <Link to="/users">Users</Link>
          </>
        )}
        {platformAdmin && <Link to="/platform">Platform</Link>}
        <span>{email}</span>
        <button type="button" onClick={() => { signOut().catch(() => { setFailed(true); }); }}>
          Sign out
        </button>
      </header>
      {failed && <p role="alert">Could not sign out. Try again.</p>}
      {tenant.suspended && (
        <p className="notice">
          This company is suspended. You can look at everything, but nothing can be changed.
          {can(tenant.role, 'administer') && (
            <> <Link to="/company-settings">Download all data</Link> to keep it.</>
          )}
        </p>
      )}
      <main>
        <Outlet />
      </main>
    </>
  );
}

function Home() {
  const { tenant } = useSession();
  return (
    <>
      <h1>{tenant.name}</h1>
      <p>You are signed in as {tenant.role}.</p>
    </>
  );
}

function NotFound() {
  return (
    <>
      <h1>Page not found</h1>
      <Link to="/">Go to the start page</Link>
    </>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="forgot-password" element={<ForgotPassword />} />
      <Route path="reset-password" element={<ResetPassword />} />
      <Route path="signup" element={<SignUp />} />
      <Route path="create-company" element={<CreateCompany />} />
      <Route path="accept-invitation" element={<AcceptInvitation />} />
      <Route
        path="platform"
        element={<SessionGate key="platform" platform={(session) => <Platform {...session} />}>{null}</SessionGate>}
      />
      {/* The key loads the session again on the way from the platform, which can suspend the company. */}
      <Route element={<SessionGate key="company"><Layout /></SessionGate>}>
        <Route index element={<Home />} />
        <Route path="sell" element={<Sell />} />
        <Route path="sales" element={<Sales />} />
        <Route path="sales-returns" element={<SalesReturns />} />
        <Route path="invoices" element={<Invoices />} />
        <Route path="customer-receipts" element={<CustomerReceipts />} />
        <Route path="alerts" element={<Alerts />} />
        <Route path="shifts" element={<Shifts />} />
        <Route path="items" element={<Items />} />
        <Route path="stock" element={<StockList />} />
        <Route path="stock/:id" element={<StockCard />} />
        <Route path="stock-counts" element={<StockCounts />} />
        <Route path="transfers" element={<Transfers />} />
        <Route path="customers" element={<Customers />} />
        <Route path="suppliers" element={<Suppliers />} />
        <Route path="purchase-orders" element={<PurchaseOrders />} />
        <Route path="supplier-bills" element={<SupplierBills />} />
        <Route path="supplier-payments" element={<SupplierPayments />} />
        <Route path="purchase-returns" element={<PurchaseReturns />} />
        <Route path="goods-receipts" element={<GoodsReceipts />} />
        <Route path="opening-balances" element={<OpeningBalances />} />
        <Route path="import" element={<Import />} />
        <Route path="units" element={<UnitsAndCategories />} />
        <Route path="warehouses" element={<Warehouses />} />
        <Route path="settlements" element={<Settlements />} />
        <Route path="bank-reconciliation" element={<BankReconciliation />} />
        <Route path="money-entries" element={<MoneyEntries />} />
        <Route path="journals" element={<Journals />} />
        <Route path="periods" element={<Periods />} />
        <Route path="tax-settlements" element={<TaxSettlements />} />
        <Route path="year-end" element={<YearEnd />} />
        <Route path="accounts" element={<Accounts />} />
        <Route path="tax-codes" element={<TaxCodes />} />
        <Route path="payment-methods" element={<PaymentMethods />} />
        <Route path="reports/profit-and-loss" element={<ProfitAndLossReport />} />
        <Route path="reports/balance-sheet" element={<BalanceSheetReport />} />
        <Route path="reports/trial-balance" element={<TrialBalanceReport />} />
        <Route path="reports/:name" element={<OtherReport />} />
        <Route path="reports/ledger" element={<LedgerReport />} />
        <Route path="company-settings" element={<CompanySettings />} />
        <Route path="users" element={<Users />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
