-- The taxable base as a fraction of the net price, such as 11/12 for ordinary goods under PPN.
-- Like the rate, it is fixed once created: the app has no UPDATE grant on these columns.
ALTER TABLE tax_codes
  ADD COLUMN base_numerator integer NOT NULL DEFAULT 1,
  ADD COLUMN base_denominator integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT tax_codes_base CHECK (base_numerator BETWEEN 1 AND base_denominator AND base_denominator <= 1000);

-- When the company is registered to charge tax. The last day is included. No start: never.
ALTER TABLE tenants
  ADD COLUMN version integer NOT NULL DEFAULT 1,
  ADD COLUMN tax_registered_from date,
  ADD COLUMN tax_registered_until date,
  ADD CONSTRAINT tenants_tax_registration CHECK (
    tax_registered_until IS NULL OR coalesce(tax_registered_until >= tax_registered_from, false));
