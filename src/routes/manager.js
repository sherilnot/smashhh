const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { requireAuth, roleGuard } = require('../middleware/auth');
const { getPendingRequests, confirmBooking, rejectBooking } = require('../services/confirmationService');
const { endShift, sameDayShift, sameDayMessage } = require('../services/shiftService');
const { pool } = require('../config/database');
const { getRosterWeek, validateRosterRequest, isWithinNavigationBounds, getRoster } = require('../services/rosterService');
const { generateTimesheet, submitTimesheet, confirmTimesheet } = require('../services/timesheetService');
const { getOrCreateTodayChecklist, submitChecklist: submitStoreChecklist, saveChecklist: saveStoreChecklist } = require('../services/storeChecklistService');
const { getNotificationStats, getEmployeesNeedingReminder, getRecentNotificationLogs, getDeliveryRate } = require('../services/notificationTrackerService');
const { getOrCreateTodayInvoice, submitInvoice: submitReceivedInvoice, addInvoiceItem } = require('../services/receivedInvoiceService');
const { createCashSubmission } = require('../services/cashSubmissionService');
const { createMaintenanceReport, getManagerMaintenanceReports } = require('../services/maintenanceService');
const {
  CATEGORIES: EXPENSE_CATEGORIES,
  createExpense,
  getManagerExpenses,
  deleteExpense
} = require('../services/shopExpenseService');
const investor = require('../services/investorService');
const investorFiles = require('../services/investorFiles');
const { broadcast, notifyOnSuccess } = require('../services/realtimeService');
const { notifyFromUser, notifyStaff, notifyShiftsApproved } = require('../services/staffNotifyService');
const { sendPushNotification } = require('../services/webPushService');
const { 
  createTemporaryAssignment, 
  getIncomingAssignments, 
  getOutgoingAssignments,
  cancelTemporaryAssignment,
  approveTemporaryAssignment,
  declineTemporaryAssignment,
  getAvailableEmployees
} = require('../services/temporaryAssignmentService');

/** Resolve the store a manager belongs to (used to scope realtime events). */
async function managerStoreId(managerId) {
  try {
    const r = await pool.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [managerId]
    );
    return r.rows[0] ? r.rows[0].store_id : null;
  } catch (e) {
    return null;
  }
}

/**
 * Normalise a DB date value to a YYYY-MM-DD string.
 *
 * Important: this reads the local calendar parts rather than using
 * toISOString(). node-postgres returns a DATE column as a JS Date at local
 * midnight, and toISOString() converts to UTC — which lands on the previous
 * day anywhere local time is ahead of UTC (Melbourne is +10/+11). That was
 * causing invoice dates to jump back a day.
 */
function toDateOnly(d) {
  if (!d) return '';
  if (typeof d === 'string') return d.substring(0, 10);
  const dt = new Date(d);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

// Helper: get recent invoices + upcoming dates for a manager's store
// Always shows yesterday, today, and tomorrow
async function getRecentInvoicesForManager(managerId) {
  try {
    const storeRes = await pool.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [managerId]
    );
    if (storeRes.rows.length === 0) return [];
    const storeId = storeRes.rows[0].store_id;

    // Calculate last 5 days + tomorrow in Melbourne time
    const melbNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Australia/Melbourne' }));
    const dates = [];
    for (let offset = -4; offset <= 1; offset++) {
      const d = new Date(melbNow);
      d.setDate(d.getDate() + offset);
      dates.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    }

    // Fetch invoices for these dates
    const res = await pool.query(
      `SELECT id, invoice_date, status, submitted_at
       FROM received_invoices
       WHERE store_id = $1 AND invoice_date = ANY($2::date[])
       ORDER BY invoice_date DESC`,
      [storeId, dates]
    );

    // Build the list: always show all 3 days
    const invoiceMap = {};
    res.rows.forEach(row => {
      const ds = toDateOnly(row.invoice_date);
      invoiceMap[ds] = row;
    });

    const result = [];
    // Tomorrow, Today, Yesterday (newest first)
    for (let i = dates.length - 1; i >= 0; i--) {
      const dateStr = dates[i];
      if (invoiceMap[dateStr]) {
        result.push(invoiceMap[dateStr]);
      } else {
        result.push({
          id: null,
          invoice_date: dateStr,
          status: 'new',
          submitted_at: null
        });
      }
    }

    return result;
  } catch (e) {
    console.error('[Manager] getRecentInvoicesForManager error', e);
    return [];
  }
}

// Cash photos are uploaded with the Sales Report day (investorFiles.uploadSalesDay)

const router = express.Router();
router.use(requireAuth, roleGuard('store_manager'));

// Standard shift times are per store (Shift Timing page); see shiftTimingService
const { getStoreShifts, getShiftMap, saveStoreShifts, resetStoreShifts } = require('../services/shiftTimingService');

/**
 * Shift rows are only created when first booked, so find the store's shift
 * for a day (YYYY-MM-DD) + shift type code, creating it if needed.
 * @returns {Promise<string|null>} shift id, or null for an unknown shift type
 */
async function findOrCreateStoreShift(storeId, day, shiftType, customStart, customEnd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) return null;
  let st = (await getShiftMap(storeId))[shiftType];
  if (shiftType === 'custom') {
    const times = [customStart, customEnd].map(t => /^([01]\d|2[0-3]):([0-5]\d)$/.exec(t || ''));
    if (!times[0] || !times[1]) return null;
    st = { startH: +times[0][1], startM: +times[0][2], endH: +times[1][1], endM: +times[1][2] };
  }
  if (!st) return null;

  const [y, m, d2] = day.split('-').map(Number);
  const startTime = new Date(y, m - 1, d2, st.startH, st.startM, 0);
  const endTime = new Date(y, m - 1, d2, st.endH, st.endM, 0);
  if (endTime <= startTime) return null;

  const existingShift = await pool.query(
    `SELECT id FROM shifts WHERE store_id = $1 AND start_time = $2 AND end_time = $3`,
    [storeId, startTime, endTime]
  );
  if (existingShift.rows.length > 0) return existingShift.rows[0].id;

  // Get store name for location
  const storeNameRes = await pool.query(`SELECT name FROM stores WHERE id = $1`, [storeId]);
  const location = storeNameRes.rows[0]?.name || 'Store';
  const newShift = await pool.query(
    `INSERT INTO shifts (start_time, end_time, store_location, capacity, store_id)
     VALUES ($1, $2, $3, 5, $4)
     ON CONFLICT (store_id, start_time, end_time) WHERE store_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [startTime, endTime, location, storeId]
  );
  if (newShift.rows.length > 0) return newShift.rows[0].id;

  // Lost a race with a concurrent insert - use the winner's row
  const winner = await pool.query(
    `SELECT id FROM shifts WHERE store_id = $1 AND start_time = $2 AND end_time = $3`,
    [storeId, startTime, endTime]
  );
  return winner.rows[0].id;
}

function toYmd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// Manager dashboard: active (confirmed, started) bookings
router.get('/dashboard', async (req, res) => {
  try {
    // Fetch confirmed bookings on shifts that have already started (in Australian time).
    const activeRes = await pool.query(
      `SELECT sb.id AS booking_id, u.first_name, u.last_name,
              s.start_time, s.end_time, s.store_location
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       JOIN store_manager_assignments sma ON sma.store_id = s.store_id
       JOIN users u ON u.id = sb.employee_id
       WHERE sma.manager_id = $1
         AND sb.booking_status = 'confirmed'
         AND s.start_time <= NOW()
         AND s.end_time >= NOW()
       ORDER BY s.start_time ASC`,
      [req.user.userId]
    );

    res.render('manager/dashboard', {
      user: req.user,
      activeBookings: activeRes.rows
    });
  } catch (e) {
    console.error('[Manager] dashboard error', e);
    res.render('manager/dashboard', {
      user: req.user,
      activeBookings: []
    });
  }
});

// Pending confirmation queue for the manager's stores (Req 4.1, 4.2, 4.3).
router.get('/pending', async (req, res) => {
  const { hasManagedStore, requests } = await getPendingRequests(req.user.userId);
  res.render('manager/pending', {
    user: req.user,
    hasManagedStore,
    requests,
    error: null
  });
});

// Confirm a pending booking (Req 5.1, 12.1, 12.2).
router.post('/confirm', notifyOnSuccess('shifts:changed', ['employee', 'store_manager']), async (req, res) => {
  const { bookingId } = req.body;
  const result = await confirmBooking(req.user.userId, req.user.userRole, bookingId);
  if (result.status === 403) {
    return res.status(403).send('403 Forbidden: You do not have access to this resource.');
  }
  if (result.success) {
    notifyShiftsApproved([bookingId]); // phone notification to the employee
    return res.redirect('/manager/pending');
  }
  const { hasManagedStore, requests } = await getPendingRequests(req.user.userId);
  return res.render('manager/pending', {
    user: req.user,
    hasManagedStore,
    requests,
    error: result.error
  });
});

// Confirm all pending bookings for an employee at once
router.post('/confirm-all', notifyOnSuccess('shifts:changed', ['employee', 'store_manager']), async (req, res) => {
  let bookingIds = req.body['bookingIds[]'] || req.body.bookingIds || [];
  if (!Array.isArray(bookingIds)) bookingIds = [bookingIds];
  
  const approved = [];
  const errors = [];
  for (const id of bookingIds) {
    const result = await confirmBooking(req.user.userId, req.user.userRole, id);
    if (result.success) approved.push(id);
    else if (result.error) errors.push(result.error);
  }
  notifyShiftsApproved(approved); // one phone notification per employee
  if (errors.length) {
    // e.g. two requests on the same day: the first is approved, the rest are explained
    const { hasManagedStore, requests } = await getPendingRequests(req.user.userId);
    return res.render('manager/pending', {
      user: req.user, hasManagedStore, requests,
      error: `${approved.length} approved. Not approved: ${[...new Set(errors)].join(' ')}`
    });
  }
  return res.redirect('/manager/pending');
});

// Reject a pending booking (Req 6.1, 12.1, 12.2).
router.post('/reject', notifyOnSuccess('shifts:changed', ['employee', 'store_manager']), async (req, res) => {
  const { bookingId } = req.body;
  const result = await rejectBooking(req.user.userId, req.user.userRole, bookingId);
  if (result.status === 403) {
    return res.status(403).send('403 Forbidden: You do not have access to this resource.');
  }
  if (result.success) {
    return res.redirect('/manager/pending');
  }
  const { hasManagedStore, requests } = await getPendingRequests(req.user.userId);
  return res.render('manager/pending', {
    user: req.user,
    hasManagedStore,
    requests,
    error: result.error
  });
});

// End (complete) a confirmed shift (Req 7.1, 12.1, 12.2).
router.post('/end-shift', notifyOnSuccess('shifts:changed', ['employee', 'store_manager']), async (req, res) => {
  const { bookingId } = req.body;
  const result = await endShift(req.user.userId, bookingId);
  if (result.status === 403) {
    return res.status(403).send('403 Forbidden: You do not have access to this resource.');
  }
  if (result.success) {
    return res.redirect('/manager/dashboard');
  }
  // Non-authorization failure: re-render the dashboard surfacing the error.
  try {
    const { entries, errors } = await getManagerWageEntries(req.user.userId);
    return res.render('manager/dashboard', {
      user: req.user,
      wageEntries: entries,
      wageTotal: totalWage(entries),
      wageErrors: [...errors, result.error]
    });
  } catch (e) {
    console.error('[Manager] end-shift dashboard reload error', e);
    return res.render('manager/dashboard', {
      user: req.user,
      wageEntries: [],
      wageTotal: 0,
      wageErrors: [result.error]
    });
  }
});

// Get all employees for rate management
router.get('/employees', async (req, res) => {
  const result = await pool.query(
    `SELECT u.id, u.user_id, u.first_name, u.last_name, u.hourly_wage, u.employment_type
     FROM users u
     JOIN store_employee_assignments sea ON sea.employee_id = u.id
     JOIN store_manager_assignments sma ON sma.store_id = sea.store_id
     WHERE u.role = 'employee' AND u.is_active = true
       AND sma.manager_id = $1
     ORDER BY u.last_name`,
    [req.user.userId]
  );

  const permanent = result.rows.filter(e => e.employment_type === 'permanent');
  const casual = result.rows.filter(e => e.employment_type === 'casual');

  res.render('manager/employees', { permanent, casual, error: null });
});

// ─── Weekly Roster ─────────────────────────────────────────────────────────────

router.get('/roster', async (req, res) => {
  try {
    // Roster defaults to THIS week
    const toLocalDateString = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    const now = new Date();
    const day = now.getDay();
    const diffToMonday = day === 0 ? -6 : 1 - day; // this week's Monday
    const thisMonday = new Date(now);
    thisMonday.setDate(now.getDate() + diffToMonday);
    thisMonday.setHours(0, 0, 0, 0);

    // Allow navigation via ?date= param
    let weekStart;
    if (req.query.date) {
      const [y, m, d2] = req.query.date.split('-').map(Number);
      const parsed = new Date(y, m - 1, d2);
      const pDay = parsed.getDay();
      const diff = pDay === 0 ? -6 : 1 - pDay;
      weekStart = new Date(parsed);
      weekStart.setDate(parsed.getDate() + diff);
      weekStart.setHours(0, 0, 0, 0);
    } else {
      weekStart = thisMonday;
    }

    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 6);
    weekEnd.setHours(23, 59, 59, 999);

    const bounds = isWithinNavigationBounds(weekStart, now);
    const prevMonday = new Date(weekStart);
    prevMonday.setDate(prevMonday.getDate() - 7);
    const nextMon = new Date(weekStart);
    nextMon.setDate(nextMon.getDate() + 7);

    // Build day labels & dates
    const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const dayDates = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(weekStart);
      d.setDate(weekStart.getDate() + i);
      dayDates.push(toLocalDateString(d));
    }

    // Get manager's store
    const storeRes = await pool.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [req.user.userId]
    );
    if (storeRes.rows.length === 0) {
      return res.render('manager/roster', {
        user: req.user, error: null, hasManagedStore: false,
        shiftTypes: [], dayLabels: [], dayDates: [], rosterRows: [], availabilityByDay: [],
        query: req.query, employees: [],
        weekStartFormatted: toLocalDateString(weekStart),
        weekEndFormatted: toLocalDateString(weekEnd),
        prevWeekDate: toLocalDateString(prevMonday),
        nextWeekDate: toLocalDateString(nextMon),
        canGoPrev: bounds.canGoPrev, canGoNext: bounds.canGoNext
      });
    }
    const storeId = storeRes.rows[0].store_id;
    const SHIFT_TYPES = await getStoreShifts(storeId);

    // Get all confirmed + completed bookings for the week (roster doesn't change after ending)
    const bookingsRes = await pool.query(
      `SELECT
         sb.id AS booking_id, sb.employee_id, sb.actual_clock_in, sb.booking_status,
         sb.is_temporary_assignment,
         u.first_name, u.last_name, u.employment_type,
         s.id AS shift_id, s.start_time, s.end_time,
         CASE WHEN ta.id IS NOT NULL THEN from_store.name ELSE NULL END AS from_store_name
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       JOIN users u ON u.id = sb.employee_id
       LEFT JOIN temporary_store_assignments ta ON ta.shift_booking_id = sb.id
       LEFT JOIN stores from_store ON ta.from_store_id = from_store.id
       WHERE s.store_id = $1
         AND sb.booking_status IN ('confirmed', 'completed')
         AND s.start_time >= $2
         AND s.start_time <= $3
       ORDER BY u.last_name, u.first_name`,
      [storeId, weekStart, weekEnd]
    );

    // Build roster data: employees × days with shift info
    // Include both permanent employees AND employees with temporary assignments
    const employeesRes = await pool.query(
      `SELECT DISTINCT u.id, u.user_id, u.first_name, u.last_name, u.employment_type, u.priority_score
       FROM users u
       LEFT JOIN store_employee_assignments sea ON sea.employee_id = u.id AND sea.store_id = $1
       WHERE u.is_active = true 
       AND u.role = 'employee'
       AND (
         sea.store_id = $1 
         OR u.id IN (
           SELECT sb.employee_id 
           FROM shift_bookings sb
           JOIN shifts s ON sb.shift_id = s.id
           WHERE s.store_id = $1
           AND sb.booking_status IN ('confirmed', 'completed')
           AND s.start_time >= $2
           AND s.start_time <= $3
           AND sb.is_temporary_assignment = true
         )
       )
       ORDER BY u.last_name, u.first_name`,
      [storeId, weekStart, weekEnd]
    );

    const rosterRows = employeesRes.rows.map(emp => {
      const byDay = dayDates.map(dateStr => {
        // Find all bookings for this employee on this day
        const bookings = bookingsRes.rows.filter(b => {
          const bStart = new Date(b.start_time);
          const bDate = toLocalDateString(bStart);
          return bDate === dateStr && b.employee_id === emp.id;
        });

        return bookings.map(b => {
          const bStart = new Date(b.start_time);
          const bEnd = new Date(b.end_time);
          
          // Determine shift type and color
          let shiftType = 'custom';
          let color = '#F8BBD0'; // soft pink for custom
          let label = bStart.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' }) + 
                     '–' + bEnd.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' });
          
          SHIFT_TYPES.forEach(st => {
            if (bStart.getHours() === st.startH && bStart.getMinutes() === st.startM &&
                bEnd.getHours() === st.endH && bEnd.getMinutes() === st.endM) {
              shiftType = st.label;
              color = st.color;
              label = st.label;
            }
          });

          return {
            booking_id: b.booking_id,
            label,
            color,
            shiftType,
            booking_status: b.booking_status,
            actual_clock_in: b.actual_clock_in ? new Date(b.actual_clock_in).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' }) : null,
            is_temporary_assignment: b.is_temporary_assignment || false,
            from_store_name: b.from_store_name || null
          };
        });
      });

      return {
        employee_id: emp.id,
        name: emp.last_name ? (emp.first_name + ' ' + emp.last_name) : emp.first_name,
        employmentType: emp.employment_type,
        priority_score: emp.priority_score || 0,
        byDay
      };
    });

    // Get employees for edit mode
    let employees = [];
    if (req.query.edit === '1') {
      const { getEmployeesByPriority } = require('../services/priorityService');
      employees = await getEmployeesByPriority(storeId);
    }

    // ─── Availability: what each employee said they can work, per day ──────
    // Comes from the saved weekly availability, so it stays visible after the
    // manager approves or assigns shifts. Reference only: nothing here puts
    // anyone on the roster.
    const AVAIL_CLASS = { '11-1730': 'am', '1730-2100': 'pm', '11-2100': 'full' };
    const AVAIL_SHIFTS = Object.fromEntries(SHIFT_TYPES.map(t => [t.code, { label: t.name, cls: AVAIL_CLASS[t.code], start: t.start, end: t.end }]));
    /** "17:30" -> "5:30", "11:00" -> "11": short times for the availability pills */
    const shortTime = (hhmm) => {
      if (!hhmm) return '';
      const [h, m] = hhmm.split(':').map(Number);
      return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''}`;
    };
    const availRes = await pool.query(
      `SELECT ea.employee_id, to_char(ea.day, 'YYYY-MM-DD') AS day, ea.available, ea.shift_code,
              to_char(ea.start_time, 'HH24:MI') AS start_time, to_char(ea.end_time, 'HH24:MI') AS end_time,
              u.first_name, u.last_name, u.employment_type, u.priority_score
       FROM employee_availability ea
       JOIN users u ON u.id = ea.employee_id
       WHERE ea.store_id = $1 AND ea.day >= $2 AND ea.day <= $3
       ORDER BY ea.available DESC, u.priority_score DESC NULLS LAST, u.first_name`,
      [storeId, dayDates[0], dayDates[6]]
    );

    /** "11:00" -> "11:00 am", matching the times shown elsewhere on this page */
    const toAmPm = (hhmm) => {
      if (!hhmm) return '';
      const [h, m] = hhmm.split(':').map(Number);
      return new Date(2000, 0, 1, h, m).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' });
    };
    const colorFor = (start, end) => {
      const [sh, sm] = start.split(':').map(Number);
      const [eh, em] = end.split(':').map(Number);
      const st = SHIFT_TYPES.find(t => t.startH === sh && t.startM === sm && t.endH === eh && t.endM === em);
      return st ? st.color : '#F8BBD0';
    };

    const availabilityByDay = dayDates.map((dateStr, idx) => {
      const people = availRes.rows.filter(r => r.day === dateStr).map(r => {
        const base = {
          employeeId: r.employee_id,
          name: r.last_name ? (r.first_name + ' ' + r.last_name) : r.first_name,
          employmentType: r.employment_type,
          priorityScore: r.priority_score || 0,
          available: r.available
        };
        if (!r.available) {
          return { ...base, shiftLabel: 'Not available', shiftCode: null, cls: 'off', color: '#E0E0E0', timeRange: '', shortRange: '' };
        }
        const preset = AVAIL_SHIFTS[r.shift_code];
        const start = preset ? preset.start : r.start_time;
        const end = preset ? preset.end : r.end_time;
        return {
          ...base,
          shiftLabel: preset ? preset.label : 'Custom',
          shiftCode: preset ? r.shift_code : 'custom',
          cls: preset ? preset.cls : 'custom',
          color: start && end ? colorFor(start, end) : '#F8BBD0',
          timeRange: start && end ? `${toAmPm(start)}–${toAmPm(end)}` : '',
          shortRange: start && end ? `${shortTime(start)}–${shortTime(end)}` : ''
        };
      });

      const available = people.filter(p => p.available);
      const counts = { Morning: 0, Evening: 0, 'Full Day': 0, Custom: 0 };
      available.forEach(m => { counts[m.shiftLabel] = (counts[m.shiftLabel] || 0) + 1; });

      return {
        date: dateStr,
        label: dayLabels[idx],
        total: available.length,
        counts,
        people
      };
    });

    // Staff submit availability for next week, but the roster opens on this
    // week; count next week's availability so the page can point there.
    let nextWeekRequests = 0;
    if (!availRes.rows.some(r => r.available) && bounds.canGoNext) {
      const nextWeekEnd = new Date(nextMon);
      nextWeekEnd.setDate(nextMon.getDate() + 6);
      const nextRes = await pool.query(
        `SELECT COUNT(*)::int AS n FROM employee_availability
         WHERE store_id = $1 AND available AND day >= $2 AND day <= $3`,
        [storeId, toLocalDateString(nextMon), toLocalDateString(nextWeekEnd)]
      );
      nextWeekRequests = nextRes.rows[0].n;
    }

    res.render('manager/roster', {
      user: req.user, error: req.query.error || null, hasManagedStore: true,
      shiftTypes: SHIFT_TYPES, dayLabels, dayDates, rosterRows,
      query: req.query, employees, availabilityByDay, nextWeekRequests,
      weekStartFormatted: toLocalDateString(weekStart),
      weekEndFormatted: toLocalDateString(weekEnd),
      prevWeekDate: toLocalDateString(prevMonday),
      nextWeekDate: toLocalDateString(nextMon),
      canGoPrev: bounds.canGoPrev, canGoNext: bounds.canGoNext
    });
  } catch (e) {
    console.error('[Manager] roster error', e);
    res.render('manager/roster', {
      user: req.user, error: 'Failed to load roster',
      hasManagedStore: true, shiftTypes: [], dayLabels: [], dayDates: [], rosterRows: [], availabilityByDay: [],
      query: req.query, employees: [],
      weekStartFormatted: '', weekEndFormatted: '',
      prevWeekDate: '', nextWeekDate: '',
      canGoPrev: false, canGoNext: false
    });
  }
});

// ─── Roster Editing ────────────────────────────────────────────────────────────

const { recalculatePriority, getEmployeesByPriority, autoFillRoster } = require('../services/priorityService');
const { publishRoster } = require('../services/publishedRosterService');

// Publish roster to employees
router.post('/roster/publish', async (req, res) => {
  try {
    const { weekStart } = req.body;

    const toLocalDateString = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    // Get manager's store
    const storeRes = await pool.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [req.user.userId]
    );
    if (storeRes.rows.length === 0) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&error=${encodeURIComponent('No store assignment')}`);
    }
    const storeId = storeRes.rows[0].store_id;
    const SHIFT_TYPES = await getStoreShifts(storeId);

    // Parse week bounds
    const [y, m, d2] = weekStart.split('-').map(Number);
    const wsDate = new Date(y, m - 1, d2);
    wsDate.setHours(0, 0, 0, 0);
    const weDate = new Date(wsDate);
    weDate.setDate(wsDate.getDate() + 6);
    weDate.setHours(23, 59, 59, 999);

    // Build day labels and dates
    const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const dayDates = [];
    for (let i = 0; i < 7; i++) {
      const dd = new Date(wsDate);
      dd.setDate(wsDate.getDate() + i);
      dayDates.push(toLocalDateString(dd));
    }

    // Get confirmed bookings for the week
    const bookingsRes = await pool.query(
      `SELECT sb.employee_id, u.first_name, u.last_name, u.employment_type,
              s.start_time, s.end_time
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       JOIN users u ON u.id = sb.employee_id
       WHERE s.store_id = $1
         AND sb.booking_status = 'confirmed'
         AND s.start_time >= $2
         AND s.start_time <= $3
       ORDER BY u.last_name, u.first_name, s.start_time`,
      [storeId, wsDate, weDate]
    );

    // Build roster rows
    const employeeMap = new Map();
    for (const row of bookingsRes.rows) {
      const key = row.employee_id;
      if (!employeeMap.has(key)) {
        employeeMap.set(key, {
          name: row.last_name ? (row.first_name + ' ' + row.last_name) : row.first_name,
          employmentType: row.employment_type,
          byDay: Array(7).fill(null)
        });
      }
      const emp = employeeMap.get(key);
      const bStart = new Date(row.start_time);
      const bEnd = new Date(row.end_time);
      const dateStr = toLocalDateString(bStart);
      const dayIdx = dayDates.indexOf(dateStr);

      if (dayIdx !== -1) {
        let label = bStart.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' }) +
                    ' – ' + bEnd.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' });
        let color = '#F8BBD0';

        SHIFT_TYPES.forEach(st => {
          if (bStart.getHours() === st.startH && bStart.getMinutes() === st.startM &&
              bEnd.getHours() === st.endH && bEnd.getMinutes() === st.endM) {
            color = st.color;
            label = st.label;
          }
        });

        emp.byDay[dayIdx] = { label, color };
      }
    }

    const rosterData = {
      dayLabels,
      dayDates,
      rows: Array.from(employeeMap.values())
    };

    const weekEndStr = toLocalDateString(weDate);
    const result = await publishRoster(req.user.userId, storeId, weekStart, weekEndStr, rosterData);

    if (!result.success) {
      return res.redirect(`/manager/roster?date=${weekStart}&error=${encodeURIComponent(result.error)}`);
    }

    // Send push notifications to all employees in the store:
    // "Roster from Nov 30 to Dec 6 is ready. Please check."
    const { sendPushNotification } = require('../services/webPushService');
    const [wsY, wsM, wsD] = weekStart.split('-').map(Number);
    const shortDay = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const rosterRange = `${shortDay(new Date(wsY, wsM - 1, wsD))} to ${shortDay(weDate)}`;
    const empIds = await pool.query(
      `SELECT employee_id FROM store_employee_assignments WHERE store_id = $1`,
      [storeId]
    );
    for (const row of empIds.rows) {
      sendPushNotification(row.employee_id, {
        title: 'Roster ready',
        message: `Roster from ${rosterRange} is ready. Please check.`,
        data: { url: '/employee/my-roster' }
      }).catch(() => {}); // Fire and forget
    }

    // Tell this store's employees their roster is live
    broadcast('roster:published', {
      roles: ['employee'],
      storeId,
      data: { message: 'Your roster has been published' }
    });

    res.redirect(`/manager/roster?date=${weekStart}&success=roster_published`);
  } catch (e) {
    console.error('[Manager] roster/publish error', e);
    res.redirect(`/manager/roster?date=${req.body.weekStart || ''}&error=${encodeURIComponent('Failed to publish roster')}`);
  }
});

// Get available employees for assignment (JSON endpoint for the edit UI)
router.get('/roster/employees', async (req, res) => {
  try {
    const storeRes = await pool.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [req.user.userId]
    );
    if (storeRes.rows.length === 0) return res.json([]);
    const storeId = storeRes.rows[0].store_id;
    const employees = await getEmployeesByPriority(storeId);
    res.json(employees);
  } catch (e) {
    console.error('[Manager] roster/employees error', e);
    res.json([]);
  }
});

// Assign an employee to a shift
router.post('/roster/assign', notifyOnSuccess('roster:updated', ['employee', 'store_manager']), async (req, res) => {
  try {
    const { shiftId, employeeId, weekStart, shiftType, day } = req.body;

    // Get manager's store
    const storeRes = await pool.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [req.user.userId]
    );
    if (storeRes.rows.length === 0) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
    }
    const storeId = storeRes.rows[0].store_id;

    let targetShiftId = shiftId;

    // If shiftType + day provided (new format), find or create the shift
    if (!targetShiftId && shiftType && day) {
      targetShiftId = await findOrCreateStoreShift(storeId, day, shiftType);
      if (!targetShiftId) return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
    }

    if (!targetShiftId) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
    }

    // Bug 8 fix: manager-assign was inserting a 'confirmed' booking directly,
    // bypassing the same capacity check bookShift() enforces for employee
    // self-bookings. This wraps the insert in a transaction that locks the
    // shift row and re-checks occupied capacity first, exactly like
    // bookShift()/applyDecision() already do, so a manager can never assign
    // more employees to a shift than its capacity allows.
    let assignedBookingId = null;
    let blocked = null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM shifts WHERE id = $1 FOR UPDATE', [targetShiftId]);
      // Lock the employee too, so two quick assigns can't both pass the one-shift-a-day check
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['shift-day:' + employeeId]);

      // One shift per person per day
      const other = await sameDayShift(client, employeeId, targetShiftId);
      if (other) {
        const nameRes = await client.query('SELECT first_name, last_name FROM users WHERE id = $1', [employeeId]);
        const n = nameRes.rows[0];
        blocked = sameDayMessage(n ? `${n.first_name} ${n.last_name || ''}`.trim() : '', other);
        await client.query('ROLLBACK');
      }

      if (!blocked) {
        const capRes = await client.query(
          `SELECT capacity FROM shifts WHERE id = $1`,
          [targetShiftId]
        );
        const capacity = capRes.rows[0]?.capacity ?? 0;

        const dupRes = await client.query(
          `SELECT id, booking_status FROM shift_bookings
           WHERE shift_id = $1 AND employee_id = $2 AND booking_status IN ('pending', 'confirmed')`,
          [targetShiftId, employeeId]
        );

        const countRes = await client.query(
          `SELECT COUNT(*) AS count FROM shift_bookings
           WHERE shift_id = $1 AND booking_status IN ('pending', 'confirmed')`,
          [targetShiftId]
        );
        const occupied = parseInt(countRes.rows[0].count);

        if (dupRes.rows.length > 0 && dupRes.rows[0].booking_status === 'pending') {
          // Assigning someone who asked for this shift approves their request
          await client.query(
            `UPDATE shift_bookings
             SET booking_status = 'confirmed', decided_by_manager_id = $2, decided_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [dupRes.rows[0].id, req.user.userId]
          );
          assignedBookingId = dupRes.rows[0].id;
        } else if (dupRes.rows.length === 0 && occupied < capacity) {
          const ins = await client.query(
            `INSERT INTO shift_bookings (shift_id, employee_id, booking_status, assigned_by)
             VALUES ($1, $2, 'confirmed', $3)
             ON CONFLICT DO NOTHING
             RETURNING id`,
            [targetShiftId, employeeId, req.user.userId]
          );
          if (ins.rows[0]) assignedBookingId = ins.rows[0].id;
        }

        await client.query('COMMIT');
      }
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    if (blocked) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1&error=${encodeURIComponent(blocked)}`);
    }
    if (assignedBookingId) notifyShiftsApproved([assignedBookingId]); // tell the employee

    res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
  } catch (e) {
    console.error('[Manager] roster/assign error', e);
    res.redirect('/manager/roster?edit=1');
  }
});

// Unassign an employee from a shift
router.post('/roster/unassign', notifyOnSuccess('roster:updated', ['employee', 'store_manager']), async (req, res) => {
  try {
    const { bookingId, weekStart } = req.body;

    // Verify booking belongs to manager's store
    const verifyRes = await pool.query(
      `SELECT sb.id FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       JOIN store_manager_assignments sma ON sma.store_id = s.store_id
       WHERE sb.id = $1 AND sma.manager_id = $2`,
      [bookingId, req.user.userId]
    );
    if (verifyRes.rows.length === 0) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
    }

    // Delete the booking entirely so it disappears from the roster
    await pool.query(`DELETE FROM shift_bookings WHERE id = $1`, [bookingId]);
    
    res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
  } catch (e) {
    console.error('[Manager] roster/unassign error', e);
    res.redirect('/manager/roster?edit=1');
  }
});

// Edit shift times
router.post('/roster/edit-shift', notifyOnSuccess('roster:updated', ['employee', 'store_manager']), async (req, res) => {
  try {
    const { shiftId, startTime, endTime, weekStart } = req.body;

    // Verify shift belongs to manager's store
    const verifyRes = await pool.query(
      `SELECT s.id FROM shifts s
       JOIN store_manager_assignments sma ON sma.store_id = s.store_id
       WHERE s.id = $1 AND sma.manager_id = $2`,
      [shiftId, req.user.userId]
    );
    if (verifyRes.rows.length === 0) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
    }

    // Bug 10 fix: validate end is after start before hitting the DB, so a bad
    // edit gets a clear error instead of silently failing the check_shift_times
    // constraint and leaving the manager thinking their change was saved.
    if (new Date(endTime) <= new Date(startTime)) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1&error=${encodeURIComponent('End time must be after start time')}`);
    }

    await pool.query(
      `UPDATE shifts SET start_time = $1, end_time = $2, updated_at = NOW() WHERE id = $3`,
      [startTime, endTime, shiftId]
    );

    res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
  } catch (e) {
    console.error('[Manager] roster/edit-shift error', e);
    res.redirect(`/manager/roster?date=${req.body.weekStart || ''}&edit=1&error=${encodeURIComponent('Failed to update shift times')}`);
  }
});

// Record actual clock-in time for an employee
router.post('/roster/clock-in', notifyOnSuccess('roster:updated', ['employee', 'store_manager']), async (req, res) => {
  try {
    const { bookingId, clockIn, clockOut, weekStart } = req.body;

    // Verify booking belongs to manager's store, and fetch its current status
    // and existing clock times (needed to validate clockOut > clockIn when
    // only one of the two fields is being updated in this request).
    const verifyRes = await pool.query(
      `SELECT sb.id, sb.booking_status, sb.actual_clock_in, sb.actual_clock_out
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       JOIN store_manager_assignments sma ON sma.store_id = s.store_id
       WHERE sb.id = $1 AND sma.manager_id = $2`,
      [bookingId, req.user.userId]
    );
    if (verifyRes.rows.length === 0) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
    }

    const booking = verifyRes.rows[0];

    // Bug 9 fix: clock times only make sense for bookings that were actually
    // approved to work (confirmed) or have already been completed. Blocking
    // pending/cancelled/rejected/no_show prevents recording hours for a shift
    // that was never approved.
    if (booking.booking_status !== 'confirmed' && booking.booking_status !== 'completed') {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1&error=${encodeURIComponent('Only confirmed or completed bookings can have clock times recorded')}`);
    }

    // Bug 2 fix: validate clock-out is after clock-in using whichever values
    // will be in effect after this update (new value if provided, otherwise
    // the existing stored value).
    const effectiveClockIn = clockIn || booking.actual_clock_in;
    const effectiveClockOut = clockOut || booking.actual_clock_out;
    if (effectiveClockIn && effectiveClockOut && new Date(effectiveClockOut) <= new Date(effectiveClockIn)) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1&error=${encodeURIComponent('Clock-out time must be after clock-in time')}`);
    }

    const updates = [];
    const values = [];
    let idx = 1;

    if (clockIn) {
      updates.push(`actual_clock_in = $${idx++}`);
      values.push(clockIn);
    }
    if (clockOut) {
      updates.push(`actual_clock_out = $${idx++}`);
      values.push(clockOut);
    }

    if (updates.length > 0) {
      values.push(bookingId);
      await pool.query(
        `UPDATE shift_bookings SET ${updates.join(', ')} WHERE id = $${idx}`,
        values
      );
    }

    res.redirect(`/manager/roster?date=${weekStart || ''}&edit=1`);
  } catch (e) {
    console.error('[Manager] roster/clock-in error', e);
    res.redirect('/manager/roster?edit=1');
  }
});

// Auto-fill roster with priority employees
router.post('/roster/auto-fill', notifyOnSuccess('roster:updated', ['employee', 'store_manager']), async (req, res) => {
  try {
    const { weekStart } = req.body;
    const storeRes = await pool.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [req.user.userId]
    );
    if (storeRes.rows.length === 0) {
      return res.redirect(`/manager/roster?date=${weekStart || ''}`);
    }

    const storeId = storeRes.rows[0].store_id;

    // Recalculate priorities first
    await recalculatePriority(storeId);

    // Parse week bounds
    const parseLocalDate = (str) => {
      const [y, m, d] = String(str).split('-').map(Number);
      return new Date(y, (m || 1) - 1, d || 1);
    };
    const wsDate = parseLocalDate(weekStart);
    const weDate = new Date(wsDate);
    weDate.setDate(weDate.getDate() + 6);
    weDate.setHours(23, 59, 59, 999);

    await autoFillRoster(req.user.userId, storeId, wsDate, weDate);
    res.redirect(`/manager/roster?date=${weekStart || ''}`);
  } catch (e) {
    console.error('[Manager] roster/auto-fill error', e);
    res.redirect('/manager/roster');
  }
});

// ─── Weekly Timesheet ──────────────────────────────────────────────────────────

router.get('/timesheet', async (req, res) => {
  try {
    // Default to THIS week if no date provided
    let dateParam = req.query.date || null;
    if (!dateParam) {
      const now = new Date();
      const day = now.getDay();
      const diffToMonday = day === 0 ? -6 : 1 - day; // this week's Monday
      const thisMonday = new Date(now);
      thisMonday.setDate(now.getDate() + diffToMonday);
      dateParam = `${thisMonday.getFullYear()}-${String(thisMonday.getMonth() + 1).padStart(2, '0')}-${String(thisMonday.getDate()).padStart(2, '0')}`;
    }
    const validation = validateRosterRequest({ date: dateParam });

    if (!validation.valid) {
      return res.render('manager/timesheet', {
        user: req.user, error: validation.error, success: false,
        hasStore: true, timesheet: null, timesheetRows: [], dayLabels: [], dayDates: [], isFutureWeek: false,
        isConfirmed: false, isSubmitted: false, canEdit: false,
        query: req.query,
        weekStartFormatted: '', weekEndFormatted: '',
        prevWeekDate: '', nextWeekDate: '',
        canGoPrev: false, canGoNext: false
      });
    }

    const { start: weekStart, end: weekEnd } = validation.week;
    const result = await generateTimesheet(req.user.userId, weekStart, weekEnd);
    const bounds = isWithinNavigationBounds(weekStart, new Date());
    
    // Allow editing for current and past weeks (not future weeks that haven't started)
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStartDate = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate());
    const isFutureWeek = weekStartDate > today;

    const isConfirmed = result.timesheet && result.timesheet.alreadySubmitted && 
                        result.timesheet.status === 'confirmed';
    const isSubmitted = result.timesheet && result.timesheet.alreadySubmitted;
    const canEdit = !isConfirmed && !isFutureWeek;

    const prevMonday = new Date(weekStart);
    prevMonday.setDate(prevMonday.getDate() - 7);
    const nextMonday = new Date(weekStart);
    nextMonday.setDate(nextMonday.getDate() + 7);

    const toLocalDateString = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    if (!result.success) {
      return res.render('manager/timesheet', {
        user: req.user, error: result.error, success: false,
        hasStore: false, timesheet: null, timesheetRows: [], dayLabels: [], dayDates: [], isFutureWeek,
        isConfirmed, isSubmitted, canEdit,
        query: req.query,
        weekStartFormatted: toLocalDateString(weekStart),
        weekEndFormatted: toLocalDateString(weekEnd),
        prevWeekDate: toLocalDateString(prevMonday),
        nextWeekDate: toLocalDateString(nextMonday),
        canGoPrev: bounds.canGoPrev, canGoNext: bounds.canGoNext
      });
    }

    // Build day labels and date keys (Mon..Sun)
    const SHIFT_TYPES = await getStoreShifts(await managerStoreId(req.user.userId));
    const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const dayDates = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(weekStart);
      d.setDate(weekStart.getDate() + i);
      dayDates.push(toLocalDateString(d));
    }

    // Build grid rows: one per employee, with shifts indexed by day
    const timesheetRows = result.timesheet.employees.map(emp => {
      const byDay = Array(7).fill(null);
      let weekdayHours = 0;
      let weekendHours = 0;

      emp.shifts.forEach(shift => {
        const dateKey = shift.shift_date instanceof Date
          ? toLocalDateString(shift.shift_date)
          : toLocalDateString(new Date(shift.shift_date));
        const dayIdx = dayDates.indexOf(dateKey);
        if (dayIdx !== -1) {
          // Use actual clock times if available, otherwise use scheduled times
          const start = shift.actual_clock_in ? new Date(shift.actual_clock_in) : new Date(shift.shift_start);
          const end = shift.actual_clock_out ? new Date(shift.actual_clock_out) : new Date(shift.shift_end);
          const startLabel = start.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' });
          const endLabel = end.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' });

          // Determine shift type and color based on SCHEDULED times (for consistency)
          const scheduledStart = new Date(shift.shift_start);
          const scheduledEnd = new Date(shift.shift_end);
          let shiftType = 'custom';
          let color = '#F8BBD0'; // soft pink for custom
          let label = startLabel + '–' + endLabel;
          
          SHIFT_TYPES.forEach(st => {
            if (scheduledStart.getHours() === st.startH && scheduledStart.getMinutes() === st.startM &&
                scheduledEnd.getHours() === st.endH && scheduledEnd.getMinutes() === st.endM) {
              color = st.color;
            }
          });

          // Use different color for temporary assignments
          if (shift.is_temporary_assignment) {
            color = '#FFE0B2'; // Light orange for temp assignments
          }

          byDay[dayIdx] = {
            booking_id: shift.booking_id,
            startLabel,
            endLabel,
            label,
            color,
            hours_worked: shift.hours_worked,
            no_show: shift.no_show,
            adjusted: shift.adjusted,
            has_actual_times: !!(shift.actual_clock_in || shift.actual_clock_out),
            is_temporary_assignment: shift.is_temporary_assignment || false,
            worked_at_store_name: shift.worked_at_store_name || null
          };

          if (dayIdx >= 5) {
            weekendHours += shift.hours_worked;
          } else {
            weekdayHours += shift.hours_worked;
          }
        }
      });

      return {
        name: emp.last_name ? (emp.first_name + ' ' + emp.last_name) : emp.first_name,
        employmentType: emp.employment_type || null,
        totalHours: emp.totalHours,
        weekdayHours: Math.round(weekdayHours * 100) / 100,
        weekendHours: Math.round(weekendHours * 100) / 100,
        byDay
      };
    });

    res.render('manager/timesheet', {
      user: req.user, error: null, success: false,
      hasStore: true, timesheet: result.timesheet, timesheetRows, dayLabels, dayDates, 
      isFutureWeek, isSubmitted, isConfirmed, canEdit,
      query: req.query,
      weekStartFormatted: toLocalDateString(weekStart),
      weekEndFormatted: toLocalDateString(weekEnd),
      prevWeekDate: toLocalDateString(prevMonday),
      nextWeekDate: toLocalDateString(nextMonday),
      canGoPrev: bounds.canGoPrev, canGoNext: bounds.canGoNext
    });
  } catch (e) {
    console.error('[Manager] timesheet error', e);
    res.render('manager/timesheet', {
      user: req.user, error: 'Failed to load timesheet', success: false,
      hasStore: true, timesheet: null, timesheetRows: [], dayLabels: [], dayDates: [], isFutureWeek: false,
      isConfirmed: false, isSubmitted: false, canEdit: false,
      query: req.query,
      weekStartFormatted: '', weekEndFormatted: '',
      prevWeekDate: '', nextWeekDate: '',
      canGoPrev: false, canGoNext: false
    });
  }
});

// ─── Timesheet Edit: mark no-show or adjust hours ───────────────────────────

router.post('/timesheet/edit', notifyOnSuccess('timesheet:updated', ['store_manager', 'receiving_manager', 'operation_manager']), async (req, res) => {
  try {
    const { bookingId, action, adjustedHours, startTime, endTime, weekStart } = req.body;

    // Verify the booking belongs to a shift in the manager's store
    const verifyRes = await pool.query(
      `SELECT sb.id, sb.booking_status, s.id as shift_id, s.start_time, s.end_time, s.store_id
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       JOIN store_manager_assignments sma ON sma.store_id = s.store_id
       WHERE sb.id = $1 AND sma.manager_id = $2`,
      [bookingId, req.user.userId]
    );

    if (verifyRes.rows.length === 0) {
      return res.redirect(`/manager/timesheet?date=${weekStart || ''}&error=Booking not found or not in your store`);
    }

    const booking = verifyRes.rows[0];

    // Bug 19 fix: once a timesheet has been confirmed (locked, sent to the
    // receiving manager), the bookings feeding it must not change underneath
    // it — otherwise the confirmed totals and the underlying data silently
    // diverge. Find the Monday of the week containing this booking's shift
    // and check whether that week's timesheet is already confirmed.
    const shiftStart = new Date(booking.start_time);
    const shiftDay = shiftStart.getDay();
    const diffToMonday = shiftDay === 0 ? -6 : 1 - shiftDay;
    const weekMonday = new Date(shiftStart.getFullYear(), shiftStart.getMonth(), shiftStart.getDate() + diffToMonday);

    const tsStatusRes = await pool.query(
      `SELECT status FROM timesheets WHERE store_id = $1 AND week_start = $2`,
      [booking.store_id, weekMonday]
    );
    if (tsStatusRes.rows.length > 0 && tsStatusRes.rows[0].status === 'confirmed') {
      return res.redirect(`/manager/timesheet?date=${weekStart || ''}&error=${encodeURIComponent('This timesheet has been confirmed and can no longer be edited')}`);
    }

    if (action === 'adjust_times') {
      // Parse the new times
      if (!startTime || !endTime) {
        return res.redirect(`/manager/timesheet?date=${weekStart || ''}&edit=1&error=Invalid time values`);
      }
      
      // Get the original shift date
      const originalStart = new Date(booking.start_time);
      const shiftDate = new Date(originalStart.getFullYear(), originalStart.getMonth(), originalStart.getDate());
      
      // Parse time strings (HH:MM format)
      const [startH, startM] = startTime.split(':').map(Number);
      const [endH, endM] = endTime.split(':').map(Number);
      
      const actualClockIn = new Date(shiftDate);
      actualClockIn.setHours(startH, startM, 0, 0);
      
      const actualClockOut = new Date(shiftDate);
      actualClockOut.setHours(endH, endM, 0, 0);
      
      // Calculate hours
      const diffMs = actualClockOut - actualClockIn;
      const hours = diffMs / (1000 * 60 * 60);
      
      if (hours <= 0) {
        return res.redirect(`/manager/timesheet?date=${weekStart || ''}&edit=1&error=End time must be after start time`);
      }
      
      // Record actual clock-in/out times on this specific booking
      // This doesn't modify the shift itself, just records when THIS employee actually worked
      await pool.query(
        `UPDATE shift_bookings SET actual_clock_in = $1, actual_clock_out = $2, no_show = false WHERE id = $3`,
        [actualClockIn, actualClockOut, bookingId]
      );
    } else if (action === 'no_show') {
      await pool.query(
        `UPDATE shift_bookings SET no_show = true, adjusted_hours = 0 WHERE id = $1`,
        [bookingId]
      );
    } else if (action === 'delete_entry') {
      // Toggle: if already marked no_show, undo it; otherwise mark it
      const checkRes = await pool.query(
        `SELECT no_show FROM shift_bookings WHERE id = $1`,
        [bookingId]
      );
      if (checkRes.rows.length > 0 && checkRes.rows[0].no_show) {
        await pool.query(
          `UPDATE shift_bookings SET no_show = false, adjusted_hours = NULL WHERE id = $1`,
          [bookingId]
        );
      } else {
        await pool.query(
          `UPDATE shift_bookings SET no_show = true, adjusted_hours = 0 WHERE id = $1`,
          [bookingId]
        );
      }
    } else if (action === 'undo_no_show') {
      await pool.query(
        `UPDATE shift_bookings SET no_show = false, adjusted_hours = NULL WHERE id = $1`,
        [bookingId]
      );
    } else if (action === 'adjust_hours') {
      const hours = parseFloat(adjustedHours);
      if (isNaN(hours) || hours < 0 || hours > 24) {
        return res.redirect(`/manager/timesheet?date=${weekStart || ''}&edit=1&error=Invalid hours value`);
      }
      await pool.query(
        `UPDATE shift_bookings SET adjusted_hours = $1, no_show = false WHERE id = $2`,
        [hours, bookingId]
      );
    } else if (action === 'reset_hours') {
      await pool.query(
        `UPDATE shift_bookings SET adjusted_hours = NULL, no_show = false WHERE id = $1`,
        [bookingId]
      );
    }

    res.redirect(`/manager/timesheet?date=${weekStart || ''}&edit=1`);
  } catch (e) {
    console.error('[Manager] timesheet edit error', e);
    res.redirect('/manager/timesheet');
  }
});

// AJAX endpoint for smooth timesheet edits
router.post('/timesheet/edit-ajax', notifyOnSuccess('timesheet:updated', ['store_manager', 'receiving_manager', 'operation_manager']), async (req, res) => {
  try {
    const { bookingId, action, startTime, endTime } = req.body;

    // Verify the booking belongs to a shift in the manager's store
    const verifyRes = await pool.query(
      `SELECT sb.id, sb.booking_status, s.id as shift_id, s.start_time, s.end_time, s.store_id
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       JOIN store_manager_assignments sma ON sma.store_id = s.store_id
       WHERE sb.id = $1 AND sma.manager_id = $2`,
      [bookingId, req.user.userId]
    );

    if (verifyRes.rows.length === 0) {
      return res.json({ success: false, error: 'Booking not found or not in your store' });
    }

    const booking = verifyRes.rows[0];

    // Bug 19 fix: same guard as /timesheet/edit — block changes once the
    // week's timesheet has been confirmed.
    const shiftStart = new Date(booking.start_time);
    const shiftDay = shiftStart.getDay();
    const diffToMonday = shiftDay === 0 ? -6 : 1 - shiftDay;
    const weekMonday = new Date(shiftStart.getFullYear(), shiftStart.getMonth(), shiftStart.getDate() + diffToMonday);

    const tsStatusRes = await pool.query(
      `SELECT status FROM timesheets WHERE store_id = $1 AND week_start = $2`,
      [booking.store_id, weekMonday]
    );
    if (tsStatusRes.rows.length > 0 && tsStatusRes.rows[0].status === 'confirmed') {
      return res.json({ success: false, error: 'This timesheet has been confirmed and can no longer be edited' });
    }

    if (action === 'adjust_times') {
      if (!startTime || !endTime) {
        return res.json({ success: false, error: 'Invalid time values' });
      }
      
      const originalStart = new Date(booking.start_time);
      const shiftDate = new Date(originalStart.getFullYear(), originalStart.getMonth(), originalStart.getDate());
      
      const [startH, startM] = startTime.split(':').map(Number);
      const [endH, endM] = endTime.split(':').map(Number);
      
      const actualClockIn = new Date(shiftDate);
      actualClockIn.setHours(startH, startM, 0, 0);
      
      const actualClockOut = new Date(shiftDate);
      actualClockOut.setHours(endH, endM, 0, 0);
      
      const diffMs = actualClockOut - actualClockIn;
      const hours = diffMs / (1000 * 60 * 60);
      
      if (hours <= 0) {
        return res.json({ success: false, error: 'End time must be after start time' });
      }
      
      await pool.query(
        `UPDATE shift_bookings SET actual_clock_in = $1, actual_clock_out = $2, no_show = false WHERE id = $3`,
        [actualClockIn, actualClockOut, bookingId]
      );
      
      return res.json({ success: true, newHours: Math.round(hours * 100) / 100 });
    } else if (action === 'delete_entry') {
      const checkRes = await pool.query(`SELECT no_show FROM shift_bookings WHERE id = $1`, [bookingId]);
      if (checkRes.rows.length > 0 && checkRes.rows[0].no_show) {
        await pool.query(`UPDATE shift_bookings SET no_show = false, adjusted_hours = NULL WHERE id = $1`, [bookingId]);
      } else {
        await pool.query(`UPDATE shift_bookings SET no_show = true, adjusted_hours = 0 WHERE id = $1`, [bookingId]);
      }
      return res.json({ success: true });
    }

    res.json({ success: false, error: 'Unknown action' });
  } catch (e) {
    console.error('[Manager] timesheet edit-ajax error', e);
    res.json({ success: false, error: 'Server error' });
  }
});

router.post('/timesheet/submit', notifyOnSuccess('timesheet:submitted', ['store_manager', 'receiving_manager', 'operation_manager'], 'Timesheet updated', {
  roles: ['receiving_manager', 'operation_manager'],
  title: a => `Timesheet submitted – ${a.storeName}`,
  message: a => `${a.storeName}'s timesheet is ready to review.`,
  urlByRole: { receiving_manager: '/receiving-manager/timesheets', operation_manager: '/operation-manager/timesheets' }
}), async (req, res) => {
  try {
    const { weekStart, weekEnd } = req.body;

    const parseLocalDate = (str) => {
      const [y, m, d] = String(str).split('-').map(Number);
      return new Date(y, (m || 1) - 1, d || 1);
    };
    const toLocalDateString = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    const wsDate = parseLocalDate(weekStart);
    const weDate = parseLocalDate(weekEnd);
    weDate.setHours(23, 59, 59, 999);

    const result = await submitTimesheet(req.user.userId, wsDate, weDate);

    if (!result.success) {
      const bounds = isWithinNavigationBounds(wsDate, new Date());
      
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const weekStartDate = new Date(wsDate.getFullYear(), wsDate.getMonth(), wsDate.getDate());
      const isFutureWeek = weekStartDate > today;
      
      const tsResult = await generateTimesheet(req.user.userId, wsDate, weDate);

      // Bug 11 fix: this render path was missing canEdit/isConfirmed/isSubmitted,
      // which timesheet.ejs references unconditionally — crashing with a 500
      // ("canEdit is not defined") any time a submit attempt failed validation.
      // Computed the same way the GET route does, from the regenerated timesheet.
      const isConfirmedOnFailure = tsResult.timesheet && tsResult.timesheet.alreadySubmitted &&
                                    tsResult.timesheet.status === 'confirmed';
      const isSubmittedOnFailure = tsResult.timesheet && tsResult.timesheet.alreadySubmitted;
      const canEditOnFailure = !isConfirmedOnFailure && !isFutureWeek;

      const prevMonday = new Date(wsDate);
      prevMonday.setDate(prevMonday.getDate() - 7);
      const nextMonday = new Date(wsDate);
      nextMonday.setDate(nextMonday.getDate() + 7);

      return res.render('manager/timesheet', {
        user: req.user, error: result.error, success: false,
        hasStore: true, timesheet: tsResult.success ? tsResult.timesheet : null, 
        timesheetRows: [], dayLabels: [], dayDates: [], isFutureWeek, query: req.query,
        isConfirmed: isConfirmedOnFailure, isSubmitted: isSubmittedOnFailure, canEdit: canEditOnFailure,
        weekStartFormatted: weekStart,
        weekEndFormatted: weekEnd,
        prevWeekDate: toLocalDateString(prevMonday),
        nextWeekDate: toLocalDateString(nextMonday),
        canGoPrev: bounds.canGoPrev, canGoNext: bounds.canGoNext
      });
    }

    // Success — redirect back to timesheet view with success message
    res.redirect(`/manager/timesheet?date=${weekStart}&success=submitted`);
  } catch (e) {
    console.error('[Manager] timesheet submit error', e);
    res.redirect('/manager/timesheet');
  }
});

// Confirm and lock timesheet (final submission to receiving manager)
router.post('/timesheet/confirm', notifyOnSuccess('timesheet:submitted', ['store_manager', 'receiving_manager', 'operation_manager'], 'Timesheet updated', {
  roles: ['receiving_manager', 'operation_manager'],
  title: a => `Timesheet confirmed – ${a.storeName}`,
  message: a => `${a.storeName}'s timesheet was confirmed.`,
  urlByRole: { receiving_manager: '/receiving-manager/timesheets', operation_manager: '/operation-manager/timesheets' }
}), async (req, res) => {
  try {
    const { weekStart } = req.body;
    const [y, m, d] = weekStart.split('-').map(Number);
    const ws = new Date(y, m - 1, d);
    
    const result = await confirmTimesheet(req.user.userId, ws);
    if (result.success) {
      return res.redirect(`/manager/timesheet?date=${weekStart}&success=confirmed`);
    }
    return res.redirect(`/manager/timesheet?date=${weekStart}&error=${encodeURIComponent(result.error)}`);
  } catch (e) {
    console.error('[Manager] timesheet confirm error', e);
    return res.redirect(`/manager/timesheet?date=${req.body.weekStart || ''}&error=Failed to confirm timesheet`);
  }
});

// ─── Store Daily Checklist ──────────────────────────────────────────────────────

router.get('/store-checklist', async (req, res) => {
  try {
    const result = await getOrCreateTodayChecklist(req.user.userId);
    if (!result.success) {
      return res.render('manager/store-checklist', {
        user: req.user, checklist: null, error: result.error, success: false, edit: false
      });
    }
    res.render('manager/store-checklist', {
      user: req.user,
      checklist: result.checklist,
      error: req.query.error || null,
      success: req.query.success === '1',
      edit: req.query.edit === '1'
    });
  } catch (e) {
    console.error('[Manager] store-checklist error', e);
    res.render('manager/store-checklist', {
      user: req.user, checklist: null, error: 'Failed to load checklist', success: false, edit: false
    });
  }
});

router.post('/store-checklist/submit', async (req, res) => {
  try {
    const { checklistId, ...body } = req.body;

    // Extract quantities (no checkboxes anymore — items with a value are included)
    const quantities = {};
    for (const [key, value] of Object.entries(body)) {
      if (key.startsWith('qty_')) {
        const itemId = key.replace('qty_', '');
        quantities[itemId] = value || '';
      }
    }

    const result = await submitStoreChecklist(req.user.userId, checklistId, quantities);

    // Redirect after POST (PRG pattern) so refresh/reload works cleanly
    if (!result.success) {
      return res.redirect('/manager/store-checklist?error=' + encodeURIComponent(result.error));
    }

    // Nudge the warehouse manager's order list
    broadcast('checklist:submitted', {
      roles: ['warehouse_manager'],
      data: { message: 'New store order received' }
    });
    notifyFromUser(req.user.userId, {
      roles: ['warehouse_manager'],
      title: a => `New store order – ${a.storeName}`,
      message: a => `${a.storeName} sent today's store order.`,
      urlByRole: { warehouse_manager: '/warehouse/store-checklists' }
    });

    res.redirect('/manager/store-checklist?success=1');
  } catch (e) {
    console.error('[Manager] store-checklist submit error', e);
    res.redirect('/manager/store-checklist?error=' + encodeURIComponent('Failed to submit checklist'));
  }
});

// ─── (Legacy checklist upload removed — replaced by store-checklist) ────────────

// Save checklist quantities without submitting (auto-save on change)
router.post('/store-checklist/save', async (req, res) => {
  try {
    const body = req.body;
    const checklistId = body.checklistId;
    const quantities = {};
    const needed = {};
    for (const [key, value] of Object.entries(body)) {
      if (key.startsWith('qty_')) {
        quantities[key.replace('qty_', '')] = value;
      }
      if (key.startsWith('needed_')) {
        needed[key.replace('needed_', '')] = value;
      }
    }
    await saveStoreChecklist(req.user.userId, checklistId, quantities, needed);
    res.json({ success: true });
  } catch (e) {
    console.error('[Manager] store-checklist save error', e);
    res.json({ success: false });
  }
});

// ─── Notification Monitor ──────────────────────────────────────────────────────

router.get('/notification-monitor', async (req, res) => {
  try {
    const stats = await getNotificationStats();
    const needingReminder = await getEmployeesNeedingReminder();
    const recentLogs = await getRecentNotificationLogs(50);
    const deliveryRate = await getDeliveryRate();

    res.render('manager/notification-monitor', {
      user: req.user,
      stats,
      needingReminder,
      recentLogs,
      deliveryRate
    });
  } catch (error) {
    console.error('[Manager] notification-monitor error:', error);
    res.render('manager/notification-monitor', {
      user: req.user,
      stats: [],
      needingReminder: [],
      recentLogs: [],
      deliveryRate: { total_sent: 0, total_viewed: 0, total_clicked: 0, view_rate: 0, click_rate: 0 }
    });
  }
});

// ─── Received Invoice (Shop Manager reports actual quantities received) ─────────

router.get('/received-invoice', async (req, res) => {
  try {
    const selectedDate = req.query.date || null;

    // If no date provided, show the list view only
    if (!selectedDate) {
      const recentInvoices = await getRecentInvoicesForManager(req.user.userId);
      return res.render('manager/received-invoice', {
        user: req.user,
        error: req.query.error || null,
        invoice: null,
        checklistPending: false,
        availableProducts: [],
        recentInvoices
      });
    }

    // "today" is a shortcut
    const dateParam = selectedDate === 'today' ? null : selectedDate;
    const result = await getOrCreateTodayInvoice(req.user.userId, dateParam);

    if (!result.success) {
      const recentInvoices = await getRecentInvoicesForManager(req.user.userId);
      return res.render('manager/received-invoice', {
        user: req.user,
        error: result.error,
        invoice: null,
        checklistPending: result.checklistPending || false,
        availableProducts: [],
        recentInvoices
      });
    }

    // Get template products for the emergency item picker
    let availableProducts = [];
    if (result.invoice && result.invoice.storeId) {
      const tplRes = await pool.query(
        `SELECT product_name FROM store_checklist_templates
         WHERE store_id = $1 AND is_active = true ORDER BY sort_order`,
        [result.invoice.storeId]
      );
      const existingNames = new Set((result.invoice.items || []).map(i => i.product_name.toLowerCase()));
      availableProducts = tplRes.rows
        .map(r => r.product_name)
        .filter(name => !existingNames.has(name.toLowerCase()));
    }

    const recentInvoices = await getRecentInvoicesForManager(req.user.userId);

    res.render('manager/received-invoice', {
      user: req.user,
      error: req.query.error || null,
      invoice: result.invoice,
      checklistPending: false,
      availableProducts,
      recentInvoices
    });
  } catch (e) {
    console.error('[Manager] received-invoice error', e);
    res.render('manager/received-invoice', {
      user: req.user,
      error: 'Failed to load invoice',
      invoice: null,
      checklistPending: false,
      availableProducts: [],
      recentInvoices: []
    });
  }
});

router.post('/received-invoice/add-item', notifyOnSuccess('invoice:updated', ['operation_manager', 'receiving_manager']), async (req, res) => {
  try {
    const { invoiceId, productName } = req.body;

    if (!productName || !productName.trim()) {
      return res.redirect(`/manager/received-invoice?error=${encodeURIComponent('Product name is required')}`);
    }

    const result = await addInvoiceItem(req.user.userId, invoiceId, productName.trim());
    if (!result.success) {
      return res.redirect(`/manager/received-invoice?error=${encodeURIComponent(result.error)}`);
    }

    // Redirect back to the same invoice, keeping its exact date.
    const invRes = await pool.query(`SELECT invoice_date FROM received_invoices WHERE id = $1`, [invoiceId]);
    const dateStr = invRes.rows[0] ? toDateOnly(invRes.rows[0].invoice_date) : 'today';

    res.redirect(`/manager/received-invoice?date=${dateStr}`);
  } catch (e) {
    console.error('[Manager] add invoice item error', e);
    res.redirect(`/manager/received-invoice?error=${encodeURIComponent('Failed to add item')}`);
  }
});

router.post('/received-invoice/submit', async (req, res) => {
  try {
    const { invoiceId, generalNotes } = req.body;
    
    // Determine which items were selected via checkboxes
    const selectedItems = new Set();
    for (const key in req.body) {
      if (key.startsWith('selected_') && req.body[key] === '1') {
        selectedItems.add(key.replace('selected_', ''));
      }
    }

    // Build items array only for selected items
    const items = [];
    for (const key in req.body) {
      if (key.startsWith('quantity_')) {
        const itemId = key.replace('quantity_', '');
        if (selectedItems.has(itemId)) {
          items.push({
            itemId,
            quantityReceived: req.body[`quantity_${itemId}`] || '',
            itemNotes: req.body[`notes_${itemId}`] || ''
          });
        } else {
          // Unselected items get quantity cleared (won't appear in invoice)
          items.push({
            itemId,
            quantityReceived: '0',
            itemNotes: 'NOT SELECTED'
          });
        }
      }
    }

    const result = await submitReceivedInvoice(req.user.userId, invoiceId, items, generalNotes);
    if (!result.success) {
      return res.redirect('/manager/received-invoice?error=' + encodeURIComponent(result.error));
    }

    // Nudge operations + payroll invoice lists
    broadcast('invoice:submitted', {
      roles: ['operation_manager', 'receiving_manager'],
      data: { message: 'New invoice submitted' }
    });
    notifyFromUser(req.user.userId, {
      roles: ['operation_manager', 'receiving_manager'],
      title: a => `New invoice – ${a.storeName}`,
      message: a => `${a.storeName} submitted a received invoice.`,
      urlByRole: { operation_manager: '/operation-manager/invoices', receiving_manager: '/receiving-manager/received-invoices' }
    });

    res.redirect('/manager/received-invoice?success=1');
  } catch (e) {
    console.error('[Manager] submit invoice error', e);
    res.redirect('/manager/received-invoice');
  }
});

// Reopen a submitted invoice (reverts to draft and re-syncs from checklist)
router.post('/received-invoice/reopen', notifyOnSuccess('invoice:updated', ['operation_manager', 'receiving_manager']), async (req, res) => {
  try {
    const { invoiceId } = req.body;

    // Verify invoice belongs to manager's store
    const checkRes = await pool.query(
      `SELECT ri.id, ri.status
       FROM received_invoices ri
       JOIN store_manager_assignments sma ON sma.store_id = ri.store_id
       WHERE ri.id = $1 AND sma.manager_id = $2`,
      [invoiceId, req.user.userId]
    );

    if (checkRes.rows.length === 0) {
      return res.redirect('/manager/received-invoice?error=' + encodeURIComponent('Invoice not found'));
    }

    // Revert status back to draft — the getOrCreateTodayInvoice will re-sync items from checklist
    await pool.query(
      `UPDATE received_invoices SET status = 'draft', submitted_at = NULL WHERE id = $1`,
      [invoiceId]
    );

    res.redirect('/manager/received-invoice');
  } catch (e) {
    console.error('[Manager] reopen invoice error', e);
    res.redirect('/manager/received-invoice?error=' + encodeURIComponent('Failed to reopen invoice'));
  }
});

// Auto-save a single invoice item quantity (inline edit)
router.post('/received-invoice/update-item', notifyOnSuccess('invoice:updated', ['operation_manager', 'receiving_manager']), async (req, res) => {
  try {
    const { invoiceId, itemId, quantityReceived } = req.body;
    if (!invoiceId || !itemId) return res.json({ success: false });

    // Verify invoice belongs to this manager's store and is draft
    const checkRes = await pool.query(
      `SELECT ri.id FROM received_invoices ri
       JOIN store_manager_assignments sma ON sma.store_id = ri.store_id
       WHERE ri.id = $1 AND sma.manager_id = $2 AND ri.status = 'draft'`,
      [invoiceId, req.user.userId]
    );
    if (checkRes.rows.length === 0) return res.json({ success: false });

    await pool.query(
      `UPDATE received_invoice_items SET quantity_received = $1 WHERE id = $2 AND invoice_id = $3`,
      [quantityReceived || '0', itemId, invoiceId]
    );
    res.json({ success: true });
  } catch (e) {
    console.error('[Manager] invoice update-item error', e);
    res.json({ success: false });
  }
});

// Download draft invoice as PDF — works for both draft and submitted invoices
router.get('/received-invoice/download-draft', async (req, res) => {
  try {
    const { invoiceId } = req.query;
    if (!invoiceId) return res.status(400).send('Missing invoiceId');

    const { generateInvoicePdf } = require('../services/invoicePdfService');

    // Verify the invoice belongs to this manager's store
    const checkRes = await pool.query(
      `SELECT ri.id, ri.invoice_date, ri.status, ri.notes,
              s.name AS store_name,
              u.first_name, u.last_name
       FROM received_invoices ri
       JOIN stores s ON s.id = ri.store_id
       JOIN users u ON u.id = ri.submitted_by
       JOIN store_manager_assignments sma ON sma.store_id = ri.store_id
       WHERE ri.id = $1 AND sma.manager_id = $2`,
      [invoiceId, req.user.userId]
    );

    if (checkRes.rows.length === 0) return res.status(404).send('Invoice not found');

    const invoice = checkRes.rows[0];

    // Fetch all items — include emergency items even at qty=0
    const itemsRes = await pool.query(
      `SELECT id, product_name, quantity_ordered, quantity_received, unit_price, item_notes, is_emergency
       FROM received_invoice_items
       WHERE invoice_id = $1
       ORDER BY sort_order`,
      [invoiceId]
    );
    invoice.items = itemsRes.rows;

    const invoiceDate = toDateOnly(invoice.invoice_date);
    const filename = `invoice_${(invoice.store_name || 'store').replace(/\s+/g, '_')}_${invoiceDate}.pdf`;

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const pdfStream = generateInvoicePdf(invoice);
    pdfStream.pipe(res);
  } catch (e) {
    console.error('[Manager] invoice draft PDF download error', e);
    res.status(500).send('Failed to generate PDF');
  }
});

// Download invoice as PDF (shop manager copy)
router.get('/received-invoice/download', async (req, res) => {
  try {
    const { getInvoiceDetail } = require('../services/receivedInvoiceService');
    const { generateInvoicePdf } = require('../services/invoicePdfService');

    // Get the manager's current invoice
    const storeRes = await pool.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [req.user.userId]
    );
    if (storeRes.rows.length === 0) return res.status(404).send('No store');

    const invoiceRes = await pool.query(
      `SELECT id FROM received_invoices WHERE store_id = $1 AND status = 'submitted' ORDER BY submitted_at DESC LIMIT 1`,
      [storeRes.rows[0].store_id]
    );
    if (invoiceRes.rows.length === 0) return res.status(404).send('No submitted invoice found');

    const result = await getInvoiceDetail(invoiceRes.rows[0].id);
    if (!result.success) return res.status(404).send('Invoice not found');

    const invoice = result.invoice;
    const filename = `invoice_${(invoice.store_name || 'store').replace(/\s+/g, '_')}_${invoice.invoice_date}.pdf`;

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const pdfStream = generateInvoicePdf(invoice);
    pdfStream.pipe(res);
  } catch (e) {
    console.error('[Manager] invoice PDF download error', e);
    res.status(500).send('Failed to generate PDF');
  }
});

// ─── Cash (part of the Sales Report day: amount + photos for payroll) ──────────

// The old Cash Report page now lives on the Sales Report
router.get('/cash', (req, res) => res.redirect('/manager/investor-reports'));

// Cash is sent with the rest of the day from the Sales Report (POST /investor-reports/save)

// ─── Maintenance Reports ────────────────────────────────────────────────────────

const maintenanceStorage = multer.diskStorage({
  destination: path.join(__dirname, '../../public/uploads/maintenance'),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    cb(null, 'maint-' + uniqueSuffix + ext);
  }
});
const maintenanceUpload = multer({
  storage: maintenanceStorage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB to allow videos
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) cb(null, true);
    else cb(new Error('Only image or video files are allowed'), false);
  }
});

router.get('/maintenance', async (req, res) => {
  try {
    const result = await getManagerMaintenanceReports(req.user.userId);
    res.render('manager/maintenance', {
      user: req.user,
      reports: result.success ? result.reports : [],
      error: result.success ? (req.query.error || null) : result.error,
      success: req.query.success === '1'
    });
  } catch (e) {
    console.error('[Manager] maintenance page error', e);
    res.render('manager/maintenance', { user: req.user, reports: [], error: 'Failed to load page', success: false });
  }
});

router.post('/maintenance/submit', maintenanceUpload.array('media', 10), async (req, res) => {
  try {
    const { description } = req.body;
    if (!description || !description.trim()) {
      return res.redirect('/manager/maintenance?error=' + encodeURIComponent('Please enter a description'));
    }
    const allFiles = req.files || [];
    const photos = allFiles.filter(f => f.mimetype.startsWith('image/'));
    const videos = allFiles.filter(f => f.mimetype.startsWith('video/'));
    const result = await createMaintenanceReport(req.user.userId, description.trim(), photos, videos);
    if (!result.success) {
      return res.redirect('/manager/maintenance?error=' + encodeURIComponent(result.error));
    }

    // Nudge the operations maintenance list
    broadcast('maintenance:submitted', {
      roles: ['operation_manager'],
      data: { message: 'New maintenance report' }
    });
    const issue = description.trim();
    notifyFromUser(req.user.userId, {
      roles: ['operation_manager'],
      title: a => `New maintenance report – ${a.storeName}`,
      message: issue.length > 90 ? issue.slice(0, 87) + '…' : issue,
      urlByRole: { operation_manager: '/operation-manager/maintenance' }
    });

    res.redirect('/manager/maintenance?success=1');
  } catch (e) {
    console.error('[Manager] maintenance submit error', e);
    res.redirect('/manager/maintenance?error=' + encodeURIComponent('Failed to submit'));
  }
});

// ─── Shift Timing (this store's standard shift times) ───────────────────────────

router.get('/shift-timing', async (req, res) => {
  const storeId = await managerStoreId(req.user.userId);
  res.render('manager/shift-timing', {
    user: req.user,
    hasStore: !!storeId,
    shifts: await getStoreShifts(storeId),
    error: req.query.error || null,
    success: req.query.success || null
  });
});

router.post('/shift-timing', notifyOnSuccess('roster:updated', ['employee', 'store_manager']), async (req, res) => {
  const storeId = await managerStoreId(req.user.userId);
  if (!storeId) return res.redirect('/manager/shift-timing?error=' + encodeURIComponent('No store assignment'));
  const result = await saveStoreShifts(storeId, req.body.times || {}, req.user.userId);
  if (!result.success) return res.redirect('/manager/shift-timing?error=' + encodeURIComponent(result.error));
  res.redirect('/manager/shift-timing?success=saved');
});

router.post('/shift-timing/reset', notifyOnSuccess('roster:updated', ['employee', 'store_manager']), async (req, res) => {
  const storeId = await managerStoreId(req.user.userId);
  if (!storeId) return res.redirect('/manager/shift-timing?error=' + encodeURIComponent('No store assignment'));
  await resetStoreShifts(storeId);
  res.redirect('/manager/shift-timing?success=reset');
});

// ─── Shop Expenses ──────────────────────────────────────────────────────────────

const EXPENSE_UPLOAD_DIR = path.join(__dirname, '../../public/uploads/expenses');
const expenseUpload = multer({
  storage: multer.diskStorage({
    destination: EXPENSE_UPLOAD_DIR,
    filename: (req, file, cb) => {
      const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
      cb(null, 'expense-' + uniqueSuffix + path.extname(file.originalname));
    }
  }),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB per receipt photo
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed'), false);
  }
});

router.get('/expenses', async (req, res) => {
  const result = await getManagerExpenses(req.user.userId);
  res.render('manager/expenses', {
    user: req.user,
    categories: EXPENSE_CATEGORIES,
    storeName: result.storeName || '',
    months: result.months || [],
    thisMonth: result.thisMonth || null,
    today: new Date().toLocaleDateString('en-CA'),
    error: result.success ? (req.query.error || null) : result.error,
    success: req.query.success || null
  });
});

router.post('/expenses/submit', expenseUpload.array('receipts', 5),
  notifyOnSuccess('expense:submitted', ['receiving_manager', 'investor'], 'New shop expense', req => {
    const amount = parseFloat(req.body.amount) || 0;
    const what = String(req.body.description || '').trim();
    return {
      roles: ['receiving_manager'],
      title: a => `New shop expense – ${a.storeName}`,
      message: `$${amount.toFixed(2)} – ${what.length > 80 ? what.slice(0, 77) + '…' : what}`,
      urlByRole: { receiving_manager: '/receiving-manager/expenses' }
    };
  }),
  async (req, res) => {
    const result = await createExpense(req.user.userId, req.body, req.files);
    if (!result.success) {
      return res.redirect('/manager/expenses?error=' + encodeURIComponent(result.error));
    }
    res.redirect('/manager/expenses?success=added');
  });

router.post('/expenses/:id/delete', notifyOnSuccess('expense:updated', ['receiving_manager', 'investor']), async (req, res) => {
  const result = await deleteExpense(req.user.userId, req.params.id);
  if (!result.success) {
    return res.redirect('/manager/expenses?error=' + encodeURIComponent(result.error));
  }
  result.files.forEach(name => {
    fs.unlink(path.join(EXPENSE_UPLOAD_DIR, path.basename(name)), () => {});
  });
  res.redirect('/manager/expenses?success=deleted');
});

// ─── Investor Reports (EFTPOS / Uber / DoorDash totals for the shop's investor) ─

// day = the day in the form; view/date = the week or month being looked at
router.get('/investor-reports', async (req, res) => {
  const day = investor.isYmd(req.query.day) && req.query.day <= investor.today() ? req.query.day : investor.today();
  try {
    const store = await investor.managerStore(req.user.userId);
    if (!store) throw new Error('No store assignment');
    const view = req.query.view === 'month' ? 'month' : 'week';
    const [entries, data, dayCash] = await Promise.all([
      investor.getDayEntries(req.user.userId, day),
      investor.getInvestorView(store.id, view, req.query.date || day),
      investor.getDayCash(store.id, day)
    ]);
    res.render('manager/investor-reports', {
      user: req.user, sources: investor.SOURCES, storeName: store.name, today: investor.today(),
      day, entries, data, dayCash, error: req.query.error || null, success: req.query.success || null
    });
  } catch (e) {
    console.error('[Manager] investor reports error', e);
    res.render('manager/investor-reports', {
      user: req.user, sources: investor.SOURCES, storeName: '', today: investor.today(),
      day, entries: {}, data: null, dayCash: null, error: 'Failed to load. Please try again.', success: null
    });
  }
});

const INVESTOR_NOTIFY = notifyOnSuccess('investor:updated', ['investor', 'store_manager', 'receiving_manager']);
const backToDay = (req, extra) => {
  const day = investor.isYmd(req.body && req.body.date) ? req.body.date : (req.query.day || '');
  return '/manager/investor-reports?' + (day ? 'day=' + day + '&' : '') + extra;
};

// The whole day in one go: cash (amount + photos), EFTPOS, Uber and DoorDash.
// Everything is checked first, so a mistake anywhere saves nothing.
router.post('/investor-reports/save', investorFiles.uploadSalesDay(investor.SOURCES.map(s => s.key)), INVESTOR_NOTIFY,
  async (req, res) => {
    const fail = msg => res.redirect(backToDay(req, 'error=' + encodeURIComponent(msg)));
    const dropUploads = async (extra = []) => {
      const uploaded = Object.values(req.filesBySource || {}).map(f => f.filename);
      (await investor.unusedFiles([...uploaded, ...extra])).forEach(investorFiles.removeFile);
    };
    try {
      if (req.uploadError) return fail(req.uploadError);
      const day = req.body.date;
      if (!investor.isYmd(day)) { await dropUploads(); return fail('Choose the date'); }
      if (day > investor.today()) { await dropUploads(); return fail("You can't enter a day that hasn't happened yet"); }
      const store = await investor.managerStore(req.user.userId);
      if (!store) { await dropUploads(); return fail('Your login is not linked to a shop'); }

      // Cash: once per day, with at least one photo
      const cashText = String(req.body.cash == null ? '' : req.body.cash).trim();
      const photos = req.cashPhotos || [];
      let cashAmount = null;
      if (cashText !== '' || photos.length) {
        const dayCash = await investor.getDayCash(store.id, day);
        if (dayCash.items.length) { await dropUploads(); return fail('Cash for this day has already been sent'); }
        cashAmount = Number(cashText);
        if (cashText === '' || isNaN(cashAmount) || cashAmount < 0) { await dropUploads(); return fail('Enter the cash amount'); }
        if (!photos.length) { await dropUploads(); return fail('Add at least one photo of the cash'); }
      }

      const anySource = investor.SOURCES.some(s => String(req.body[s.key] == null ? '' : req.body[s.key]).trim() !== '' || req.filesBySource[s.key]);
      if (!anySource && cashAmount === null) return fail('Enter at least one amount');

      if (anySource) {
        const result = await investor.saveDay(req.user.userId, req.body, req.filesBySource);
        await dropUploads(result.oldFiles || []);
        if (!result.success) return fail(result.error);
      }

      if (cashAmount !== null) {
        const r = await createCashSubmission(req.user.userId, cashAmount, req.body.cash_notes, photos, day);
        if (!r.success) return fail(anySource ? `Totals saved, but the cash report failed: ${r.error}` : r.error);
        broadcast('cash:submitted', {
          roles: ['receiving_manager', 'operation_manager', 'investor'],
          data: { message: 'New cash report received' }
        });
        notifyFromUser(req.user.userId, {
          roles: ['receiving_manager', 'operation_manager'],
          title: a => `New cash report – ${a.storeName}`,
          message: a => `${a.storeName} submitted a cash report of $${cashAmount.toFixed(2)}.`,
          urlByRole: { receiving_manager: '/receiving-manager/investor-reports', operation_manager: '/operation-manager/cash' }
        });
      }
      res.redirect(backToDay(req, 'success=saved'));
    } catch (e) {
      console.error('[Manager] sales report save error', e);
      fail('Failed to send. Please try again.');
    }
  });

router.post('/investor-reports/:id/delete', INVESTOR_NOTIFY, async (req, res) => {
  const result = await investor.deleteReport(req.user.userId, req.params.id);
  if (!result.success) return res.redirect(backToDay(req, 'error=' + encodeURIComponent(result.error)));
  investorFiles.removeFile(result.file);
  res.redirect(backToDay(req, 'success=deleted'));
});

router.post('/investor-reports/:id/remove-file', INVESTOR_NOTIFY, async (req, res) => {
  const result = await investor.removeReportFile(req.user.userId, req.params.id);
  if (!result.success) return res.redirect(backToDay(req, 'error=' + encodeURIComponent(result.error)));
  investorFiles.removeFile(result.file);
  res.redirect(backToDay(req, 'success=file-removed'));
});

router.get('/investor-reports/:id/file', investorFiles.sendReportFile);

// ─── Temporary Store Assignments ─────────────────────────────────────────────

// View temporary assignments page
router.get('/temporary-assignments', async (req, res) => {
  try {
    const [incoming, outgoing, employees, existingShifts] = await Promise.all([
      getIncomingAssignments(req.user.userId),
      getOutgoingAssignments(req.user.userId),
      getAvailableEmployees(req.user.userId),
      // Shift rows that already exist (booked at least once) in the next 2 weeks
      pool.query(
        `SELECT s.start_time, s.end_time, s.capacity,
                COUNT(sb.id) FILTER (WHERE sb.booking_status IN ('pending','confirmed')) AS current_bookings
         FROM shifts s
         LEFT JOIN shift_bookings sb ON sb.shift_id = s.id
         WHERE s.store_id = (SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1)
         AND s.start_time > NOW()
         AND s.start_time < NOW() + INTERVAL '15 days'
         GROUP BY s.id`,
        [req.user.userId]
      )
    ]);

    // Every standard shift slot for the next 14 days, minus ones already full.
    // Slots nobody has booked yet have no shift row; it's created on assign.
    const existingBySlot = {};
    existingShifts.rows.forEach(s => {
      existingBySlot[`${new Date(s.start_time).getTime()}-${new Date(s.end_time).getTime()}`] = s;
    });
    const shiftMap = await getShiftMap(await managerStoreId(req.user.userId));
    const now = new Date();
    const shifts = [];
    for (let i = 0; i < 14; i++) {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
      Object.entries(shiftMap).forEach(([code, st]) => {
        const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), st.startH, st.startM, 0);
        const end = new Date(date.getFullYear(), date.getMonth(), date.getDate(), st.endH, st.endM, 0);
        if (start <= now) return;
        const existing = existingBySlot[`${start.getTime()}-${end.getTime()}`];
        const capacity = existing ? existing.capacity : 5;
        const booked = existing ? Number(existing.current_bookings) : 0;
        if (booked >= capacity) return;
        shifts.push({ id: `${toYmd(date)}|${code}`, start_time: start, end_time: end, capacity, current_bookings: booked });
      });
    }
    shifts.sort((a, b) => a.start_time - b.start_time || a.end_time - b.end_time);

    const lastDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 13);
    res.render('manager/temporary-assignments', {
      user: req.user,
      incoming,
      outgoing,
      employees,
      shifts,
      shiftTypes: Object.values(shiftMap),
      weekOptions: temporaryWeekOptions(),
      customDayMin: toYmd(now),
      customDayMax: toYmd(lastDay),
      error: req.query.error || null,
      success: req.query.success || null
    });
  } catch (e) {
    console.error('[Manager] temporary-assignments page error', e);
    res.render('manager/temporary-assignments', {
      user: req.user,
      incoming: [],
      outgoing: [],
      employees: [],
      shifts: [],
      shiftTypes: [],
      weekOptions: [],
      error: 'Failed to load page',
      success: null
    });
  }
});

// API: Get shifts from a specific store for temporary assignment
router.get('/api/temporary-assignments/shifts/:storeId', async (req, res) => {
  try {
    const { storeId } = req.params;
    
    const result = await pool.query(
      `SELECT s.id, s.start_time, s.end_time, s.store_location, s.capacity,
              COUNT(sb.id) FILTER (WHERE sb.booking_status IN ('pending','confirmed')) AS current_bookings,
              st.name AS store_name
       FROM shifts s
       JOIN stores st ON s.store_id = st.id
       LEFT JOIN shift_bookings sb ON sb.shift_id = s.id
       WHERE s.store_id = $1
       AND s.start_time > NOW()
       AND s.start_time < NOW() + INTERVAL '14 days'
       GROUP BY s.id, st.name
       HAVING COUNT(sb.id) FILTER (WHERE sb.booking_status IN ('pending','confirmed')) < s.capacity
       ORDER BY s.start_time ASC`,
      [storeId]
    );

    res.json({ success: true, shifts: result.rows });
  } catch (e) {
    console.error('[Manager] get shifts by store error', e);
    res.status(500).json({ success: false, error: 'Failed to fetch shifts' });
  }
});

// Create a temporary assignment
/**
 * Who/where/when of a temporary assignment, for notifying the employee's home store.
 * Looked up by assignment id, or by employee + shift right after creating it.
 */
async function temporaryAssignmentInfo({ assignmentId, employeeId, shiftId }) {
  const res = await pool.query(
    `SELECT t.from_store_id, t.to_store_id, t.employee_id, t.status,
            fs.name AS from_store, ts.name AS to_store,
            u.first_name, u.last_name, s.start_time, s.end_time
     FROM temporary_store_assignments t
     JOIN users u ON u.id = t.employee_id
     JOIN stores fs ON fs.id = t.from_store_id
     JOIN stores ts ON ts.id = t.to_store_id
     JOIN shifts s ON s.id = t.shift_id
     WHERE ${assignmentId ? 't.id = $1' : 't.employee_id = $1 AND t.shift_id = $2'}
     ORDER BY t.assigned_at DESC LIMIT 1`,
    assignmentId ? [assignmentId] : [employeeId, shiftId]
  );
  const r = res.rows[0];
  if (!r) return null;
  const time = d => new Date(d).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
  return {
    fromStoreId: r.from_store_id,
    toStoreId: r.to_store_id,
    employeeId: r.employee_id,
    status: r.status,
    fromStore: r.from_store,
    toStore: r.to_store,
    name: r.last_name ? `${r.first_name} ${r.last_name}` : r.first_name,
    day: new Date(r.start_time).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }),
    hours: `${time(r.start_time)}–${time(r.end_time)}`
  };
}

// ─── Temporary assignments for a whole week ──────────────────────────────────
// Each ticked day becomes its own request (and its own shift once approved);
// they share a batch_id so the week can be approved, declined or cancelled at once.

const WEEK_DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** The Mondays a week request can be for: this week, next week and the one after. */
function temporaryWeekOptions() {
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const fmt = d => d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
  return [0, 1, 2].map(i => {
    const start = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i * 7);
    const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
    const name = i === 0 ? 'This week' : i === 1 ? 'Next week' : 'Week after';
    return { value: toYmd(start), label: `${name} · ${fmt(start)} – ${fmt(end)}` };
  });
}

async function createTemporaryWeek(req, res, fail) {
  const { employeeId, notes, weekStart, weekShift, weekCustomStart, weekCustomEnd } = req.body;
  let days = req.body['days[]'] || req.body.days || [];
  if (!Array.isArray(days)) days = [days];
  days = [...new Set(days.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b);

  if (!employeeId) return fail('Choose an employee');
  if (!temporaryWeekOptions().some(o => o.value === weekStart)) return fail('Choose the week');
  if (!days.length) return fail('Tick at least one day');
  const storeId = await managerStoreId(req.user.userId);
  if (!storeId) return fail('Manager has no store assignment');

  // The shift for every day: a standard one, or custom times
  let startH, startM, endLabel, customStart, customEnd;
  if (weekShift === 'custom') {
    const s = HHMM.exec(weekCustomStart || ''), e = HHMM.exec(weekCustomEnd || '');
    if (!s || !e) return fail('Enter a start and end time for the custom shift');
    if (weekCustomEnd <= weekCustomStart) return fail('The custom shift must end after it starts');
    [startH, startM] = [+s[1], +s[2]];
    customStart = weekCustomStart; customEnd = weekCustomEnd;
    endLabel = `${weekCustomStart}–${weekCustomEnd}`;
  } else {
    const st = (await getShiftMap(storeId))[weekShift];
    if (!st) return fail('Choose a shift');
    [startH, startM] = [st.startH, st.startM];
    endLabel = `${st.name} ${st.start}–${st.end}`;
  }

  const [y, m, d] = weekStart.split('-').map(Number);
  const batchId = crypto.randomUUID();
  const created = [], skipped = [];
  let firstShiftId = null;
  for (const off of days) {
    const date = new Date(y, m - 1, d + off);
    const label = `${WEEK_DAY_NAMES[off]} ${date.getDate()}`;
    if (new Date(y, m - 1, d + off, startH, startM) <= new Date()) { skipped.push(`${label} (already passed)`); continue; }
    const shiftId = await findOrCreateStoreShift(storeId, toYmd(date), weekShift, customStart, customEnd);
    if (!shiftId) { skipped.push(`${label} (invalid shift)`); continue; }
    const r = await createTemporaryAssignment(req.user.userId, employeeId, shiftId, notes, batchId);
    if (r.success) { created.push(label); firstShiftId = firstShiftId || shiftId; }
    else skipped.push(`${label} (${r.sameDay ? 'already working that day' : r.error.toLowerCase()})`);
  }
  if (!created.length) return fail(`Nothing was requested: ${skipped.join(', ')}`);

  broadcast('temporary-assignment:created', { roles: ['store_manager'], data: { message: 'Temporary assignment created' } });
  broadcast('temporary-assignment:created', { roles: ['employee'] });

  const info = await temporaryAssignmentInfo({ employeeId, shiftId: firstShiftId }).catch(() => null);
  const span = created.length === 1 ? created[0] : `${created[0]} – ${created[created.length - 1]}`;
  if (info) {
    notifyStaff({
      roles: ['store_manager'],
      storeId: info.fromStoreId,
      exceptUserId: req.user.userId,
      title: `Temporary staff request – ${info.fromStore}`,
      message: `${info.toStore} is asking for ${info.name} for ${created.length} day${created.length > 1 ? 's' : ''} (${span}), ${endLabel}. Approve or decline.`,
      urlByRole: { store_manager: '/manager/temporary-assignments' }
    });
  }
  res.redirect('/manager/temporary-assignments?success=' + encodeURIComponent(
    `Request sent for ${created.length} day${created.length > 1 ? 's' : ''} (${created.join(', ')})` +
    `${info ? ` to ${info.fromStore}'s manager` : ''}.` + (skipped.length ? ` Not requested: ${skipped.join(', ')}.` : '')));
}

// Approve, decline or cancel every remaining day of a week request
router.post('/temporary-assignments/batch/:batchId/:action', async (req, res) => {
  const back = (key, msg) => res.redirect(`/manager/temporary-assignments?${key}=` + encodeURIComponent(msg));
  try {
    const { batchId, action } = req.params;
    if (!/^[0-9a-f-]{36}$/i.test(batchId) || !['approve', 'decline', 'cancel'].includes(action)) return back('error', 'Request not found');

    const itemsRes = await pool.query(
      `SELECT ta.id, ta.status, s.start_time, sb.booking_status
       FROM temporary_store_assignments ta
       JOIN shifts s ON s.id = ta.shift_id
       LEFT JOIN shift_bookings sb ON sb.id = ta.shift_booking_id
       WHERE ta.batch_id = $1 ORDER BY s.start_time`,
      [batchId]
    );
    const now = new Date();
    const targets = itemsRes.rows.filter(r => new Date(r.start_time) > now && (action === 'cancel'
      ? r.status !== 'declined' && r.booking_status !== 'completed'
      : r.status === 'pending'));
    if (!targets.length) return back('error', 'Nothing left to ' + action + ' in this week');

    const info = await temporaryAssignmentInfo({ assignmentId: targets[0].id }).catch(() => null);
    const fn = { approve: approveTemporaryAssignment, decline: declineTemporaryAssignment, cancel: cancelTemporaryAssignment }[action];
    const done = [], failed = [];
    for (const t of targets) {
      const day = new Date(t.start_time).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric' });
      const r = await fn(req.user.userId, t.id);
      if (r.success) done.push(day); else failed.push(`${day} (${r.error})`);
    }
    if (!done.length) return back('error', `Nothing changed: ${failed.join(', ')}`);

    const topic = action === 'approve' ? 'temporary-assignment:created' : 'temporary-assignment:cancelled';
    broadcast(topic, { roles: ['store_manager'], data: { message: `Temporary staff ${action}d` } });
    broadcast(topic, { roles: ['employee'] });

    const days = `${done.length} day${done.length > 1 ? 's' : ''} (${done.join(', ')})`;
    if (info) {
      if (action === 'approve') {
        notifyStaff({ roles: ['store_manager'], storeId: info.toStoreId,
          title: `Temporary staff approved – ${info.toStore}`,
          message: `${info.name} from ${info.fromStore} will work ${days}, ${info.hours}.`,
          urlByRole: { store_manager: '/manager/temporary-assignments' } });
        sendPushNotification(info.employeeId, {
          title: `Temporary shifts at ${info.toStore}`,
          message: `You're working at ${info.toStore} on ${done.join(', ')}, ${info.hours}. See My Roster.`,
          data: { url: '/employee/my-roster' }
        }).catch(e => console.error('[Manager] temp week employee notify failed', e.message));
      } else if (action === 'decline') {
        notifyStaff({ roles: ['store_manager'], storeId: info.toStoreId,
          title: `Temporary staff declined – ${info.toStore}`,
          message: `${info.fromStore} declined ${info.name} for ${days}.`,
          urlByRole: { store_manager: '/manager/temporary-assignments' } });
      } else {
        notifyStaff({ roles: ['store_manager'], storeId: info.fromStoreId, exceptUserId: req.user.userId,
          title: `Temporary staff cancelled – ${info.fromStore}`,
          message: `${info.name} is no longer working at ${info.toStore} on ${done.join(', ')}.`,
          urlByRole: { store_manager: '/manager/temporary-assignments' } });
      }
    }
    const verb = { approve: 'Approved', decline: 'Declined', cancel: 'Cancelled' }[action];
    back(failed.length ? 'error' : 'success', `${verb} ${days}.` + (failed.length ? ` Not ${action}d: ${failed.join(', ')}.` : ''));
  } catch (e) {
    console.error('[Manager] temporary week action error', e);
    back('error', 'Failed to update the week');
  }
});

router.post('/temporary-assignments/create', async (req, res) => {
  try {
    const { employeeId, notes, shiftMode, customDate, customStart, customEnd } = req.body;
    let { shiftId } = req.body;
    const fail = (msg) => res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent(msg));

    if (shiftMode === 'week') return createTemporaryWeek(req, res, fail);

    // Custom time: a day in the next 14 days with a start and end time
    if (shiftMode === 'custom') {
      if (!customDate || !customStart || !customEnd) return fail('Choose a day, start time and end time for the custom shift');
      if (customEnd <= customStart) return fail('The custom shift must end after it starts');
      const [cy, cm, cd] = customDate.split('-').map(Number);
      const [sh, sm] = customStart.split(':').map(Number);
      const start = new Date(cy, cm - 1, cd, sh, sm, 0);
      const latest = new Date(); latest.setDate(latest.getDate() + 14);
      if (!(start > new Date())) return fail('The custom shift must start in the future');
      if (start > latest) return fail('Custom shifts can be at most 14 days ahead');
      shiftId = `${customDate}|custom|${customStart}|${customEnd}`;
    }

    if (!employeeId || !shiftId) {
      return fail('Choose an employee and a shift');
    }

    // Slots are sent as "YYYY-MM-DD|shiftType" (or "YYYY-MM-DD|custom|HH:MM|HH:MM");
    // resolve to a shift row at the manager's store
    if (shiftId.includes('|')) {
      const [day, shiftType, slotStart, slotEnd] = shiftId.split('|');
      const storeRes = await pool.query(
        `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
        [req.user.userId]
      );
      if (storeRes.rows.length === 0) {
        return res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent('Manager has no store assignment'));
      }
      shiftId = await findOrCreateStoreShift(storeRes.rows[0].store_id, day, shiftType, slotStart, slotEnd);
      if (!shiftId) {
        return res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent('Invalid shift'));
      }
    }

    const result = await createTemporaryAssignment(req.user.userId, employeeId, shiftId, notes);

    if (!result.success) {
      return res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent(result.error));
    }

    // Broadcast to both stores that assignment was created
    broadcast('temporary-assignment:created', {
      roles: ['store_manager'],
      data: { message: 'Temporary assignment created' }
    });
    // Employees' rosters refresh quietly (no toast for everyone)
    broadcast('temporary-assignment:created', { roles: ['employee'] });

    const info = await temporaryAssignmentInfo({ employeeId, shiftId }).catch(() => null);
    if (info) {
      notifyStaff({
        roles: ['store_manager'],
        storeId: info.fromStoreId,
        exceptUserId: req.user.userId,
        title: `Temporary staff request – ${info.fromStore}`,
        message: `${info.toStore} is asking for ${info.name} on ${info.day}, ${info.hours}. Approve or decline.`,
        urlByRole: { store_manager: '/manager/temporary-assignments' }
      });
    }

    res.redirect('/manager/temporary-assignments?success=' + encodeURIComponent(
      `Request sent${info ? ` to ${info.fromStore}'s manager` : ''}. It becomes a shift once they approve it.`));
  } catch (e) {
    console.error('[Manager] create temporary assignment error', e);
    res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent('Failed to create assignment'));
  }
});

// Approve a request for one of this store's employees: it becomes a booked shift
router.post('/temporary-assignments/:assignmentId/approve', async (req, res) => {
  try {
    const { assignmentId } = req.params;
    const result = await approveTemporaryAssignment(req.user.userId, assignmentId);
    if (!result.success) {
      return res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent(result.error));
    }
    broadcast('temporary-assignment:created', { roles: ['store_manager'], data: { message: 'Temporary staff approved' } });
    broadcast('temporary-assignment:created', { roles: ['employee'] });

    const info = await temporaryAssignmentInfo({ assignmentId }).catch(() => null);
    if (info) {
      notifyStaff({
        roles: ['store_manager'],
        storeId: info.toStoreId,
        title: `Temporary staff approved – ${info.toStore}`,
        message: `${info.name} from ${info.fromStore} will work on ${info.day}, ${info.hours}.`,
        urlByRole: { store_manager: '/manager/temporary-assignments' }
      });
      sendPushNotification(info.employeeId, {
        title: `Temporary shift at ${info.toStore}`,
        message: `You're working at ${info.toStore} on ${info.day}, ${info.hours}. See My Roster.`,
        data: { url: '/employee/my-roster' }
      }).catch(e => console.error('[Manager] temp shift employee notify failed', e.message));
    }
    res.redirect('/manager/temporary-assignments?success=' + encodeURIComponent(
      info ? `Approved: ${info.name} will work at ${info.toStore} on ${info.day}` : 'Request approved'));
  } catch (e) {
    console.error('[Manager] approve temporary assignment error', e);
    res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent('Failed to approve request'));
  }
});

// Decline a request for one of this store's employees
router.post('/temporary-assignments/:assignmentId/decline', async (req, res) => {
  try {
    const { assignmentId } = req.params;
    const result = await declineTemporaryAssignment(req.user.userId, assignmentId);
    if (!result.success) {
      return res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent(result.error));
    }
    broadcast('temporary-assignment:cancelled', { roles: ['store_manager'], data: { message: 'Temporary staff request declined' } });

    const info = await temporaryAssignmentInfo({ assignmentId }).catch(() => null);
    if (info) {
      notifyStaff({
        roles: ['store_manager'],
        storeId: info.toStoreId,
        title: `Temporary staff declined – ${info.toStore}`,
        message: `${info.fromStore} declined ${info.name} for ${info.day}, ${info.hours}.`,
        urlByRole: { store_manager: '/manager/temporary-assignments' }
      });
    }
    res.redirect('/manager/temporary-assignments?success=' + encodeURIComponent('Request declined'));
  } catch (e) {
    console.error('[Manager] decline temporary assignment error', e);
    res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent('Failed to decline request'));
  }
});

// Cancel a temporary assignment
router.post('/temporary-assignments/cancel/:assignmentId', async (req, res) => {
  try {
    const { assignmentId } = req.params;
    const info = await temporaryAssignmentInfo({ assignmentId }).catch(() => null);
    const result = await cancelTemporaryAssignment(req.user.userId, assignmentId);

    if (!result.success) {
      return res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent(result.error));
    }

    broadcast('temporary-assignment:cancelled', {
      roles: ['store_manager'],
      data: { message: 'Temporary assignment cancelled' }
    });
    // Employees' rosters refresh quietly (no toast for everyone)
    broadcast('temporary-assignment:cancelled', { roles: ['employee'] });

    if (info) {
      notifyStaff({
        roles: ['store_manager'],
        storeId: info.fromStoreId,
        exceptUserId: req.user.userId,
        title: `Temporary staff cancelled – ${info.fromStore}`,
        message: `${info.name} is no longer working at ${info.toStore} on ${info.day}.`,
        urlByRole: { store_manager: '/manager/temporary-assignments' }
      });
    }

    res.redirect('/manager/temporary-assignments?success=' + encodeURIComponent('Assignment cancelled successfully'));
  } catch (e) {
    console.error('[Manager] cancel temporary assignment error', e);
    res.redirect('/manager/temporary-assignments?error=' + encodeURIComponent('Failed to cancel assignment'));
  }
});

module.exports = router;

