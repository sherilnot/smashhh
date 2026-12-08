const PDFDocument = require('pdfkit');

/**
 * The partners' "Income and Expenses" statement as a PDF, drawn cell by cell
 * like their spreadsheet (Book1.xlsx, columns B–J): red title bar, green
 * header row, mint Total column, red Expenses column, grey GST column, the
 * 33% deduction rows, Net Expenses and Net income. One weekly block per page;
 * a month adds its Monthly block (with the purple weekly-wages rows) and the
 * week-by-week summary. The notes to the right of column J are left out.
 */

// Column widths in Excel character units (B..J), and Excel's points per unit
const COLS = ['B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
const WIDTHS = { B: 18.7, C: 18.9, D: 14.4, E: 13.0, F: 16.4, G: 18.1, H: 26.0, I: 27.4, J: 17.9 };
const EXCEL_PT_PER_CHAR = 5.25;

// Colours from the workbook (theme colours resolved with their tints)
const C = {
  title: '#C00000', white: '#FFFFFF', black: '#000000',
  head: '#DCEDD5',          // accent6 + 80%
  headText: '#9C0006',
  gstHead: '#FAFAFA',       // lt2 + 80%
  red: '#C00000',
  mint: '#95F7DC',          // Total column
  expense: '#C00000',
  gstCol: '#E6E6E6',        // white − 10%
  wages: '#FFC000',
  totalRow: '#10CF9B',
  totalExp: '#FF0000',
  deduct: '#F2AA84',        // accent2 + 40%
  netAfter: '#739FB4',      // accent1 + 40%
  incomeAfter: '#FFC000',
  gstEx: '#00B0F0',
  netIncome: '#00B050',
  netIncomeBar: '#CFECF7',  // accent4 + 80%
  monthWages: '#A02B93',    // accent5
  monthTotal: '#95CA82',    // accent6 + 40%
  grid: '#000000'
};

// ─── Number formats (as in the sheet) ─────────────────────────────────────────
const n2 = v => Number(v).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const FMT = {
  fixed2: v => (v === null || v === undefined || v === '' ? '' : n2(v)),                          // #,##0.00
  general: v => (v === null || v === undefined || v === '' ? '' : String(Math.round(v * 100) / 100)), // General
  int: v => (v === null || v === undefined || v === '' ? '' : String(Math.round(v))),               // 0
  acct2: v => (v === null || v === undefined || v === '' ? '' : (Math.round(v * 100) === 0 ? '-' : (v < 0 ? '- ' + n2(-v) : n2(v)))),
  acct0: v => (v === null || v === undefined || v === '' ? '' : (Math.round(v) === 0 ? '-' : Math.round(v).toLocaleString('en-AU'))),
  dollar2: v => (v === null || v === undefined || v === '' ? '' : (v < 0 ? '-$' + n2(-v) : '$' + n2(v))),
  dollar0: v => (v === null || v === undefined || v === '' ? '' : (v < 0 ? '-$' : '$') + Math.abs(Math.round(v)).toLocaleString('en-AU'))
};

function fontName(bold, italic) {
  if (bold && italic) return 'Helvetica-BoldOblique';
  if (bold) return 'Helvetica-Bold';
  if (italic) return 'Helvetica-Oblique';
  return 'Helvetica';
}

/** Date like the sheet's d-mmm-yy: 9-Feb-26 */
function sheetDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const mon = new Date(y, m - 1, d).toLocaleDateString('en-AU', { month: 'short' }).replace('.', '').slice(0, 3);
  return `${d}-${mon}-${String(y).slice(2)}`;
}

class Sheet {
  constructor(doc, s) {
    this.doc = doc;
    this.s = s; // scale from Excel points to PDF points
    this.left = doc.page.margins.left;
    this.x = {};
    let x = this.left;
    COLS.forEach(c => { this.x[c] = x; x += WIDTHS[c] * EXCEL_PT_PER_CHAR * s; });
    this.right = x;
    this.y = doc.page.margins.top;
  }
  w(from, to) { return (to ? this.x[to] + WIDTHS[to] * EXCEL_PT_PER_CHAR * this.s : this.x[from] + WIDTHS[from] * EXCEL_PT_PER_CHAR * this.s) - this.x[from]; }
  h(excelHeight) { return excelHeight * this.s; }
  room() { return this.doc.page.height - this.doc.page.margins.bottom - this.y; }

  /**
   * Draw a cell (or merged range) on the current row.
   * o: { to, text, fill, size, bold, italic, underline, color, align, border: 'thin'|'medium'|null, sides }
   */
  cell(col, rowH, o = {}) {
    const doc = this.doc;
    const x = this.x[col], w = this.w(col, o.to), y = this.y, h = rowH;
    if (o.fill) doc.save().rect(x, y, w, h).fill(o.fill).restore();
    if (o.border !== null) {
      const lw = (o.border === 'medium' ? 1.1 : 0.45);
      const sides = o.sides || 'lrtb';
      doc.save().lineWidth(lw).strokeColor(C.grid);
      if (sides.includes('t')) doc.moveTo(x, y).lineTo(x + w, y).stroke();
      if (sides.includes('b')) doc.moveTo(x, y + h).lineTo(x + w, y + h).stroke();
      if (sides.includes('l')) doc.moveTo(x, y).lineTo(x, y + h).stroke();
      if (sides.includes('r')) doc.moveTo(x + w, y).lineTo(x + w, y + h).stroke();
      doc.restore();
    }
    const text = o.text === undefined || o.text === null ? '' : String(o.text);
    if (!text) return;
    let size = (o.size || 11) * this.s;
    const font = fontName(o.bold, o.italic);
    doc.font(font);
    const pad = 2.5;
    while (size > 4 && doc.fontSize(size).widthOfString(text) > w - pad * 2) size -= 0.25; // Excel would show ####; we shrink
    doc.fontSize(size).fillColor(o.color || C.black);
    const ty = y + (h - doc.currentLineHeight()) / 2 + size * 0.06;
    doc.text(text, x + pad, ty, { width: w - pad * 2, align: o.align || 'left', lineBreak: false, underline: !!o.underline });
  }
  next(rowH) { this.y += rowH; }

  /** The red title bar: " Seaford Rizin's Weekly  Income and Expenses" with the shop name larger and underlined. */
  title(storeName, kind, align) {
    const h = this.h(35.25);
    const x = this.x.C, w = this.w('C', 'I'), doc = this.doc;
    doc.save().rect(x, this.y, w, h).fill(C.title).restore();
    doc.save().lineWidth(1.1).strokeColor(C.grid).rect(x, this.y, w, h).stroke().restore();
    // Shop name larger and underlined, the rest smaller, both on one baseline (like the sheet's rich text)
    const big = h * 0.78, small = h * 0.46;
    doc.font('Helvetica-BoldOblique').fontSize(big);
    const name = storeName;
    const nameW = doc.widthOfString(name);
    doc.fontSize(small);
    const rest = ` Rizin's ${kind}  Income and Expenses`;
    const restW = doc.widthOfString(rest);
    const startX = align === 'center' ? x + (w - nameW - restW) / 2 : x + 8 * this.s;
    const ASC = 0.718; // Helvetica ascender: text y is the top of the line, baseline = y + ASC × size
    const baseline = this.y + h * 0.5 + big * 0.33;
    doc.fillColor(C.white).font('Helvetica-BoldOblique').fontSize(big)
      .text(name, startX, baseline - ASC * big, { lineBreak: false, underline: true, width: nameW + 1 });
    doc.fontSize(small).text(rest, startX + nameW, baseline - ASC * small, { lineBreak: false, width: restW + 4 });
    this.next(h);
  }

  header() {
    const h = this.h(28.5);
    const head = { fill: C.head, size: 16, bold: true, color: C.headText, align: 'center', border: 'medium' };
    [['B', 'Date'], ['C', 'Day'], ['D', 'Zeller'], ['E', 'Cash'], ['F', 'UberEats'], ['G', 'Doordash'], ['H', 'Total'], ['I', 'Expenses']]
      .forEach(([c, t]) => this.cell(c, h, { ...head, text: t }));
    this.cell('J', h, { fill: C.gstHead, size: 20, color: C.red, align: 'center', border: 'medium', text: 'GST' });
    this.next(h);
  }

  dayRow(d) {
    const h = this.h(21.95);
    const open = d.total > 0;
    const side = { fill: C.head, bold: true, color: C.headText, border: 'thin' };
    this.cell('B', h, { ...side, text: sheetDate(d.date), align: 'center' });
    this.cell('C', h, { ...side, text: d.dayName });
    const val = { align: 'center', border: 'thin' };
    this.cell('D', h, { ...val, text: open ? FMT.fixed2(d.eftpos) : '' });
    this.cell('E', h, { ...val, text: open ? FMT.general(d.cash) : '' });
    this.cell('F', h, { ...val, text: open ? FMT.general(d.uber) : '' });
    this.cell('G', h, { ...val, text: open ? FMT.general(d.doordash) : '' });
    this.cell('H', h, { fill: C.mint, bold: true, align: 'center', border: 'thin', text: d.future ? '' : FMT.fixed2(d.total) });
    this.cell('I', h, { fill: C.expense, size: 12, color: C.white, align: 'center', border: 'thin',
                        text: d.expenses ? FMT.fixed2(d.expenses) : (open ? '0.00' : '') });
    this.cell('J', h, { fill: C.gstCol, align: 'center', border: 'thin', text: d.future ? '' : FMT.int(d.gst) });
    this.next(h);
  }

  /** Lines under the Total row (33% deductions … Net income). monthly = $ formats */
  bottomLines(t, monthly) {
    const money = monthly ? FMT.dollar2 : FMT.acct2;
    // 33% deductions
    let h = this.h(28.5);
    ['B', 'C', 'D'].forEach(c => this.cell(c, h, { border: 'thin', sides: 'lrb' }));
    this.cell('E', h, { fill: C.deduct, size: 10, text: '33% deductions', border: 'thin', sides: 'lrb' });
    this.cell('F', h, { fill: C.deduct, size: 12, align: 'right', text: money(t.uberFee), border: 'thin', sides: 'lrb' });
    this.cell('G', h, { fill: C.deduct, size: 12, align: 'right', text: money(t.doordashFee), border: 'thin', sides: 'lrb' });
    this.cell('H', h, { fill: C.deduct, size: 12, align: 'right', text: money(t.fees), border: 'thin', sides: 'lb' });
    this.cell('I', h, { size: 12, bold: true, underline: true, color: C.totalExp, align: 'center', text: money(t.fees), border: 'medium' });
    this.next(h);
    // Net after 33%
    h = this.h(27);
    ['B', 'C', 'D'].forEach(c => this.cell(c, h, { border: 'thin' }));
    this.cell('E', h, { fill: C.netAfter, size: 10, text: 'Net after 33%', border: 'thin' });
    this.cell('F', h, { fill: C.netAfter, size: 12, align: 'right', text: money(t.uberNet), border: 'thin' });
    this.cell('G', h, { fill: C.netAfter, size: 12, align: 'right', text: money(t.doordashNet), border: 'thin' });
    this.cell('H', h, { fill: C.netAfter, size: 12, align: 'right', text: money(t.uberNet + t.doordashNet), border: 'thin' });
    this.cell('I', h, { border: 'medium', sides: 'r' });
    this.next(h);
    // Income after 33% deductions | Gst excluding Cash Sales (value = GST on cash, as in the sheet)
    h = this.h(22.5);
    this.cell('E', h, { to: 'F', fill: C.incomeAfter, size: 12, bold: true, align: 'center', text: 'Income after 33% deductions', border: 'medium', sides: 'lt' });
    this.cell('G', h, { fill: C.incomeAfter, border: 'medium', sides: 'rt' });
    this.cell('H', h, { fill: C.incomeAfter, size: 12, bold: true, align: 'right', text: money(t.incomeAfterFees), border: 'medium', sides: 'ltb' });
    this.cell('I', h, { fill: C.gstEx, size: 12, text: 'Gst excluding Cash Sales', border: 'thin' });
    this.cell('J', h, { fill: C.gstEx, size: 12, align: 'right', text: FMT.acct0(t.gstCash), border: 'medium', sides: 'rtb' });
    this.next(h);
    // uber 33% expenses + total expenses = net expenses | Net Expenses
    h = this.h(24);
    this.cell('D', h, { to: 'G', fill: C.white, size: 14, bold: true, color: C.red, align: 'center',
                        text: 'uber 33% expenses + total expenses = net expenses', border: 'medium' });
    this.cell('H', h, { fill: C.red, size: 13, bold: true, color: C.white, text: 'Net Expenses', border: 'medium', sides: 'b' });
    this.cell('I', h, { fill: C.red, size: 18, bold: true, color: C.white, align: 'right', text: money(t.netExpenses), border: 'medium', sides: 'lrb' });
    this.next(h);
    // Net income
    h = this.h(27);
    this.cell('B', h, { to: 'G', fill: C.netIncomeBar, border: 'medium' });
    this.cell('H', h, { fill: C.netIncome, size: 15, bold: true, italic: true, text: 'Net income', border: 'medium', sides: 'lb' });
    this.cell('I', h, { fill: C.netIncome, size: 20, bold: true, italic: true, align: 'right', text: money(t.netIncome), border: 'medium', sides: 'lb' });
    this.cell('J', h, { fill: C.gstHead, size: 16, color: C.red, align: 'right', text: monthly ? FMT.dollar0(t.gstExCash) : FMT.acct0(t.gstExCash), border: 'medium' });
    this.next(h);
  }
}

/** One weekly block, like rows 20–38 of the sheet. */
function weeklyBlock(sh, storeName, w) {
  sh.title(storeName, 'Weekly', 'left');
  // spacer row with the two empty boxes over Total / Expenses
  let h = sh.h(19.5);
  sh.cell('H', h, { border: 'thin' }); sh.cell('I', h, { border: 'thin', sides: 'lrt' });
  sh.next(h);
  sh.header();
  w.days.forEach(d => sh.dayRow(d));
  // Weekly wages
  h = sh.h(21.95);
  const lbl = { fill: C.head, bold: true, color: C.headText, border: 'thin', sides: 'lrt', size: 12 };
  sh.cell('B', h, { ...lbl, italic: true, underline: true, text: 'Weekly wages' });
  sh.cell('C', h, { ...lbl, text: w.wagesKnown ? '-' : 'not in yet' });
  ['D', 'E', 'F', 'G'].forEach(c => sh.cell(c, h, { border: 'thin' }));
  sh.cell('H', h, { fill: C.mint, border: 'thin', sides: 'ltb' });
  sh.cell('I', h, { fill: C.wages, size: 14, bold: true, align: 'center', border: 'medium', text: w.wagesKnown ? FMT.acct0(w.wages) : '' });
  sh.next(h);
  // blank row + "Cash Expenses" row
  h = sh.h(21.95);
  ['B', 'C', 'D', 'E', 'F', 'G'].forEach(c => sh.cell(c, h, { border: 'thin' }));
  sh.cell('H', h, { border: 'thin', sides: 'ltb' });
  sh.cell('I', h, { fill: C.expense, border: 'medium' });
  sh.next(h);
  h = sh.h(21.95);
  sh.cell('B', h, { border: 'medium', sides: 'l' });
  ['D', 'E', 'F', 'G'].forEach(c => sh.cell(c, h, { border: 'thin', sides: 'lr' }));
  sh.cell('H', h, { fill: C.mint, size: 12, bold: true, text: 'Cash Expenses', border: 'thin', sides: 'lt' });
  sh.next(h);
  totalRow(sh, w.totals, false);
  sh.bottomLines(w.totals, false);
}

function totalRow(sh, t, monthly) {
  const h = sh.h(32.25);
  const fill = monthly ? C.monthTotal : C.totalRow;
  const money = monthly ? FMT.dollar2 : FMT.acct2;
  sh.cell('B', h, { fill, size: monthly ? 16 : 12, bold: true, text: monthly ? '' : 'Total', border: 'medium', sides: 'ltb' });
  sh.cell('C', h, { fill, border: 'medium', sides: 'tb' });
  ['D', 'E', 'F', 'G'].forEach((c, i) => sh.cell(c, h, { fill, size: monthly ? 11 : 12, bold: true, align: 'right', border: 'medium',
    text: money([t.eftpos, t.cash, t.uber, t.doordash][i]) }));
  sh.cell('H', h, { fill: monthly ? C.netIncome : C.totalRow, size: 22, bold: true, align: 'right', border: 'medium', text: money(t.total) });
  sh.cell('I', h, { fill: monthly ? C.red : C.totalExp, size: monthly ? 18 : 16, bold: true, color: C.white, align: 'center', border: 'medium',
    text: money(t.expenses + t.wages) });
  sh.cell('J', h, { fill: C.gstHead, size: monthly ? 16 : 12, bold: monthly, color: C.red, align: 'center', border: 'medium',
    text: monthly ? FMT.dollar0(t.gst) : FMT.int(t.gst) });
  sh.next(h);
}

/** Monthly block (rows 83–119): every day, a purple weekly-wages row after each week. Splits across pages. */
function monthlyBlock(sh, storeName, data, newPage) {
  // newPage() starts a fresh page and resets sh.y
  sh.title(storeName, 'Monthly', 'center');
  sh.next(sh.h(19.5));
  sh.header();
  const dayH = sh.h(21.95);
  data.weeks.forEach(w => {
    w.days.forEach(d => {
      if (sh.room() < dayH) { newPage(); sh.header(); }
      sh.dayRow(d);
    });
    if (sh.room() < dayH) { newPage(); sh.header(); }
    const p = { fill: C.monthWages, border: 'thin' };
    sh.cell('B', dayH, { ...p, bold: true, color: C.white, align: 'center', text: 'weekly Wages' });
    sh.cell('C', dayH, { fill: C.wages, size: 12, align: 'center', border: 'thin', text: w.wagesKnown ? '' : 'not in yet' });
    ['D', 'E', 'F', 'G', 'H'].forEach(c => sh.cell(c, dayH, p));
    sh.cell('I', dayH, { fill: C.wages, size: 14, bold: true, align: 'right', border: 'medium', sides: 'lr', text: w.wagesKnown ? FMT.acct0(w.wages) : '' });
    sh.cell('J', dayH, p);
    sh.next(dayH);
  });
  const linesH = sh.h(32.25 + 28.5 + 27 + 22.5 + 24 + 27);
  if (sh.room() < linesH) { newPage(); sh.header(); }
  totalRow(sh, data.totals, true);
  sh.bottomLines(data.totals, true);
}

/** Week-by-week (or month-by-month) summary, plain like rows 124–129. */
function summaryTable(sh, rows) {
  const h = sh.h(21.95);
  sh.next(h);
  sh.cell('C', h, { text: 'Gross Income', align: 'center', border: null });
  sh.cell('D', h, { text: 'Net Expenses', align: 'center', border: null });
  sh.cell('E', h, { text: 'Net Income', align: 'center', border: null });
  sh.next(h);
  rows.forEach(r => {
    sh.cell('B', h, { text: r.label, border: null });
    sh.cell('C', h, { text: FMT.acct0(r.t.total), align: 'right', border: null });
    sh.cell('D', h, { text: FMT.acct0(r.t.netExpenses), align: 'right', border: null });
    sh.cell('E', h, { text: FMT.acct0(r.t.netIncome), align: 'right', border: null });
    sh.next(h);
  });
}

/**
 * @param {{ name: string }} store
 * @param {object} data  investorService.getStatement() result
 * @param {object} [yearMonths] for a year: { 'YYYY-MM': monthStatement }
 * @returns {PDFDocument} a readable stream
 */
function generateStatementPdf(store, data, yearMonths) {
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', bufferPages: true,
    margins: { top: 26, bottom: 30, left: 24, right: 24 },
    info: { Title: `${store.name} Rizin's Income and Expenses - ${data.label}`, Author: 'Rizins Smash' } });
  const usable = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const totalChars = COLS.reduce((t, c) => t + WIDTHS[c], 0);
  const sh = new Sheet(doc, usable / (totalChars * EXCEL_PT_PER_CHAR));
  let used = false;
  const newPage = () => {
    if (used) doc.addPage();
    used = true;
    sh.y = doc.page.margins.top;
  };

  const weekly = w => { newPage(); weeklyBlock(sh, store.name, w); };
  const monthly = m => { newPage(); monthlyBlock(sh, store.name, m, newPage); };

  if (data.view === 'week') {
    weekly(data.weeks[0]);
  } else if (data.view === 'month') {
    data.weeks.forEach(weekly);
    monthly(data);
    if (sh.room() < sh.h(21.95) * (data.weeks.length + 3)) newPage();
    summaryTable(sh, data.weeks.map(w => ({ label: `week ${w.number}`, t: w.totals })));
  } else {
    (yearMonths || []).forEach(monthly);
    newPage();
    sh.title(store.name, 'Yearly', 'center');
    summaryTable(sh, data.months.map(m => ({ label: m.label, t: m.totals })).concat([{ label: `${data.label} total`, t: data.totals }]));
  }

  // Page numbers (written inside the bottom margin, so lift it while writing)
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(7).fillColor('#888888')
      .text(`${store.name} - ${data.label} - page ${i + 1} of ${range.count}`, doc.page.margins.left, doc.page.height - bottom + 10,
        { width: doc.page.width - doc.page.margins.left - doc.page.margins.right, align: 'right', lineBreak: false });
    doc.page.margins.bottom = bottom;
  }
  doc.end();
  return doc;
}

module.exports = { generateStatementPdf };
