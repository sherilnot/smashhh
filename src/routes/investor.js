const express = require('express');
const { requireAuth, roleGuard } = require('../middleware/auth');
const investor = require('../services/investorService');
const { sendReportFile } = require('../services/investorFiles');
const { CATEGORIES: EXPENSE_CATEGORIES } = require('../services/shopExpenseService');

/**
 * Investor portal (read only): the shop's cash reports, shop expenses and the
 * EFTPOS / Uber / DoorDash totals its manager enters, by week, month or year.
 */
const router = express.Router();
router.use(requireAuth, roleGuard('investor'));

router.get('/dashboard', async (req, res) => {
  try {
    const stores = await investor.investorStores(req.user.userId);
    const store = stores.find(s => s.id === req.query.store) || stores[0] || null;
    const data = store ? await investor.getInvestorView(store.id, req.query.view, req.query.date) : null;
    res.render('investor/dashboard', {
      user: req.user,
      stores,
      store,
      data,
      sources: investor.SOURCES,
      expenseCategories: EXPENSE_CATEGORIES,
      error: store ? null : 'Your login is not linked to a shop yet. Please ask head office.'
    });
  } catch (e) {
    console.error('[Investor] dashboard error', e);
    res.render('investor/dashboard', {
      user: req.user, stores: [], store: null, data: null, sources: investor.SOURCES,
      expenseCategories: EXPENSE_CATEGORIES, error: 'Failed to load. Please try again.'
    });
  }
});

router.get('/reports/:id/file', sendReportFile);

module.exports = router;
