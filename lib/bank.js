// Two bank accounts in Settings: machine sales (bank_*, company_upi) and spare
// sales (spare_bank_*, spare_upi). Spare documents (spare quotations, delivery
// challans) get a copy of the settings with the spare account in the bank_* /
// company_upi slots, so their PDFs and payment QR need no other change. Until a
// spare account number is entered, spare documents keep using the machine account.
const SPARE_KEYS = ['beneficiary', 'name', 'account', 'ifsc', 'branch'];

function spareBankSettings(s) {
  if (!String(s.spare_bank_account || '').trim()) return s;
  const out = { ...s };
  SPARE_KEYS.forEach(k => { out['bank_' + k] = s['spare_bank_' + k] || ''; });
  out.company_upi = s.spare_upi || '';
  return out;
}

module.exports = { spareBankSettings };
