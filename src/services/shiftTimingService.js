const { pool } = require('../config/database');

/**
 * Shift Timing Service
 * The standard shifts (Morning, Evening, Full Day) and their times for each
 * store. Managers can change the times on the Shift Timing page; stores that
 * haven't set them use the defaults below. Everything that needs standard
 * shift times (booking forms, roster, timesheets, temporary assignments)
 * reads them from here.
 *
 * The slot codes ('11-1730', ...) are just stable identifiers saved in forms
 * and availability records; the actual times come from the store's settings.
 */

const SLOTS = [
  { code: '11-1730', name: 'Morning', start: '11:00', end: '17:30', color: '#C8E6C9' },  // soft green
  { code: '1730-2100', name: 'Evening', start: '17:30', end: '21:00', color: '#FFF59D' }, // soft yellow
  { code: '11-2100', name: 'Full Day', start: '11:00', end: '21:00', color: '#B3E5FC' }   // soft blue
];
const CODES = SLOTS.map(s => s.code);
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// storeId -> { at, shifts }; refreshed every minute and right after a change
const cache = new Map();
const CACHE_MS = 60 * 1000;

/** "17:30" -> "5:30", "11:00" -> "11:00" (the style used in roster labels) */
function shortTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')}`;
}

function build(slot, start, end) {
  const [startH, startM] = start.split(':').map(Number);
  const [endH, endM] = end.split(':').map(Number);
  return {
    code: slot.code,
    name: slot.name,
    color: slot.color,
    start,
    end,
    startH, startM, endH, endM,
    label: `${shortTime(start)} – ${shortTime(end)}`,
    isDefault: start === slot.start && end === slot.end
  };
}

/** The three standard shifts with the default times (no store settings). */
function defaultShifts() {
  return SLOTS.map(slot => build(slot, slot.start, slot.end));
}

/**
 * The standard shifts for a store, in order Morning, Evening, Full Day.
 * @returns {Promise<Array<{ code, name, color, start, end, startH, startM, endH, endM, label, isDefault }>>}
 */
async function getStoreShifts(storeId) {
  if (!storeId) return defaultShifts();
  const hit = cache.get(storeId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.shifts;

  try {
    const res = await pool.query(
      `SELECT shift_code, to_char(start_time, 'HH24:MI') AS start_time, to_char(end_time, 'HH24:MI') AS end_time
       FROM store_shift_timings WHERE store_id = $1`,
      [storeId]
    );
    const custom = Object.fromEntries(res.rows.map(r => [r.shift_code, r]));
    const shifts = SLOTS.map(slot => {
      const row = custom[slot.code];
      return row ? build(slot, row.start_time, row.end_time) : build(slot, slot.start, slot.end);
    });
    cache.set(storeId, { at: Date.now(), shifts });
    return shifts;
  } catch (error) {
    // Table missing (migration not run yet) or DB hiccup: fall back to the defaults
    console.error('[ShiftTiming] load failed, using defaults:', error.message);
    return defaultShifts();
  }
}

/** { code: { startH, startM, endH, endM, ... } } for a store. */
async function getShiftMap(storeId) {
  const shifts = await getStoreShifts(storeId);
  return Object.fromEntries(shifts.map(s => [s.code, s]));
}

/** Shift map for the store an employee belongs to. */
async function getShiftMapForEmployee(employeeId) {
  const res = await pool.query(
    `SELECT store_id FROM store_employee_assignments WHERE employee_id = $1 LIMIT 1`,
    [employeeId]
  );
  return getShiftMap(res.rows[0] ? res.rows[0].store_id : null);
}

/**
 * Save a store's shift times.
 * @param {object} times - { '11-1730': { start: 'HH:MM', end: 'HH:MM' }, ... }
 * @returns {Promise<{ success: boolean, error?: string }>}
 */
async function saveStoreShifts(storeId, times, userId) {
  const rows = [];
  for (const slot of SLOTS) {
    const t = times[slot.code] || {};
    if (!TIME_RE.test(t.start || '') || !TIME_RE.test(t.end || '')) {
      return { success: false, error: `Enter a start and end time for ${slot.name}` };
    }
    if (t.end <= t.start) {
      return { success: false, error: `${slot.name} must end after it starts` };
    }
    rows.push([slot.code, t.start, t.end]);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [code, start, end] of rows) {
      await client.query(
        `INSERT INTO store_shift_timings (store_id, shift_code, start_time, end_time, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
         ON CONFLICT (store_id, shift_code) DO UPDATE SET
           start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time,
           updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP`,
        [storeId, code, start, end, userId]
      );
    }
    await client.query('COMMIT');
    cache.delete(storeId);
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[ShiftTiming] save failed:', error.message);
    return { success: false, error: 'Failed to save shift times' };
  } finally {
    client.release();
  }
}

/** Go back to the default times for a store. */
async function resetStoreShifts(storeId) {
  await pool.query(`DELETE FROM store_shift_timings WHERE store_id = $1`, [storeId]);
  cache.delete(storeId);
}

module.exports = {
  SLOTS,
  CODES,
  defaultShifts,
  getStoreShifts,
  getShiftMap,
  getShiftMapForEmployee,
  saveStoreShifts,
  resetStoreShifts
};
