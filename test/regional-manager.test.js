// Regional Sales Manager: sales features for the whole sales team, nothing in
// service, operations or HR. Runs the real server.js, so route guards are tested
// as they are mounted, not only the menu.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const bcrypt = require('bcryptjs');
const { setupDb } = require('./helpers');

const T = setupDb();
const { db, today, customer } = T;
const hash = bcrypt.hashSync('test-pass', 4);
const ids = {};
const person = (username, position, role, manager) => {
  ids[username] = Number(db.prepare(`INSERT INTO users (username,password_hash,full_name,role,position_code,manager_id,department)
    VALUES (?,?,?,?,?,?,(SELECT section FROM org_positions WHERE code=?))`).run(username, hash, 'P ' + username, role, position, manager || null, position).lastInsertRowid);
  return ids[username];
};
db.prepare("UPDATE users SET password_hash=? WHERE username='admin'").run(hash);
person('rsm', 'rsm', 'manager');                 // stored role still the old one: the position must win
person('officer', 'sales_officer', 'sales', ids.rsm);
person('engineer', 'service_engineer', 'service');
person('hrlady', 'hr_admin_mgr', 'hr');
person('headsales', 'head_sales', 'manager');
person('ncr', 'ncr_branch_mgr', 'manager');

let n = 0;
const enquiry = (name, extra = {}) => Number(db.prepare(`INSERT INTO enquiries (enquiry_number,customer_name,phone,assigned_to,interest_class,current_stage,status,created_at)
  VALUES (?,?,'9876543210',?,?,?,?,?)`).run('ENQ-T-' + (++n), name, extra.to || null, extra.cls || '', extra.stage || 'phone_followup', extra.status || 'active', extra.at || '2026-12-01 05:00:00').lastInsertRowid);
const cold = enquiry('Old Cold', { to: ids.officer, cls: 'COLD', at: '2026-11-01 05:00:00' });
enquiry('New Hot', { cls: 'HOT' });
enquiry('Said No', { cls: 'NOT_INTERESTED' });
enquiry('Bought Elsewhere', { cls: 'ALREADY_PURCHASED' });
enquiry('Already Lost', { status: 'lost' });
enquiry('Past Stage', { stage: 'enquiry_generated' });
const visited = enquiry('Was Visited', { to: ids.officer });
db.prepare('INSERT INTO enquiry_visits (enquiry_id,visit_date,created_by) VALUES (?,?,?)').run(visited, today, ids.officer);
const fieldVisit = (uid, name) => db.prepare('INSERT INTO field_visits (user_id,customer_name,lat,lng) VALUES (?,?,28.98,77.70)').run(uid, name);
fieldVisit(ids.officer, 'Sales Site'); fieldVisit(ids.engineer, 'Service Site');
const cust = customer('Team Customer', { created_by: ids.officer });
const quote = Number(db.prepare(`INSERT INTO quotations (quotation_number,financial_year,serial_number,customer_id,machine_id,user_id,basic_price)
  VALUES ('26-27/901','26-27',901,?,(SELECT id FROM machines LIMIT 1),?,1000000)`).run(cust, ids.officer).lastInsertRowid);
const lt = db.prepare("SELECT id FROM leave_types WHERE code='CL'").get().id;
const leave = (uid) => Number(db.prepare("INSERT INTO leaves (user_id,leave_type_id,start_date,end_date,days) VALUES (?,?,?,?,1)").run(uid, lt, today, today).lastInsertRowid);
const teamLeave = leave(ids.officer), otherLeave = leave(ids.engineer);

let child, base;
const jar = {};
test.before(async () => {
  const port = await new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: port, DB_PATH: T.dbPath }, stdio: 'ignore' });
  for (let i = 0; ; i++) {
    try { await fetch(base + '/login'); break; } catch (e) { if (i > 100) throw e; await new Promise(r => setTimeout(r, 100)); }
  }
  for (const who of ['admin', 'rsm', 'officer', 'hrlady', 'headsales', 'ncr']) {
    const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: who, password: 'test-pass' }) });
    jar[who] = (r.headers.getSetCookie().find(c => c.startsWith('connect.sid')) || '').split(';')[0];
    assert.ok(jar[who], 'login ' + who);
  }
});
test.after(() => child?.kill());
const get = (u, who) => fetch(base + u, { headers: { cookie: jar[who] }, redirect: 'manual' });
const post = (u, who, body) => fetch(base + u, { method: 'POST', headers: { cookie: jar[who] }, redirect: 'manual', body: new URLSearchParams(body) });
const page = async (u, who) => { const r = await get(u, who); assert.equal(r.status, 200, `${who} ${u}`); return r.text(); };

test('home is the sales dashboard, not the telecaller page', async () => {
  const html = await page('/', 'rsm');
  assert.match(html, /Regional Sales Dashboard/);
  assert.match(html, /Sales Site/);
  assert.doesNotMatch(html, /Service Site/);
  assert.match(html, /const points = \[\[28\.98,77\.7\]\];/);      // sales team only
  assert.match(await page('/?visit=1', 'rsm'), /openVisitModal/);
  assert.match(await page('/regional-dashboard', 'admin'), /Regional Sales Dashboard/);
  assert.equal((await get('/regional-dashboard', 'officer')).status, 302);
});

test('pending for visit: open, not visited, still worth a visit; hottest first', async () => {
  const { regionalDashboard } = require('../lib/regionalDashboard');
  const d = regionalDashboard();
  assert.deepEqual(d.pendingVisits.map(e => e.customer_name), ['New Hot', 'Old Cold']);
  assert.equal(d.kpi.pending, 2);
  assert.equal(d.kpi.unassigned, 1);
  assert.equal(d.kpi.visitsToday, 2);                               // site visit + enquiry visit
  assert.deepEqual(d.team.map(p => [p.username, p.today, p.pending]).filter(p => p[0] === 'officer'), [['officer', 2, 1]]);
  const list = await page('/enquiries?status=active&visit=pending', 'rsm');
  assert.match(list, /New Hot/); assert.match(list, /Old Cold/);
  assert.doesNotMatch(list, /Was Visited|Said No|Bought Elsewhere/);
});

test('every sales page opens', async () => {
  for (const u of ['/my-leads', '/enquiries', '/enquiries/pipeline', '/enquiries/dashboard', '/enquiries/sales-manager', '/customers', '/quotations', '/quotations/new',
    '/telecaller', '/telecaller/reports', '/telecaller/territories', '/telecaller/config', '/visits', '/visits/admin', '/route-map', '/route-map/heatmap',
    '/salespersons', '/salespersons/reports/summary', '/attendance', '/leaves', '/salary', '/profile', '/hr/leaves', `/enquiries/${cold}`, `/quotations/${quote}`]) await page(u, 'rsm');
});

test('service, operations and HR pages are closed, by address as well as in the menu', async () => {
  for (const u of ['/complaints', '/warranty', '/sold-machines', '/spare-quotations', '/spare-parts', '/stock', '/part-orders', '/challans', '/form-22', '/machines',
    '/machines/price-update', '/hr/dashboard', '/hr/employees', '/hr/salary', '/hr/attendance', '/org-chart', '/users', '/settings/none'])
    assert.notEqual((await get(u, 'rsm')).status, 200, u);
  const html = await page('/', 'rsm');
  assert.doesNotMatch(html, /href="\/(complaints|warranty|spare-quotations|form-22|machines|hr\/employees|hr\/salary|org-chart)"/);
});

test('field visits and routes stop at the sales team', async () => {
  const visits = await page('/visits/admin', 'rsm');
  assert.match(visits, /Sales Site/); assert.doesNotMatch(visits, /Service Site|P engineer/);
  assert.doesNotMatch(await page('/route-map/heatmap', 'rsm'), /Service Site|P engineer/);
  assert.equal((await get(`/route-map/api/day?user=${ids.officer}&date=2020-01-01`, 'rsm')).status, 200);
  assert.equal((await get(`/route-map/api/day?user=${ids.engineer}&date=2020-01-01`, 'rsm')).status, 403);
  assert.match(await page('/visits/admin', 'admin'), /Service Site/);   // admin still sees everyone
});

test('sees the team\'s customers and quotations, but cannot edit another person\'s quotation', async () => {
  assert.match(await page('/customers', 'rsm'), /Team Customer/);
  const q = await page('/quotations', 'rsm');
  assert.match(q, /26-27\/901/); assert.doesNotMatch(q, new RegExp(`/quotations/${quote}/edit`));
  assert.equal((await get(`/quotations/${quote}/edit`, 'rsm')).status, 302);
  await post(`/quotations/${quote}/delete`, 'rsm', {});
  assert.equal(db.prepare('SELECT cancelled_at FROM quotations WHERE id=?').get(quote).cancelled_at, null);
  await post(`/customers/${cust}/delete`, 'rsm', {});
  assert.equal(db.prepare('SELECT deleted_at FROM customers WHERE id=?').get(cust).deleted_at, null);
});

test('assigning from the dashboard returns there', async () => {
  const r = await post(`/enquiries/${cold}/assign`, 'rsm', { assigned_to: ids.headsales, redirect: '/' });
  assert.equal(r.headers.get('location'), '/');
  assert.equal(db.prepare('SELECT assigned_to FROM enquiries WHERE id=?').get(cold).assigned_to, ids.headsales);
});

test('approves leave only for people routed to them', async () => {
  const html = await page('/hr/leaves', 'rsm');
  assert.match(html, /P officer/); assert.doesNotMatch(html, /P engineer/);
  await post(`/hr/leaves/${otherLeave}/review`, 'rsm', { status: 'approved' });
  await post(`/hr/leaves/${teamLeave}/review`, 'rsm', { status: 'approved' });
  const st = (id) => db.prepare('SELECT status FROM leaves WHERE id=?').get(id).status;
  assert.equal(st(otherLeave), 'pending');
  assert.equal(st(teamLeave), 'approved');
});

test('organisation chart: HR and admin only', async () => {
  for (const who of ['admin', 'hrlady']) await page('/org-chart', who);
  for (const who of ['rsm', 'headsales', 'ncr', 'officer']) assert.equal((await get('/org-chart', who)).status, 302, who);
  assert.doesNotMatch(await page('/hr/dashboard', 'ncr'), /href="\/org-chart"/);
  await page('/complaints', 'ncr');                                  // other managers keep their access
});

test('Head of Sales: same home and team maps, manager pages kept', async () => {
  const html = await page('/', 'headsales');
  assert.match(html, /Regional Sales Dashboard/);
  assert.match(html, /href="\/route-map\/heatmap"/);
  assert.match(await page('/?visit=1', 'headsales'), /openVisitModal/);
  assert.doesNotMatch(await page('/route-map/heatmap', 'headsales'), /Service Site|P engineer/);
  assert.equal((await get(`/route-map/api/day?user=${ids.officer}&date=2020-01-01`, 'headsales')).status, 200);
  assert.equal((await get(`/route-map/api/day?user=${ids.engineer}&date=2020-01-01`, 'headsales')).status, 403);
  for (const u of ['/complaints', '/spare-quotations', '/machines', '/hr/employees', '/visits/admin']) await page(u, 'headsales');
  assert.equal((await get('/', 'ncr')).headers.get('location'), '/telecaller');   // other managers unchanged
});

test('DSE report opens for Levels 1 to 3 only', async () => {
  for (const who of ['admin', 'headsales', 'ncr', 'rsm', 'hrlady']) await page('/dse-report', who);
  for (const u of ['/dse-report', '/dse-report/pdf']) assert.equal((await get(u, 'officer')).status, 302, u);
  assert.doesNotMatch(await page('/', 'officer'), /href="\/dse-report"/);
});

test('the role follows the position when the admin moves someone', async () => {
  const role = (u) => db.prepare('SELECT role FROM users WHERE id=?').get(ids[u]).role;
  await post('/org-chart/place', 'admin', { user_id: ids.ncr, position_code: 'rsm' });
  assert.equal(role('ncr'), 'sales_manager');
  await post('/org-chart/place', 'admin', { user_id: ids.ncr, position_code: 'head_sales' });
  assert.equal(role('ncr'), 'manager');
});
