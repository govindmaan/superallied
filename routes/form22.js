const express = require('express');
const fs      = require('fs');
const path    = require('path');
const router  = express.Router();
const { auditLog } = require('../db');
const { generatePDFWithLetterhead } = require('../pdf');
const f22 = require('../lib/form22');

// The manufacturer's letterpad (Bull Machines, one-page A4 PDF). The certificate
// is only ever printed on it.
const LETTERPAD_PATH = path.join(__dirname, '..', 'Form 22 Letterpad.pdf');

const show = (res, form = {}, error = '') => res.status(error ? 400 : 200).render('form22', { title: 'Form 22', form, error,
  DEFAULTS: f22.DEFAULTS, POLLUTANTS: f22.POLLUTANTS, MODEL_FIELDS: f22.MODEL_FIELDS, saved: f22.savedModels(), catalog: f22.catalogModels() });

router.get('/', (req, res) => show(res));

router.post('/pdf', async (req, res) => {
  const { entered, cert, error } = f22.parse(req.body);
  if (error) return show(res, entered, error);     // keeps everything typed

  try {
    if (!fs.existsSync(LETTERPAD_PATH)) throw new Error('Form 22 letterpad file is missing');
    const html = await new Promise((resolve, reject) =>
      res.app.render('form22-pdf', { cert, POLLUTANTS: f22.POLLUTANTS },
        (err, h) => err ? reject(err) : resolve(h)));
    const pdfBuffer = await generatePDFWithLetterhead(html, LETTERPAD_PATH, { fitOnePage: true, minScale: 0.7 });
    f22.rememberModel(entered, req.session.userId);
    auditLog(req.session.userId, 'form22_generated', 'form22', cert.chassis_number, `${cert.model}, type approval ${cert.approval_no || 'not entered'}`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Form22-${cert.chassis_number.replace(/[^a-zA-Z0-9]/g, '')}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Form 22 PDF error:', err);
    show(res, entered, 'PDF generation failed.');
  }
});

module.exports = router;
