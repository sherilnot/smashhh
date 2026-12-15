const { pool } = require('../config/database');

/**
 * Investor Service
 *
 * Store managers enter EFTPOS, Uber and DoorDash totals for their shop, for a
 * day, a week (Mon–Sun) or a month ("Investor Reports"). Each shop's investor
 * sees those next to the shop's cash reports and shop expenses, by week, month
 * or year.
 *
 * Weekly and monthly totals are spread evenly over their days, so a week that
 * runs into the next month, or a monthly total looked at week by week, is
 * split fairly instead of being counted twice or not at all.
 */

const SOURCES = [
  { key: 'eftpos', label: 'EFTPOS', icon: 'credit-card' },
  { key: 'uber', label: 'Uber', icon: 'bike' },
  { key: 'doordash', label: 'DoorDash', icon: 'car' }
];
const SOURCE_KEYS = SOURCES.map(s => s.key);
const PERIOD_TYPES = [
  { key: 'day', label: 'Daily' },
  { key: 'week', label: 'Weekly' },
  { key: 'month', label: 'Monthly' }
];
const PERIOD_KEYS = PERIOD_TYPES.map(p => p.key);
const sourceLabel = key => (SOURCES.find(s => s.key === key) || { label: key }).label;

// ─── Dates (all 'YYYY-MM-DD' in the server's timezone) ─────────────────────────

const pad = n => String(n).padStart(2, '0');
function ymd(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function parseYmd(s) { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, m - 1, d); }
function today() { return ymd(new Date()); }
function isYmd(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(parseYmd(s)); }
function addDays(s, n) { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); }
function daysBetween(a, b) { return Math.round((parseYmd(b) - parseYmd(a)) / 86400000); }
function mondayOf(s) { const d = parseYmd(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return ymd(d); }
function round2(n) { return Math.round((parseFloat(n) || 0) * 100) / 100; }

/** First and last day of the day / week / month / year containing `date`. */
function periodRange(type, date) {
  const d = parseYmd(date);
  if (type === 'day') return { start: date, end: date };
  if (type === 'week') { const start = mondayOf(date); return { start, end: addDays(start, 6) }; }
  if (type === 'month') {
    return { start: ymd(new Date(d.getFullYear(), d.getMonth(), 1)), end: ymd(new Date(d.getFullYear(), d.getMonth() + 1, 0)) };
  }
  return { start: `${d.getFullYear()}-01-01`, end: `${d.getFullYear()}-12-31` };
}

const fmt = (s, opts) => parseYmd(s).toLocaleDateString('en-AU', opts);

/** "Mon 7 Dec", "7–13 Dec", "30 Nov – 6 Dec", "December 2026", "2026" */
function periodLabel(type, start, end, withYear = true) {
  const y = withYear ? ' ' + parseYmd(end).getFullYear() : '';
  if (type === 'day') return fmt(start, { weekday: 'short', day: 'numeric', month: 'short' }) + y;
  if (type === 'month') return fmt(start, { month: 'long', year: 'numeric' });
  if (type === 'year') return String(parseYmd(start).getFullYear());
  const a = parseYmd(start), b = parseYmd(end);
  if (start === end) return fmt(start, { day: 'numeric', month: 'short' }) + y;
  if (a.getFullYear() !== b.getFullYear()) {
    return `${fmt(start, { day: 'numeric', month: 'short', year: 'numeric' })} – ${fmt(end, { day: 'numeric', month: 'short', year: 'numeric' })}`;
  }
  if (a.getMonth() === b.getMonth() && a.getDate() <= b.getDate() && daysBetween(start, end) < 31) return `${a.getDate()}–${b.getDate()} ${fmt(end, { month: 'short' })}${y}`;
  return `${fmt(start, { day: 'numeric', month: 'short' })} – ${fmt(end, { day: 'numeric', month: 'short' })}${y}`;
}

// ─── Store lookups ─────────────────────────────────────────────────────────────

async function managerStore(managerId) {
  const res = await pool.query(
    `SELECT s.id, s.name FROM store_manager_assignments sma
     JOIN stores s ON s.id = sma.store_id
     WHERE sma.manager_id = $1 LIMIT 1`,
    [managerId]
  );
  return res.rows[0] || null;
}

async function investorStores(investorId) {
  const res = await pool.query(
    `SELECT s.id, s.name FROM investor_stores i
     JOIN stores s ON s.id = i.store_id
     WHERE i.investor_id = $1 ORDER BY s.name`,
    [investorId]
  );
  return res.rows;
}

// ─── Manager: enter / edit / delete ────────────────────────────────────────────

/**
 * Save a total for the manager's shop. Saving the same source and period
 * again edits that entry; `id` edits a specific entry (its period may change).
 * A period that overlaps a different entry for the same source is refused, so
 * nothing is counted twice (e.g. a daily Uber total inside a weekly one).
 * @returns {Promise<{ success: boolean, error?: string, oldFile?: string, updated?: boolean }>}
 */
async function saveReport(managerId, input, file) {
  const source = SOURCE_KEYS.includes(input.source) ? input.source : null;
  const periodType = PERIOD_KEYS.includes(input.periodType) ? input.periodType : null;
  if (!source) return { success: false, error: 'Choose EFTPOS, Uber or DoorDash' };
  if (!periodType) return { success: false, error: 'Choose daily, weekly or monthly' };

  // A month picker sends 'YYYY-MM'
  let date = input.date || '';
  if (/^\d{4}-\d{2}$/.test(date)) date += '-01';
  if (!isYmd(date)) return { success: false, error: 'Choose the date' };
  const { start, end } = periodRange(periodType, date);
  if (start > today()) return { success: false, error: "That period hasn't started yet" };

  const amountText = String(input.amount == null ? '' : input.amount).trim();
  const amount = round2(amountText);
  if (amountText === '' || isNaN(Number(amountText)) || amount < 0) return { success: false, error: 'Enter the total amount' };
  const notes = String(input.notes || '').trim().slice(0, 500) || null;

  const store = await managerStore(managerId);
  if (!store) return { success: false, error: 'No store assignment exists' };

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The entry being edited: by id, or the one already saved for this exact period
    let existing = null;
    if (input.id) {
      const r = await client.query('SELECT * FROM investor_reports WHERE id = $1 AND store_id = $2 FOR UPDATE', [input.id, store.id]);
      existing = r.rows[0] || null;
      if (!existing) { await client.query('ROLLBACK'); return { success: false, error: 'That entry no longer exists' }; }
    }
    const same = await client.query(
      `SELECT * FROM investor_reports WHERE store_id = $1 AND source = $2 AND period_type = $3 AND period_start = $4 FOR UPDATE`,
      [store.id, source, periodType, start]
    );
    if (same.rows[0] && existing && same.rows[0].id !== existing.id) {
      await client.query('ROLLBACK');
      return { success: false, error: `${sourceLabel(source)} for ${periodLabel(periodType, start, end)} is already entered – edit that one instead` };
    }
    existing = existing || same.rows[0] || null;

    const overlap = await client.query(
      `SELECT period_type, period_start, period_end FROM investor_reports
       WHERE store_id = $1 AND source = $2 AND period_start <= $4 AND period_end >= $3
         AND ($5::uuid IS NULL OR id <> $5::uuid)
       ORDER BY period_start LIMIT 1`,
      [store.id, source, start, end, existing ? existing.id : null]
    );
    if (overlap.rows[0]) {
      const o = overlap.rows[0];
      const kind = { day: 'daily', week: 'weekly', month: 'monthly' }[o.period_type];
      await client.query('ROLLBACK');
      return {
        success: false,
        error: `${sourceLabel(source)} already has a ${kind} total for ${periodLabel(o.period_type, ymd(o.period_start), ymd(o.period_end))}. ` +
          'Edit or delete that one first, so nothing is counted twice.'
      };
    }

    const fileCols = file ? [file.filename, file.originalname, file.mimetype] : null;
    let oldFile = null;
    if (existing) {
      if (file) oldFile = existing.file_name;
      await client.query(
        `UPDATE investor_reports
         SET source = $2, period_type = $3, period_start = $4, period_end = $5, amount = $6, notes = $7,
             file_name = COALESCE($8, file_name), original_name = COALESCE($9, original_name),
             mime_type = COALESCE($10, mime_type), entered_by = $11, updated_at = NOW()
         WHERE id = $1`,
        [existing.id, source, periodType, start, end, amount, notes, ...(fileCols || [null, null, null]), managerId]
      );
    } else {
      await client.query(
        `INSERT INTO investor_reports
           (store_id, source, period_type, period_start, period_end, amount, notes, file_name, original_name, mime_type, entered_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [store.id, source, periodType, start, end, amount, notes, ...(fileCols || [null, null, null]), managerId]
      );
    }
    await client.query('COMMIT');
    return { success: true, updated: !!existing, oldFile, storeName: store.name };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[InvestorService] saveReport error', error);
    return { success: false, error: 'Failed to save. Please try again.' };
  } finally {
    client.release();
  }
}

/**
 * Save one day's totals: { eftpos, uber, doordash } amounts (blank = leave as
 * is) plus an optional file per source. Each source is its own daily entry,
 * so saving the same day again edits it.
 * @returns {Promise<{ success: boolean, error?: string, saved?: number, oldFiles?: string[], failedFiles?: string[] }>}
 */
async function saveDay(managerId, body, filesBySource) {
  const day = body.date;
  if (!isYmd(day)) return { success: false, error: 'Choose the date' };
  if (day > today()) return { success: false, error: "You can't enter a day that hasn't happened yet" };
  const wanted = SOURCES.filter(s => String(body[s.key] == null ? '' : body[s.key]).trim() !== '' || filesBySource[s.key]);
  if (!wanted.length) return { success: false, error: 'Enter at least one total' };

  // Check every amount first, so a typo saves nothing
  for (const s of wanted) {
    const t = String(body[s.key] == null ? '' : body[s.key]).trim();
    if (t !== '' && (isNaN(Number(t)) || Number(t) < 0)) return { success: false, error: `Check the ${s.label} amount` };
  }

  const current = await getDayEntries(managerId, day);
  const oldFiles = [], failedFiles = [];
  let saved = 0;
  for (const s of wanted) {
    let amount = String(body[s.key] == null ? '' : body[s.key]).trim();
    const file = filesBySource[s.key] || null;
    const existing = current[s.key] || null;
    if (amount === '') {
      // Only a file for this source: needs an existing total to attach it to
      if (!existing) {
        if (file) failedFiles.push(file.filename);
        return { success: false, error: `Enter the ${s.label} total for the file you attached`, saved, oldFiles, failedFiles };
      }
      amount = String(existing.amount);
    }
    const r = await saveReport(managerId, { source: s.key, periodType: 'day', date: day, amount, notes: body[`${s.key}_notes`] != null ? body[`${s.key}_notes`] : (existing && existing.notes) }, file);
    if (!r.success) {
      if (file) failedFiles.push(file.filename);
      return { success: false, error: `${s.label}: ${r.error}`, saved, oldFiles, failedFiles };
    }
    if (r.oldFile) oldFiles.push(r.oldFile);
    saved++;
  }
  return { success: true, saved, oldFiles, failedFiles };
}

/** The manager's daily entries for one day, keyed by source. */
async function getDayEntries(managerId, day) {
  const store = await managerStore(managerId);
  if (!store || !isYmd(day)) return {};
  const res = await pool.query(
    `SELECT * FROM investor_reports WHERE store_id = $1 AND period_type = 'day' AND period_start = $2`,
    [store.id, day]
  );
  return Object.fromEntries(res.rows.map(r => [r.source, shapeReport(r)]));
}

/** Of these uploaded file names, the ones no entry uses (safe to delete). */
async function unusedFiles(names) {
  names = names.filter(Boolean);
  if (!names.length) return [];
  const res = await pool.query('SELECT file_name FROM investor_reports WHERE file_name = ANY($1)', [names]);
  const used = new Set(res.rows.map(r => r.file_name));
  return names.filter(n => !used.has(n));
}

/** All shops, for head office pickers. */
async function allStores() {
  return (await pool.query('SELECT id, name FROM stores ORDER BY name')).rows;
}

/** @returns {Promise<{ success: boolean, error?: string, file?: string }>} */
async function deleteReport(managerId, id) {
  try {
    const store = await managerStore(managerId);
    if (!store) return { success: false, error: 'No store assignment exists' };
    const res = await pool.query('DELETE FROM investor_reports WHERE id = $1 AND store_id = $2 RETURNING file_name', [id, store.id]);
    if (!res.rows[0]) return { success: false, error: 'That entry no longer exists' };
    return { success: true, file: res.rows[0].file_name };
  } catch (error) {
    console.error('[InvestorService] deleteReport error', error);
    return { success: false, error: 'Failed to delete' };
  }
}

/** Remove a report's attachment (keeps the total). */
async function removeReportFile(managerId, id) {
  const store = await managerStore(managerId);
  if (!store) return { success: false, error: 'No store assignment exists' };
  const res = await pool.query(
    `UPDATE investor_reports r SET file_name = NULL, original_name = NULL, mime_type = NULL, updated_at = NOW()
     FROM (SELECT id, file_name FROM investor_reports WHERE id = $1 AND store_id = $2) old
     WHERE r.id = old.id RETURNING old.file_name`,
    [id, store.id]
  );
  if (!res.rows[0]) return { success: false, error: 'That entry no longer exists' };
  return { success: true, file: res.rows[0].file_name };
}

function shapeReport(r) {
  const start = ymd(r.period_start), end = ymd(r.period_end);
  return {
    id: r.id,
    source: r.source,
    sourceLabel: sourceLabel(r.source),
    periodType: r.period_type,
    start, end,
    label: periodLabel(r.period_type, start, end),
    amount: parseFloat(r.amount),
    notes: r.notes,
    hasFile: !!r.file_name,
    fileName: r.original_name,
    isPdf: r.mime_type === 'application/pdf',
    updatedAt: r.updated_at,
    by: r.first_name ? `${r.first_name} ${r.last_name || ''}`.trim() : null
  };
}

/**
 * The manager's entries for the last 12 months, newest first, grouped by month.
 */
async function getManagerReports(managerId) {
  try {
    const store = await managerStore(managerId);
    if (!store) return { success: false, error: 'No store assignment' };
    const from = periodRange('month', addDays(periodRange('month', today()).start, -335)).start;
    const res = await pool.query(
      `SELECT r.*, u.first_name, u.last_name FROM investor_reports r
       LEFT JOIN users u ON u.id = r.entered_by
       WHERE r.store_id = $1 AND r.period_end >= $2
       ORDER BY r.period_start DESC, r.source`,
      [store.id, from]
    );
    const months = [];
    res.rows.map(shapeReport).forEach(r => {
      const key = r.start.slice(0, 7);
      let m = months[months.length - 1];
      if (!m || m.key !== key) {
        m = { key, label: periodLabel('month', key + '-01', key + '-01'), totals: {}, entries: [] };
        months.push(m);
      }
      m.totals[r.source] = round2((m.totals[r.source] || 0) + r.amount);
      m.entries.push(r);
    });
    return { success: true, storeName: store.name, months, today: today() };
  } catch (error) {
    console.error('[InvestorService] getManagerReports error', error);
    return { success: false, error: 'Failed to load' };
  }
}

/** One entry of the manager's own shop (for the edit form). */
async function getManagerReport(managerId, id) {
  const store = await managerStore(managerId);
  if (!store || !/^[0-9a-f-]{36}$/i.test(id || '')) return null;
  const res = await pool.query('SELECT * FROM investor_reports WHERE id = $1 AND store_id = $2', [id, store.id]);
  return res.rows[0] ? shapeReport(res.rows[0]) : null;
}

/**
 * An attachment, if this user may see it: the shop's manager, its investor,
 * or head office (payroll / operations).
 */
async function getReportFileFor(user, id) {
  if (!/^[0-9a-f-]{36}$/i.test(id || '')) return null;
  const res = await pool.query(
    `SELECT r.file_name, r.original_name, r.mime_type, r.store_id FROM investor_reports r WHERE r.id = $1 AND r.file_name IS NOT NULL`,
    [id]
  );
  const row = res.rows[0];
  if (!row) return null;
  if (['receiving_manager', 'operation_manager'].includes(user.userRole)) return row;
  const ok = await pool.query(
    `SELECT 1 FROM store_manager_assignments WHERE manager_id = $1 AND store_id = $2
     UNION ALL
     SELECT 1 FROM investor_stores WHERE investor_id = $1 AND store_id = $2`,
    [user.userId, row.store_id]
  );
  return ok.rows.length ? row : null;
}

// ─── Investor: week / month / year view ────────────────────────────────────────

const VIEW_KEYS = ['week', 'month', 'year'];

/**
 * Everything for one shop in one week, month or year: totals, a breakdown
 * (days of the week, weeks of the month, months of the year) and the entries.
 */
async function getInvestorView(storeId, view, date) {
  view = VIEW_KEYS.includes(view) ? view : 'month';
  date = isYmd(date) ? date : today();
  const { start, end } = periodRange(view, date);

  // Breakdown rows
  const buckets = [];
  if (view === 'week') {
    for (let d = start; d <= end; d = addDays(d, 1)) buckets.push({ start: d, end: d, label: fmt(d, { weekday: 'short', day: 'numeric' }) });
  } else if (view === 'month') {
    for (let d = mondayOf(start); d <= end; d = addDays(d, 7)) {
      const s = d < start ? start : d, e = addDays(d, 6) > end ? end : addDays(d, 6);
      buckets.push({ start: s, end: e, label: periodLabel('week', s, e, false), date: s });
    }
  } else {
    for (let m = 0; m < 12; m++) {
      const r = periodRange('month', ymd(new Date(parseYmd(start).getFullYear(), m, 1)));
      buckets.push({ start: r.start, end: r.end, label: fmt(r.start, { month: 'short' }), date: r.start });
    }
  }
  const KEYS = ['cash', 'expenses', ...SOURCE_KEYS];
  buckets.forEach(b => { KEYS.forEach(k => { b[k] = 0; }); });
  const bucketOf = d => buckets.find(b => d >= b.start && d <= b.end);
  const totals = Object.fromEntries(KEYS.map(k => [k, 0]));
  const add = (key, day, amount) => {
    const b = bucketOf(day);
    if (!b) return;
    b[key] += amount;
    totals[key] += amount;
  };

  const [cashRes, expRes, repRes] = await Promise.all([
    pool.query(
      `SELECT c.id, c.amount, c.notes, c.status, c.submitted_at, to_char(c.submitted_at, 'YYYY-MM-DD') AS day,
              u.first_name, u.last_name,
              (SELECT COUNT(*)::int FROM cash_submission_images i WHERE i.submission_id = c.id) AS photos
       FROM cash_submissions c LEFT JOIN users u ON u.id = c.submitted_by
       WHERE c.store_id = $1 AND c.submitted_at >= $2::date AND c.submitted_at < ($3::date + 1)
       ORDER BY c.submitted_at DESC`,
      [storeId, start, end]
    ),
    pool.query(
      `SELECT e.id, e.amount, e.category, e.description, to_char(e.spent_on, 'YYYY-MM-DD') AS day
       FROM shop_expenses e
       WHERE e.store_id = $1 AND e.spent_on BETWEEN $2 AND $3
       ORDER BY e.spent_on DESC, e.submitted_at DESC`,
      [storeId, start, end]
    ),
    pool.query(
      `SELECT r.*, u.first_name, u.last_name FROM investor_reports r
       LEFT JOIN users u ON u.id = r.entered_by
       WHERE r.store_id = $1 AND r.period_start <= $3 AND r.period_end >= $2
       ORDER BY r.period_start DESC, r.source`,
      [storeId, start, end]
    )
  ]);

  const cash = cashRes.rows.map(c => {
    const amount = parseFloat(c.amount);
    add('cash', c.day, amount);
    return { id: c.id, day: c.day, label: periodLabel('day', c.day, c.day, false), amount, notes: c.notes, status: c.status,
             photos: c.photos, by: `${c.first_name || ''} ${c.last_name || ''}`.trim() };
  });
  const expenses = expRes.rows.map(e => {
    const amount = parseFloat(e.amount);
    add('expenses', e.day, amount);
    return { day: e.day, label: periodLabel('day', e.day, e.day, false), amount, category: e.category, description: e.description };
  });

  let spread = false;
  const reports = repRes.rows.map(r => {
    const rep = shapeReport(r);
    const days = daysBetween(rep.start, rep.end) + 1;
    const perDay = rep.amount / days;
    let inRange = 0;
    for (let d = rep.start; d <= rep.end; d = addDays(d, 1)) {
      if (d >= start && d <= end) { add(rep.source, d, perDay); inRange += perDay; }
    }
    rep.inRange = round2(inRange);
    rep.partial = rep.start < start || rep.end > end;
    if (rep.partial || bucketOf(rep.start) !== bucketOf(rep.end)) spread = true;
    return rep;
  });

  KEYS.forEach(k => { totals[k] = round2(totals[k]); });
  buckets.forEach(b => { KEYS.forEach(k => { b[k] = round2(b[k]); }); b.takings = round2(b.cash + b.eftpos + b.uber + b.doordash); });
  totals.takings = round2(totals.cash + totals.eftpos + totals.uber + totals.doordash);

  const step = { week: d => addDays(d, 7), month: d => ymd(new Date(parseYmd(d).getFullYear(), parseYmd(d).getMonth() + 1, 1)),
                 year: d => `${parseYmd(d).getFullYear() + 1}-01-01` }[view];
  const back = { week: d => addDays(d, -7), month: d => ymd(new Date(parseYmd(d).getFullYear(), parseYmd(d).getMonth() - 1, 1)),
                 year: d => `${parseYmd(d).getFullYear() - 1}-01-01` }[view];
  const next = step(start);

  return {
    view, date: start, start, end,
    label: periodLabel(view, start, end),
    today: today(),
    isCurrent: start <= today() && today() <= end,
    prevDate: back(start),
    nextDate: next <= today() ? next : null,
    totals, buckets, cash, expenses, reports, spread
  };
}

// ─── Partner statement (the shop's "Income and Expenses" sheet) ────────────────
//
// Same layout and sums as the partners' spreadsheet:
//   Total        = EFTPOS + Cash + Uber + DoorDash
//   GST          = 5% of each day's total
//   Platform fee = 33% of Uber and of DoorDash
//   Net expenses = shop expenses + weekly wages + platform fees
//   Net income   = Total − Net expenses
// A month is the Mon–Sun weeks that start in it, so every week (and its
// wages) belongs to exactly one month.

const GST_RATE = 0.05;
const PLATFORM_FEE_RATE = 0.33;
const STATEMENT_VIEWS = ['week', 'month', 'year'];

function sumInto(target, src, keys) { keys.forEach(k => { target[k] = (target[k] || 0) + (src[k] || 0); }); }
const MONEY_KEYS = ['eftpos', 'cash', 'uber', 'doordash', 'total', 'expenses', 'gst'];

/** Totals and the sheet's derived lines for a set of days plus wages. */
function summarise(days, wages) {
  const t = {};
  MONEY_KEYS.forEach(k => { t[k] = 0; });
  days.forEach(d => sumInto(t, d, MONEY_KEYS));
  t.gst = t.total * GST_RATE; // same as adding up each day's GST, without rounding drift
  t.wages = wages || 0;
  t.uberFee = t.uber * PLATFORM_FEE_RATE;
  t.doordashFee = t.doordash * PLATFORM_FEE_RATE;
  t.fees = t.uberFee + t.doordashFee;
  t.uberNet = t.uber - t.uberFee;
  t.doordashNet = t.doordash - t.doordashFee;
  t.incomeAfterFees = t.total - t.fees;
  t.netExpenses = t.expenses + t.wages + t.fees;
  t.netIncome = t.total - t.netExpenses;
  t.gstCash = t.cash * GST_RATE;
  t.gstExCash = t.gst - t.gstCash;
  Object.keys(t).forEach(k => { t[k] = round2(t[k]); });
  t.mix = ['eftpos', 'cash', 'uber', 'doordash'].map(k => ({ key: k, amount: t[k], share: t.total ? t[k] / t.total : 0 }));
  return t;
}

/**
 * The statement for one shop: a week, a month (its weeks) or a year (its months).
 * @returns {Promise<object>}
 */
async function getStatement(storeId, view, date) {
  view = STATEMENT_VIEWS.includes(view) ? view : 'month';
  date = isYmd(date) ? date : today();

  // Which weeks: Mondays from..to
  let label, firstMonday, lastMonday, periodStart, periodEnd;
  if (view === 'week') {
    firstMonday = lastMonday = mondayOf(date);
    label = periodLabel('week', firstMonday, addDays(firstMonday, 6));
  } else {
    const r = periodRange(view, date);
    periodStart = r.start; periodEnd = r.end;
    firstMonday = mondayOf(r.start) < r.start ? addDays(mondayOf(r.start), 7) : r.start;
    lastMonday = mondayOf(r.end);
    label = periodLabel(view, r.start, r.end);
  }
  const from = firstMonday, to = addDays(lastMonday, 6);

  const [repRes, cashRes, expRes, wageRes] = await Promise.all([
    pool.query(
      `SELECT source, period_type, period_start, period_end, amount FROM investor_reports
       WHERE store_id = $1 AND period_start <= $3 AND period_end >= $2`,
      [storeId, from, to]
    ),
    pool.query(
      `SELECT to_char(submitted_at, 'YYYY-MM-DD') AS day, SUM(amount) AS amount FROM cash_submissions
       WHERE store_id = $1 AND submitted_at >= $2::date AND submitted_at < ($3::date + 1)
       GROUP BY 1`,
      [storeId, from, to]
    ),
    pool.query(
      `SELECT to_char(spent_on, 'YYYY-MM-DD') AS day, amount, description, category FROM shop_expenses
       WHERE store_id = $1 AND spent_on BETWEEN $2 AND $3
       ORDER BY spent_on, submitted_at`,
      [storeId, from, to]
    ),
    // Weekly wages: hours on the shop's timesheet × each person's hourly rate
    // (public holiday hours at 1.5x / 2x)
    pool.query(
      `SELECT to_char(t.week_start, 'YYYY-MM-DD') AS week,
              SUM(te.hours_worked * COALESCE(u.hourly_wage, 0) * COALESCE(ph.multiplier, 1)) AS wages
       FROM timesheets t
       JOIN timesheet_entries te ON te.timesheet_id = t.id
       LEFT JOIN public_holidays ph ON ph.day = te.shift_date
       JOIN users u ON u.id = te.employee_id
       WHERE t.store_id = $1 AND t.week_start BETWEEN $2 AND $3
       GROUP BY 1`,
      [storeId, from, lastMonday]
    )
  ]);

  // Every day in range
  const dayMap = {};
  for (let d = from; d <= to; d = addDays(d, 1)) {
    dayMap[d] = { date: d, label: fmt(d, { day: 'numeric', month: 'short' }), dayName: fmt(d, { weekday: 'long' }),
                  short: fmt(d, { weekday: 'short' }), eftpos: 0, cash: 0, uber: 0, doordash: 0, expenses: 0, items: [], future: d > today() };
  }
  repRes.rows.forEach(r => {
    const s = ymd(r.period_start), e = ymd(r.period_end);
    const per = parseFloat(r.amount) / (daysBetween(s, e) + 1); // older weekly/monthly totals spread over their days
    for (let d = s; d <= e; d = addDays(d, 1)) if (dayMap[d]) dayMap[d][r.source] += per;
  });
  cashRes.rows.forEach(c => { if (dayMap[c.day]) dayMap[c.day].cash += parseFloat(c.amount); });
  expRes.rows.forEach(x => {
    const d = dayMap[x.day];
    if (!d) return;
    d.expenses += parseFloat(x.amount);
    d.items.push({ description: x.description, amount: parseFloat(x.amount), category: x.category });
  });
  Object.values(dayMap).forEach(d => {
    d.total = d.eftpos + d.cash + d.uber + d.doordash;
    d.gst = d.total * GST_RATE;
    MONEY_KEYS.forEach(k => { d[k] = round2(d[k]); });
  });
  const wagesByWeek = Object.fromEntries(wageRes.rows.map(w => [w.week, round2(w.wages)]));

  // Weeks
  const weeks = [];
  for (let m = firstMonday; m <= lastMonday; m = addDays(m, 7)) {
    const days = [0, 1, 2, 3, 4, 5, 6].map(i => dayMap[addDays(m, i)]);
    const wages = Object.prototype.hasOwnProperty.call(wagesByWeek, m) ? wagesByWeek[m] : null;
    weeks.push({
      monday: m, sunday: addDays(m, 6),
      label: periodLabel('week', m, addDays(m, 6)),
      month: m.slice(0, 7),
      days, wages, wagesKnown: wages !== null,
      totals: summarise(days, wages),
      future: m > today()
    });
  }
  weeks.forEach((w, i) => { w.number = i + 1; });

  // Months (year view)
  let months = [];
  if (view === 'year') {
    const year = periodStart.slice(0, 4);
    for (let i = 1; i <= 12; i++) {
      const key = `${year}-${pad(i)}`;
      const mw = weeks.filter(w => w.month === key);
      const allDays = [].concat(...mw.map(w => w.days));
      months.push({ key, label: fmt(key + '-01', { month: 'long' }), date: key + '-01', weeks: mw.length,
                    totals: summarise(allDays, mw.reduce((t, w) => t + (w.wages || 0), 0)), future: key + '-01' > today() });
    }
  }

  const allDays = [].concat(...weeks.map(w => w.days));
  const totals = summarise(allDays, weeks.reduce((t, w) => t + (w.wages || 0), 0));

  const step = { week: d => addDays(mondayOf(d), 7), month: d => ymd(new Date(parseYmd(d).getFullYear(), parseYmd(d).getMonth() + 1, 1)),
                 year: d => `${parseYmd(d).getFullYear() + 1}-01-01` }[view];
  const back = { week: d => addDays(mondayOf(d), -7), month: d => ymd(new Date(parseYmd(d).getFullYear(), parseYmd(d).getMonth() - 1, 1)),
                 year: d => `${parseYmd(d).getFullYear() - 1}-01-01` }[view];
  const anchor = view === 'week' ? firstMonday : periodStart;
  const next = step(anchor);

  return {
    view, date: anchor, label,
    range: { from, to, label: periodLabel('week', from, to) },
    today: today(),
    isCurrent: from <= today() && today() <= to,
    prevDate: back(anchor),
    nextDate: next <= today() ? next : null,
    weeks, months, totals,
    missingWages: weeks.filter(w => !w.future && !w.wagesKnown).map(w => w.label),
    rates: { gst: GST_RATE, fee: PLATFORM_FEE_RATE }
  };
}

/** Entries with an attachment in a date range (for the partner page). */
async function getAttachedReports(storeId, from, to) {
  const res = await pool.query(
    `SELECT * FROM investor_reports WHERE store_id = $1 AND file_name IS NOT NULL
       AND period_start <= $3 AND period_end >= $2 ORDER BY period_start, source`,
    [storeId, from, to]
  );
  return res.rows.map(shapeReport);
}

/** Cash reported for a shop on one day (from Cash Reports), or null if none. */
/** The cash reports a shop sent for one day: { total, items: [{ id, amount, notes, status, photos, at }] } */
async function getDayCash(storeId, day) {
  const res = await pool.query(
    `SELECT c.id, c.amount, c.notes, c.status, c.submitted_at,
            (SELECT COUNT(*)::int FROM cash_submission_images i WHERE i.submission_id = c.id) AS photos
     FROM cash_submissions c
     WHERE c.store_id = $1 AND c.submitted_at >= $2::date AND c.submitted_at < ($2::date + 1)
     ORDER BY c.submitted_at`,
    [storeId, day]
  );
  const items = res.rows.map(r => ({ id: r.id, amount: parseFloat(r.amount), notes: r.notes, status: r.status, photos: r.photos, at: r.submitted_at }));
  return { total: round2(items.reduce((t, i) => t + i.amount, 0)), items };
}

module.exports = {
  SOURCES,
  PERIOD_TYPES,
  VIEW_KEYS,
  today,
  periodRange,
  periodLabel,
  managerStore,
  investorStores,
  isYmd,
  saveReport,
  saveDay,
  getDayEntries,
  unusedFiles,
  allStores,
  deleteReport,
  removeReportFile,
  getManagerReports,
  getManagerReport,
  getReportFileFor,
  getInvestorView,
  STATEMENT_VIEWS,
  getStatement,
  getAttachedReports,
  getDayCash
};
