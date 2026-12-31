-- Opening stock is a count that starts from nothing, with a cost for each item.
ALTER TABLE stock_counts ADD COLUMN is_opening boolean NOT NULL DEFAULT false;
ALTER TABLE stock_count_lines
  ADD COLUMN unit_cost numeric(19,4) CHECK (unit_cost >= 0 AND unit_cost <> 'NaN');
COMMENT ON COLUMN stock_count_lines.unit_cost IS 'Only for opening stock';

-- Opening cash and bank balances are money entries.
ALTER TABLE money_entries DROP CONSTRAINT money_entries_accounts;
ALTER TABLE money_entries ADD CONSTRAINT money_entries_accounts CHECK (CASE kind
  WHEN 'expense' THEN from_account_id IS NOT NULL AND to_account_id IS NOT NULL
  WHEN 'cash_transfer' THEN coalesce(from_account_id <> to_account_id, false)
  WHEN 'capital' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
  WHEN 'drawings' THEN from_account_id IS NOT NULL AND to_account_id IS NULL
  WHEN 'opening_balance' THEN from_account_id IS NULL AND to_account_id IS NOT NULL
  ELSE false
END);
-- An account has one opening balance. Reversing it makes room for another.
CREATE UNIQUE INDEX money_entries_opening ON money_entries (tenant_id, to_account_id)
  WHERE kind = 'opening_balance' AND status = 'posted' AND reverses_id IS NULL;
