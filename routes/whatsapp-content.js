// WhatsApp Content: catalogue PDFs and YouTube videos managed by admin,
// shared by salespeople from enquiry/lead detail pages.
const express  = require('express');
const path     = require('path');
const fs       = require('fs');
const { db }   = require('../db');
const { requireLogin } = require('../lib/auth');
const { UPLOADS_DIR }  = require('../lib/assets');

const router = express.Router();

const isAdmin = (res) => res.locals.user?.role === 'admin';
const adminOnly = (req, res, next) => isAdmin(res) ? next() : res.status(403).json({ error: 'Admin only' });

const WA_DIR = path.join(UPLOADS_DIR, 'wa-catalogues');
fs.mkdirSync(WA_DIR, { recursive: true });

// ── Public JSON API (all logged-in users) ─────────────────────────────────────
// Returns active catalogues and videos for the share popup
router.get('/api/whatsapp-content', requireLogin, (req, res) => {
  const rows = db.prepare(`
    SELECT id, type, title, machine_model, file_path, youtube_url
    FROM whatsapp_content
    WHERE active = 1
    ORDER BY type, sort_order, title
  `).all();
  res.json(rows);
});

// ── Admin: upload a catalogue PDF (base64) ────────────────────────────────────
router.post('/api/whatsapp-content/upload', requireLogin, adminOnly, (req, res) => {
  const { data, id } = req.body;
  if (!data || !data.startsWith('data:application/pdf')) {
    return res.status(400).json({ error: 'Only PDF files are accepted.' });
  }
  const fname  = `catalogue-${id || Date.now()}.pdf`;
  const fpath  = path.join(WA_DIR, fname);
  fs.writeFileSync(fpath, Buffer.from(data.split(',')[1], 'base64'));
  const relPath = `/uploads/wa-catalogues/${fname}`;
  if (id) {
    db.prepare('UPDATE whatsapp_content SET file_path=? WHERE id=?').run(relPath, id);
  }
  res.json({ ok: true, path: relPath });
});

// ── Admin CRUD pages ──────────────────────────────────────────────────────────
router.get('/', requireLogin, (req, res) => {
  if (!isAdmin(res)) return res.redirect('/');
  const rows = db.prepare('SELECT * FROM whatsapp_content ORDER BY type, sort_order, title').all();
  res.render('whatsapp-content/list', { title: 'WhatsApp Content', rows });
});

router.get('/new', requireLogin, (req, res) => {
  if (!isAdmin(res)) return res.redirect('/');
  res.render('whatsapp-content/form', { title: 'Add WhatsApp Content', item: null });
});

router.post('/', requireLogin, adminOnly, (req, res) => {
  const { type, title, machine_model, youtube_url, sort_order } = req.body;
  if (!['catalogue', 'video'].includes(type) || !title?.trim()) {
    req.session.flash = { error: 'Type and title are required.' };
    return res.redirect('/whatsapp-content/new');
  }
  if (type === 'video' && !youtube_url?.includes('youtu')) {
    req.session.flash = { error: 'Please enter a valid YouTube URL.' };
    return res.redirect('/whatsapp-content/new');
  }
  db.prepare(`INSERT INTO whatsapp_content(type,title,machine_model,youtube_url,active,sort_order,created_by)
    VALUES(?,?,?,?,1,?,?)`).run(type, title.trim(), machine_model?.trim() || '', youtube_url?.trim() || '', Number(sort_order) || 0, res.locals.user.id);
  req.session.flash = { success: `${type === 'catalogue' ? 'Catalogue' : 'Video'} added.` };
  res.redirect('/whatsapp-content');
});

router.get('/:id/edit', requireLogin, (req, res) => {
  if (!isAdmin(res)) return res.redirect('/');
  const item = db.prepare('SELECT * FROM whatsapp_content WHERE id=?').get(req.params.id);
  if (!item) return res.redirect('/whatsapp-content');
  res.render('whatsapp-content/form', { title: 'Edit WhatsApp Content', item });
});

router.post('/:id/edit', requireLogin, adminOnly, (req, res) => {
  const { title, machine_model, youtube_url, sort_order } = req.body;
  const item = db.prepare('SELECT * FROM whatsapp_content WHERE id=?').get(req.params.id);
  if (!item) return res.redirect('/whatsapp-content');
  db.prepare(`UPDATE whatsapp_content SET title=?,machine_model=?,youtube_url=?,sort_order=? WHERE id=?`)
    .run(title?.trim() || item.title, machine_model?.trim() || '', youtube_url?.trim() || '', Number(sort_order) || 0, item.id);
  req.session.flash = { success: 'Updated.' };
  res.redirect('/whatsapp-content');
});

router.post('/:id/toggle', requireLogin, adminOnly, (req, res) => {
  db.prepare('UPDATE whatsapp_content SET active = 1 - active WHERE id=?').run(req.params.id);
  res.redirect('/whatsapp-content');
});

router.post('/:id/delete', requireLogin, adminOnly, (req, res) => {
  const item = db.prepare('SELECT * FROM whatsapp_content WHERE id=?').get(req.params.id);
  if (item?.file_path) {
    const full = path.join(__dirname, '..', item.file_path);
    if (fs.existsSync(full)) fs.unlinkSync(full);
  }
  db.prepare('DELETE FROM whatsapp_content WHERE id=?').run(req.params.id);
  req.session.flash = { success: 'Deleted.' };
  res.redirect('/whatsapp-content');
});

module.exports = router;
