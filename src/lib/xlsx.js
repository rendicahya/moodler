// Minimal Excel workbooks (.xlsx): writing sheets of text, numbers and dates, and reading the first sheet's cells
// as text (for class lists).

import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { parseXml, child, childrenNamed } from './formats/xmlparser.js';

const esc = (s) =>
  String(s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** A column's letters: 0 → A, 26 → AA. */
export function columnName(n) {
  let s = '';
  for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// Excel counts days from 1899-12-30, in local time.
const excelDate = (d) => (d.getTime() - d.getTimezoneOffset() * 60_000) / 86_400_000 + 25569;

function sheetXml({ rows, widths = [] }) {
  const cols = widths.length ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
  const body = rows
    .map((row, r) => {
      const cells = row
        .map((v, c) => {
          const ref = columnName(c) + (r + 1);
          const head = r === 0 ? ' s="1"' : '';
          if (v === '' || v == null) return '';
          if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${head}><v>${v}</v></c>`;
          if (v instanceof Date) return `<c r="${ref}" s="2"><v>${excelDate(v)}</v></c>`;
          const wrap = r && String(v).includes('\n') ? ' s="3"' : head;
          return `<c r="${ref}" t="inlineStr"${wrap}><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join('');
  const freeze = '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${freeze}${cols}<sheetData>${body}</sheetData></worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf/><xf fontId="1" applyFont="1"/><xf numFmtId="164" applyNumberFormat="1"/><xf applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs></styleSheet>`;

/** A workbook from sheets [{ name, rows: [[cell]], widths? }]; cells are text, numbers or Dates. */
export function writeXlsx(sheets) {
  const ns = 'http://schemas.openxmlformats.org';
  const names = sheets.map((s, i) => esc(String(s.name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31)));
  const files = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${ns}/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${ns}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${ns}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': STYLES,
  };
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(s)));
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
}

const ref = (r) => {
  const m = /^([A-Z]+)(\d+)$/.exec(r ?? '');
  if (!m) return null;
  let c = 0;
  for (const ch of m[1]) c = c * 26 + ch.charCodeAt(0) - 64;
  return [Number(m[2]) - 1, c - 1];
};

/** The root element of an XML file. */
const rootOf = (src) => parseXml(src ?? '<x/>').children.find((c) => c.name) ?? { children: [] };

/** The text in an element, leaving out phonetic hints. */
const plain = (node) => (!node ? '' : 'text' in node ? node.text : node.name === 'rPh' ? '' : node.children.map(plain).join(''));

/** The first sheet of a workbook as rows of text cells. */
export function readXlsx(bytes) {
  const files = unzipSync(bytes);
  const text = (name) => (files[name] ? strFromU8(files[name]) : null);
  const rels = rootOf(text('xl/_rels/workbook.xml.rels'));
  const workbook = rootOf(text('xl/workbook.xml'));
  const first = childrenNamed(child(workbook, 'sheets') ?? { children: [] }, 'sheet')[0];
  const rid = first?.attrs['r:id'];
  const target = childrenNamed(rels, 'Relationship').find((r) => r.attrs.Id === rid)?.attrs.Target ?? 'worksheets/sheet1.xml';
  const sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
  const shared = text('xl/sharedStrings.xml');
  const strings = shared ? childrenNamed(rootOf(shared), 'si').map(plain) : [];
  const sheet = rootOf(text(sheetPath) ?? text('xl/worksheets/sheet1.xml'));
  const rows = [];
  for (const row of childrenNamed(child(sheet, 'sheetData') ?? { children: [] }, 'row')) {
    for (const c of childrenNamed(row, 'c')) {
      const at = ref(c.attrs.r);
      if (!at) continue;
      const v = child(c, 'v');
      const value = c.attrs.t === 's' ? (strings[Number(plain(v))] ?? '') : c.attrs.t === 'inlineStr' ? plain(child(c, 'is')) : plain(v);
      (rows[at[0]] ??= [])[at[1]] = value;
    }
  }
  return Array.from(rows, (r) => Array.from(r ?? [], (v) => v ?? ''));
}
