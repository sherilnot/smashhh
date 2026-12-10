-- Temporary assignments for a whole week: each day is still its own request
-- (and its own shift once approved), but the days asked for together share a
-- batch_id so they can be approved, declined or cancelled in one go.
ALTER TABLE temporary_store_assignments ADD COLUMN IF NOT EXISTS batch_id UUID;
CREATE INDEX IF NOT EXISTS idx_temp_assignments_batch ON temporary_store_assignments(batch_id) WHERE batch_id IS NOT NULL;
