// Form 22: road-worthiness certificate for emission and noise standards,
// rule 47(1)(g) CMVR. The type approval number and test values belong to a
// machine model. Every field can be typed. One left blank prints the default,
// the value on the earlier Form 22 (owner's instruction, 26 Dec 2026). What is
// typed is remembered per model.
const { db } = require('../db');

const MG = 'mg/km or mg/kWh or g/kWh';
// [field, serial no., pollutant, units] in the order of the printed table
const POLLUTANTS = [
  ['co',    '1',    'Carbon Monoxide (CO)',              MG],
  ['hc',    '2',    'Hydrocarbon, (THC/HC)',             MG],
  ['nox',   '3',    'Oxides of Nitrogen (NOx)',          MG],
  ['nmhc',  '4',    'Hydrocarbon (NMHC) Non-Methane',    MG],
  ['hcnox', '5(a)', 'HC + NOx',                          MG],
  ['thcnox','5(b)', 'THC + NOx',                         'mg/km or mg/kWh'],
  ['ch4',   '6',    'Methane (CH4)',                     'mg/kWh'],
  ['nh3',   '7',    'Ammonia (NH3)',                     'PPM'],
  ['pm',    '8',    'Mass of Particulate Matter (PM)',   MG],
  ['pn',    '9',    'Number of Particles (PN)',          'Numbers/km or Numbers/kWh'],
];
const NOISE = ['horn', 'passby', 'ear'];
// Remembered for each model
const MODEL_FIELDS = ['norms', 'approval_no', 'approval_date', 'fuel', ...POLLUTANTS.map(p => p[0]), ...NOISE];

// Printed when the field is left blank
const DEFAULTS = { approval_no: 'GATN 0003', approval_date: '19.09.2024', norms: 'Bharat Stage V (CEV)', fuel: 'Diesel', co: '5.00', hcnox: '4.70', pm: '0.40' };

const clean = (v, max = 60) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
// A test value: 0.072, 105, 8.32E+11
const isValue = (v) => /^\d+(\.\d+)?(E[+-]?\d+)?$/i.test(v);
const isNone = (v) => /^(-|na|n\/a|nil|not applicable)$/i.test(v);

// Form body → { entered, cert, error }: entered = as typed (shown again and
// remembered), cert = what is printed, with defaults in place of blanks.
// Typing - or NA prints a field as not applicable, even one that has a default.
function parse(body) {
  const entered = { model: clean(body.model, 100), chassis_number: clean(body.chassis_number).toUpperCase(),
    pin_number: clean(body.pin_number).toUpperCase(), engine_number: clean(body.engine_number) };
  MODEL_FIELDS.forEach(k => { entered[k] = clean(body[k]); });
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(body.date || '');
  entered.date = m ? m[0] : new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const cert = { ...entered, displayDate: entered.date.split('-').reverse().join('-') };
  MODEL_FIELDS.forEach(k => { cert[k] ||= DEFAULTS[k] || ''; });
  // The default date belongs to the default approval number, not to another one
  if (!entered.approval_date && cert.approval_no !== DEFAULTS.approval_no) cert.approval_date = '';
  if (!cert.model || !cert.chassis_number || !cert.engine_number) return { entered, cert, error: 'Model, Chassis Number and Engine Number are required.' };
  for (const k of [...POLLUTANTS.map(p => p[0]), ...NOISE]) {
    if (isNone(cert[k])) cert[k] = '-';
    else if (cert[k] && !isValue(cert[k])) return { entered, cert, error: 'Emission and noise values must be numbers, e.g. 0.072 or 8.32E+11. Type - when not applicable.' };
  }
  if (!POLLUTANTS.some(([k]) => isValue(cert[k]))) return { entered, cert, error: 'Enter the emission values.' };
  if (!cert.pin_number) cert.pin_number = cert.chassis_number;
  return { entered, cert };
}

function rememberModel(entered, userId) {
  const data = JSON.stringify(Object.fromEntries(MODEL_FIELDS.map(k => [k, entered[k]])));
  db.prepare(`INSERT INTO form22_models (model, data, updated_by) VALUES (?,?,?)
    ON CONFLICT(model) DO UPDATE SET data=excluded.data, updated_by=excluded.updated_by, updated_at=CURRENT_TIMESTAMP`).run(entered.model, data, userId);
}
const savedModels = () => db.prepare('SELECT model, data FROM form22_models ORDER BY model').all().map(r => ({ model: r.model, ...JSON.parse(r.data) }));
const catalogModels = () => db.prepare('SELECT display_name FROM machines WHERE active=1 ORDER BY display_name').all().map(r => r.display_name);

module.exports = { DEFAULTS, POLLUTANTS, NOISE, MODEL_FIELDS, parse, rememberModel, savedModels, catalogModels };
