const { pool } = require('../config/database');
const { getHolidays } = require('./holidayService');

/**
 * Figures for the head-office dashboards (payroll and operations).
 * Weeks are Monday–Sunday, as everywhere else in the app.
 */

const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function weekBounds(offsetWeeks = 0) {
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7) + offsetWeeks * 7);
  const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
  return { from: ymd(monday), to: ymd(sunday) };
}

const num = v => Math.round((parseFloat(v) || 0) * 100) / 100;

/** Wages (public holidays at their rate) and hours on timesheets between two dates. */
async function wagesBetween(from, to) {
  const r = await pool.query(
    `SELECT COALESCE(SUM(te.hours_worked), 0) AS hours,
            COALESCE(SUM(te.hours_worked * COALESCE(u.hourly_wage, 0) * COALESCE(ph.multiplier, 1)), 0) AS pay
     FROM timesheet_entries te
     JOIN users u ON u.id = te.employee_id
     LEFT JOIN public_holidays ph ON ph.day = te.shift_date
     WHERE te.shift_date BETWEEN $1 AND $2`,
    [from, to]
  );
  return { hours: num(r.rows[0].hours), pay: num(r.rows[0].pay) };
}

async function cashBetween(from, to) {
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0) AS total
     FROM cash_submissions WHERE submitted_at >= $1::date AND submitted_at < ($2::date + 1)`,
    [from, to]
  );
  return { count: r.rows[0].n, total: num(r.rows[0].total) };
}

async function payrollDashboard() {
  const thisWeek = weekBounds(0), lastWeek = weekBounds(-1);
  const now = new Date();
  const monthFrom = ymd(new Date(now.getFullYear(), now.getMonth(), 1));
  const monthTo = ymd(new Date(now.getFullYear(), now.getMonth() + 1, 0));

  const [waiting, latest, lastWages, cash, expenses, payslips, holidays] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS n FROM timesheets WHERE status = 'submitted'`),
    pool.query(
      `SELECT t.id, t.status, s.name AS store_name, to_char(t.week_start, 'YYYY-MM-DD') AS week_start, t.total_hours
       FROM timesheets t JOIN stores s ON s.id = t.store_id
       ORDER BY t.submitted_at DESC LIMIT 6`
    ),
    wagesBetween(lastWeek.from, lastWeek.to),
    cashBetween(thisWeek.from, thisWeek.to),
    pool.query(`SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*)::int AS n FROM shop_expenses WHERE spent_on BETWEEN $1 AND $2`, [monthFrom, monthTo]),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'draft')::int AS drafts, COUNT(*) FILTER (WHERE status = 'sent')::int AS sent
       FROM payslips WHERE week_start = $1`,
      [lastWeek.from]
    ),
    getHolidays(thisWeek.from, weekBounds(1).to) // this week and next
  ]);

  return {
    thisWeek, lastWeek,
    timesheetsWaiting: waiting.rows[0].n,
    latestTimesheets: latest.rows,
    lastWeekWages: lastWages,
    cashThisWeek: cash,
    expensesThisMonth: { total: num(expenses.rows[0].total), count: expenses.rows[0].n },
    payslipsLastWeek: payslips.rows[0],
    holidays
  };
}

async function operationsDashboard() {
  const thisWeek = weekBounds(0);
  const today = ymd(new Date());
  const [invoices, cash, maintenance, timesheets, stores] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'submitted' AND invoice_date = $1)::int AS today,
              COUNT(*) FILTER (WHERE status = 'submitted' AND invoice_date BETWEEN $2 AND $3)::int AS week
       FROM received_invoices`,
      [today, thisWeek.from, thisWeek.to]
    ),
    cashBetween(thisWeek.from, thisWeek.to),
    pool.query(`SELECT COUNT(*)::int AS n FROM maintenance_reports WHERE status = 'submitted'`),
    pool.query(`SELECT COUNT(*)::int AS n FROM timesheets WHERE status = 'submitted'`),
    // Which shops have sent today's invoice
    pool.query(
      `SELECT s.name, ri.status
       FROM stores s
       LEFT JOIN received_invoices ri ON ri.store_id = s.id AND ri.invoice_date = $1
       ORDER BY s.name`,
      [today]
    )
  ]);
  return {
    thisWeek, today,
    invoicesToday: invoices.rows[0].today,
    invoicesThisWeek: invoices.rows[0].week,
    cashThisWeek: cash,
    maintenanceOpen: maintenance.rows[0].n,
    timesheetsWaiting: timesheets.rows[0].n,
    storesToday: stores.rows.map(r => ({ name: r.name, sent: r.status === 'submitted' }))
  };
}

module.exports = { payrollDashboard, operationsDashboard };
