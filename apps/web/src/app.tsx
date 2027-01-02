import { can } from '@pos/shared';
import { useEffect, useState } from 'react';
import { Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router';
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
import { LanguageSwitch } from './form.tsx';
import { Landing } from './landing.tsx';
import { Import, OpeningBalances } from './opening.tsx';
import { Customers, Suppliers } from './partners.tsx';
import { Platform } from './platform.tsx';
import { BankReconciliation, Settlements } from './banking.tsx';
import { SupplierBills } from './bills.tsx';
import { rich, t, term } from './language.ts';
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
  useEffect(() => { document.title = tenant.name; }, [tenant.name]);
  return (
    <>
      <header>
        <Link to="/" className="brand">{tenant.name}</Link>
        {can(tenant.role, 'sell') && <Link to="/sell">{t`Sell`}</Link>}
        <Link to="/sales">{t`Sales`}</Link>
        <Link to="/sales-returns">{t`Sales returns`}</Link>
        <Link to="/items">{t`Items`}</Link>
        {can(tenant.role, 'view_operations') && (
          <>
            <Link to="/alerts">{t`Alerts`}</Link>
            <Link to="/shifts">{t`Shifts`}</Link>
            <Link to="/stock">{t`Stock`}</Link>
            <Link to="/customers">{t`Customers`}</Link>
            <Link to="/invoices">{t`Invoices`}</Link>
            <Link to="/customer-receipts">{t`Customer payments`}</Link>
            <Link to="/suppliers">{t`Suppliers`}</Link>
            <Link to="/purchase-orders">{t`Purchase orders`}</Link>
            <Link to="/supplier-bills">{t`Supplier bills`}</Link>
            <Link to="/supplier-payments">{t`Supplier payments`}</Link>
            <Link to="/opening-balances">{t`Opening balances`}</Link>
          </>
        )}
        {can(tenant.role, 'manage_operations') && (
          <>
            <Link to="/units">{t`Units and categories`}</Link>
            <Link to="/warehouses">{t`Warehouses`}</Link>
            <Link to="/import">{t`Import`}</Link>
          </>
        )}
        {can(tenant.role, 'manage_accounting') && (
          <>
            <Link to="/settlements">{t`Settlements`}</Link>
            <Link to="/bank-reconciliation">{t`Bank reconciliation`}</Link>
            <Link to="/money-entries">{t`Money entries`}</Link>
            <Link to="/journals">{t`Journals`}</Link>
            <Link to="/tax-settlements">{t`Tax settlements`}</Link>
            <Link to="/periods">{t`Periods`}</Link>
            <Link to="/year-end">{t`Year-end`}</Link>
            <Link to="/accounts">{t`Accounts`}</Link>
            <Link to="/tax-codes">{t`Tax codes`}</Link>
            <Link to="/payment-methods">{t`Payment methods`}</Link>
          </>
        )}
        {can(tenant.role, 'view_reports') && <Link to="/reports/profit-and-loss">{t`Reports`}</Link>}
        {can(tenant.role, 'administer') && (
          <>
            <Link to="/company-settings">{t`Company settings`}</Link>
            <Link to="/users">{t`Users`}</Link>
          </>
        )}
        {platformAdmin && <Link to="/platform">{t`Platform`}</Link>}
        <span>{email}</span>
        <LanguageSwitch />
        <button type="button" onClick={() => { signOut().catch(() => { setFailed(true); }); }}>
          {t`Sign out`}
        </button>
      </header>
      {failed && <p role="alert">{t`Could not sign out. Try again.`}</p>}
      {tenant.suspended && (
        <p className="notice">
          {t`This company is suspended. You can look at everything, but nothing can be changed.`}
          {can(tenant.role, 'administer') && (
            <> {rich`${<Link to="/company-settings">{t`Download all data`}</Link>} to keep it.`}</>
          )}
        </p>
      )}
      <main>
        <Outlet />
      </main>
    </>
  );
}

/** The app of a company. People who are not signed in see the public page at the start address. */
function Company() {
  const atStart = useLocation().pathname === '/';
  return <SessionGate key="company" visitor={atStart && <Landing />}><Layout /></SessionGate>;
}

function Home() {
  const { tenant } = useSession();
  return (
    <>
      <h1>{tenant.name}</h1>
      <p>{t`You are signed in as ${term(tenant.role)}.`}</p>
    </>
  );
}

function NotFound() {
  return (
    <>
      <h1>{t`Page not found`}</h1>
      <Link to="/">{t`Go to the start page`}</Link>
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
      <Route element={<Company />}>
        <Route index element={<Home />} />
        <Route path="sign-in" element={<Navigate to="/" replace />} />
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
