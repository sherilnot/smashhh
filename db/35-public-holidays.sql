-- Public holidays, ticked by payroll. Hours worked on one of these days are
-- paid at the day's multiplier (1.5x or 2x) at every shop.
CREATE TABLE IF NOT EXISTS public_holidays (
  day DATE PRIMARY KEY,
  multiplier NUMERIC(3,1) NOT NULL CHECK (multiplier IN (1.5, 2.0)),
  set_by UUID REFERENCES users(id) ON DELETE SET NULL,
  set_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
