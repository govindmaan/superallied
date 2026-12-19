// JSON APIs for forms and search, photo uploads, uploaded files and the ID card.
const express = require('express');
const path = require('path');
const fs = require('fs');
const { db, getSettings } = require('../db');
const { requireLogin } = require('../lib/auth');
const { generatePDF } = require('../pdf');
const { UPLOADS_DIR } = require('../lib/assets');

const router = express.Router();

// ── API ───────────────────────────────────────────────────────────────────────
router.get('/api/machines/:id', requireLogin, (req, res) => {
  const m = db.prepare('SELECT * FROM machines WHERE id = ?').get(req.params.id);
  // Dealer purchase price (profit data) is admin-only
  if (m && !res.locals.hasPerm('*')) delete m.purchase_price;
  res.json(m || {});
});

// ── Spare parts machine lookup ─────────────────────────────────────────────────
router.get('/api/spare/machine-lookup', requireLogin, (req, res) => {
  const no = req.query.no || '';
  const m = db.prepare('SELECT * FROM sold_machines WHERE machine_no = ? COLLATE NOCASE').get(no.trim());
  res.json(m || {});
});

router.get('/api/customers/search', requireLogin, (req, res) => {
  const q = req.query.q || '';
  const isAdmin = res.locals.hasPerm('*');
  let sql = "SELECT id, name, phone, gstin FROM customers WHERE deleted_at IS NULL AND (name LIKE ? OR phone LIKE ?)";
  const params = [`%${q}%`, `%${q}%`];
  if (!isAdmin) { sql += ' AND created_by=?'; params.push(req.session.userId); }
  sql += ' LIMIT 10';
  const rows = db.prepare(sql).all(...params);
  res.json(rows);
});

// ── Universal Search API ──────────────────────────────────────────────────────
router.get('/api/search', requireLogin, (req, res) => {
  const query = (req.query.q || '').trim().toLowerCase();
  if (!query || query.length < 2) {
    return res.json({ results: [] });
  }

  const results = [];
  const CAT_LIMIT = 5; // max results per category so no one section crowds out others
  // Each section only returns what this user may see elsewhere in the app
  const role    = res.locals.user?.role;
  const uid     = req.session.userId;
  const isAdmin = role === 'admin';
  const isMgr   = ['admin', 'manager'].includes(role);
  const can     = (p) => isAdmin || res.locals.hasPerm(p);
  const none    = [];  // result for sections this user can't see

  try {
    // ── Machines: model_code, display_name ────────────────────────────────────
    const machines = db.prepare(`
      SELECT id, display_name, model_code, basic_price
      FROM machines
      WHERE active=1 AND (LOWER(display_name) LIKE ? OR LOWER(model_code) LIKE ?)
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, CAT_LIMIT);

    machines.forEach(m => results.push({
      category: 'Machines',
      title: m.display_name,
      meta: `${m.model_code} • ₹${m.basic_price.toLocaleString('en-IN')}`,
      link: `/machines/${m.id}`
    }));

    // ── Enquiries: number, customer name, phone ───────────────────────────────
    const enquiries = !(can('enquiries') || role === 'manager') ? none : db.prepare(`
      SELECT id, enquiry_number, customer_name, phone, current_stage
      FROM enquiries
      WHERE (LOWER(enquiry_number) LIKE ? OR LOWER(customer_name) LIKE ? OR phone LIKE ?)
        ${isMgr ? '' : `AND assigned_to = ${Number(uid)}`}
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, CAT_LIMIT);

    enquiries.forEach(e => results.push({
      category: 'Enquiries',
      title: `${e.enquiry_number} — ${e.customer_name}`,
      meta: e.phone || '',
      link: `/enquiries/${e.id}`
    }));

    // ── Complaints: number, customer name, mobile ─────────────────────────────
    const complaints = !(can('service_complaints') || isMgr) ? none : db.prepare(`
      SELECT id, complaint_number, customer_name, customer_mobile, status
      FROM complaints
      WHERE LOWER(complaint_number) LIKE ?
        OR LOWER(customer_name) LIKE ?
        OR customer_mobile LIKE ?
      ORDER BY opened_at DESC
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, CAT_LIMIT);

    complaints.forEach(c => results.push({
      category: 'Complaints',
      title: `${c.complaint_number} — ${c.customer_name || '—'}`,
      meta: `${c.status}${c.customer_mobile ? ' • 📞 ' + c.customer_mobile : ''}`,
      link: `/complaints/${c.id}`
    }));

    // ── Telecaller Leads: lead number, customer name, phone ───────────────────
    const leads = !(can('telecaller_admin') || isMgr) ? none : db.prepare(`
      SELECT id, lead_number, customer_name, customer_phone, district
      FROM leads
      WHERE LOWER(lead_number) LIKE ?
        OR LOWER(customer_name) LIKE ?
        OR customer_phone LIKE ?
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, CAT_LIMIT);

    leads.forEach(l => results.push({
      category: 'Leads',
      title: `${l.lead_number} — ${l.customer_name}`,
      meta: `${l.district || ''}${l.customer_phone ? ' • 📞 ' + l.customer_phone : ''}`.trim().replace(/^•\s*/, ''),
      link: `/telecaller/call/${l.id}`
    }));

    // ── Databank: phone, name, district ──────────────────────────────────────
    const databank = !can('databank') ? none : db.prepare(`
      SELECT id, name, phone, district, bull_stage
      FROM databank
      WHERE phone LIKE ?
        OR LOWER(name) LIKE ?
        OR LOWER(district) LIKE ?
      ORDER BY updated_at DESC
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, CAT_LIMIT);

    databank.forEach(d => results.push({
      category: 'Databank',
      title: d.name || d.phone,
      meta: `${d.phone}${d.district ? ' • ' + d.district : ''}`,
      link: `/databank/${d.id}`
    }));

    // ── Customers: name, phone ────────────────────────────────────────────────
    const customers = !can('customers') ? none : db.prepare(`
      SELECT id, name, phone, gstin
      FROM customers
      WHERE deleted_at IS NULL AND (LOWER(name) LIKE ? OR phone LIKE ?)
        ${isAdmin ? '' : `AND created_by = ${Number(uid)}`}
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, CAT_LIMIT);

    customers.forEach(c => results.push({
      category: 'Customers',
      title: c.name,
      meta: c.phone ? `📞 ${c.phone}` : '',
      link: `/customers`
    }));

    // ── Quotations: number, customer name ────────────────────────────────────
    const quotations = !can('quotations') ? none : db.prepare(`
      SELECT q.id, q.quotation_number, c.name as customer_name, m.display_name as machine_name
      FROM quotations q
      JOIN customers c ON c.id = q.customer_id
      JOIN machines m ON m.id = q.machine_id
      WHERE (q.quotation_number LIKE ? OR LOWER(c.name) LIKE ?)
        ${isAdmin ? '' : `AND q.cancelled_at IS NULL AND q.user_id = ${Number(uid)}`}
      ORDER BY q.created_at DESC
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, CAT_LIMIT);

    quotations.forEach(q => results.push({
      category: 'Quotations',
      title: `#${q.quotation_number} - ${q.customer_name}`,
      meta: q.machine_name,
      link: `/quotations/${q.id}`
    }));

    // ── Spare Parts: part numbers, description ───────────────────────────────
    const spareParts = !can('spare_parts') ? none : db.prepare(`
      SELECT id, sap_part_no, rnd_part_no, material_description, mrp_price
      FROM spare_parts
      WHERE LOWER(sap_part_no) LIKE ? OR LOWER(rnd_part_no) LIKE ? OR LOWER(material_description) LIKE ?
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, CAT_LIMIT);

    spareParts.forEach(p => results.push({
      category: 'Spare Parts',
      title: `${p.sap_part_no || p.rnd_part_no} - ${p.material_description}`,
      meta: p.mrp_price ? `₹${p.mrp_price.toLocaleString('en-IN')}` : '',
      link: `/spare-parts`
    }));

    // ── Sold Machines: machine_no, chassis, engine, customer name ─────────────
    const soldMachines = !can('sold_machines') ? none : db.prepare(`
      SELECT id, machine_no, chassis_number, customer_name, engine_number
      FROM sold_machines
      WHERE LOWER(machine_no) LIKE ?
        OR LOWER(chassis_number) LIKE ?
        OR LOWER(engine_number) LIKE ?
        OR LOWER(customer_name) LIKE ?
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, `%${query}%`, CAT_LIMIT);

    soldMachines.forEach(s => results.push({
      category: 'Sold Machines',
      title: `${s.machine_no || s.chassis_number}${s.customer_name ? ' — ' + s.customer_name : ''}`,
      meta: s.engine_number || '',
      link: `/sold-machines/${s.id}`
    }));

    // ── Employees: name, employee_code, mobile ───────────────────────────────
    const employees = db.prepare(`
      SELECT id, full_name, employee_code, designation, mobile
      FROM users
      WHERE is_hr_active=1 AND (
        LOWER(full_name) LIKE ?
        OR LOWER(employee_code) LIKE ?
        OR mobile LIKE ?
      )
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, CAT_LIMIT);

    employees.forEach(e => results.push({
      category: 'Employees',
      title: e.full_name,
      meta: [e.employee_code, e.designation, e.mobile ? '📞 ' + e.mobile : ''].filter(Boolean).join(' • '),
      link: `/hr/employees/${e.id}`
    }));

    res.json({ results });
  } catch(e) {
    console.error('Search error:', e);
    res.json({ results: [] });
  }
});

// ── Photo / audio upload API ──────────────────────────────────────────────────
router.post('/api/upload', requireLogin, (req, res) => {
  const { data, folder } = req.body;
  const isImage = !!data?.startsWith('data:image');
  const isAudio = !!data?.startsWith('data:audio/');
  if (!isImage && !isAudio) return res.status(400).json({ error: 'Invalid file data' });

  const imgFolders   = ['attendance', 'employees', 'visits', 'expenses', 'enquiries'];
  const audioFolders = ['visits-audio'];

  let safe;
  if (isImage) {
    safe = imgFolders.includes(folder) ? folder : 'misc';
  } else {
    if (!audioFolders.includes(folder)) return res.status(400).json({ error: 'Invalid folder for audio' });
    safe = folder;
  }

  const dir   = path.join(UPLOADS_DIR, safe);
  fs.mkdirSync(dir, { recursive: true });
  const ext   = isAudio ? '.webm' : '.jpg';
  const fname = `${Date.now()}-${req.session.userId}-${Math.random().toString(36).slice(2)}${ext}`;
  fs.writeFileSync(path.join(dir, fname), Buffer.from(data.split(',')[1], 'base64'));
  res.json({ ok: true, path: `/uploads/${safe}/${fname}` });
});

// Serve uploaded files (auth-gated)
router.use('/uploads', requireLogin, express.static(UPLOADS_DIR));

// ── My ID Card ─────────────────────────────────────────────────────────────────
router.get('/id-card', requireLogin, async (req, res) => {
  const QRCode = require('qrcode');
  const emp    = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  const s      = getSettings();
  const qrData = `EMP:${emp.employee_code || emp.id}|${emp.full_name}`;
  const qrDataUrl = await QRCode.toDataURL(qrData, { width: 120, margin: 1 });
  res.render('id-card', { title: 'My ID Card', emp, settings: s, qrDataUrl, adminView: false });
});

router.get('/id-card/pdf', requireLogin, async (req, res) => {
  const QRCode = require('qrcode');
  const emp    = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  const s      = getSettings();
  const qrData = `EMP:${emp.employee_code || emp.id}|${emp.full_name}`;
  const qrDataUrl = await QRCode.toDataURL(qrData, { width: 140, margin: 1 });
  const html = await new Promise((resolve, reject) =>
    res.app.render('id-card-pdf', { emp, settings: s, qrDataUrl },
      (err, h) => err ? reject(err) : resolve(h)));
  const pdfBuffer = await generatePDF(html);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="IDCard-${emp.employee_code || emp.id}.pdf"`);
  res.send(pdfBuffer);
});

// ── API: employee list (for HR dropdowns) ─────────────────────────────────────
router.get('/api/hr/employees', requireLogin, (req, res) => {
  const employees = db.prepare("SELECT id, full_name, employee_code, department FROM users WHERE is_hr_active=1 ORDER BY full_name").all();
  res.json(employees);
});

// Phone lookup for ASO site-visit lead entry
router.get('/api/enquiries/phone', requireLogin, (req, res) => {
  const raw   = String(req.query.phone || '').replace(/\D/g, '');
  const phone = raw.length >= 10 ? raw.slice(-10) : raw;
  if (!phone) return res.json({ found: false });

  const lead = db.prepare(`
    SELECT customer_name, district, village_city, machine_interested,
           lead_source, interest_class, current_stage,
           COUNT(*) OVER (PARTITION BY phone) AS enquiry_count
    FROM enquiries WHERE phone=? ORDER BY created_at DESC LIMIT 1
  `).get(phone);

  if (!lead) return res.json({ found: false });
  return res.json({ found: true, ...lead });
});

// ── PIN availability check (public — used on login page before auth) ──────────
router.get('/api/check-pin', (req, res) => {
  const username = String(req.query.u || '').trim();
  if (!username) return res.json({ hasPinEnabled: false });
  const user = db.prepare('SELECT pin_hash FROM users WHERE username=?').get(username);
  res.json({ hasPinEnabled: !!(user?.pin_hash) });
});

module.exports = router;
