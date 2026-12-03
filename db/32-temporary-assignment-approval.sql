-- Temporary assignments need the employee's home-store manager to approve them.
-- A request is 'pending' until then and has no shift booking; approving creates
-- the confirmed booking. Assignments made before this change were already
-- booked, so they are marked 'approved'.

ALTER TABLE temporary_store_assignments ADD COLUMN IF NOT EXISTS shift_id UUID REFERENCES shifts(id) ON DELETE CASCADE;
UPDATE temporary_store_assignments ta
SET shift_id = sb.shift_id
FROM shift_bookings sb
WHERE sb.id = ta.shift_booking_id AND ta.shift_id IS NULL;

ALTER TABLE temporary_store_assignments ALTER COLUMN shift_booking_id DROP NOT NULL;

ALTER TABLE temporary_store_assignments ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'approved';
ALTER TABLE temporary_store_assignments ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE temporary_store_assignments DROP CONSTRAINT IF EXISTS temporary_store_assignments_status_check;
ALTER TABLE temporary_store_assignments ADD CONSTRAINT temporary_store_assignments_status_check
  CHECK (status IN ('pending', 'approved', 'declined'));

ALTER TABLE temporary_store_assignments ADD COLUMN IF NOT EXISTS decided_by UUID REFERENCES users(id);
ALTER TABLE temporary_store_assignments ADD COLUMN IF NOT EXISTS decided_at TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_temp_assignments_shift ON temporary_store_assignments(shift_id);
CREATE INDEX IF NOT EXISTS idx_temp_assignments_status ON temporary_store_assignments(status);
