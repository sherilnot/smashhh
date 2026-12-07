-- Investor portal: a read-only login per shop investor, plus the EFTPOS / Uber /
-- DoorDash totals that store managers enter for the investor (daily, weekly or
-- monthly).

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('employee', 'store_manager', 'warehouse_manager', 'receiving_manager', 'operation_manager', 'investor'));

-- Which shop(s) an investor can see
CREATE TABLE IF NOT EXISTS investor_stores (
  investor_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_id    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (investor_id, store_id)
);

-- One total per shop, source and period. Saving the same period again edits it.
CREATE TABLE IF NOT EXISTS investor_reports (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  source        VARCHAR(20) NOT NULL CHECK (source IN ('eftpos', 'uber', 'doordash')),
  period_type   VARCHAR(10) NOT NULL CHECK (period_type IN ('day', 'week', 'month')),
  period_start  DATE NOT NULL,
  period_end    DATE NOT NULL,
  amount        NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  notes         TEXT,
  file_name     TEXT,
  original_name TEXT,
  mime_type     TEXT,
  entered_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CHECK (period_end >= period_start),
  UNIQUE (store_id, source, period_type, period_start)
);

CREATE INDEX IF NOT EXISTS idx_investor_reports_store_dates
  ON investor_reports (store_id, period_start, period_end);
