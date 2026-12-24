// Sales dashboard (Regional Sales Managers and the Head of Sales): field visits, the visit heatmap and the
// enquiries still waiting for a visit. Covers the whole sales team.
const { db } = require('../db');
const { todayIST } = require('./dates');
const { addDays } = require('./attendance');
const { TEAM_SQL, FIELD_SQL, PENDING_VISIT_SQL } = require('./salesTeam');

const HEAT_DAYS = 30;
const day = (col) => `date(${col},'+330 minutes')`;

// Both kinds of visit, one row each. Old migrated enquiry visits have no recorder.
const VISITS = `(SELECT user_id AS uid, visit_time AS at FROM field_visits
  UNION ALL SELECT created_by, created_at FROM enquiry_visits WHERE created_by IS NOT NULL)`;
const LAST_FOLLOWUP = `(SELECT enquiry_id, MAX(next_followup_date) AS due FROM enquiry_followups
  WHERE next_followup_date IS NOT NULL GROUP BY enquiry_id)`;

function regionalDashboard() {
  const today = todayIST(), month = today.slice(0, 7);
  const weekStart = addDays(today, -new Date(today + 'T00:00:00Z').getUTCDay());   // Sunday, as in the TA week
  const one = (sql, ...p) => db.prepare(sql).get(...p).c;

  // One row per field salesperson
  const team = db.prepare(`
    SELECT u.id, u.full_name, u.username, u.mobile, a.check_in_time, a.check_out_time,
      COALESCE(v.today,0) AS today, COALESCE(v.week,0) AS week, COALESCE(v.month,0) AS month, v.last AS last_visit,
      (SELECT COUNT(*) FROM enquiries e WHERE e.assigned_to=u.id AND ${PENDING_VISIT_SQL('e')}) AS pending,
      (SELECT COUNT(*) FROM enquiries e JOIN ${LAST_FOLLOWUP} f ON f.enquiry_id=e.id
        WHERE e.assigned_to=u.id AND e.status='active' AND f.due < ?) AS overdue
    FROM users u
    LEFT JOIN attendance a ON a.user_id=u.id AND a.date=?
    LEFT JOIN (SELECT uid, SUM(${day('at')}=?) AS today, SUM(${day('at')}>=?) AS week,
        SUM(substr(${day('at')},1,7)=?) AS month, MAX(at) AS last FROM ${VISITS} GROUP BY uid) v ON v.uid=u.id
    WHERE COALESCE(u.is_hr_active,1)=1 AND ${FIELD_SQL('u')}
    ORDER BY today, week, u.full_name`).all(today, today, today, weekStart, month);

  // Waiting for a visit: hottest first, then the longest wait
  const pendingVisits = db.prepare(`
    SELECT e.id, e.enquiry_number, e.customer_name, e.phone, e.district, e.village_city, e.machine_interested,
      e.interest_class, e.meeting_requirement, e.assigned_to, u.full_name AS assignee_name,
      CAST(julianday(?) - julianday(${day('e.created_at')}) AS INTEGER) AS waiting
    FROM enquiries e LEFT JOIN users u ON u.id=e.assigned_to
    WHERE ${PENDING_VISIT_SQL('e')}
    ORDER BY CASE e.interest_class WHEN 'HOT' THEN 0 WHEN 'WARM' THEN 1 ELSE 2 END, e.created_at, e.id LIMIT 12`).all(today);

  const kpi = {
    visitsToday: one(`SELECT COUNT(*) c FROM ${VISITS} v JOIN users u ON u.id=v.uid WHERE ${day('v.at')}=? AND ${TEAM_SQL('u')}`, today),
    visitsMonth: one(`SELECT COUNT(*) c FROM ${VISITS} v JOIN users u ON u.id=v.uid WHERE substr(${day('v.at')},1,7)=? AND ${TEAM_SQL('u')}`, month),
    team: team.length,
    noVisitToday: team.filter(p => !p.today).length,
    pending: one(`SELECT COUNT(*) c FROM enquiries e WHERE ${PENDING_VISIT_SQL('e')}`),
    pendingHot: one(`SELECT COUNT(*) c FROM enquiries e WHERE ${PENDING_VISIT_SQL('e')} AND e.interest_class='HOT'`),
    unassigned: one(`SELECT COUNT(*) c FROM enquiries e WHERE ${PENDING_VISIT_SQL('e')} AND e.assigned_to IS NULL`),
    overdue: one(`SELECT COUNT(*) c FROM enquiries e JOIN ${LAST_FOLLOWUP} f ON f.enquiry_id=e.id WHERE e.status='active' AND f.due < ?`, today),
    closedMonth: one(`SELECT COUNT(*) c FROM enquiry_sales WHERE strftime('%Y-%m',created_at,'+330 minutes')=?`, month),
  };

  const recentVisits = db.prepare(`
    SELECT * FROM (
      SELECT fv.customer_name, fv.purpose, fv.visit_time AS at, fv.lat, fv.lng, fv.address, NULL AS enquiry_id, u.id AS uid, u.full_name, u.username
        FROM field_visits fv JOIN users u ON u.id=fv.user_id WHERE ${TEAM_SQL('u')}
      UNION ALL
      SELECT e.customer_name, ev.purpose, ev.created_at, ev.lat, ev.lng, ev.visit_location, e.id, u.id, u.full_name, u.username
        FROM enquiry_visits ev JOIN enquiries e ON e.id=ev.enquiry_id JOIN users u ON u.id=ev.created_by WHERE ${TEAM_SQL('u')})
    ORDER BY at DESC LIMIT 8`).all();

  // Site visits with a usable location, same as the full heatmap page
  const located = db.prepare(`SELECT fv.lat, fv.lng FROM field_visits fv JOIN users u ON u.id=fv.user_id
    WHERE ${day('fv.visit_time')} >= ? AND ${TEAM_SQL('u')}`).all(addDays(today, -(HEAT_DAYS - 1)));
  const points = located.filter(p => p.lat != null && p.lng != null && !(p.lat === 0 && p.lng === 0)).map(p => [p.lat, p.lng]);

  const people = db.prepare(`SELECT u.id, u.full_name, u.username FROM users u
    WHERE COALESCE(u.is_hr_active,1)=1 AND ${FIELD_SQL('u')} ORDER BY u.full_name`).all();

  return { kpi, team, pendingVisits, recentVisits, people, points, heatDays: HEAT_DAYS, heatTotal: located.length, today };
}

module.exports = { regionalDashboard };
