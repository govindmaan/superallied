// DSE report: attendance, meter distance and customers met per day.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('ejs');
const { setupDb } = require('./helpers');

const T = setupDb();
const { db } = T;
const { parseRange, dseReport, canGenerate } = require('../lib/dseReport');
const { todayIST } = require('../lib/dates');

const person = (n, pos) => Number(db.prepare("INSERT INTO users (username,password_hash,full_name,role,position_code,date_of_joining) VALUES (?,'x',?,'sales',?,'2026-11-03')").run(n, n, pos).lastInsertRowid);
const dse = person('Dse One', 'sales_officer');
person('Engineer', 'service_engineer');
// Mon 2 Nov: before joining. Tue 3 present. Wed 4 absent. Thu 5 leave. Fri 6 present, no end meter. Sat 7 marked absent by admin. Sun 8.
const att = (d, inn, out, marked = '') => db.prepare('INSERT INTO attendance (user_id,date,check_in_time,check_out_time,marked) VALUES (?,?,?,?,?)').run(dse, d, inn, out, marked);
att('2026-11-03', '2026-11-03T03:35:00.000Z', '2026-11-03T13:00:00.000Z');
att('2026-11-06', '2026-11-06T03:40:00.000Z', null);
att('2026-11-07', '2026-11-07T03:40:00.000Z', null, 'absent');
db.prepare("INSERT INTO leaves (user_id,leave_type_id,start_date,end_date,days,status) VALUES (?,(SELECT id FROM leave_types LIMIT 1),'2026-11-05','2026-11-05',1,'approved')").run(dse);
db.prepare("INSERT INTO expense_journeys (user_id,date,start_km,end_km,total_km) VALUES (?,'2026-11-03',1000,1042.5,42.5)").run(dse);
db.prepare("INSERT INTO expense_journeys (user_id,date,start_km) VALUES (?,'2026-11-06',1042.5)").run(dse);
const enq = Number(db.prepare("INSERT INTO enquiries (enquiry_number,customer_name,phone,village_city,district,assigned_to) VALUES ('E1','Ram <b>Singh</b>','9876543210','Mawana','Meerut',?)").run(dse).lastInsertRowid);
const site = (name, phone, at, o = {}) => db.prepare('INSERT INTO field_visits (user_id,customer_name,phone,visit_time,lat,lng,address,purpose) VALUES (?,?,?,?,?,?,?,?)').run(dse, name, phone, at, o.lat ?? null, o.lng ?? null, o.address || '', o.purpose || '');
site('Ram Singh', '+919876543210', '2026-11-03 05:00:00', { lat: 29.1, lng: 77.9, purpose: 'Demo' });
db.prepare("INSERT INTO enquiry_visits (enquiry_id,purpose,created_by,created_at) VALUES (?,'Price talk',?,'2026-11-03 05:30:00')").run(enq, dse);   // same customer, same day
site('Typed Address', '9812345678', '2026-11-03 20:00:00', { address: 'Near bus stand, Hapur' });                                                  // 1:30 am on the 4th in India
site('Ram Singh', '9876543210', '2026-11-06 06:00:00');

const [r] = dseReport({ from: '2026-11-02', to: '2026-11-08' });
const day = (d) => r.days.find(x => x.date === d);

test('only field sales staff are in the report', () => {
  assert.deepEqual(dseReport({ from: '2026-11-02', to: '2026-11-08' }).map(p => p.name), ['Dse One', 'sales1']);
});

test('attendance of each day', () => {
  assert.deepEqual(r.days.map(d => d.status), ['Not joined', 'Present', 'Absent', 'Leave', 'Present', 'Absent', 'Sunday']);
  assert.deepEqual([r.totals.present, r.totals.absent, r.totals.leave], [2, 2, 1]);
});

test('distance comes from the meter; a day without both readings is reported, not counted as zero', () => {
  assert.equal(day('2026-11-03').km, 42.5);
  assert.equal(day('2026-11-06').km, null);
  assert.equal(r.totals.km, 42.5);
  assert.equal(r.totals.kmMissing, 1);
});

test('customers met: one line per customer per day, on the India date, with a location', () => {
  const v = day('2026-11-03').visits;
  assert.equal(v.length, 1);
  assert.equal(v[0].purpose, 'Demo, Price talk');
  assert.equal(v[0].area, 'Mawana, Meerut');
  assert.deepEqual(v[0].gps, { lat: 29.1, lng: 77.9 });
  assert.equal(day('2026-11-04').visits[0].place, 'Near bus stand, Hapur');
  assert.equal(day('2026-11-06').visits[0].area, 'Mawana, Meerut');     // from the customer's enquiry
  assert.equal(r.totals.met, 3);
  assert.equal(r.totals.customers, 2);
});

test('day, week, month and selected dates', () => {
  const p = (q) => { const x = parseRange(q); return [x.from, x.to]; };
  assert.deepEqual(p({ period: 'day', date: '2026-11-04' }), ['2026-11-04', '2026-11-04']);
  assert.deepEqual(p({ period: 'week', date: '2026-11-04' }), ['2026-11-01', '2026-11-07']);
  assert.deepEqual(p({ period: 'month', date: '2026-11-15' }), ['2026-11-01', '2026-11-30']);
  assert.deepEqual(p({ period: 'month', date: '2026-02-15' }), ['2026-02-01', '2026-02-28']);
  assert.deepEqual(p({ period: 'custom', from: '2026-11-09', to: '2026-11-03' }), ['2026-11-03', '2026-11-09']);
  assert.ok(parseRange({ period: 'custom', from: '2026-01-01', to: '2026-11-01' }).error);
  assert.ok(parseRange({ period: 'custom', from: 'x' }).error);
  assert.equal(parseRange({ period: 'month' }).to, todayIST());           // never past today
});

test('Levels 1 to 3 and admin may generate it', () => {
  const as = (level, admin) => canGenerate({ locals: { user: { position_level: level }, hasPerm: () => !!admin } });
  assert.deepEqual([1, 2, 3, 4, 5, undefined].map(l => as(l)), [true, true, true, false, false, false]);
  assert.equal(as(undefined, true), true);
});

test('the PDF page has the feedback column and escapes customer text', async () => {
  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'dse-report-pdf.ejs'), { report: [r], range: { from: '2026-11-02', to: '2026-11-08' }, settings: {}, by: 'Tester' });
  for (const s of ['<th>Feedback</th>', '9812345678', 'Near bus stand, Hapur', '42.5 km', 'Mawana, Meerut']) assert.ok(html.includes(s), s);
  assert.ok(!html.includes('<b>Singh</b>'));
});
