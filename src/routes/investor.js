const express = require('express');
const { requireAuth, roleGuard } = require('../middleware/auth');
const investor = require('../services/investorService');
const { sendReportFile } = require('../services/investorFiles');
const { generateStatementPdf } = require('../services/statementPdfService');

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
    // A year prints each month that has figures as its own monthly block
    let yearMonths = [];
    if (data.view === 'year') {
      const used = data.months.filter(m => !m.future && (m.totals.total > 0 || m.totals.expenses > 0 || m.totals.wages > 0));
      yearMonths = await Promise.all(used.map(m => investor.getStatement(store.id, 'month', m.date)));
    }
    const safe = `${store.name}_${data.label}`.replace(/[^A-Za-z0-9]+/g, '_');
    const doc = generateStatementPdf(store, data, yearMonths);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safe}.pdf"`);
    doc.pipe(res);
  } catch (e) {
    console.error('[Partner] pdf error', e);
    if (!res.headersSent) res.status(500).send('Failed to make the download');
  }
});

router.get('/reports/:id/file', sendReportFile);

module.exports = router;
