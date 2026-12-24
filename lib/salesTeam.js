// The sales team, as seen by a Regional Sales Manager (role sales_manager,
// permission sales_team): everyone placed in the Sales section of the
// organisation chart, plus unplaced sales logins. Service and operations
// people, and their visits, stay out.

// Sees the whole sales team's work: admin, managers and Regional Sales Managers
function seesAllSales(res) {
  return ['admin', 'manager'].includes(res.locals.user?.role) || !!res.locals.hasPerm?.('sales_team');
}
// A Regional Sales Manager (not an admin, who holds every permission)
function isRegional(res) {
  return !!res.locals.hasPerm?.('sales_team') && !res.locals.hasPerm('*');
}
// Head of Sales: a manager (keeps every manager page) whose home is the same dashboard
function isHeadOfSales(res) {
  return res.locals.user?.position_code === 'head_sales' && !res.locals.hasPerm?.('*');
}
// Whose home is the sales dashboard, with the sales team's heatmap and routes
const leadsSales = (res) => isRegional(res) || isHeadOfSales(res);

// SQL: is this users row in the sales team?
const TEAM_SQL = (u = 'u') => `(${u}.position_code IN (SELECT code FROM org_positions WHERE section='Sales')
  OR (COALESCE(${u}.position_code,'')='' AND ${u}.role IN ('sales','staff')))`;
// SQL: field sales people (area leads and officers; not the calling desk)
const FIELD_SQL = (u = 'u') => `(${u}.position_code IN ('area_sales_lead','sales_officer')
  OR (COALESCE(${u}.position_code,'')='' AND ${u}.role IN ('sales','staff')))`;
// SQL: an open enquiry nobody has visited yet. Wrong numbers, people who bought
// already and people who said no are not waiting for a visit.
const PENDING_VISIT_SQL = (e = 'e') => `(${e}.status='active' AND ${e}.current_stage='phone_followup'
  AND COALESCE(${e}.interest_class,'') NOT IN ('NOT_INTERESTED','NOT_REACHABLE','WRONG_NUMBER','ALREADY_PURCHASED')
  AND NOT EXISTS (SELECT 1 FROM enquiry_visits pv WHERE pv.enquiry_id=${e}.id))`;

module.exports = { seesAllSales, isRegional, leadsSales, TEAM_SQL, FIELD_SQL, PENDING_VISIT_SQL };
