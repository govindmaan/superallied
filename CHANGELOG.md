# Changelog (developer notes)

Technical record of code-level changes. Staff-facing release notes stay in
`changelog.js` (shown on Help & Updates, `/help`), as CLAUDE.md requires.

## 2026-12-13: Codebase audit and cleanup

Scope: the whole repository (server, 35 route modules, `db/`, `lib/`, `services/`,
116 EJS views, `public/`, tests, Docker and env config). The baseline test suite
passed in full once dependencies were reinstalled from the lockfile. Nothing
changes for users unless it is noted below.

### Security
- **Company settings could be changed by any logged-in user** (`routes/account.js`).
  The page hid the form from non-admins, but `POST /settings` had no server-side
  check, so a direct request could change the bank account, IFSC or UPI ID. Those
  print on quotations and feed the payment QR. Now `requireAdmin`. Covered by the new
  `test/settings.test.js`, which fails on the old code.
- **Session cookie** (`server.js`): now `sameSite: 'lax'` (blocks cross-site form
  posts carrying the login cookie, the main CSRF route for this app, which has
  no CSRF tokens), `secure: 'auto'` (HTTPS-only on Railway, still works on
  `http://localhost`) and an explicit `httpOnly`.
- **Response headers** (`server.js`): `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: same-origin`; `X-Powered-By` removed.
- **Stored XSS hardening:** admin- or user-typed text that went into HTML without escaping:
  - `views/attendance-requests.ejs`: leave type names in the dropdown.
  - `views/org-chart.ejs`: section and position titles in the dropdown.
  - `views/partials/whatsapp-share-modal.ejs`: content titles and machine models.
  - `views/salespersons/report.ejs`: salesperson names in inline `<script>` JSON (`<` now escaped, as other views already do).
  - `views/sold-machines/list.ejs`, `views/spare-parts/list.ejs`: import error lines quoting spreadsheet cells.
  - `views/dashboard-sales.ejs`, `views/dashboard-service.ejs`: the visit summary that repeats the typed customer name.
- The startup log no longer prints the default admin password.
- The per-IP limiter for logins and shared-quotation links (`routes/auth.js`) now
  drops expired addresses once it holds over 5,000, so it can't grow without limit.

### Performance
- Follow-up reminders (`checkFollowupNotifications`) ran on **every** request,
  including image and XHR requests, and each run aggregated the whole
  `enquiry_followups` table. They now run at most every 5 minutes per user
  (`server.js`, `followupCheckDue`). Reminders are once per day per enquiry
  anyway, so nobody misses one. A failure is now logged instead of being
  silently swallowed.

### Database
- New indexes (non-destructive, `CREATE INDEX IF NOT EXISTS`): `quotations(user_id)`
  for a salesperson's own quotation list, and `quotations(customer_id)`.
- No schema changes, migrations or data changes.

### Removed (obsolete code)
- `public/accounts.js`, `public/accounts.css`, `docs/ACCOUNTS.md`: front-end
  files and docs left behind when the Accounts module was removed (commit 21ebccd).
  Nothing referenced them.
- The `ACC_FILES_DIR` note in `.env.example`, from the same removed module.
- Unused variables and imports: `prevMonth` (`routes/home.js`), `thisMonth` and
  `today` (`routes/hr.js` employee profile), `action` and the `getSettings` import
  (`routes/salespersons.js`), the `getUserPermissions` import (`server.js`).

### Documentation and config
- `.env.example` now lists every optional environment variable the code reads
  (uploads folder, Turnstile, VAPID push keys, OpenWA WhatsApp, OSRM, TA policy dates).

### Tests
- Added `test/settings.test.js` (3 tests: salesperson and manager refused, admin allowed).
- `npm test`: 114/114 pass. `node --check` passes on every JS file, all 116 EJS
  views compile, and every main page returned 200 in a live smoke test on a
  scratch database.

### Dependencies
- None added or removed. The local `node_modules` was missing `web-push`, which
  caused 18 test failures until `npm ci` was run. Production builds use `npm ci`
  and were not affected.

### Known issues, not changed (each needs an owner decision)
- **Sessions use express-session's in-memory store.** Everyone is logged out on
  every deploy or restart, and memory grows with sessions. The fix is a
  SQLite-backed session store, which adds a small module or dependency.
- **No CSRF tokens.** `sameSite=lax` covers cross-site posts in modern browsers.
  Per-form tokens would mean touching every form.
- **The seeded admin password is `admin123`** and is not forced to change on a
  brand-new database. Production already has its own password, so this only
  affects fresh installs.
- `GET /logout` can be triggered from another site (it only logs the user out).
- **Puppeteer 22 is deprecated upstream** (npm warns below 24.15). Upgrading
  changes the PDF engine, so it needs a check of every PDF layout.
- **The `xlsx` 0.18.5 npm package has known advisories** (prototype pollution
  and ReDoS on crafted files). Only logged-in staff can upload spreadsheets. The
  fixed versions ship from SheetJS's own CDN, not npm.
- Geolocation and visit-capture code is duplicated across
  `dashboard-sales.ejs`, `dashboard-service.ejs` and `dashboard-employee.ejs`.
  Merging it into one partial is worthwhile, but needs testing on phones.
