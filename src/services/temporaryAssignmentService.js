const { pool } = require('../config/database');
const { sameDayShift, sameDayMessage } = require('./shiftService');

/**
 * Temporary Assignment Service
 * Handles temporary store assignments for employees to work shifts at other stores.
 */

/**
 * Request an employee from another store for a shift at the manager's store.
 * Creates a 'pending' request only: the employee's home-store manager has to
 * approve it (approveTemporaryAssignment) before it becomes a booked shift.
 * @param {string} managerId - Manager asking for help (owns the shift's store)
 * @param {string} employeeId - Employee being requested
 * @param {string} shiftId - Shift at the manager's store
 * @param {string} notes - Optional reason
 * @param {string} [batchId] - Shared by the days of one week request
 * @returns {Promise<{success: boolean, assignmentId?: string, error?: string}>}
 */
async function createTemporaryAssignment(managerId, employeeId, shiftId, notes = null, batchId = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Validate that the manager has permission (owns a store)
    const managerStoreRes = await client.query(
      `SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1`,
      [managerId]
    );
    if (managerStoreRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Manager has no store assignment' };
    }
    const managerStoreId = managerStoreRes.rows[0].store_id;

    // 2. Validate the shift exists and get its store
    const shiftRes = await client.query(
      `SELECT id, start_time, capacity, store_id FROM shifts WHERE id = $1`,
      [shiftId]
    );
    if (shiftRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Shift not found' };
    }
    const shift = shiftRes.rows[0];
    if (!shift.store_id) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Shift has no store assignment' };
    }

    // 3. Get employee's home store
    const employeeStoreRes = await client.query(
      `SELECT store_id FROM store_employee_assignments WHERE employee_id = $1`,
      [employeeId]
    );
    if (employeeStoreRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Employee has no store assignment' };
    }
    const fromStoreId = employeeStoreRes.rows[0].store_id;
    const toStoreId = shift.store_id;

    // 4. SECURITY: the shift must belong to the requesting manager's store
    if (toStoreId !== managerStoreId) {
      await client.query('ROLLBACK');
      return { success: false, error: 'You can only request employees for shifts at your own store' };
    }

    // 5. Stores must be different
    if (fromStoreId === toStoreId) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Employee is already assigned to this store' };
    }

    // 6. Not in the past
    if (new Date(shift.start_time) <= new Date()) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Cannot request staff for past shifts' };
    }

    // 7. Not already booked or already requested for this shift
    const existingBookingRes = await client.query(
      `SELECT id FROM shift_bookings
       WHERE shift_id = $1 AND employee_id = $2
       AND booking_status IN ('pending', 'confirmed')`,
      [shiftId, employeeId]
    );
    if (existingBookingRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Employee already has a booking for this shift' };
    }
    const existingRequestRes = await client.query(
      `SELECT id FROM temporary_store_assignments
       WHERE shift_id = $1 AND employee_id = $2 AND status = 'pending'`,
      [shiftId, employeeId]
    );
    if (existingRequestRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'This employee has already been requested for this shift' };
    }

    // 8. One shift per person per day: not if they're already working that day
    const other = await sameDayShift(client, employeeId, shiftId);
    if (other) {
      await client.query('ROLLBACK');
      return { success: false, error: sameDayMessage('The employee', other), sameDay: true };
    }

    // 9. Record the request; no booking until it's approved
    const assignmentRes = await client.query(
      `INSERT INTO temporary_store_assignments
       (shift_id, employee_id, from_store_id, to_store_id, assigned_by_manager_id, notes, status, batch_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)
       RETURNING id`,
      [shiftId, employeeId, fromStoreId, toStoreId, managerId, notes, batchId]
    );

    await client.query('COMMIT');
    return { success: true, assignmentId: assignmentRes.rows[0].id };
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[TemporaryAssignmentService] createTemporaryAssignment error', error);
    throw error;
  } finally {
    client.release();
  }
}

/** A request plus its shift, locked for a decision. Throws nothing; returns null if missing. */
async function loadRequestForDecision(client, assignmentId) {
  const res = await client.query(
    `SELECT ta.*, s.start_time, s.end_time, s.capacity
     FROM temporary_store_assignments ta
     JOIN shifts s ON s.id = ta.shift_id
     WHERE ta.id = $1
     FOR UPDATE OF ta`,
    [assignmentId]
  );
  return res.rows[0] || null;
}

/**
 * Home-store manager approves a request: the employee gets a confirmed shift
 * at the other store.
 * @returns {Promise<{success: boolean, bookingId?: string, error?: string}>}
 */
async function approveTemporaryAssignment(managerId, assignmentId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const request = await loadRequestForDecision(client, assignmentId);
    if (!request) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Request not found' };
    }

    // Only the employee's home-store manager decides
    const permissionRes = await client.query(
      `SELECT 1 FROM store_manager_assignments WHERE manager_id = $1 AND store_id = $2`,
      [managerId, request.from_store_id]
    );
    if (permissionRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: "Only the employee's own store manager can approve this" };
    }
    if (request.status !== 'pending') {
      await client.query('ROLLBACK');
      return { success: false, error: `This request was already ${request.status}` };
    }
    if (new Date(request.start_time) <= new Date()) {
      await client.query('ROLLBACK');
      return { success: false, error: 'This shift has already started' };
    }

    // The employee can't already be working at that time (any store)
    const clashRes = await client.query(
      `SELECT 1 FROM shift_bookings sb JOIN shifts s ON s.id = sb.shift_id
       WHERE sb.employee_id = $1 AND sb.booking_status IN ('pending', 'confirmed')
         AND s.start_time < $3 AND s.end_time > $2
       LIMIT 1`,
      [request.employee_id, request.start_time, request.end_time]
    );
    if (clashRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'The employee already has a shift at that time' };
    }

    // One shift per person per day
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['shift-day:' + request.employee_id]);
    const sameDay = await sameDayShift(client, request.employee_id, request.shift_id);
    if (sameDay) {
      await client.query('ROLLBACK');
      return { success: false, error: sameDayMessage('The employee', sameDay) };
    }

    const countRes = await client.query(
      `SELECT COUNT(*)::int AS count FROM shift_bookings
       WHERE shift_id = $1 AND booking_status IN ('pending', 'confirmed')`,
      [request.shift_id]
    );
    if (countRes.rows[0].count >= request.capacity) {
      await client.query('ROLLBACK');
      return { success: false, error: 'That shift is already full' };
    }

    const bookingRes = await client.query(
      `INSERT INTO shift_bookings
       (shift_id, employee_id, booking_status, decided_by_manager_id, decided_at, is_temporary_assignment)
       VALUES ($1, $2, 'confirmed', $3, NOW(), true)
       RETURNING id`,
      [request.shift_id, request.employee_id, managerId]
    );
    await client.query(
      `UPDATE temporary_store_assignments
       SET status = 'approved', shift_booking_id = $2, decided_by = $3, decided_at = NOW()
       WHERE id = $1`,
      [assignmentId, bookingRes.rows[0].id, managerId]
    );

    await client.query('COMMIT');
    return { success: true, bookingId: bookingRes.rows[0].id };
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[TemporaryAssignmentService] approveTemporaryAssignment error', error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Home-store manager declines a request. Nothing is booked.
 * @returns {Promise<{success: boolean, error?: string}>}
 */
async function declineTemporaryAssignment(managerId, assignmentId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const request = await loadRequestForDecision(client, assignmentId);
    if (!request) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Request not found' };
    }
    const permissionRes = await client.query(
      `SELECT 1 FROM store_manager_assignments WHERE manager_id = $1 AND store_id = $2`,
      [managerId, request.from_store_id]
    );
    if (permissionRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: "Only the employee's own store manager can decline this" };
    }
    if (request.status !== 'pending') {
      await client.query('ROLLBACK');
      return { success: false, error: `This request was already ${request.status}` };
    }
    await client.query(
      `UPDATE temporary_store_assignments
       SET status = 'declined', decided_by = $2, decided_at = NOW()
       WHERE id = $1`,
      [assignmentId, managerId]
    );
    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[TemporaryAssignmentService] declineTemporaryAssignment error', error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Assignments involving a manager's store, newest shifts first within each
 * status. direction 'incoming' = staff coming to this store (this manager
 * asked); 'outgoing' = this store's staff requested by others (this manager
 * approves). Pending and approved upcoming/recent ones, plus recently declined.
 */
async function getAssignments(managerId, direction) {
  const storeColumn = direction === 'incoming' ? 'ta.to_store_id' : 'ta.from_store_id';
  const otherStore = direction === 'incoming' ? 'ta.from_store_id' : 'ta.to_store_id';
  const result = await pool.query(
    `SELECT
       ta.id, ta.notes, ta.assigned_at, ta.status, ta.decided_at, ta.batch_id,
       u.id AS employee_id, u.first_name, u.last_name, u.email,
       s.id AS shift_id, s.start_time, s.end_time, s.store_location,
       other_store.name AS ${direction === 'incoming' ? 'from_store_name' : 'to_store_name'},
       sb.booking_status,
       assigner.first_name AS assigned_by_first_name,
       assigner.last_name AS assigned_by_last_name
     FROM temporary_store_assignments ta
     JOIN shifts s ON s.id = ta.shift_id
     LEFT JOIN shift_bookings sb ON sb.id = ta.shift_booking_id
     JOIN users u ON ta.employee_id = u.id
     JOIN stores other_store ON other_store.id = ${otherStore}
     JOIN users assigner ON ta.assigned_by_manager_id = assigner.id
     WHERE ${storeColumn} = (
       SELECT store_id FROM store_manager_assignments WHERE manager_id = $1 LIMIT 1
     )
     AND (
       (ta.status = 'pending' AND s.start_time > NOW())
       OR (ta.status = 'approved' AND sb.booking_status IN ('confirmed', 'completed'))
       OR (ta.status = 'declined' AND s.start_time > NOW() - INTERVAL '7 days')
     )
     ORDER BY CASE ta.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, s.start_time ASC`,
    [managerId]
  );
  return result.rows;
}

/** Staff coming to the manager's store (requests they made). */
function getIncomingAssignments(managerId) {
  return getAssignments(managerId, 'incoming');
}

/** The manager's staff requested by other stores (they approve or decline). */
function getOutgoingAssignments(managerId) {
  return getAssignments(managerId, 'outgoing');
}

/**
 * Cancel a request or an approved assignment (only before the shift starts).
 * Either store's manager may cancel.
 * @returns {Promise<{success: boolean, error?: string}>}
 */
async function cancelTemporaryAssignment(managerId, assignmentId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const assignmentRes = await client.query(
      `SELECT ta.*, s.start_time, sb.booking_status
       FROM temporary_store_assignments ta
       JOIN shifts s ON s.id = ta.shift_id
       LEFT JOIN shift_bookings sb ON sb.id = ta.shift_booking_id
       WHERE ta.id = $1`,
      [assignmentId]
    );
    if (assignmentRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Assignment not found' };
    }
    const assignment = assignmentRes.rows[0];

    const permissionRes = await client.query(
      `SELECT 1 FROM store_manager_assignments
       WHERE manager_id = $1 AND (store_id = $2 OR store_id = $3)`,
      [managerId, assignment.from_store_id, assignment.to_store_id]
    );
    if (permissionRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'No permission to cancel this assignment' };
    }
    if (new Date(assignment.start_time) <= new Date()) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Cannot cancel assignment for shift that has started' };
    }
    if (assignment.booking_status === 'completed') {
      await client.query('ROLLBACK');
      return { success: false, error: 'Cannot cancel completed shift' };
    }

    if (assignment.shift_booking_id) {
      await client.query(
        `UPDATE shift_bookings SET booking_status = 'cancelled', cancelled_at = NOW() WHERE id = $1`,
        [assignment.shift_booking_id]
      );
    }
    await client.query(`DELETE FROM temporary_store_assignments WHERE id = $1`, [assignmentId]);

    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[TemporaryAssignmentService] cancelTemporaryAssignment error', error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * An employee's approved temporary shifts at other stores between two dates
 * (for the "Temporary shifts" section of My Roster).
 * @param {string} employeeId
 * @param {string} from - 'YYYY-MM-DD' (inclusive)
 * @param {string} to - 'YYYY-MM-DD' (inclusive)
 */
async function getEmployeeTemporaryShifts(employeeId, from, to) {
  const result = await pool.query(
    `SELECT ta.id, s.start_time, s.end_time, st.name AS store_name, ta.notes
     FROM temporary_store_assignments ta
     JOIN shift_bookings sb ON sb.id = ta.shift_booking_id
     JOIN shifts s ON s.id = sb.shift_id
     JOIN stores st ON st.id = ta.to_store_id
     WHERE ta.employee_id = $1 AND ta.status = 'approved'
       AND sb.booking_status IN ('confirmed', 'completed')
       AND s.start_time >= $2::date AND s.start_time < ($3::date + 1)
     ORDER BY s.start_time`,
    [employeeId, from, to]
  );
  return result.rows;
}

/**
 * Get employees from other stores available for temporary assignment
 * @param {string} managerId - Manager requesting the list
 * @returns {Promise<Array>}
 */
async function getAvailableEmployees(managerId) {
  const result = await pool.query(
    `SELECT 
       u.id, u.first_name, u.last_name, u.email, u.phone_number, u.employment_type,
       s.id AS store_id, s.name AS store_name
     FROM users u
     JOIN store_employee_assignments sea ON u.id = sea.employee_id
     JOIN stores s ON sea.store_id = s.id
     WHERE u.role = 'employee' 
     AND u.is_active = true
     AND sea.store_id != (
       SELECT store_id FROM store_manager_assignments 
       WHERE manager_id = $1 LIMIT 1
     )
     ORDER BY s.name, u.last_name, u.first_name`,
    [managerId]
  );
  
  return result.rows;
}

module.exports = {
  createTemporaryAssignment,
  approveTemporaryAssignment,
  declineTemporaryAssignment,
  getIncomingAssignments,
  getOutgoingAssignments,
  cancelTemporaryAssignment,
  getAvailableEmployees,
  getEmployeeTemporaryShifts
};
