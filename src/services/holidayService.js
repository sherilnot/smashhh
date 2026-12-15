const { pool } = require('../config/database');

/**
 * Public holidays (ticked manually by payroll). Hours worked on a public
 * holiday are paid at that day's multiplier, 1.5x or 2x, at every shop.
 *
 * In SQL, join it on the shift date and multiply the hours:
 *   LEFT JOIN public_holidays ph ON ph.day = te.shift_date
 *   SUM(te.hours_worked * COALESCE(ph.multiplier, 1))   -- "paid hours"
 */
const MULTIPLIERS = [1.5, 2];
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** { 'YYYY-MM-DD': 1.5 | 2 } for the days between from and to (inclusive). */
async function getHolidays(from, to) {
  const res = await pool.query(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, multiplier FROM public_holidays WHERE day BETWEEN $1 AND $2`,
    [from, to]
  );
  return Object.fromEntries(res.rows.map(r => [r.day, parseFloat(r.multiplier)]));
}

/**
 * Save the holidays for a set of days: each day maps to 1.5, 2 or nothing
 * (a normal day). Days not in `days` are left alone.
 * @param {string[]} days   the days being edited, e.g. one week
 * @param {object} choice   { 'YYYY-MM-DD': '1.5' | '2' | '' }
 */
async function setHolidays(days, choice, userId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const day of days) {
      if (!YMD.test(day)) continue;
      const mult = parseFloat(choice[day]);
      if (MULTIPLIERS.includes(mult)) {
        await client.query(
          `INSERT INTO public_holidays (day, multiplier, set_by) VALUES ($1, $2, $3)
           ON CONFLICT (day) DO UPDATE SET multiplier = $2, set_by = $3, set_at = NOW()`,
          [day, mult, userId]
        );
      } else {
        await client.query('DELETE FROM public_holidays WHERE day = $1', [day]);
      }
    }
    await client.query('COMMIT');
    return { success: true };
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[Holidays] save error', e);
    return { success: false, error: 'Failed to save public holidays' };
  } finally {
    client.release();
  }
}

module.exports = { MULTIPLIERS, getHolidays, setHolidays };
