// DSE report (Levels 1–3 and admin): choose the dates and the person, see the
// summary, download the PDF.
const express = require('express');
const path = require('path');
const { getSettings, auditLog } = require('../db');
const { PERIODS, canGenerate, parseRange, people, dseReport } = require('../lib/dseReport');

const router = express.Router();
const LETTERHEAD_PATH = path.join(__dirname, '..', 'Super Allied Letterhead.pdf');

router.use((req, res, next) => {
  if (canGenerate(res)) return next();
  req.session.flash = { error: `You don't have permission to access this area.` };
  res.redirect('/');
});

router.get('/', (req, res) => {
  const range = parseRange(req.query);
  const userId = parseInt(req.query.user, 10) || null;
  res.render('dse-report', { title: 'DSE Report', range, periods: PERIODS, userId, people: people(),
    report: range.error ? [] : dseReport({ ...range, userId }) });
});

router.get('/pdf', async (req, res) => {
  const range = parseRange(req.query);
  const userId = parseInt(req.query.user, 10) || null;
  const report = range.error ? [] : dseReport({ ...range, userId });
  const back = '/dse-report?' + new URLSearchParams(Object.entries(req.query).filter(([, v]) => typeof v === 'string'));
  if (!report.length) {
    req.session.flash = { error: range.error || 'No DSE found for this report.' };
    return res.redirect(back);
  }
  try {
    const html = await new Promise((ok, no) => req.app.render('dse-report-pdf',
      { report, range, settings: getSettings(), by: res.locals.user.full_name || res.locals.user.username }, (e, h) => e ? no(e) : ok(h)));
    const { generatePDFWithLetterhead } = require('../pdf');
    const pdf = await generatePDFWithLetterhead(html, LETTERHEAD_PATH);
    const who = report.length === 1 ? report[0].name.replace(/[^\w]+/g, '-') : 'All';
    auditLog(req.session.userId, 'dse_report', 'users', userId || '', `${who} ${range.from} to ${range.to}`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="DSE-Report-${who}-${range.from}${range.to === range.from ? '' : '-to-' + range.to}.pdf"`);
    res.send(pdf);
  } catch (e) {
    console.error('DSE report PDF error:', e);
    req.session.flash = { error: 'PDF generation failed.' };
    res.redirect(back);
  }
});

module.exports = router;
