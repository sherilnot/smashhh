const { pool } = require('../config/database');

/**
 * Figures for the operations dashboard.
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

async function cashBetween(from, to) {
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0) AS total
     FROM cash_submissions WHERE submitted_at >= $1::date AND submitted_at < ($2::date + 1)`,
    [from, to]
  );
  return { count: r.rows[0].n, total: num(r.rows[0].total) };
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

module.exports = { operationsDashboard };
