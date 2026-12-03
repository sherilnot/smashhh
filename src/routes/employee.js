const express = require('express');
const { requireAuth, roleGuard } = require('../middleware/auth');
const { getAvailableShifts, bookShift, cancelShift, getEmployeeShifts } = require('../services/shiftService');

const { savePushSubscription, removePushSubscription, getNotificationData } = require('../services/notificationService');
const { getVapidPublicKey, saveWebPushSubscription, removeWebPushSubscription, sendPushNotification } = require('../services/webPushService');
const { hasSubmittedThisWeek, recordSubmission, getSubmissionStatus } = require('../services/weeklySubmissionService');
const { saveNativeToken, removeNativeToken } = require('../services/apnsService');

const router = express.Router();

const { notifyOnSuccess } = require('../services/realtimeService');
const { notifyFromUser } = require('../services/staffNotifyService');
const { getShiftMap, getShiftMapForEmployee, getStoreShifts } = require('../services/shiftTimingService');

// Phone notifications to the store's managers about crew shift requests
const PUSH_SHIFT_REQUEST = {
  roles: ['store_manager'],
  title: a => `New shift request – ${a.storeName}`,
  message: a => `${a.name} requested a shift. Review it under Pending.`,
  urlByRole: { store_manager: '/manager/pending' }
};
const PUSH_SHIFT_CANCELLED = {
  roles: ['store_manager'],
  title: a => `Shift request cancelled – ${a.storeName}`,
  message: a => `${a.name} cancelled a shift request.`,
  urlByRole: { store_manager: '/manager/pending' }
};

router.use(requireAuth, roleGuard('employee'));

// Dashboard - shows the employee's own completed-shift wage entries and total
router.get('/dashboard', async (req, res) => {
  try {
    const { pool } = require('../config/database');

    // Current shift happening right now (live view)
    const currentRes = await pool.query(
      `SELECT s.start_time, s.end_time, s.store_location, sb.actual_clock_in
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       WHERE sb.employee_id = $1
         AND sb.booking_status IN ('confirmed', 'completed')
         AND s.start_time <= NOW()
         AND s.end_time >= NOW()
       LIMIT 1`,
      [req.user.userId]
    );

    // Next shift (for the countdown when not currently on shift)
    const nextRes = await pool.query(
      `SELECT s.start_time, s.end_time, s.store_location
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       WHERE sb.employee_id = $1
         AND sb.booking_status = 'confirmed'
         AND s.start_time > NOW()
       ORDER BY s.start_time ASC
       LIMIT 1`,
      [req.user.userId]
    );

    // Upcoming confirmed shifts
    const upcomingRes = await pool.query(
      `SELECT s.start_time, s.end_time, s.store_location
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       WHERE sb.employee_id = $1
         AND sb.booking_status = 'confirmed'
         AND s.start_time > NOW()
       ORDER BY s.start_time ASC
       LIMIT 5`,
      [req.user.userId]
    );

    // Hours + shift count for the current week (no wages shown)
    const statsRes = await pool.query(
      `SELECT COUNT(*) AS shift_count,
              COALESCE(SUM(
                EXTRACT(EPOCH FROM (
                  CASE WHEN sb.completed_at IS NOT NULL AND sb.completed_at < s.end_time
                       THEN sb.completed_at ELSE s.end_time END - s.start_time
                )) / 3600
              ), 0) AS total_hours
       FROM shift_bookings sb
       JOIN shifts s ON s.id = sb.shift_id
       WHERE sb.employee_id = $1
         AND sb.booking_status = 'completed'
         AND s.start_time >= date_trunc('week', NOW())`,
      [req.user.userId]
    );

    res.render('employee/dashboard', {
      user: req.user,
      currentShift: currentRes.rows[0] || null,
      nextShift: nextRes.rows[0] || null,
      upcomingShifts: upcomingRes.rows,
      weekStats: {
        shiftCount: parseInt(statsRes.rows[0].shift_count, 10) || 0,
        totalHours: Math.round((parseFloat(statsRes.rows[0].total_hours) || 0) * 10) / 10
      }
    });
  } catch (e) {
    console.error('[Employee] dashboard error', e);
    res.render('employee/dashboard', {
      user: req.user,
      currentShift: null,
      nextShift: null,
      upcomingShifts: [],
      weekStats: { shiftCount: 0, totalHours: 0 }
    });
  }
});

// Available shifts (next 7 days by default) — filtered to employee's assigned store
router.get('/shifts', async (req, res) => {
  const start = req.query.start ? new Date(req.query.start) : new Date();
  const end = req.query.end ? new Date(req.query.end) : new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  
  try {
    // Check submission status
    const submissionStatus = await getSubmissionStatus(req.user.userId);
    
    const shifts = await getAvailableShifts(start, end, req.user.userId);

    // Build next week's days for the booking form
    const now = new Date();
    const day = now.getDay();
    const diffToMonday = day === 0 ? 1 : 8 - day;
    const nextMonday = new Date(now);
    nextMonday.setDate(now.getDate() + diffToMonday);
    nextMonday.setHours(0, 0, 0, 0);

    const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const nextWeekDays = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(nextMonday);
      d.setDate(nextMonday.getDate() + i);
      nextWeekDays.push({
        label: dayNames[i],
        date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      });
    }

    // This store's standard shift times, e.g. { '11-1730': '11:00–5:30' }
    const shiftMap = await getShiftMapForEmployee(req.user.userId);
    const shiftTimes = Object.fromEntries(Object.values(shiftMap).map(t => [t.code, t.label.replace(' – ', '–')]));

    res.render('employee/shifts', { 
      shifts, 
      nextWeekDays,
      shiftTimes,
      submissionStatus,
      error: req.query.error || null,
      success: req.query.success || null
    });
  } catch (e) {
    console.error('[Employee] shifts error:', e);
    res.render('employee/shifts', { 
      shifts: [], 
      nextWeekDays: [],
      submissionStatus: { canSubmit: false, message: 'Error loading submission status' },
      error: req.query.error || 'Failed to load shifts',
      success: null
    });
  }
});

// Book weekly shifts (new grid form)
router.post('/book-weekly-shifts', async (req, res) => {
  try {
    console.log('[Employee] book-weekly-shifts received:', Object.keys(req.body).length, 'fields');
    
    const now = new Date();
    const currentDay = now.getDay();

    const { pool } = require('../config/database');
    
    // Get employee's store
    const storeRes = await pool.query(
      `SELECT sea.store_id, st.name FROM store_employee_assignments sea JOIN stores st ON st.id = sea.store_id WHERE sea.employee_id = $1 LIMIT 1`,
      [req.user.userId]
    );
    if (storeRes.rows.length === 0) {
      return res.redirect('/employee/shifts?error=' + encodeURIComponent('You are not assigned to a store'));
    }
    const storeId = storeRes.rows[0].store_id;
    const storeName = storeRes.rows[0].name;

    // Calculate next week bounds
    const day = now.getDay();
    const diffToMonday = day === 0 ? 1 : 8 - day;
    const nextMonday = new Date(now);
    nextMonday.setDate(now.getDate() + diffToMonday);
    nextMonday.setHours(0, 0, 0, 0);
    const nextSunday = new Date(nextMonday);
    nextSunday.setDate(nextMonday.getDate() + 6);
    nextSunday.setHours(23, 59, 59, 999);

    // Delete existing PENDING bookings for next week (allows re-submission)
    // Only delete pending ones — confirmed bookings (already approved by manager) stay
    await pool.query(
      `DELETE FROM shift_bookings
       WHERE employee_id = $1 AND booking_status = 'pending'
         AND shift_id IN (SELECT id FROM shifts WHERE store_id = $2 AND start_time >= $3 AND start_time <= $4)`,
      [req.user.userId, storeId, nextMonday, nextSunday]
    );

    const SHIFT_MAP = await getShiftMap(storeId); // this store's standard shift times

    let bookedCount = 0;
    const errors = [];

    // Process each day's selection
    for (const key in req.body) {
      if (key.startsWith('shift_')) {
        const date = key.replace('shift_', '');
        const shiftType = req.body[key];

        // Skip if "none" selected
        if (shiftType === 'none') continue;

        const [y, m, d2] = date.split('-').map(Number);
        let startTime, endTime;

        if (shiftType === 'custom') {
          const customStartKey = `custom_start_${date}`;
          const customEndKey = `custom_end_${date}`;
          const customStart = req.body[customStartKey];
          const customEnd = req.body[customEndKey];

          if (!customStart || !customEnd) {
            errors.push(`${date}: Custom shift requires both start and end times`);
            continue;
          }

          const [sh, sm] = customStart.split(':').map(Number);
          const [eh, em] = customEnd.split(':').map(Number);
          startTime = new Date(y, m - 1, d2, sh, sm, 0);
          endTime = new Date(y, m - 1, d2, eh, em, 0);
        } else {
          const st = SHIFT_MAP[shiftType];
          if (!st) {
            errors.push(`${date}: Invalid shift type`);
            continue;
          }
          startTime = new Date(y, m - 1, d2, st.startH, st.startM, 0);
          endTime = new Date(y, m - 1, d2, st.endH, st.endM, 0);
        }

        if (endTime <= startTime) {
          errors.push(`${date}: End time must be after start time`);
          continue;
        }

        // Find or create shift
        let shiftId;
        const existingShift = await pool.query(
          `SELECT id FROM shifts WHERE store_id = $1 AND start_time = $2 AND end_time = $3`,
          [storeId, startTime, endTime]
        );

        if (existingShift.rows.length > 0) {
          shiftId = existingShift.rows[0].id;
        } else {
          // Bug 7 fix: INSERT ... ON CONFLICT DO NOTHING relies on the unique
          // index on (store_id, start_time, end_time) to atomically avoid
          // creating a duplicate shift row when two requests race for the
          // same new time slot. If this insert loses the race, RETURNING
          // comes back empty and we fall back to selecting the row the
          // winning request just created.
          const newShift = await pool.query(
            `INSERT INTO shifts (start_time, end_time, store_location, capacity, store_id)
             VALUES ($1, $2, $3, 5, $4)
             ON CONFLICT (store_id, start_time, end_time) WHERE store_id IS NOT NULL DO NOTHING
             RETURNING id`,
            [startTime, endTime, storeName, storeId]
          );
          if (newShift.rows.length > 0) {
            shiftId = newShift.rows[0].id;
          } else {
            const winner = await pool.query(
              `SELECT id FROM shifts WHERE store_id = $1 AND start_time = $2 AND end_time = $3`,
              [storeId, startTime, endTime]
            );
            shiftId = winner.rows[0].id;
          }
        }

        // Check if already booked
        const existing = await pool.query(
          `SELECT id FROM shift_bookings WHERE employee_id = $1 AND shift_id = $2`,
          [req.user.userId, shiftId]
        );

        if (existing.rows.length === 0) {
          // Book the shift with pending status
          await pool.query(
            `INSERT INTO shift_bookings (shift_id, employee_id, booking_status) VALUES ($1, $2, 'pending')`,
            [shiftId, req.user.userId]
          );
          bookedCount++;
        }
      }
    }

    if (errors.length > 0) {
      return res.redirect('/employee/shifts?error=' + encodeURIComponent(errors.join('; ')));
    }

    if (bookedCount === 0) {
      return res.redirect('/employee/shifts?error=' + encodeURIComponent('No shifts were selected. Please select at least one shift (Morning, Evening, Full Day, or Custom) before submitting. Choose "No shift" only for days you\'re unavailable.'));
    }

    // Save each day's answer (including "No shift" days) so the manager's
    // roster can show who is and isn't available, separate from bookings
    let availableDays = 0;
    for (const key in req.body) {
      if (!key.startsWith('shift_')) continue;
      const date = key.replace('shift_', '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const code = req.body[key];
      const available = code !== 'none';
      if (available) availableDays++;
      const preset = SHIFT_MAP[code] ? [SHIFT_MAP[code].start, SHIFT_MAP[code].end] : null;
      const times = !available ? [null, null]
        : preset || [req.body[`custom_start_${date}`] || null, req.body[`custom_end_${date}`] || null];
      await pool.query(
        `INSERT INTO employee_availability (employee_id, store_id, day, available, shift_code, start_time, end_time)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (employee_id, day) DO UPDATE SET
           store_id = EXCLUDED.store_id, available = EXCLUDED.available, shift_code = EXCLUDED.shift_code,
           start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, submitted_at = CURRENT_TIMESTAMP`,
        [req.user.userId, storeId, date, available, available ? code : null, times[0], times[1]]
      );
    }

    // Record that employee has submitted for this week
    await recordSubmission(req.user.userId);
    console.log('[Employee] Recorded weekly submission for employee:', req.user.userId);

    // Nudge this store's manager so the availability panel updates live
    try {
      const { broadcast } = require('../services/realtimeService');
      const sRes = await pool.query(
        `SELECT store_id FROM store_employee_assignments WHERE employee_id = $1 LIMIT 1`,
        [req.user.userId]
      );
      broadcast('availability:submitted', {
        roles: ['store_manager'],
        storeId: sRes.rows[0] ? sRes.rows[0].store_id : null,
        data: { message: 'New availability submitted' }
      });
    } catch (e) { /* non-fatal */ }
    notifyFromUser(req.user.userId, {
      roles: ['store_manager'],
      title: a => `New availability – ${a.storeName}`,
      message: a => `${a.name} sent availability for next week (${availableDays} day${availableDays !== 1 ? 's' : ''}).`,
      urlByRole: { store_manager: '/manager/roster' }
    });

    return res.redirect('/employee/my-shifts?success=' + encodeURIComponent(`Successfully submitted ${bookedCount} shift request(s) for manager approval.`));
  } catch (e) {
    console.error('[Employee] book-weekly-shifts error', e);
    return res.redirect('/employee/shifts?error=' + encodeURIComponent('Failed to book shifts'));
  }
});

// Book a shift using day + shift type selection (legacy route - kept for backwards compatibility)
router.post('/book-shift', notifyOnSuccess('shifts:changed', ['store_manager'], 'Shift requests updated', PUSH_SHIFT_REQUEST), async (req, res) => {
  const { day, shiftType, customStart, customEnd } = req.body;
  try {
    const SHIFT_MAP = await getShiftMapForEmployee(req.user.userId);

    const [y, m, d2] = day.split('-').map(Number);
    let startTime, endTime;

    if (shiftType === 'custom') {
      if (!customStart || !customEnd) {
        return res.render('employee/shifts', { shifts: [], nextWeekDays: [], error: 'Please provide custom start and end times' });
      }
      const [sh, sm] = customStart.split(':').map(Number);
      const [eh, em] = customEnd.split(':').map(Number);
      startTime = new Date(y, m - 1, d2, sh, sm, 0);
      endTime = new Date(y, m - 1, d2, eh, em, 0);
    } else {
      const st = SHIFT_MAP[shiftType];
      if (!st) {
        return res.render('employee/shifts', { shifts: [], nextWeekDays: [], error: 'Invalid shift type' });
      }
      startTime = new Date(y, m - 1, d2, st.startH, st.startM, 0);
      endTime = new Date(y, m - 1, d2, st.endH, st.endM, 0);
    }

    if (endTime <= startTime) {
      return res.render('employee/shifts', { shifts: [], nextWeekDays: [], error: 'End time must be after start time' });
    }

    // Get employee's store
    const { pool } = require('../config/database');
    const storeRes = await pool.query(
      `SELECT sea.store_id, st.name FROM store_employee_assignments sea JOIN stores st ON st.id = sea.store_id WHERE sea.employee_id = $1 LIMIT 1`,
      [req.user.userId]
    );
    if (storeRes.rows.length === 0) {
      return res.render('employee/shifts', { shifts: [], nextWeekDays: [], error: 'You are not assigned to a store' });
    }
    const storeId = storeRes.rows[0].store_id;
    const storeName = storeRes.rows[0].name;

    // Find or create shift
    let shiftId;
    const existingShift = await pool.query(
      `SELECT id FROM shifts WHERE store_id = $1 AND start_time = $2 AND end_time = $3`,
      [storeId, startTime, endTime]
    );
    if (existingShift.rows.length > 0) {
      shiftId = existingShift.rows[0].id;
    } else {
      const newShift = await pool.query(
        `INSERT INTO shifts (start_time, end_time, store_location, capacity, store_id)
         VALUES ($1, $2, $3, 5, $4)
         ON CONFLICT (store_id, start_time, end_time) WHERE store_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [startTime, endTime, storeName, storeId]
      );
      if (newShift.rows.length > 0) {
        shiftId = newShift.rows[0].id;
      } else {
        const winner = await pool.query(
          `SELECT id FROM shifts WHERE store_id = $1 AND start_time = $2 AND end_time = $3`,
          [storeId, startTime, endTime]
        );
        shiftId = winner.rows[0].id;
      }
    }

    // Book the shift
    const result = await bookShift(req.user.userId, shiftId);
    if (result.success) return res.redirect('/employee/my-shifts');

    return res.render('employee/shifts', { shifts: [], nextWeekDays: [], error: result.error });
  } catch (e) {
    console.error('[Employee] book-shift error', e);
    return res.render('employee/shifts', { shifts: [], nextWeekDays: [], error: 'Failed to book shift' });
  }
});

// My Roster (published by manager) — visual card view
router.get('/my-roster', async (req, res) => {
  try {
    const { getEmployeePublishedRoster } = require('../services/publishedRosterService');
    // Only this week or next week can be viewed (?week=current|next)
    const result = await getEmployeePublishedRoster(req.user.userId, req.query.week || null);
    const week = result.week || (req.query.week === 'next' ? 'next' : 'current');

    // Approved temporary shifts at other stores for that week
    const { getEmployeeTemporaryShifts } = require('../services/temporaryAssignmentService');
    const monday = new Date();
    monday.setDate(monday.getDate() + (monday.getDay() === 0 ? -6 : 1 - monday.getDay()) + (week === 'next' ? 7 : 0));
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);
    const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const temporaryShifts = await getEmployeeTemporaryShifts(req.user.userId, ymd(monday), ymd(sunday));

    res.render('employee/my-roster', {
      user: req.user,
      roster: result.success ? result.roster : null,
      weeks: result.weeks || { current: false, next: false },
      week,
      temporaryShifts,
      error: result.success ? null : result.error
    });
  } catch (e) {
    console.error('[Employee] my-roster error:', e);
    res.render('employee/my-roster', {
      user: req.user,
      roster: null,
      weeks: { current: false, next: false },
      week: null,
      temporaryShifts: [],
      error: 'Failed to load roster'
    });
  }
});

// My booked shifts
router.get('/my-shifts', async (req, res) => {
  const start = req.query.start ? new Date(req.query.start) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const end = req.query.end ? new Date(req.query.end) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  try {
    const shifts = await getEmployeeShifts(req.user.userId, start, end);
    res.render('employee/my-shifts', { 
      shifts, 
      error: req.query.error || null,
      success: req.query.success || null
    });
  } catch (e) {
    res.render('employee/my-shifts', { 
      shifts: [], 
      error: req.query.error || 'Failed to load your shifts',
      success: null
    });
  }
});

// Book a shift
router.post('/book', notifyOnSuccess('shifts:changed', ['store_manager'], 'Shift requests updated', PUSH_SHIFT_REQUEST), async (req, res) => {
  const { shiftId } = req.body;
  const result = await bookShift(req.user.userId, shiftId);
  if (result.success) return res.redirect('/employee/my-shifts');
  // Re-render shifts with error
  try {
    const shifts = await getAvailableShifts(new Date(), new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), req.user.userId);
    return res.render('employee/shifts', { shifts, error: result.error });
  } catch (e) {
    return res.render('employee/shifts', { shifts: [], error: result.error });
  }
});

// Cancel a shift
router.post('/cancel', notifyOnSuccess('shifts:changed', ['store_manager'], 'Shift requests updated', PUSH_SHIFT_CANCELLED), async (req, res) => {
  const { shiftId } = req.body;
  const result = await cancelShift(req.user.userId, shiftId);
  if (result.success) return res.redirect('/employee/my-shifts');
  try {
    const start = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const shifts = await getEmployeeShifts(req.user.userId, start, end);
    return res.render('employee/my-shifts', { shifts, error: result.error });
  } catch (e) {
    return res.render('employee/my-shifts', { shifts: [], error: result.error });
  }
});

// ─── Notification Routes ──────────────────────────────────────────────────────

// Get VAPID public key for web push
router.get('/notifications/vapid-public-key', (req, res) => {
  res.json({ publicKey: getVapidPublicKey() });
});

// Subscribe to web push notifications
router.post('/notifications/webpush-subscribe', async (req, res) => {
  try {
    const { subscription } = req.body;
    const result = await saveWebPushSubscription(req.user.userId, subscription);
    
    if (result.success) {
      res.json({ success: true, message: 'Subscribed to web push notifications' });
    } else {
      res.status(500).json({ success: false, error: result.error });
    }
  } catch (error) {
    console.error('[Employee] webpush-subscribe error:', error);
    res.status(500).json({ success: false, error: 'Failed to subscribe' });
  }
});

// Unsubscribe from web push notifications
router.post('/notifications/webpush-unsubscribe', async (req, res) => {
  try {
    const { endpoint } = req.body;
    await removeWebPushSubscription(req.user.userId, endpoint);
    res.json({ success: true, message: 'Unsubscribed from web push notifications' });
  } catch (error) {
    console.error('[Employee] webpush-unsubscribe error:', error);
    res.status(500).json({ success: false, error: 'Failed to unsubscribe' });
  }
});

// Register an iOS app device token (APNs)
router.post('/notifications/native-register', async (req, res) => {
  const { token, platform } = req.body;
  const result = await saveNativeToken(req.user.userId, token, platform === 'android' ? 'android' : 'ios');
  if (result.success) {
    res.json({ success: true });
  } else {
    res.status(400).json({ success: false, error: result.error });
  }
});

// Unregister an iOS app device token
router.post('/notifications/native-unregister', async (req, res) => {
  const { token } = req.body;
  if (token) await removeNativeToken(token, req.user.userId);
  res.json({ success: true });
});

// Test push notification
router.post('/notifications/test-push', async (req, res) => {
  try {
    const result = await sendPushNotification(req.user.userId, {
      title: '🧪 Test Notification',
      message: 'This is a test push notification. If you see this, Web Push is working!',
      data: { url: '/employee/dashboard', test: true }
    });
    
    if (result.success) {
      res.json({ success: true, message: `Test notification sent (${result.sent} devices)` });
    } else {
      res.status(500).json({ success: false, error: result.error || 'Failed to send test notification' });
    }
  } catch (error) {
    console.error('[Employee] test-push error:', error);
    res.status(500).json({ success: false, error: 'Failed to send test notification' });
  }
});

// Subscribe to notifications (legacy - basic browser notifications)
router.post('/notifications/subscribe', async (req, res) => {
  try {
    const { subscription } = req.body;
    const result = await savePushSubscription(req.user.userId, subscription);
    
    if (result.success) {
      res.json({ success: true, message: 'Subscribed to notifications' });
    } else {
      res.status(500).json({ success: false, error: result.error });
    }
  } catch (error) {
    console.error('[Employee] notifications/subscribe error:', error);
    res.status(500).json({ success: false, error: 'Failed to subscribe' });
  }
});

// Unsubscribe from notifications (legacy)
router.post('/notifications/unsubscribe', async (req, res) => {
  try {
    const { subscription } = req.body;
    await removePushSubscription(req.user.userId, subscription);
    res.json({ success: true, message: 'Unsubscribed from notifications' });
  } catch (error) {
    console.error('[Employee] notifications/unsubscribe error:', error);
    res.status(500).json({ success: false, error: 'Failed to unsubscribe' });
  }
});

// Check if employee needs notification reminder
router.get('/notifications/check', async (req, res) => {
  try {
    const data = await getNotificationData(req.user.userId);
    res.json(data);
  } catch (error) {
    console.error('[Employee] notifications/check error:', error);
    res.status(500).json({ 
      needsReminder: false, 
      message: 'Error checking notification status' 
    });
  }
});

// Debug endpoint - see booking details for next week
router.get('/notifications/debug', async (req, res) => {
  try {
    const now = new Date();
    const currentDay = now.getDay();
    const diffToNextMonday = currentDay === 0 ? 1 : 8 - currentDay;
    const nextMonday = new Date(now);
    nextMonday.setDate(now.getDate() + diffToNextMonday);
    nextMonday.setHours(0, 0, 0, 0);

    const nextSunday = new Date(nextMonday);
    nextSunday.setDate(nextMonday.getDate() + 6);
    nextSunday.setHours(23, 59, 59, 999);

    const { pool } = require('../config/database');
    
    // Get all bookings for this employee for next week
    const bookingsResult = await pool.query(`
      SELECT 
        sb.id as booking_id,
        sb.booking_status,
        s.start_time,
        s.end_time,
        s.store_location
      FROM shift_bookings sb
      JOIN shifts s ON s.id = sb.shift_id
      WHERE sb.employee_id = $1
        AND s.start_time >= $2
        AND s.start_time <= $3
      ORDER BY s.start_time
    `, [req.user.userId, nextMonday, nextSunday]);

    // Count by status
    const statusCount = {
      pending: 0,
      confirmed: 0,
      cancelled: 0,
      rejected: 0
    };
    
    bookingsResult.rows.forEach(b => {
      statusCount[b.booking_status] = (statusCount[b.booking_status] || 0) + 1;
    });

    res.json({
      currentDay: currentDay,
      currentDayName: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][currentDay],
      inBookingWindow: true,
      nextWeekRange: {
        monday: nextMonday.toDateString(),
        sunday: nextSunday.toDateString()
      },
      totalBookings: bookingsResult.rows.length,
      statusCount,
      activeBookings: statusCount.pending + statusCount.confirmed,
      shouldRemind: (statusCount.pending + statusCount.confirmed) === 0,
      bookings: bookingsResult.rows.map(b => ({
        booking_id: b.booking_id,
        status: b.booking_status,
        shift: `${new Date(b.start_time).toLocaleString()} - ${new Date(b.end_time).toLocaleTimeString()}`,
        location: b.store_location
      }))
    });
  } catch (error) {
    console.error('[Employee] notifications/debug error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ─── Payslips (Employee downloads their weekly pay slips) ──────────────────────

router.get('/payslips', async (req, res) => {
  try {
    const { getEmployeePayslips } = require('../services/payslipService');
    const payslips = await getEmployeePayslips(req.user.userId);
    res.render('employee/payslips', { user: req.user, payslips, error: null });
  } catch (e) {
    console.error('[Employee] payslips error', e);
    res.render('employee/payslips', { user: req.user, payslips: [], error: 'Failed to load payslips' });
  }
});

router.get('/payslips/:id/download', async (req, res) => {
  try {
    const { getPayslipById, generatePayslipPdf } = require('../services/payslipService');
    const slip = await getPayslipById(req.params.id);
    if (!slip || slip.employee_id !== req.user.userId) return res.status(404).send('Not found');

    const ws = typeof slip.week_start === 'string' ? slip.week_start.substring(0, 10) : new Date(slip.week_start).toISOString().substring(0, 10);
    const filename = `PaySlip_${ws}.pdf`;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    generatePayslipPdf(slip).pipe(res);
  } catch (e) {
    console.error('[Employee] payslip download error', e);
    res.status(500).send('Failed to generate PDF');
  }
});

module.exports = router;
