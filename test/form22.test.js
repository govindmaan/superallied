// Form 22 (rule 47(1)(g)): input checks, per-model memory, printed layout.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('ejs');
const { setupDb } = require('./helpers');

const { users } = setupDb();
const f22 = require('../lib/form22');
const ok = { model: 'Test Loader', chassis_number: 'tst001', engine_number: 'eng-9', date: '2026-12-26', norms: 'Bharat stage V (CEV)',
  approval_no: 'TEST-APPROVAL', fuel: 'Diesel', co: '1.111', pn: '2.22E+11', hc: 'NA', passby: '99' };

test('asks for the identity and real numbers; approval number is optional', () => {
  assert.match(f22.parse({ ...ok, chassis_number: ' ' }).error, /Chassis/);
  assert.equal(f22.parse({ ...ok, approval_no: '' }).error, undefined);
  assert.match(f22.parse({ ...ok, co: 'low' }).error, /must be numbers/);
  assert.match(f22.parse({ ...ok, co: '-', hcnox: '-', pm: 'NA', pn: '-' }).error, /Enter the emission values/);
});

test('PIN follows the chassis number; NA prints as a dash', () => {
  const { cert } = f22.parse(ok);
  assert.deepEqual([cert.chassis_number, cert.pin_number, cert.hc, cert.displayDate], ['TST001', 'TST001', '-', '26-12-2026']);
});

test('approval values are remembered for the model, without the machine numbers', () => {
  assert.deepEqual(f22.savedModels(), []);                       // nothing remembered yet
  f22.rememberModel(f22.parse(ok).entered, users.admin.id);
  f22.rememberModel(f22.parse({ ...ok, model: 'TEST LOADER', co: '1.222' }).entered, users.admin.id);
  const all = f22.savedModels();
  assert.equal(all.length, 1);
  assert.equal(all[0].co, '1.222');
  assert.equal(all[0].pm, '');                                   // a blank stays blank: it follows the default
  assert.ok(!('chassis_number' in all[0]) && !('engine_number' in all[0]));
});

const render = (body) => ejs.renderFile(path.join(__dirname, '..', 'views', 'form22-pdf.ejs'), { cert: f22.parse(body).cert, POLLUTANTS: f22.POLLUTANTS });

test('the certificate prints what was typed', async () => {
  const html = await render(ok);
  for (const s of ['[Refer rule 47(1)(g)]', '*TST001*', 'TEST-APPROVAL', '<td>1.111</td>', '<td>2.22E+11</td>', '99 dB(A)', '(Signature of Manufacturer)']) assert.ok(html.includes(s), s);
});

test('blank fields print the defaults; - overrides a default', async () => {
  const bare = { model: 'M', chassis_number: 'C', engine_number: 'E' };
  const html = await render(bare);
  for (const s of ['<td>5.00</td>', '<td>4.70</td>', '<td>0.40</td>', 'Bharat Stage V (CEV)', 'Diesel', 'GATN 0003', '19.09.2024']) assert.ok(html.includes(s), s);
  assert.equal((html.match(/<td>-<\/td>/g) || []).length, 7);
  assert.match(html, /ear level[^<]*<b>\.+ dB\(A\)\.<\/b>/);          // no default: a line to fill in
  const own = await render({ ...bare, approval_no: 'OTHER-1' });
  assert.ok(own.includes('OTHER-1') && !own.includes('19.09.2024'));   // the default date is GATN 0003's own
  const over = await render({ ...bare, pm: '-', passby: 'NA' });
  assert.ok(!over.includes('0.40') && over.includes('Bystander’s position: <b>Not applicable;</b>'));
});

test('the manufacturer letterpad is in the app: one A4 page', async () => {
  const { PDFDocument } = require('pdf-lib');
  const d = await PDFDocument.load(require('fs').readFileSync(path.join(__dirname, '..', 'Form 22 Letterpad.pdf')));
  const { width, height } = d.getPage(0).getSize();
  assert.deepEqual([d.getPageCount(), Math.round(width), Math.round(height)], [1, 596, 842]);
});
