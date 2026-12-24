const puppeteer = require('puppeteer');
const { PDFDocument, PDFArray, PDFDict, PDFName, PDFRawStream, PDFNumber, PDFObjectCopier } = require('pdf-lib');
const fs = require('fs');

let _browser = null;

async function getBrowser() {
  if (!_browser || !_browser.connected) {
    _browser = await puppeteer.launch({
      headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
  }
  return _browser;
}

async function generatePDF(html) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: 'networkidle0' });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '8mm', right: '10mm', bottom: '8mm', left: '10mm' },
    });
    return pdf;
  } finally {
    await page.close();
  }
}

// The letterhead artwork embeds a ~1.4 MB print (CMYK) colour profile that every
// quotation would carry. Swap ICC-based colour spaces for their plain device
// equivalent and drop the profiles: same look on screen and office printers,
// far smaller file. Cleaned once and cached until the file changes.
let _letterhead = null; // { path, mtimeMs, bytes }

async function loadLetterhead(letterheadPath) {
  const { mtimeMs } = fs.statSync(letterheadPath);
  if (_letterhead && _letterhead.path === letterheadPath && _letterhead.mtimeMs === mtimeMs) return _letterhead.bytes;

  const doc = await PDFDocument.load(fs.readFileSync(letterheadPath));
  const ctx = doc.context;
  const device = { 1: 'DeviceGray', 3: 'DeviceRGB', 4: 'DeviceCMYK' };
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFArray) || obj.size() !== 2) continue;
    if (obj.lookup(0) !== PDFName.of('ICCBased')) continue;
    const profileRef = obj.get(1);
    const profile = ctx.lookup(profileRef);
    const n = profile instanceof PDFRawStream ? profile.dict.lookup(PDFName.of('N'), PDFNumber)?.asNumber() : null;
    if (!device[n]) continue;
    ctx.assign(ref, PDFName.of(device[n]));
    ctx.delete(profileRef);
  }
  const bytes = await doc.save();
  _letterhead = { path: letterheadPath, mtimeMs, bytes };
  return bytes;
}

// Writing area inside the letterhead: A4 minus the margins below. Measured from the
// artwork: the header ends 24 mm down and the footer starts at 272 mm; the header text
// and BULL logo run from 12.6 mm to 191.8 mm across, so content stays inside that band.
const LH_MARGIN = { top: 29, right: 18, bottom: 28, left: 12.5 };   // mm
const MM = 96 / 25.4;                                            // CSS px per mm

// Drawing a page onto the letterhead keeps only its artwork; put its web links back
function copyWebLinks(fromDoc, fromPage, toDoc, toPage) {
  const annots = fromPage.node.Annots();
  if (!annots) return;
  const copier = PDFObjectCopier.for(fromDoc.context, toDoc.context);
  for (let i = 0; i < annots.size(); i++) {
    const a = annots.lookup(i, PDFDict);
    const action = a.lookup(PDFName.of('A'));
    if (!(action instanceof PDFDict) || !action.has(PDFName.of('URI'))) continue;
    const link = toDoc.context.obj({ Type: 'Annot', Subtype: 'Link', Border: [0, 0, 0] });
    for (const k of ['Rect', 'A']) link.set(PDFName.of(k), copier.copy(a.lookup(PDFName.of(k))));
    toPage.node.addAnnot(toDoc.context.register(link));
  }
}

// Generate PDF with letterhead PDF as background on every page.
// fitOnePage: if the content is a bit taller than one page, shrink it (never
// below minScale) so it fits on one page; content that needs more than that
// shrink prints normally across several pages instead.
async function generatePDFWithLetterhead(html, letterheadPath, { fitOnePage = false, minScale = 0.5 } = {}) {
  if (!letterheadPath || !fs.existsSync(letterheadPath)) {
    return generatePDF(html);
  }

  const browser = await getBrowser();
  const page = await browser.newPage();
  let contentBytes;
  try {
    const areaW = (210 - LH_MARGIN.left - LH_MARGIN.right) * MM;
    const areaH = (297 - LH_MARGIN.top - LH_MARGIN.bottom) * MM;
    await page.setViewport({ width: Math.round(areaW), height: Math.round(areaH) });
    await page.emulateMediaType('print');
    await page.setContent(html, { waitUntil: 'networkidle0' });
    let scale = 1, onePage = false;
    const { w, h } = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, h: document.body.scrollHeight }));
    // Never let content run past the right margin (it would be cut off): shrink to the width
    const widthFit = Math.min(1, areaW / w);
    if (fitOnePage) {
      const fit = Math.min(widthFit, (areaH - 4) / h);
      if (fit >= 1) onePage = true;
      else if (fit >= minScale) { scale = fit; onePage = true; }
      else scale = widthFit;
    } else {
      scale = widthFit;
    }
    contentBytes = await page.pdf({
      format: 'A4',
      printBackground: true,
      omitBackground: true,
      scale,
      margin: { top: LH_MARGIN.top + 'mm', right: LH_MARGIN.right + 'mm', bottom: LH_MARGIN.bottom + 'mm', left: LH_MARGIN.left + 'mm' },
      ...(onePage ? { pageRanges: '1' } : {}),
    });
  } finally {
    await page.close();
  }

  try {
    const letterheadDoc = await PDFDocument.load(await loadLetterhead(letterheadPath));
    const contentDoc = await PDFDocument.load(contentBytes);
    const outputDoc = await PDFDocument.create();
    const pageCount = contentDoc.getPageCount();

    for (let i = 0; i < pageCount; i++) {
      const [lhPage] = await outputDoc.copyPages(letterheadDoc, [0]);
      outputDoc.addPage(lhPage);
      const [embedded] = await outputDoc.embedPdf(contentDoc, [i]);
      const outPage = outputDoc.getPage(i);
      const { width, height } = outPage.getSize();
      outPage.drawPage(embedded, { x: 0, y: 0, width, height });
      copyWebLinks(contentDoc, contentDoc.getPage(i), outputDoc, outPage);
    }

    return Buffer.from(await outputDoc.save());
  } catch (e) {
    console.error('Letterhead overlay failed, using plain PDF:', e.message);
    return contentBytes;
  }
}

module.exports = { generatePDF, generatePDFWithLetterhead };
