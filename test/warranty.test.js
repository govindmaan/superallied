// Warranty claims: eligibility (1 year / 2000 hours), Head of Service approval,
// route 'stock' (our stock → WDC → Bull approves → WIR back into stock) and
// route 'bull' (Bull part → WIR → WDC → fitted), failed part back to Bull, closure.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const express = require('express');
const { setupDb } = require('./helpers');

const T = setupDb();
const { db, users, dbmod } = T;
const { getPositionPermissions } = dbmod;
const wr = require('../routes/warranty');

const place = (username, position, role) => Number(db.prepare(
  "INSERT INTO users (username,password_hash,full_name,role,position_code) VALUES (?,'x',?,?,?)").run(username, username, role, position).lastInsertRowid);
const coord = place('w_coord', 'service_coordinator', 'service_coordinator');
const hos   = place('w_hos', 'head_service', 'manager');
const other = place('w_mgr', 'ncr_branch_mgr', 'manager');            // a manager, not the warranty approver
const store = place('w_store', 'store_parts_exec', 'office');
const eng   = place('w_eng', 'service_engineer', 'service');

const ago = (days) => new Date(Date.now() + 330 * 60000 - days * 864e5).toISOString().slice(0, 10);
db.prepare("INSERT INTO sold_machines (machine_no, model, customer_name, mobile_1, date_of_sale) VALUES ('BE100','SD76','Ram Singh','9876500001',?)").run(ago(200));
db.prepare("INSERT INTO sold_machines (machine_no, model, customer_name, mobile_1, date_of_sale) VALUES ('BE200','SD76','Old Customer','9876500002',?)").run(ago(500));
const pump = Number(db.prepare("INSERT INTO spare_parts (sap_part_no, material_description, ndp_basic) VALUES ('HP-1','Hydraulic Pump',12000)").run().lastInsertRowid);
db.prepare('INSERT INTO stock_availability (part_id, stock_quantity) VALUES (?, 1)').run(pump);
const stockOf = () => db.prepare('SELECT stock_quantity FROM stock_availability WHERE part_id=?').get(pump).stock_quantity;
const cmp = Number(db.prepare("INSERT INTO complaints (complaint_number, machine_no, customer_name, problem, status, assigned_to) VALUES ('CMP-T-1','BE100','Ram Singh','Pump noise','visited',?)").run(eng).lastInsertRowid);

const sessions = {};
const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
Object.assign(app.locals, require('../lib/i18n').defaultLocals);
app.locals.UPLOADS_DIR = fs.mkdtempSync(require('os').tmpdir() + '/wc-');
app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: '20mb' }));
app.use((req, res, next) => {
  const uid = Number(req.get('x-user'));
  req.session = sessions[uid] ||= { userId: uid };
  const u = db.prepare('SELECT id, username, full_name, role, position_code FROM users WHERE id=?').get(uid);
  const perms = getPositionPermissions(u.position_code, u.role);
  res.locals.flash = req.session.flash || {}; delete req.session.flash;
  Object.assign(res.locals, { user: u, settings: {}, unreadCount: 0, currentPath: req.path,
    hasPerm: (p) => perms.includes('*') || perms.includes(p), dbTime: (v) => v ? new Date(v) : null });
  next();
});
app.use('/warranty', wr);

let base, server;
test.before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
test.after(() => { server.closeAllConnections(); server.close(); });

const json = (u, who, body) => fetch(base + u, { method: 'POST', headers: { 'x-user': who, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
const form = (u, who, body = {}) => fetch(base + u, { method: 'POST', redirect: 'manual',
  headers: { 'x-user': who, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
const get = (u, who) => fetch(base + u, { redirect: 'manual', headers: { 'x-user': who } });
const PHOTO = 'data:image/jpeg;base64,' + Buffer.from('hour-meter').toString('base64');
const claim = (id) => db.prepare('SELECT * FROM warranty_claims WHERE id=?').get(id);
const left = (id) => wr.blockers({ c: claim(id), items: db.prepare('SELECT * FROM warranty_claim_items WHERE claim_id=?').all(id),
  wdc: db.prepare("SELECT * FROM warranty_challans WHERE claim_id=? AND status<>'cancelled'").get(id), wir: db.prepare('SELECT * FROM warranty_receipts WHERE claim_id=?').get(id) });

test('warranty is 1 year from sale or 2000 hours, whichever comes first', () => {
  assert.equal(wr.eligibility('2026-01-10', '2027-01-10', 1999).eligibility, 'in');
  assert.equal(wr.eligibility('2026-01-10', '2027-01-11', 100).eligibility, 'out');
  assert.equal(wr.eligibility('2026-01-10', '2026-06-01', 2001).eligibility, 'out');
  assert.equal(wr.eligibility(null, '2026-06-01', 10).eligibility, 'unknown');
});

let A, B;
test('the service desk opens a claim from a complaint; hour photo and parts are required', async () => {
  const bad = await json('/warranty', coord, { complaint_id: cmp, failure_date: ago(1), hour_reading: '640', failure_description: 'Pump failed', items: [{ description: 'x' }] });
  assert.match(bad.error, /photo/);
  assert.equal((await json('/warranty', store, { machine_no: 'BE100' })).ok, false);   // store cannot open
  const j = await json('/warranty', coord, { complaint_id: cmp, failure_date: ago(1), hour_reading: '640', failure_description: 'Pump failed',
    hour_photo: PHOTO, items: [{ part_no: 'HP-1', description: 'Hydraulic Pump', qty: 1, return_required: true }] });
  assert.equal(j.ok, true);
  A = j.id;
  const c = claim(A);
  assert.match(c.claim_no, /^WC-\d\d-\d\d\/0001$/);
  assert.equal(c.eligibility, 'in');
  assert.equal(c.customer_name, 'Ram Singh');
  assert.equal(db.prepare('SELECT unit_value FROM warranty_claim_items WHERE claim_id=?').get(A).unit_value, 12000);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id=? AND title LIKE 'Warranty claim to approve%'").get(hos));
});

test('only the Head of Service approves; route "stock" makes the warranty challan at once', async () => {
  await form(`/warranty/${A}/approve`, other, { action: 'approve', route: 'stock' });
  assert.equal(claim(A).approval_status, 'pending');
  await form(`/warranty/${A}/approve`, hos, { action: 'approve' });                 // no route chosen
  assert.equal(claim(A).approval_status, 'pending');
  await form(`/warranty/${A}/approve`, hos, { action: 'approve', route: 'stock' });
  assert.equal(claim(A).approval_status, 'approved');
  const wdc = db.prepare('SELECT * FROM warranty_challans WHERE claim_id=?').get(A);
  assert.match(wdc.wdc_no, /^WDC-/);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id=? AND title='Warranty challan: parts to send'").get(store));
});

test('store dispatches (stock out); engineer confirms fitting; closing waits for Bull and the failed part', async () => {
  await form(`/warranty/${A}/close`, hos);
  assert.equal(claim(A).status, 'open');
  await form(`/warranty/${A}/wdc/dispatch`, coord);                                  // desk cannot dispatch
  assert.equal(stockOf(), 1);
  await form(`/warranty/${A}/wdc/dispatch`, store, { dispatch_notes: 'Bike' });
  assert.equal(stockOf(), 0);
  await form(`/warranty/${A}/fitted`, eng, { fitted_note: 'Pump replaced' });
  assert.ok(claim(A).fitted_at);
  assert.deepEqual(left(A).length, 3);   // Bull claim no, Bull replacement, failed part back
  const page = await (await get(`/warranty/${A}`, hos)).text();
  assert.match(page, /Hydraulic Pump/);
});

test('Bull claim, receipt puts the replacement back in stock, failed part returned, then close', async () => {
  await form(`/warranty/${A}/receipt`, store);                                       // not sent to Bull yet
  assert.equal(db.prepare('SELECT COUNT(*) c FROM warranty_receipts').get().c, 0);
  await form(`/warranty/${A}/bull`, coord, { bull_claim_no: 'BULL-778' });
  assert.equal(claim(A).bull_status, 'pending');
  await form(`/warranty/${A}/receipt`, store, { bull_ref: 'INV-9' });
  assert.equal(stockOf(), 1);
  assert.equal(claim(A).bull_status, 'approved');
  const item = db.prepare('SELECT id FROM warranty_claim_items WHERE claim_id=?').get(A).id;
  await form(`/warranty/${A}/items/${item}/return`, coord, { return_ref: 'LR-55' });
  assert.deepEqual(left(A), []);
  await form(`/warranty/${A}/close`, coord);                                         // desk cannot close
  assert.equal(claim(A).status, 'open');
  await form(`/warranty/${A}/close`, hos, { close_notes: 'Done' });
  assert.equal(claim(A).status, 'closed');
});

test('route "bull": receipt first, then the challan; out of warranty needs a goodwill reason', async () => {
  const j = await json('/warranty', coord, { machine_no: 'BE200', failure_date: ago(1), hour_reading: '900', failure_description: 'Seal leak',
    hour_photo: PHOTO, items: [{ part_no: 'HP-1', description: 'Hydraulic Pump', qty: 1 }] });
  B = j.id;
  assert.equal(claim(B).eligibility, 'out');
  await form(`/warranty/${B}/approve`, hos, { action: 'approve', route: 'bull' });
  assert.equal(claim(B).approval_status, 'pending');
  await form(`/warranty/${B}/approve`, hos, { action: 'approve', route: 'bull', note: 'Good customer, 2 machines' });
  assert.equal(claim(B).approval_status, 'approved');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM warranty_challans WHERE claim_id=?').get(B).c, 0);
  await form(`/warranty/${B}/bull`, coord, { bull_claim_no: 'BULL-900' });
  await form(`/warranty/${B}/receipt`, store);
  assert.equal(stockOf(), 2);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM warranty_challans WHERE claim_id=?').get(B).c, 1);
  await form(`/warranty/${B}/wdc/dispatch`, store);
  assert.equal(stockOf(), 1);
  await form(`/warranty/${B}/fitted`, eng);
  assert.deepEqual(left(B), []);
});

test('admin cancelling a dispatched warranty challan puts the stock back', async () => {
  const j = await json('/warranty', coord, { machine_no: 'BE100', failure_date: ago(1), hour_reading: '700', failure_description: 'Again',
    hour_photo: PHOTO, items: [{ part_no: 'HP-1', description: 'Hydraulic Pump', qty: 1 }] });
  await form(`/warranty/${j.id}/approve`, hos, { action: 'approve', route: 'stock' });
  await form(`/warranty/${j.id}/wdc/dispatch`, store);
  assert.equal(stockOf(), 0);
  await form(`/warranty/${j.id}/wdc/cancel`, users.admin.id, { reason: 'Wrong machine' });
  assert.equal(stockOf(), 1);
  assert.equal(db.prepare("SELECT status FROM warranty_challans WHERE claim_id=?").get(j.id).status, 'cancelled');
  // Bull rejects → cost bearer required
  await form(`/warranty/${j.id}/bull`, coord, { bull_claim_no: 'BULL-1' });
  await form(`/warranty/${j.id}/bull-decision`, coord, { decision: 'rejected' });
  assert.equal(claim(j.id).bull_status, 'pending');
  await form(`/warranty/${j.id}/bull-decision`, coord, { decision: 'rejected', cost_borne_by: 'Super Allied' });
  assert.equal(claim(j.id).cost_borne_by, 'Super Allied');
});
