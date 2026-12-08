const express = require('express');
const { requireAuth, roleGuard } = require('../middleware/auth');
const investor = require('../services/investorService');
const { sendReportFile } = require('../services/investorFiles');

/**
 * Partner portal (read only; the role is still called 'investor' internally).
 * The shop's income and expenses laid out like the partners' spreadsheet:
 * EFTPOS, cash reports, Uber, DoorDash, shop expenses and weekly wages, by
 * week, month or year. Mounted at /partner (and /investor for old links).
 */
const router = express.Router();
router.use(requireAuth, roleGuard('investor'));

async function load(req) {
  const stores = await investor.investorStores(req.user.userId);
  const store = stores.find(s => s.id === req.query.store) || stores[0] || null;
  const data = store ? await investor.getStatement(store.id, req.query.view, req.query.date) : null;
  return { stores, store, data };
}

router.get('/dashboard', async (req, res) => {
  try {
    const { stores, store, data } = await load(req);
    const reports = data ? await investor.getAttachedReports(store.id, data.range.from, data.range.to) : [];
    res.render('investor/dashboard', {
      user: req.user, stores, store, data, reports,
      error: store ? null : 'Your login is not linked to a shop yet. Please ask head office.'
    });
  } catch (e) {
    console.error('[Partner] dashboard error', e);
    res.render('investor/dashboard', { user: req.user, stores: [], store: null, data: null, reports: [], error: 'Failed to load. Please try again.' });
  }
});

/** The same statement as a CSV that opens in Excel. */
router.get('/statement-export', async (req, res) => {
  try {
    const { store, data } = await load(req);
    if (!store) return res.status(404).send('No shop');
    const csv = v => (typeof v === 'number' ? v.toFixed(2) : `"${String(v == null ? '' : v).replace(/"/g, '""')}"`);
    const lines = [];
    const row = (...cells) => lines.push(cells.map(c => (c === '' ? '' : csv(c))).join(','));
    const fee = Math.round(data.rates.fee * 100), gst = Math.round(data.rates.gst * 100);
    const summary = t => {
      row('', '', '', '', `Uber ${fee}% fees`, t.uberFee, '', 'DoorDash fees', t.doordashFee);
      row('', '', '', '', 'Income after fees', t.incomeAfterFees);
      row('', '', '', '', 'Shop expenses', t.expenses, '', 'Wages', t.wages);
      row('', '', '', '', 'Net expenses', t.netExpenses);
      row('', '', '', '', 'Net income', t.netIncome);
      row('', '', '', '', `GST (${gst}%)`, t.gst, '', 'GST excluding cash sales', t.gstExCash);
    };

    row(`${store.name} Rizin's Income and Expenses – ${data.label}`);
    row('');
    data.weeks.forEach(w => {
      row(`Week ${w.number}: ${w.label}`);
      row('Date', 'Day', 'EFTPOS', 'Cash', 'Uber', 'DoorDash', 'Total', 'Expenses', 'GST');
      w.days.forEach(d => row(d.date, d.dayName, d.eftpos, d.cash, d.uber, d.doordash, d.total, d.expenses, d.gst));
      row('Weekly wages', w.wagesKnown ? '' : 'timesheet not in yet', '', '', '', '', '', w.wages || 0, '');
      row('Total', '', w.totals.eftpos, w.totals.cash, w.totals.uber, w.totals.doordash, w.totals.total, w.totals.expenses + w.totals.wages, w.totals.gst);
      summary(w.totals);
      const items = [].concat(...w.days.map(d => d.items.map(x => [d.date, x.description, x.amount])));
      if (items.length) {
        row('Expense items');
        items.forEach(i => row(i[0], i[1], i[2]));
      }
      row('');
    });
    if (data.view !== 'week') {
      row(`${data.label} totals`);
      row('', '', data.totals.eftpos, data.totals.cash, data.totals.uber, data.totals.doordash, data.totals.total, data.totals.expenses + data.totals.wages, data.totals.gst);
      summary(data.totals);
      row('');
      row('Sales mix', 'Amount', 'Share');
      data.totals.mix.forEach(m => row({ eftpos: 'EFTPOS', cash: 'Cash', uber: 'Uber', doordash: 'DoorDash' }[m.key], m.amount, `${Math.round(m.share * 100)}%`));
      row('');
      row(data.view === 'year' ? 'Month' : 'Week', 'Gross income', 'Net expenses', 'Net income');
      (data.view === 'year' ? data.months.map(m => [m.label, m.totals]) : data.weeks.map(w => [`Week ${w.number} (${w.label})`, w.totals]))
        .forEach(([label, t]) => row(label, t.total, t.netExpenses, t.netIncome));
    }

    const safe = `${store.name}_${data.label}`.replace(/[^A-Za-z0-9]+/g, '_');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safe}.csv"`);
    res.send('﻿' + lines.join('\r\n'));
  } catch (e) {
    console.error('[Partner] csv error', e);
    res.status(500).send('Failed to make the download');
  }
});

router.get('/reports/:id/file', sendReportFile);

module.exports = router;
