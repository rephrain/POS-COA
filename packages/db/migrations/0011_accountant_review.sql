-- Corrections from the accountant's review of Phase 2.

-- TAX_DUE holds the net tax of a filed period until it is paid. CASH_DIFF separates drawer
-- differences, which can signal theft, from harmless rounding.
ALTER TABLE account_roles DROP CONSTRAINT account_roles_role_check;
ALTER TABLE account_roles ADD CONSTRAINT account_roles_role_check CHECK (role IN (
  'CASH', 'BANK', 'CLEARING', 'AR', 'INVENTORY', 'TAX_IN', 'AP', 'GRNI', 'TAX_OUT', 'TAX_DUE',
  'CAPITAL', 'DRAWINGS', 'RETAINED', 'OPENING', 'SALES', 'SALES_RETURN', 'SALES_DISCOUNT',
  'OTHER_INCOME', 'COGS', 'PPV', 'SHRINKAGE', 'OPEX', 'BAD_DEBT', 'FEES', 'CASH_DIFF', 'ROUNDING'));

-- Manual journals have no document, so their number is stored on the entry itself.
ALTER TABLE journal_entries ADD COLUMN number text;
ALTER TABLE journal_entries ADD UNIQUE (tenant_id, number);
GRANT INSERT (number) ON journal_entries TO pos_app;

-- Companies that already exist get the new accounts too. A code they already use is left alone:
-- a system account then gets a suffix, and any other account is skipped.
DO $$
DECLARE
  company record;
  author uuid;
  a record;
  new_code text;
  new_id uuid;
BEGIN
  FOR company IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', company.id::text, true);
    SELECT created_by INTO author FROM account_roles WHERE role = 'CASH';
    CONTINUE WHEN author IS NULL;
    FOR a IN SELECT * FROM (VALUES
      ('1410', 'Prepaid Expenses', 'asset', NULL),
      ('1420', 'Supplier Advances', 'asset', NULL),
      ('1500', 'Fixed Assets', 'asset', NULL),
      ('1590', 'Accumulated Depreciation', 'asset', NULL),
      ('2120', 'Customer Deposits', 'liability', NULL),
      ('2130', 'Accrued Expenses', 'liability', NULL),
      ('2210', 'Tax Payable', 'liability', 'TAX_DUE'),
      ('2300', 'Loans', 'liability', NULL),
      ('6500', 'Depreciation', 'expense', NULL),
      ('6980', 'Cash Over/Short', 'expense', 'CASH_DIFF'),
      ('7100', 'Interest Expense', 'expense', NULL),
      ('8100', 'Income Tax', 'expense', NULL)
    ) AS t (code, name, type, role) LOOP
      new_code := a.code;
      IF EXISTS (SELECT FROM accounts WHERE code = new_code) THEN
        CONTINUE WHEN a.role IS NULL;
        new_code := a.code || '-' || left(md5(company.id::text), 6);
      END IF;
      INSERT INTO accounts (tenant_id, created_by, code, name, type, is_system, is_control)
      VALUES (company.id, author, new_code, a.name, a.type, a.role IS NOT NULL,
              a.role IS NOT DISTINCT FROM 'TAX_DUE')
      RETURNING id INTO new_id;
      IF a.role IS NOT NULL THEN
        INSERT INTO account_roles (tenant_id, created_by, role, account_id)
        VALUES (company.id, author, a.role, new_id);
      END IF;
    END LOOP;
    -- Only if the company did not rename it.
    UPDATE accounts SET name = 'Cash Rounding', version = version + 1
    WHERE name = 'Cash Over/Short and Rounding'
      AND id = (SELECT account_id FROM account_roles WHERE role = 'ROUNDING');
  END LOOP;
END $$;
