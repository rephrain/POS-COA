-- What a company prints on its receipts, next to its name.
ALTER TABLE tenants
  ADD COLUMN address text CHECK (char_length(address) BETWEEN 1 AND 300),
  ADD COLUMN phone text CHECK (char_length(phone) BETWEEN 1 AND 30),
  ADD COLUMN tax_number text CHECK (char_length(tax_number) BETWEEN 1 AND 40),
  ADD COLUMN receipt_note text CHECK (char_length(receipt_note) BETWEEN 1 AND 300);
