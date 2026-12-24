// DSE report: for each field salesperson and day, attendance, distance by bike
// meter, and the customers met with phone and location. The PDF adds a blank
// Feedback column to fill in by hand.
const { db } = require('../db');
const { todayIST } = require('./dates');
const { statusOf, addDays, isDate } = require('./attendance');
const { FIELD_SQL } = require('./salesTeam');

const PERIODS = ['day', 'week', 'month', 'custom'];
const MAX_DAYS = 92;

// Levels 1, 2 and 3 of the organisation chart (and admin) may generate it
function canGenerate(res) {
  const level = res.locals.user?.position_level;
  return !!res.locals.hasPerm?.('*') || (level >= 1 && level <= 3);
}

// Query → { period, date, from, to }. Weeks run Sunday–Saturday, like the TA bills
// and the heatmap. Nothing after today is included.
function parseRange(q) {
  const today = todayIST();
  const period = PERIODS.includes(q.period) ? q.period : 'day';
  const date = isDate(q.date) && q.date <= today ? q.date : today;
  let from = date, to = date;
  if (period === 'week') { from = addDays(date, -new Date(date + 'T00:00:00Z').getUTCDay()); to = addDays(from, 6); }
  if (period === 'month') { from = date.slice(0, 7) + '-01'; to = addDays(addDays(from, 31).slice(0, 7) + '-01', -1); }
  if (period === 'custom') {
    if (!isDate(q.from) || !isDate(q.to)) return { period, date, from: isDate(q.from) ? q.from : today, to: today, error: 'Choose the from and to dates.' };
    from = q.from; to = q.to;
    if (from > to) [from, to] = [to, from];
  }
  if (to > today) to = today;
  if (from > to) from = to;
  const days = (Date.parse(to) - Date.parse(from)) / 864e5 + 1;
  if (days > MAX_DAYS) return { period, date, from, to, error: `Choose at most ${MAX_DAYS} days.` };
  return { period, date, from, to };
}

const iso = (v) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(v || '') ? v.replace(' ', 'T') + 'Z' : v;
const phone10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);

// Field staff to choose from
function people() {
  return db.prepare(`SELECT u.id, u.full_name, u.username FROM users u
    WHERE COALESCE(u.is_hr_active,1)=1 AND ${FIELD_SQL('u')} ORDER BY u.full_name`).all();
}

// Site punch-ins and enquiry visits, placed on the day they were recorded.
// The same customer recorded twice in a day (both ways) becomes one line.
function customersMet(uid, from, to) {
  const rows = db.prepare(`
    SELECT date(visit_time,'+330 minutes') AS day, visit_time AS at, customer_name, contact_person, phone, purpose,
           address AS place, lat, lng, '' AS village, '' AS district
      FROM field_visits WHERE user_id=? AND date(visit_time,'+330 minutes') BETWEEN ? AND ?
    UNION ALL
    SELECT date(v.created_at,'+330 minutes'), v.created_at, e.customer_name, '', e.phone, v.purpose,
           v.visit_location, v.lat, v.lng, e.village_city, e.district
      FROM enquiry_visits v JOIN enquiries e ON e.id=v.enquiry_id
      WHERE v.created_by=? AND date(v.created_at,'+330 minutes') BETWEEN ? AND ?
    ORDER BY 2`).all(uid, from, to, uid, from, to);
  const known = db.prepare(`SELECT village_city, district FROM enquiries
    WHERE phone=? AND (COALESCE(village_city,'')<>'' OR COALESCE(district,'')<>'') ORDER BY id DESC LIMIT 1`);
  const byKey = new Map();
  for (const r of rows) {
    const ph = phone10(r.phone);
    const key = `${r.day}|${ph || String(r.customer_name).trim().toLowerCase()}`;
    const gps = r.lat != null && r.lng != null && !(r.lat === 0 && r.lng === 0) ? { lat: r.lat, lng: r.lng } : null;
    const area = [r.village, r.district].filter(Boolean).join(', ');
    const seen = byKey.get(key);
    if (seen) {
      seen.gps ||= gps; seen.place ||= r.place || ''; seen.area ||= area;
      if (r.purpose && !seen.purpose.split(', ').includes(r.purpose)) seen.purpose = [seen.purpose, r.purpose].filter(Boolean).join(', ');
      continue;
    }
    byKey.set(key, { day: r.day, at: iso(r.at), customer: r.customer_name, contact: r.contact_person || '', phone: r.phone || '',
      purpose: r.purpose || '', place: r.place || '', area, gps, key: ph || key.split('|')[1] });
  }
  const list = [...byKey.values()];
  // A punch-in has only GPS: add the village and district from the customer's enquiry
  for (const v of list) if (!v.area && !v.place && v.key.length === 10) {
    const k = known.get(v.key);
    if (k) v.area = [k.village_city, k.district].filter(Boolean).join(', ');
  }
  return list;
}

const STATUS = { present: 'Present', absent: 'Absent', leave: 'Leave' };

function forPerson(u, from, to) {
  const today = todayIST();
  const att = new Map(db.prepare('SELECT * FROM attendance WHERE user_id=? AND date BETWEEN ? AND ?').all(u.id, from, to).map(a => [a.date, a]));
  const km  = new Map(db.prepare('SELECT * FROM expense_journeys WHERE user_id=? AND date BETWEEN ? AND ?').all(u.id, from, to).map(j => [j.date, j]));
  const leaves = db.prepare("SELECT start_date, end_date FROM leaves WHERE user_id=? AND status='approved' AND start_date<=? AND end_date>=?").all(u.id, to, from);
  const met = customersMet(u.id, from, to);
  // Days before the person joined are not absences
  const joined = u.date_of_joining || db.prepare("SELECT date(?,'+330 minutes') AS d").get(u.created_at).d || '';

  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const a = att.get(d), j = km.get(d), visits = met.filter(v => v.day === d);
    let status = STATUS[statusOf(a)];
    if (!status) {
      if (leaves.some(l => l.start_date <= d && l.end_date >= d)) status = 'Leave';
      else if (joined && d < joined) status = 'Not joined';
      else if (new Date(d + 'T00:00:00Z').getUTCDay() === 0) status = 'Sunday';
      else status = d === today ? 'Not checked in' : 'Absent';
    }
    // Distance is known only when the day has both meter readings
    const complete = !!j && j.start_km > 0 && j.end_km > 0;
    days.push({ date: d, status, in: iso(a?.check_in_time) || null, out: iso(a?.check_out_time) || null,
      km: complete ? (j.total_km || 0) : null, startKm: j?.start_km || null, endKm: j?.end_km || null, visits });
  }
  const count = (s) => days.filter(x => x.status === s).length;
  return { id: u.id, name: u.full_name || u.username, code: u.employee_code || '', title: u.position_title || u.designation || '', mobile: u.mobile || '', days,
    totals: { present: count('Present'), absent: count('Absent'), leave: count('Leave'),
      km: days.reduce((t, x) => t + (x.km || 0), 0),
      kmMissing: days.filter(x => x.status === 'Present' && x.km === null).length,
      met: days.reduce((t, x) => t + x.visits.length, 0), customers: new Set(met.map(v => v.key)).size } };
}

// userId: one person, or null for the whole field team (people who have left
// are included when they worked in the period)
function dseReport({ from, to, userId = null }) {
  const worked = `(EXISTS (SELECT 1 FROM attendance a WHERE a.user_id=u.id AND a.date BETWEEN ? AND ?)
    OR EXISTS (SELECT 1 FROM field_visits f WHERE f.user_id=u.id AND date(f.visit_time,'+330 minutes') BETWEEN ? AND ?))`;
  const users = db.prepare(`SELECT u.*, p.title AS position_title FROM users u LEFT JOIN org_positions p ON p.code=u.position_code
    WHERE ${FIELD_SQL('u')} AND (COALESCE(u.is_hr_active,1)=1 OR ${worked}) ${userId ? 'AND u.id=?' : ''}
    ORDER BY u.full_name`).all(from, to, from, to, ...(userId ? [userId] : []));
  return users.map(u => forPerson(u, from, to));
}

module.exports = { PERIODS, MAX_DAYS, canGenerate, parseRange, people, dseReport };
