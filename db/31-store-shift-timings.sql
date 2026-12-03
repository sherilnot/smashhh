-- Standard shift times per store, set by the store manager on the Shift Timing page.
-- The three shift slots keep their original codes (used in forms and saved
-- availability); a store without a row uses the defaults in shiftTimingService:
--   11-1730 = Morning (11:00–17:30), 1730-2100 = Evening (17:30–21:00), 11-2100 = Full Day (11:00–21:00)

CREATE TABLE IF NOT EXISTS store_shift_timings (
  store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  shift_code VARCHAR(20) NOT NULL CHECK (shift_code IN ('11-1730', '1730-2100', '11-2100')),
  start_time TIME NOT NULL,
  end_time TIME NOT NULL CHECK (end_time > start_time),
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (store_id, shift_code)
);
