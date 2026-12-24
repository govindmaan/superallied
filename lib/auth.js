// Route guards shared by server.js and the route modules.

// Auth guard
function requireLogin(req, res, next) {
  if (req.session.userId) return next();
  req.session.flash = { error: 'Please login to continue.' };
  res.redirect('/login');
}

// Admin-only guard
function requireAdmin(req, res, next) {
  if (res.locals.hasPerm && res.locals.hasPerm('*')) return next();
  req.session.flash = { error: 'Admin access required.' };
  res.redirect('/');
}

// ── Permission middleware factory ─────────────────────────────────────────────
function requirePerm(perm) {
  return (req, res, next) => {
    if (res.locals.hasPerm && res.locals.hasPerm(perm)) return next();
    req.session.flash = { error: `You don't have permission to access this area.` };
    res.redirect('/');
  };
}

// ── Role guards ───────────────────────────────────────────────────────────────
function requireManagerOrAdmin(req, res, next) {
  const role = res.locals.user?.role;
  if (['admin','manager'].includes(role)) return next();
  req.session.flash = { error: 'Manager or Admin access required.' };
  res.redirect('/');
}

// HR pages: managers and admin. A Regional Sales Manager gets only the leave
// requests routed to them (routes/hr.js limits the list).
function requireHrAccess(req, res, next) {
  if (res.locals.hasPerm?.('sales_team') && /^\/leaves(\/\d+\/review)?\/?$/.test(req.path)) return next();
  return requireManagerOrAdmin(req, res, next);
}

// Pages that are not part of sales, though a sales permission would open them
function notForSalesManager(req, res, next) {
  if (!res.locals.hasPerm?.('sales_team') || res.locals.hasPerm('*')) return next();
  req.session.flash = { error: `You don't have permission to access this area.` };
  res.redirect('/');
}

module.exports = { requireHrAccess, notForSalesManager, requireLogin, requireAdmin, requirePerm, requireManagerOrAdmin };
