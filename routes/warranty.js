// Warranty claims: 1 year from sale or 2000 hours, whichever comes first.
//
//   Complaint ─► Warranty claim (WC) ─► Head of Service approves, picks the route
//     Route 'stock': we supply from our stock
//        WDC made at once → store dispatches (stock out) → engineer confirms fitting
//        → claim sent to Bull → Bull approves → store records WIR (stock back in)
//        (Bull rejects → who bears the cost is recorded)
//     Route 'bull': Bull supplies the part
//        claim sent to Bull → part arrives, store records WIR (stock in)
//        → WDC made → store dispatches (stock out) → engineer confirms fitting
//   Failed parts Bull wants back are sent with a courier / LR number.
//   The Head of Service closes the claim once every step is done.
// Claims, challans and receipts are never deleted.
const express = require('express');
const router  = express.Router();
const fs = require('fs');
const path = require('path');
const { db, getSettings, nextWarrantyNumber, formatINR, auditLog, createNotification, today } = require('../db');
const { warrantyApprovers, canApproveWarranty, storeDesk } = require('../lib/org');
const { generatePDFWithLetterhead } = require('../pdf');
const LETTERHEAD_PATH = path.join(__dirname, '..', 'Super Allied Letterhead.pdf');

const WARRANTY_DAYS_YEARS = 1, WARRANTY_HOURS = 2000;
const COST_BEARERS = ['Customer', 'Bull', 'Super Allied'];

// ── Who may do what (admin has '*') ──────────────────────────────────────────
const can = (res, p) => res.locals.hasPerm('*') || res.locals.hasPerm(p);
const isDesk    = (res) => can(res, 'warranty');                 // service desk / engineers
const isStore   = (res) => can(res, 'dispatch');                 // store and parts
const isApprover = (req, res) => canApproveWarranty(req.session.userId, res.locals.user?.role);
router.use((req, res, next) => (isDesk(res) || isStore(res) || isApprover(req, res)) ? next()
  : (req.session.flash = { error: "You don't have permission to access this area." }, res.redirect('/')));

const tx = (fn) => {
  db.exec('BEGIN');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
};
const flashBack = (req, res, id, msg, kind = 'error') => { req.session.flash = { [kind]: msg }; res.redirect(`/warranty/${id}`); };

// ── Warranty check: 1 year from sale and 2000 hours ──────────────────────────
function addYears(d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCFullYear(x.getUTCFullYear() + n); return x.toISOString().slice(0, 10); }
function eligibility(saleDate, failureDate, hours) {
  if (!saleDate) return { eligibility: 'unknown', reason: 'Sale date is not on record for this machine.' };
  const until = addYears(saleDate, WARRANTY_DAYS_YEARS);
  const out = [];
  if (failureDate > until) out.push(`more than 1 year since sale (warranty ended ${until})`);
  if (hours > WARRANTY_HOURS) out.push(`hour meter ${hours} is above ${WARRANTY_HOURS} hours`);
  if (out.length) return { eligibility: 'out', reason: 'Out of warranty: ' + out.join('; ') + '.' };
  return { eligibility: 'in', reason: `In warranty until ${until} or ${WARRANTY_HOURS} hours.` };
}
router.eligibility = eligibility;

// ── Loading ──────────────────────────────────────────────────────────────────
function load(id) {
  const c = db.prepare(`SELECT w.*, cu.full_name AS created_by_name, au.full_name AS approved_by_name,
      fu.full_name AS fitted_by_name, xu.full_name AS closed_by_name,
      cmp.complaint_number, cmp.assigned_to AS engineer_id
    FROM warranty_claims w LEFT JOIN users cu ON cu.id=w.created_by LEFT JOIN users au ON au.id=w.approved_by
    LEFT JOIN users fu ON fu.id=w.fitted_by LEFT JOIN users xu ON xu.id=w.closed_by
    LEFT JOIN complaints cmp ON cmp.id=w.complaint_id WHERE w.id=?`).get(id);
  if (!c) return null;
  const items = db.prepare(`SELECT i.*, u.full_name AS returned_by_name FROM warranty_claim_items i
    LEFT JOIN users u ON u.id=i.returned_by WHERE i.claim_id=? ORDER BY i.id`).all(c.id);
  const wdcs = db.prepare(`SELECT d.*, u.full_name AS dispatched_by_name, x.full_name AS cancelled_by_name FROM warranty_challans d
    LEFT JOIN users u ON u.id=d.dispatched_by LEFT JOIN users x ON x.id=d.cancelled_by WHERE d.claim_id=? ORDER BY d.id DESC`).all(c.id);
  const wir = db.prepare(`SELECT r.*, u.full_name AS received_by_name FROM warranty_receipts r
    LEFT JOIN users u ON u.id=r.received_by WHERE r.claim_id=?`).get(c.id) || null;
  return { c, items, wdcs, wdc: wdcs.find(d => d.status !== 'cancelled') || null, wir };
}

// Stock part for a part number (SAP or R&D). `tracked` = it has a stock record.
function stockFor(partNo) {
  const no = String(partNo || '').trim();
  if (!no) return null;
  return db.prepare(`SELECT sp.id, sp.sap_part_no, sp.ndp_basic, sa.stock_quantity, (sa.part_id IS NOT NULL) AS tracked
    FROM spare_parts sp LEFT JOIN stock_availability sa ON sa.part_id = sp.id
    WHERE sp.sap_part_no = ? COLLATE NOCASE OR sp.rnd_part_no = ? COLLATE NOCASE
    ORDER BY (sa.part_id IS NOT NULL) DESC LIMIT 1`).get(no, no) || null;
}

// What is still open before the claim can be closed (empty = can close)
function blockers({ c, items, wdc, wir }) {
  const b = [];
  if (c.approval_status !== 'approved') { b.push('Approval by the Head of Service'); return b; }
  // In the order the steps happen on each route
  const bullRejected = c.bull_status === 'rejected';
  const bullNo = "Send the claim to Bull and enter Bull's claim number";
  if (c.route === 'stock') {
    if (!wdc || !wdc.dispatched_at) b.push('Store dispatches the warranty challan');
    if (!c.fitted_at) b.push('Engineer confirms the part was fitted at site');
    if (!c.bull_claim_no) b.push(bullNo);
    if (bullRejected) { if (!c.cost_borne_by) b.push('Record who bears the cost (Bull rejected the claim)'); }
    else if (!wir) b.push('Store records the replacement received from Bull');
  } else {
    if (!c.bull_claim_no) b.push(bullNo);
    if (bullRejected) { if (!c.cost_borne_by) b.push('Record who bears the cost (Bull rejected the claim)'); }
    else {
      if (!wir) b.push('Store records the part received from Bull');
      if (!wdc || !wdc.dispatched_at) b.push('Store dispatches the warranty challan');
      if (!c.fitted_at) b.push('Engineer confirms the part was fitted at site');
    }
  }
  const owed = items.filter(i => i.return_required && !i.returned_at);
  if (owed.length) b.push(`Send the failed part${owed.length > 1 ? 's' : ''} back to Bull: ${owed.map(i => i.description).join(', ')}`);
  return b;
}
router.blockers = blockers;

// The warranty challan can be made when parts are ready to go to the customer
const wdcReady = ({ c, wdc, wir }) => c.status === 'open' && c.approval_status === 'approved' && !wdc
  && (c.route === 'stock' || (c.route === 'bull' && !!wir));

function makeWdc(claimId, userId) {
  const d = load(claimId);
  if (!wdcReady(d)) return null;
  const out = tx(() => {
    const n = nextWarrantyNumber('WDC');
    const id = Number(db.prepare(`INSERT INTO warranty_challans (wdc_no, serial_number, financial_year, claim_id, challan_date, created_by)
      VALUES (?,?,?,?,?,?)`).run(n.no, n.serialNumber, n.financialYear, claimId, today(), userId).lastInsertRowid);
    db.prepare('UPDATE warranty_claims SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(claimId);
    return { id, no: n.no };
  });
  auditLog(userId, 'WARRANTY_WDC_CREATED', 'warranty_challans', out.id, `${out.no} for ${d.c.claim_no}`);
  storeDesk().forEach(u => createNotification(u.id, 'Warranty challan: parts to send',
    `${out.no} · ${d.c.customer_name} · ${d.c.machine_no} (${d.c.claim_no})`, 'info', `/warranty/${claimId}`));
  return out;
}

const notifyCreator = (c, title, body, type = 'info') => {
  new Set([c.created_by, c.engineer_id].filter(Boolean)).forEach(id => createNotification(id, title, body, type, `/warranty/${c.id}`));
};

// ── List ─────────────────────────────────────────────────────────────────────
const STORE_SQL = `(EXISTS (SELECT 1 FROM warranty_challans d WHERE d.claim_id=w.id AND d.status<>'cancelled' AND d.dispatched_at IS NULL)
   OR (w.approval_status='approved' AND w.bull_status IN ('pending','approved')
       AND NOT EXISTS (SELECT 1 FROM warranty_receipts r WHERE r.claim_id=w.id)))`;
const TABS = {
  approval: "w.status='open' AND w.approval_status='pending'",
  open:     "w.status='open' AND w.approval_status='approved'",
  store:    `w.status='open' AND ${STORE_SQL}`,
  closed:   "w.status='closed'",
  rejected: "w.status='rejected'",
  all:      '1=1',
};
router.get('/', (req, res) => {
  const approver = isApprover(req, res);
  const counts = {};
  for (const [k, sql] of Object.entries(TABS)) counts[k] = db.prepare(`SELECT COUNT(*) c FROM warranty_claims w WHERE ${sql}`).get().c;
  const fallback = approver && counts.approval ? 'approval' : (isStore(res) && !isDesk(res) ? 'store' : 'open');
  const tab = TABS[req.query.tab] ? req.query.tab : fallback;
  const q = String(req.query.q || '').trim();
  const params = [];
  let sql = `SELECT w.* FROM warranty_claims w WHERE ${TABS[tab]}`;
  if (q) { sql += ' AND (w.claim_no LIKE ? OR w.machine_no LIKE ? OR w.customer_name LIKE ? OR w.bull_claim_no LIKE ?)'; params.push(...Array(4).fill(`%${q}%`)); }
  const rows = db.prepare(sql + ' ORDER BY w.id DESC LIMIT 300').all(...params).map(c => ({ ...c, left: blockers(load(c.id)) }));
  res.render('warranty/list', { title: 'Warranty Claims', rows, tab, q, counts, canOpen: isDesk(res) });
});

// Parts lookup for the claim form (number or name)
router.get('/parts', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  res.json(db.prepare(`SELECT sap_part_no, rnd_part_no, material_description FROM spare_parts
    WHERE sap_part_no LIKE ? OR rnd_part_no LIKE ? OR material_description LIKE ? ORDER BY material_description LIMIT 15`)
    .all(`${q}%`, `${q}%`, `%${q}%`));
});

// Machine lookup: sale date and the warranty position for a date / hour reading
router.get('/machine', (req, res) => {
  const m = db.prepare('SELECT machine_no, model, customer_name, mobile_1, customer_address, date_of_sale FROM sold_machines WHERE machine_no=? COLLATE NOCASE')
    .get(String(req.query.no || '').trim());
  if (!m) return res.json({ found: false });
  const e = eligibility(m.date_of_sale, req.query.date || today(), parseFloat(req.query.hours) || 0);
  res.json({ found: true, ...m, ...e });
});

// ── New claim ────────────────────────────────────────────────────────────────
router.get('/new', (req, res) => {
  if (!isDesk(res)) { req.session.flash = { error: 'Only the service desk can open a warranty claim.' }; return res.redirect('/warranty'); }
  const complaint = req.query.complaint ? db.prepare('SELECT * FROM complaints WHERE id=?').get(+req.query.complaint) : null;
  res.render('warranty/new', { title: 'New Warranty Claim', complaint, machineNo: complaint?.machine_no || req.query.machine_no || '', today: today() });
});

function savePhoto(dataUrl, uid, uploadsDir) {
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/s.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > 8 * 1024 * 1024) return null;
  const dir = path.join(uploadsDir, 'warranty');
  fs.mkdirSync(dir, { recursive: true });
  const name = `hm-${Date.now()}-${uid}-${Math.random().toString(36).slice(2)}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  fs.writeFileSync(path.join(dir, name), buf);
  return `/uploads/warranty/${name}`;
}

router.post('/', (req, res) => {
  const fail = (msg) => res.status(400).json({ ok: false, error: msg });
  if (!isDesk(res)) return fail('Only the service desk can open a warranty claim.');
  const uid = req.session.userId, f = req.body || {};
  const complaint = f.complaint_id ? db.prepare('SELECT * FROM complaints WHERE id=?').get(+f.complaint_id) : null;
  const machineNo = String(complaint?.machine_no || f.machine_no || '').trim();
  if (!machineNo) return fail('Enter the machine number.');
  const failure = /^\d{4}-\d{2}-\d{2}$/.test(f.failure_date || '') ? f.failure_date : '';
  if (!failure || failure > today()) return fail('Enter the failure date (not a future date).');
  const hours = parseFloat(f.hour_reading);
  if (!(hours >= 0) || f.hour_reading === '' || f.hour_reading == null) return fail('Enter the hour meter reading.');
  const description = String(f.failure_description || '').trim().slice(0, 1000);
  if (!description) return fail('Describe the failure.');
  const items = (Array.isArray(f.items) ? f.items : []).map(i => ({
    part_no: String(i.part_no || '').trim().slice(0, 60), description: String(i.description || '').trim().slice(0, 200),
    qty: Math.max(1, Math.round(parseFloat(i.qty) || 1)), return_required: i.return_required ? 1 : 0,
  })).filter(i => i.description || i.part_no);
  if (!items.length) return fail('Add the failed part(s).');
  if (items.some(i => !i.description)) return fail('Every part needs a description.');
  const photo = savePhoto(f.hour_photo, uid, res.app.locals.UPLOADS_DIR);
  if (!photo) return fail('Take a photo of the hour meter.');

  const m = db.prepare('SELECT * FROM sold_machines WHERE machine_no=? COLLATE NOCASE').get(machineNo);
  const e = eligibility(m?.date_of_sale, failure, hours);
  const out = tx(() => {
    const n = nextWarrantyNumber('WC');
    const id = Number(db.prepare(`INSERT INTO warranty_claims (claim_no, serial_number, financial_year, complaint_id, sold_machine_id,
        machine_no, model, customer_name, customer_mobile, customer_address, sale_date, failure_date, hour_reading, hour_photo,
        failure_description, eligibility, eligibility_reason, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(n.no, n.serialNumber, n.financialYear, complaint?.id || null, m?.id || null,
        m?.machine_no || machineNo, m?.model || complaint?.model || '', m?.customer_name || complaint?.customer_name || '',
        m?.mobile_1 || complaint?.customer_mobile || '', m?.customer_address || complaint?.location || '', m?.date_of_sale || null,
        failure, hours, photo, description, e.eligibility, e.reason, uid).lastInsertRowid);
    const ins = db.prepare('INSERT INTO warranty_claim_items (claim_id, part_no, description, qty, unit_value, return_required) VALUES (?,?,?,?,?,?)');
    items.forEach(i => ins.run(id, i.part_no, i.description, i.qty, stockFor(i.part_no)?.ndp_basic || 0, i.return_required));
    return { id, no: n.no };
  });
  auditLog(uid, 'WARRANTY_CLAIM_OPENED', 'warranty_claims', out.id, `${out.no} ${machineNo} (${e.eligibility})`);
  const who = res.locals.user?.full_name || 'Service desk';
  warrantyApprovers().forEach(a => createNotification(a.id, `Warranty claim to approve — ${out.no}`,
    `${who}: ${machineNo}, ${m?.customer_name || ''}. ${e.reason}`, 'approval_request', `/warranty/${out.id}`));
  req.session.flash = { success: `Warranty claim ${out.no} opened and sent to the Head of Service.` };
  res.json({ ok: true, id: out.id, redirect: `/warranty/${out.id}` });
});

// ── One claim ────────────────────────────────────────────────────────────────
router.get('/:id', (req, res) => {
  const d = load(+req.params.id);
  if (!d) { req.session.flash = { error: 'Warranty claim not found.' }; return res.redirect('/warranty'); }
  const stock = d.items.map(i => { const s = stockFor(i.part_no); return s && s.tracked ? s.stock_quantity : null; });
  res.render('warranty/view', { title: `Warranty Claim ${d.c.claim_no}`, ...d, stock, left: blockers(d), costBearers: COST_BEARERS,
    canDesk: isDesk(res), canStore: isStore(res), canApprove: isApprover(req, res), canAdmin: res.locals.hasPerm('*'),
    wdcReady: wdcReady(d), formatINR });
});

// Approve (choose the route) or reject. Out of warranty needs a goodwill reason.
router.post('/:id/approve', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c } = d;
  if (!isApprover(req, res)) return flashBack(req, res, c.id, 'Only the Head of Service or an admin can approve warranty claims.');
  if (c.approval_status !== 'pending' || c.status !== 'open') return flashBack(req, res, c.id, 'This claim has already been decided.');
  const note = String(req.body.note || '').trim().slice(0, 500);
  if (req.body.action === 'reject') {
    if (!note) return flashBack(req, res, c.id, 'Give a reason for rejecting.');
    db.prepare(`UPDATE warranty_claims SET approval_status='rejected', status='rejected', approved_by=?, approved_at=CURRENT_TIMESTAMP,
      approval_note=?, closed_by=?, closed_at=CURRENT_TIMESTAMP, close_notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .run(req.session.userId, note, req.session.userId, note, c.id);
    auditLog(req.session.userId, 'WARRANTY_CLAIM_REJECTED', 'warranty_claims', c.id, `${c.claim_no}: ${note}`);
    notifyCreator(c, `Warranty claim rejected — ${c.claim_no}`, note, 'warning');
    return flashBack(req, res, c.id, `${c.claim_no} rejected.`, 'success');
  }
  const route = ['stock', 'bull'].includes(req.body.route) ? req.body.route : '';
  if (!route) return flashBack(req, res, c.id, 'Choose how the part will be supplied: from our stock, or by Bull.');
  if (c.eligibility !== 'in' && !note) return flashBack(req, res, c.id, 'This machine is out of warranty (or the sale date is missing). Write the goodwill reason to approve it.');
  db.prepare(`UPDATE warranty_claims SET approval_status='approved', route=?, approved_by=?, approved_at=CURRENT_TIMESTAMP,
    approval_note=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(route, req.session.userId, note, c.id);
  auditLog(req.session.userId, 'WARRANTY_CLAIM_APPROVED', 'warranty_claims', c.id, `${c.claim_no} route=${route}${note ? ' goodwill: ' + note : ''}`);
  const wdc = route === 'stock' ? makeWdc(c.id, req.session.userId) : null;
  notifyCreator(c, `Warranty claim approved — ${c.claim_no}`,
    route === 'stock' ? `Supply from our stock. Warranty challan ${wdc?.no || ''} sent to the store. Now send the claim to Bull.`
                      : 'Bull will supply the part. Send the claim to Bull and enter their claim number.', 'success');
  flashBack(req, res, c.id, `${c.claim_no} approved${wdc ? `; warranty challan ${wdc.no} sent to the store` : ''}.`, 'success');
});

// Claim sent to Bull (their claim number), and Bull's decision
router.post('/:id/bull', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c } = d;
  if (!isDesk(res)) return flashBack(req, res, c.id, 'Only the service desk can update the Bull claim.');
  if (c.status !== 'open' || c.approval_status !== 'approved') return flashBack(req, res, c.id, 'The claim must be open and approved first.');
  const no = String(req.body.bull_claim_no || '').trim().slice(0, 60);
  if (!no) return flashBack(req, res, c.id, "Enter Bull's claim number.");
  db.prepare(`UPDATE warranty_claims SET bull_claim_no=?, bull_submitted_at=COALESCE(bull_submitted_at, CURRENT_TIMESTAMP),
    bull_status=CASE WHEN bull_status='' THEN 'pending' ELSE bull_status END, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(no, c.id);
  auditLog(req.session.userId, 'WARRANTY_BULL_SUBMITTED', 'warranty_claims', c.id, `${c.claim_no} Bull claim ${no}`);
  flashBack(req, res, c.id, `Bull claim number ${no} saved.`, 'success');
});

router.post('/:id/bull-decision', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c, wir } = d;
  if (!isDesk(res)) return flashBack(req, res, c.id, 'Only the service desk can update the Bull claim.');
  if (c.status !== 'open' || !c.bull_claim_no) return flashBack(req, res, c.id, "Enter Bull's claim number first.");
  const decision = req.body.decision === 'rejected' ? 'rejected' : req.body.decision === 'approved' ? 'approved' : '';
  if (!decision) return flashBack(req, res, c.id, "Choose Bull's decision.");
  if (decision === 'rejected' && wir) return flashBack(req, res, c.id, 'A part has already been received from Bull for this claim.');
  const note = String(req.body.bull_note || '').trim().slice(0, 500);
  const bearer = decision === 'rejected' ? (COST_BEARERS.includes(req.body.cost_borne_by) ? req.body.cost_borne_by : '') : '';
  if (decision === 'rejected' && !bearer) return flashBack(req, res, c.id, 'Bull rejected the claim: choose who bears the cost.');
  db.prepare(`UPDATE warranty_claims SET bull_status=?, bull_decided_at=CURRENT_TIMESTAMP, bull_note=?, cost_borne_by=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(decision, note, bearer, c.id);
  auditLog(req.session.userId, 'WARRANTY_BULL_DECISION', 'warranty_claims', c.id, `${c.claim_no} Bull ${decision}${bearer ? ', cost: ' + bearer : ''}${note ? ' — ' + note : ''}`);
  if (decision === 'approved') storeDesk().forEach(u => createNotification(u.id, 'Warranty part coming from Bull',
    `${c.claim_no} · Bull claim ${c.bull_claim_no}. Record the receipt when it arrives.`, 'info', `/warranty/${c.id}`));
  flashBack(req, res, c.id, `Bull's decision saved: ${decision}.`, 'success');
});

// ── Store: warranty item receipt (stock in) ──────────────────────────────────
router.post('/:id/receipt', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c, items } = d;
  if (!isStore(res)) return flashBack(req, res, c.id, 'Only store and parts staff can record a receipt.');
  if (c.status !== 'open' || c.approval_status !== 'approved') return flashBack(req, res, c.id, 'The claim must be open and approved first.');
  if (!c.bull_claim_no) return flashBack(req, res, c.id, "The claim has not been sent to Bull yet (no Bull claim number).");
  if (c.bull_status === 'rejected') return flashBack(req, res, c.id, 'Bull rejected this claim.');
  if (d.wir) return flashBack(req, res, c.id, `Already received (${d.wir.wir_no}).`);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.received_date || '') && req.body.received_date <= today() ? req.body.received_date : today();
  const out = tx(() => {
    const n = nextWarrantyNumber('WIR');
    const id = Number(db.prepare(`INSERT INTO warranty_receipts (wir_no, serial_number, financial_year, claim_id, received_date, bull_ref, remarks, received_by)
      VALUES (?,?,?,?,?,?,?,?)`).run(n.no, n.serialNumber, n.financialYear, c.id, date,
        String(req.body.bull_ref || '').trim().slice(0, 80), String(req.body.remarks || '').trim().slice(0, 300), req.session.userId).lastInsertRowid);
    const add = db.prepare(`INSERT INTO stock_availability (part_id, stock_quantity, updated_by, updated_at) VALUES (?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(part_id) DO UPDATE SET stock_quantity = stock_quantity + excluded.stock_quantity, updated_by=excluded.updated_by, updated_at=CURRENT_TIMESTAMP`);
    const log = db.prepare("INSERT INTO warranty_stock_moves (claim_id, doc_type, doc_id, part_id, qty) VALUES (?,'WIR',?,?,?)");
    for (const i of items) { const s = stockFor(i.part_no); if (s) { add.run(s.id, i.qty, req.session.userId); log.run(c.id, id, s.id, i.qty); } }
    db.prepare(`UPDATE warranty_claims SET bull_status='approved', bull_decided_at=COALESCE(bull_decided_at, CURRENT_TIMESTAMP), updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(c.id);
    return { id, no: n.no };
  });
  auditLog(req.session.userId, 'WARRANTY_WIR_CREATED', 'warranty_receipts', out.id, `${out.no} for ${c.claim_no}`);
  const wdc = c.route === 'bull' ? makeWdc(c.id, req.session.userId) : null;
  notifyCreator(c, `Warranty part received — ${c.claim_no}`,
    c.route === 'bull' ? `${out.no}. Warranty challan ${wdc?.no || ''} made for the store to send to the customer.` : `${out.no}. Bull's replacement is back in our stock.`);
  flashBack(req, res, c.id, `Receipt ${out.no} recorded; parts added to stock.${wdc ? ` Warranty challan ${wdc.no} is ready to dispatch.` : ''}`, 'success');
});

// Make the warranty challan again (after an admin cancelled one)
router.post('/:id/wdc', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  if (!(isDesk(res) || isApprover(req, res))) return flashBack(req, res, d.c.id, 'Only the service desk can make a warranty challan.');
  const out = makeWdc(d.c.id, req.session.userId);
  if (!out) return flashBack(req, res, d.c.id, 'A warranty challan cannot be made at this step.');
  flashBack(req, res, d.c.id, `Warranty challan ${out.no} made and sent to the store.`, 'success');
});

// ── Store: dispatch the warranty challan (stock out) ─────────────────────────
router.post('/:id/wdc/dispatch', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c, items, wdc } = d;
  if (!isStore(res)) return flashBack(req, res, c.id, 'Only store and parts staff can dispatch.');
  if (!wdc) return flashBack(req, res, c.id, 'There is no warranty challan to dispatch.');
  if (wdc.dispatched_at) return flashBack(req, res, c.id, 'Already dispatched.');
  const need = new Map();
  for (const i of items) {
    const s = stockFor(i.part_no);
    if (!s || !s.tracked) continue;
    const r = need.get(s.id) || { part: s, qty: 0, name: i.description };
    r.qty += i.qty; need.set(s.id, r);
  }
  const short = [...need.values()].filter(r => (r.part.stock_quantity || 0) < r.qty);
  if (short.length) return flashBack(req, res, c.id, 'Not enough stock to dispatch: ' + short.map(r => `${r.name} (${r.part.sap_part_no}) needs ${r.qty}, in stock ${r.part.stock_quantity || 0}`).join('; ') + '. Update Stock Availability first.');
  tx(() => {
    const take = db.prepare('UPDATE stock_availability SET stock_quantity = stock_quantity - ?, updated_by=?, updated_at=CURRENT_TIMESTAMP WHERE part_id=?');
    const log = db.prepare("INSERT INTO warranty_stock_moves (claim_id, doc_type, doc_id, part_id, qty) VALUES (?,'WDC',?,?,?)");
    for (const r of need.values()) { take.run(r.qty, req.session.userId, r.part.id); log.run(c.id, wdc.id, r.part.id, -r.qty); }
    db.prepare('UPDATE warranty_challans SET dispatched_by=?, dispatched_at=CURRENT_TIMESTAMP, dispatch_notes=? WHERE id=?')
      .run(req.session.userId, String(req.body.dispatch_notes || '').trim().slice(0, 300), wdc.id);
    db.prepare('UPDATE warranty_claims SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(c.id);
  });
  auditLog(req.session.userId, 'WARRANTY_WDC_DISPATCHED', 'warranty_challans', wdc.id, `${wdc.wdc_no}; stock out: ${[...need.values()].map(r => `${r.part.sap_part_no}×${r.qty}`).join(', ') || 'none tracked'}`);
  notifyCreator(c, `Warranty parts dispatched — ${c.claim_no}`, `${wdc.wdc_no} · ${c.customer_name}. Engineer: confirm when fitted.`, 'success');
  flashBack(req, res, c.id, `${wdc.wdc_no} dispatched.`, 'success');
});

// Admin: cancel a warranty challan (never deleted); dispatched stock goes back
router.post('/:id/wdc/cancel', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c, wdc } = d;
  if (!res.locals.hasPerm('*')) return flashBack(req, res, c.id, 'Only an admin can cancel a warranty challan.');
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (!wdc) return flashBack(req, res, c.id, 'There is no warranty challan to cancel.');
  if (c.fitted_at) return flashBack(req, res, c.id, 'The part has already been fitted.');
  if (!reason) return flashBack(req, res, c.id, 'Give a reason for cancelling.');
  tx(() => {
    for (const m of db.prepare("SELECT * FROM warranty_stock_moves WHERE doc_type='WDC' AND doc_id=? AND reversed=0").all(wdc.id)) {
      db.prepare('UPDATE stock_availability SET stock_quantity = stock_quantity - ?, updated_by=?, updated_at=CURRENT_TIMESTAMP WHERE part_id=?').run(m.qty, req.session.userId, m.part_id);
      db.prepare('UPDATE warranty_stock_moves SET reversed=1 WHERE id=?').run(m.id);
    }
    db.prepare("UPDATE warranty_challans SET status='cancelled', cancelled_by=?, cancelled_at=CURRENT_TIMESTAMP, cancel_reason=? WHERE id=?").run(req.session.userId, reason, wdc.id);
  });
  auditLog(req.session.userId, 'WARRANTY_WDC_CANCELLED', 'warranty_challans', wdc.id, `${wdc.wdc_no}: ${reason}`);
  flashBack(req, res, c.id, `${wdc.wdc_no} cancelled.${wdc.dispatched_at ? ' Dispatched parts were put back in stock.' : ''}`, 'success');
});

// Engineer: part fitted at the customer site
router.post('/:id/fitted', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c, wdc } = d;
  if (!isDesk(res)) return flashBack(req, res, c.id, 'Only the service team can confirm fitting.');
  if (c.status !== 'open') return flashBack(req, res, c.id, 'This claim is not open.');
  if (!wdc || !wdc.dispatched_at) return flashBack(req, res, c.id, 'The parts have not been dispatched yet.');
  if (c.fitted_at) return flashBack(req, res, c.id, 'Already confirmed.');
  db.prepare('UPDATE warranty_claims SET fitted_by=?, fitted_at=CURRENT_TIMESTAMP, fitted_note=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .run(req.session.userId, String(req.body.fitted_note || '').trim().slice(0, 300), c.id);
  auditLog(req.session.userId, 'WARRANTY_FITTED', 'warranty_claims', c.id, c.claim_no);
  flashBack(req, res, c.id, 'Fitting confirmed.', 'success');
});

// Failed part sent back to Bull for failure analysis
router.post('/:id/items/:itemId/return', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c } = d;
  if (!(isDesk(res) || isStore(res))) return flashBack(req, res, c.id, "You don't have permission to do this.");
  const i = d.items.find(x => x.id === +req.params.itemId);
  if (!i || !i.return_required) return flashBack(req, res, c.id, 'This part is not marked to go back to Bull.');
  if (i.returned_at) return flashBack(req, res, c.id, 'Already sent back.');
  const ref = String(req.body.return_ref || '').trim().slice(0, 80);
  if (!ref) return flashBack(req, res, c.id, 'Enter the courier / LR / docket number.');
  db.prepare('UPDATE warranty_claim_items SET returned_at=CURRENT_TIMESTAMP, return_ref=?, returned_by=? WHERE id=?').run(ref, req.session.userId, i.id);
  db.prepare('UPDATE warranty_claims SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(c.id);
  auditLog(req.session.userId, 'WARRANTY_PART_RETURNED', 'warranty_claims', c.id, `${c.claim_no}: ${i.description} → Bull (${ref})`);
  flashBack(req, res, c.id, `${i.description} marked as sent to Bull.`, 'success');
});

// Head of Service / admin: close the claim when nothing is left
router.post('/:id/close', (req, res) => {
  const d = load(+req.params.id);
  if (!d) return res.redirect('/warranty');
  const { c } = d;
  if (!isApprover(req, res)) return flashBack(req, res, c.id, 'Only the Head of Service or an admin can close a warranty claim.');
  if (c.status !== 'open') return flashBack(req, res, c.id, 'This claim is not open.');
  const left = blockers(d);
  if (left.length) return flashBack(req, res, c.id, 'Cannot close yet: ' + left.join('; ') + '.');
  const notes = String(req.body.close_notes || '').trim().slice(0, 500);
  db.prepare("UPDATE warranty_claims SET status='closed', closed_by=?, closed_at=CURRENT_TIMESTAMP, close_notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
    .run(req.session.userId, notes, c.id);
  auditLog(req.session.userId, 'WARRANTY_CLAIM_CLOSED', 'warranty_claims', c.id, `${c.claim_no}${notes ? ': ' + notes : ''}`);
  notifyCreator(c, `Warranty claim closed — ${c.claim_no}`, notes || c.machine_no, 'success');
  flashBack(req, res, c.id, `${c.claim_no} closed.`, 'success');
});

// ── PDFs (English, on the letterhead) ────────────────────────────────────────
async function pdf(app, id, kind) {
  const d = load(id);
  if (!d) return null;
  const doc = kind === 'wdc' ? d.wdc || d.wdcs[0] : d.wir;
  if (!doc) return null;
  const html = await new Promise((ok, no) => app.render(kind === 'wdc' ? 'warranty/wdc-pdf' : 'warranty/wir-pdf',
    { ...d, doc, settings: getSettings() }, (e, h) => e ? no(e) : ok(h)));
  const buffer = await generatePDFWithLetterhead(html, LETTERHEAD_PATH, { fitOnePage: true, minScale: 0.85 });
  return { buffer, filename: `${(kind === 'wdc' ? doc.wdc_no : doc.wir_no).replace(/\//g, '-')}.pdf` };
}
const sendPdf = (kind) => async (req, res) => {
  try {
    const out = await pdf(req.app, +req.params.id, kind);
    if (!out) return res.status(404).send('Not found');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${out.filename}"`);
    res.send(out.buffer);
  } catch (e) {
    console.error('Warranty PDF error:', e);
    flashBack(req, res, +req.params.id, 'PDF generation failed.');
  }
};
router.get('/:id/wdc/pdf', sendPdf('wdc'));
router.get('/:id/wir/pdf', sendPdf('wir'));

module.exports = router;
