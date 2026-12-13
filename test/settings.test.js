// Company / bank settings: only an admin can change them (they print on
// quotations and build the payment QR), even though everyone can open the page.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { setupDb } = require('./helpers');

const T = setupDb();
const { db, users, dbmod } = T;
const { getUserPermissions, getSettings } = dbmod;

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  const uid = Number(req.get('x-user'));
  req.session = { userId: uid };
  const u = db.prepare('SELECT id, username, full_name, role FROM users WHERE id=?').get(uid);
  const perms = getUserPermissions(u.role);
  Object.assign(res.locals, { user: u, hasPerm: (p) => perms.includes('*') || perms.includes(p) });
  next();
});
app.use(require('../routes/account'));

let base, server;
test.before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
test.after(() => { server.closeAllConnections(); server.close(); });
const post = (who, body) => fetch(base + '/settings', { method: 'POST', redirect: 'manual',
  headers: { 'x-user': who.id, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });

test('a salesperson cannot change the bank account or UPI ID', async () => {
  const before = getSettings();
  const r = await post(users.sales, { bank_account: '000111222', company_upi: 'someone-else@upi' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/');
  const after = getSettings();
  assert.equal(after.bank_account, before.bank_account);
  assert.equal(after.company_upi, before.company_upi);
});

test('a manager cannot change company settings either', async () => {
  const before = getSettings().company_name;
  await post(users.manager, { company_name: 'Changed' });
  assert.equal(getSettings().company_name, before);
});

test('the admin can still save company settings', async () => {
  const r = await post(users.admin, { company_upi: 'superallied@upi' });
  assert.equal(r.headers.get('location'), '/settings');
  assert.equal(getSettings().company_upi, 'superallied@upi');
});
