// RTF import, for the RTF files that ExamView Test Generator writes (File → Export → Rich Text Format): numbered
// questions in sections such as MULTIPLE CHOICE, choices as "a." items (often in a table), and the key in lines like
// "ANS: B  PTS: 2  TOP: Arrays". Pictures are usually bitmaps inside Windows metafiles, which browsers cannot show,
// so they are turned into PNG.

import { zlibSync } from 'fflate';
import { uid, escapeHtml } from '../model.js';

// ---------------------------------------------------------------- RTF → blocks

// Groups whose text is not part of the document.
const SKIP = new Set(
  'colortbl stylesheet info header headerl headerr headerf footer footerl footerr footerf footnote annotation fldinst object listtable listoverridetable rsidtbl generator xmlnstbl themedata colorschememapping datastore latentstyles pgdsctbl nonshppict shpinst revtbl filetbl bkmkstart bkmkend'.split(' ')
);
const SYMBOLS = { emdash: '—', endash: '–', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”', bullet: '•', emspace: ' ', enspace: ' ', qmspace: ' ' };
const cp1252 = typeof TextDecoder !== 'undefined' ? new TextDecoder('windows-1252') : null;
const byteChar = (n) => (cp1252 ? cp1252.decode(new Uint8Array([n])) : String.fromCharCode(n));

/**
 * Reads RTF into blocks: { type: 'p', runs } and { type: 'table', rows: [[cell paragraphs]] }. A run is
 * { text, b, i, u, sub, sup, mono } or { img: { src, width, height } }.
 */
export function readRtf(src) {
  const blocks = [];
  const fonts = {};
  let para = [];
  let cell = [];
  let row = [];
  let table = [];
  let intbl = false;
  let skipChars = 0;
  const warnings = new Set();

  let st = { b: false, i: false, u: false, sub: false, sup: false, f: 0, uc: 1, skip: false, dest: '' };
  const stack = [];

  const flushTable = () => {
    if (row.length) table.push(row);
    if (table.length) blocks.push({ type: 'table', rows: table });
    table = [];
    row = [];
  };
  const add = (text) => {
    if (st.skip) return;
    if (st.dest === 'fonttbl') {
      fonts[st.font] = (fonts[st.font] ?? '') + text;
      return;
    }
    if (st.pict) {
      st.pict.hex.push(text);
      return;
    }
    if (skipChars) {
      const n = Math.min(skipChars, text.length);
      skipChars -= n;
      text = text.slice(n);
      if (!text) return;
    }
    const mono = /courier|consolas|mono|lucida console/i.test(fonts[st.f] ?? '');
    const fmt = { b: st.b, i: st.i, u: st.u, sub: st.sub, sup: st.sup, mono };
    const last = para.at(-1);
    if (last && !last.img && ['b', 'i', 'u', 'sub', 'sup', 'mono'].every((k) => last[k] === fmt[k])) last.text += text;
    else para.push({ text, ...fmt });
  };
  const endPara = () => {
    if (intbl) cell.push(para);
    else {
      flushTable();
      blocks.push({ type: 'p', runs: para });
    }
    para = [];
  };

  const re = /\\([a-zA-Z]+)(-?\d+)? ?|\\'([0-9a-fA-F]{2})|\\([^a-zA-Z])|([{}])|([^\\{}\r\n]+)|\r?\n/g;
  let m;
  let first = false; // the next control word is the first in its group
  while ((m = re.exec(src))) {
    const [, word, arg, hex, sym, brace, text] = m;
    if (brace === '{') {
      stack.push(st);
      st = { ...st, pict: null, owner: false };
      first = true;
      continue;
    }
    if (brace === '}') {
      if (st.owner && st.pict) para.push({ img: picture(st.pict, warnings) });
      st = stack.pop() ?? st;
      first = false;
      continue;
    }
    const isFirst = first;
    first = false;
    if (text !== undefined) {
      add(text);
      continue;
    }
    if (hex) {
      if (st.pict) st.pict.hex.push(hex);
      else if (skipChars) skipChars--;
      else add(byteChar(parseInt(hex, 16)));
      continue;
    }
    if (sym !== undefined) {
      if (sym === '*') st.skip = true;
      else if (sym === '~') add(' ');
      else if (sym === '_') add('-');
      else if (sym === '\n' || sym === '\r') !st.skip && endPara();
      else if (sym !== '-' && sym !== ':') add(sym);
      continue;
    }
    if (!word) continue;
    const n = arg === undefined ? null : Number(arg);
    if (SKIP.has(word) && (isFirst || word === 'nonshppict')) {
      st.skip = true;
      continue;
    }
    if (st.skip) continue;
    if (st.pict) {
      st.pict[word] = n ?? true;
      continue;
    }
    switch (word) {
      case 'fonttbl':
        st.dest = 'fonttbl';
        break;
      case 'f':
        if (st.dest === 'fonttbl') st.font = n;
        else st.f = n;
        break;
      case 'pict':
        st.pict = { hex: [] };
        st.owner = true;
        break;
      case 'plain':
        Object.assign(st, { b: false, i: false, u: false, sub: false, sup: false, f: 0 });
        break;
      case 'b':
      case 'i':
        st[word] = n !== 0;
        break;
      case 'ul':
        st.u = n !== 0;
        break;
      case 'ulnone':
        st.u = false;
        break;
      case 'super':
        st.sup = true;
        st.sub = false;
        break;
      case 'sub':
        st.sub = true;
        st.sup = false;
        break;
      case 'nosupersub':
        st.sub = st.sup = false;
        break;
      case 'uc':
        st.uc = n ?? 1;
        break;
      case 'u':
        add(String.fromCharCode(n < 0 ? n + 65536 : n));
        skipChars = st.uc;
        break;
      case 'par':
        endPara();
        break;
      case 'line':
        add('\n');
        break;
      case 'tab':
        add('\t');
        break;
      case 'pard':
        intbl = false;
        break;
      case 'intbl':
        intbl = true;
        break;
      case 'cell':
      case 'nestcell':
        cell.push(para);
        para = [];
        row.push(cell);
        cell = [];
        break;
      case 'row':
      case 'nestrow':
        if (para.length) cell.push(para);
        if (cell.length) row.push(cell);
        para = [];
        cell = [];
        if (row.length) table.push(row);
        row = [];
        break;
      default:
        if (SYMBOLS[word]) add(SYMBOLS[word]);
    }
  }
  if (para.length) endPara();
  flushTable();
  return { blocks, warnings: [...warnings] };
}

// ---------------------------------------------------------------- pictures

function picture(p, warnings) {
  const hex = p.hex.join('').replace(/[^0-9a-fA-F]/g, '');
  const bytes = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  // Size on the page, in pixels: twips are 1/1440 inch, and a pixel is 1/96 inch.
  const size = (goal, scale, raw) => Math.round(((goal || raw * 15 || 0) * (scale ?? 100)) / 100 / 15) || undefined;
  let src = '';
  try {
    if (p.pngblip) src = dataUri('image/png', bytes);
    else if (p.jpegblip) src = dataUri('image/jpeg', bytes);
    else if (p.dibitmap !== undefined) src = dibToPng(bytes, 0);
    else if (p.wmetafile !== undefined) src = wmfToPng(bytes);
  } catch {
    src = '';
  }
  if (!src) {
    warnings.add('Some pictures are drawings that Moodler cannot convert; they were left out. Copy them from the original document.');
    return null;
  }
  return { src, width: size(p.picwgoal, p.picscalex, p.picw), height: size(p.pichgoal, p.picscaley, p.pich) };
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const i32 = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);

/** A metafile that only draws a bitmap (as Word and ExamView write pictures) becomes that bitmap. */
function wmfToPng(b) {
  let off = u32(b, 0) === 0x9ac6cdd7 ? 22 : 0;
  off += u16(b, off + 2) * 2;
  while (off + 6 <= b.length) {
    const size = u32(b, off) * 2;
    const fn = u16(b, off + 4);
    if (!fn || size < 6) break;
    // META_STRETCHDIB, META_DIBSTRETCHBLT, META_DIBBITBLT, META_SETDIBTODEV: the bitmap follows the parameters.
    if (fn === 0x0f43 || fn === 0x0b41 || fn === 0x0940 || fn === 0x0d33) {
      for (let p = off + 6; p < Math.min(off + 40, off + size); p += 2) if (u32(b, p) === 40) return dibToPng(b, p);
    }
    off += size;
  }
  return '';
}

/** A device-independent bitmap (BITMAPINFOHEADER at `o`) as a PNG data URI. */
function dibToPng(b, o) {
  const head = u32(b, o);
  const w = i32(b, o + 4);
  const h0 = i32(b, o + 8);
  const bpp = u16(b, o + 14);
  const compression = u32(b, o + 16);
  if (compression !== 0 && !(compression === 3 && (bpp === 16 || bpp === 32))) return '';
  const h = Math.abs(h0);
  const colors = u32(b, o + 32) || (bpp <= 8 ? 1 << bpp : 0);
  const palette = o + head + (compression === 3 ? 12 : 0);
  let px = palette + colors * 4;
  const stride = ((w * bpp + 31) >> 5) * 4;
  if (!w || !h || w > 10000 || h > 10000 || px + stride * h > b.length) return '';
  const raw = new Uint8Array((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const line = px + (h0 > 0 ? h - 1 - y : y) * stride;
    let out = y * (w * 3 + 1) + 1;
    for (let x = 0; x < w; x++, out += 3) {
      let r, g, bl;
      if (bpp <= 8) {
        const bit = x * bpp;
        const idx = (b[line + (bit >> 3)] >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
        const c = palette + idx * 4;
        [bl, g, r] = [b[c], b[c + 1], b[c + 2]];
      } else if (bpp === 16) {
        const v = u16(b, line + x * 2);
        [r, g, bl] = [((v >> 10) & 31) * 8.226, ((v >> 5) & 31) * 8.226, (v & 31) * 8.226];
      } else {
        const c = line + x * (bpp >> 3);
        [bl, g, r] = [b[c], b[c + 1], b[c + 2]];
      }
      raw[out] = r;
      raw[out + 1] = g;
      raw[out + 2] = bl;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const png = concat([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlibSync(raw, { level: 6 })), chunk('IEND', new Uint8Array())]);
  return dataUri('image/png', png);
}

let CRC;
function crc32(bytes) {
  CRC ??= Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
  });
  let c = 0xffffffff;
  for (const x of bytes) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
}
function dataUri(mime, bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(s)}`;
}

// ---------------------------------------------------------------- blocks → HTML

const plainOf = (runs) => runs.map((r) => r.text ?? '').join('');
const isMono = (runs) => runs.some((r) => r.text?.trim()) && runs.every((r) => r.img || !r.text.trim() || r.mono);

function runsHtml(runs) {
  return runs
    .filter(Boolean)
    .map((r) => {
      if (r.img) return `<img src="${r.img.src}" alt=""${r.img.width ? ` width="${r.img.width}"` : ''}${r.img.height ? ` height="${r.img.height}"` : ''}>`;
      let h = escapeHtml(r.text.replace(/\t/g, ' ')).replace(/\n/g, '<br>');
      for (const [k, tag] of [['sub', 'sub'], ['sup', 'sup'], ['u', 'u'], ['i', 'em'], ['b', 'strong']]) if (r[k] && h.trim()) h = `<${tag}>${h}</${tag}>`;
      return h;
    })
    .join('')
    .replace(/^(\s|&nbsp;)+|(\s|&nbsp;)+$/g, '');
}

const codeHtml = (paras) => `<pre>${escapeHtml(paras.map((p) => plainOf(p).replace(/\t/g, '    ')).join('\n').replace(/\s+$/, ''))}</pre>`;

/** Paragraphs and tables as HTML, with lines in a fixed-width font as code. */
function blocksHtml(blocks) {
  const out = [];
  let code = [];
  const flush = () => {
    if (code.length) out.push(codeHtml(code));
    code = [];
  };
  for (const bl of blocks) {
    if (bl.type === 'p') {
      if (isMono(bl.runs)) {
        code.push(bl.runs);
        continue;
      }
      flush();
      const h = runsHtml(bl.runs);
      if (h) out.push(`<p>${h}</p>`);
      continue;
    }
    flush();
    // Code in a table, often beside a column of line numbers: just the code.
    const lineNumbers = (c) => c.length > 1 && c.every((p, i) => plainOf(p).trim() === String(i + 1));
    const codeCells = bl.rows.flatMap((r) => r.filter((c) => c.some((p) => isMono(p)) || (r.some(lineNumbers) && !lineNumbers(c))));
    if (codeCells.length && bl.rows.every((r) => r.every((c) => codeCells.includes(c) || /^[\d\s]*$/.test(c.map(plainOf).join(''))))) {
      for (const c of codeCells) out.push(codeHtml(c));
      continue;
    }
    const rows = bl.rows.map((r) => `<tr>${r.map((c) => `<td>${c.map(runsHtml).filter(Boolean).join('<br>')}</td>`).join('')}</tr>`);
    out.push(`<table border="1" style="border-collapse: collapse;"><tbody>${rows.join('')}</tbody></table>`);
  }
  flush();
  return out.join('');
}

// ---------------------------------------------------------------- ExamView

const SECTIONS = {
  'MULTIPLE CHOICE': 'multichoice',
  'MULTIPLE RESPONSE': 'multichoice',
  'TRUE/FALSE': 'truefalse',
  'MODIFIED TRUE/FALSE': 'truefalse',
  'YES/NO': 'truefalse',
  COMPLETION: 'shortanswer',
  'SHORT ANSWER': 'shortanswer',
  'NUMERIC RESPONSE': 'numerical',
  MATCHING: 'matching',
  ESSAY: 'essay',
  PROBLEM: 'essay',
  OTHER: 'essay',
  CASE: 'essay',
};
const FIELD = /(?:^|\t)\s*(ANS|PTS|DIF|REF|OBJ|NAT|STA|LOC|TOP|KEY|MSC|NOT|RAT|FEEDBACK|BLM):\s*/g;
const QNUM = /^\s*(\d+)\.\t/;
const CHOICE = /^\s*([a-z])\.\t/;

/** Leaves out the first `n` characters of the runs. */
function dropStart(runs, n) {
  const out = [];
  for (const r of runs) {
    if (r.img || n <= 0) out.push(r);
    else if (r.text.length > n) (out.push({ ...r, text: r.text.slice(n) }), (n = 0));
    else n -= r.text.length;
  }
  return out;
}

function fields(text) {
  const out = {};
  const parts = text.split(FIELD);
  for (let i = 1; i < parts.length; i += 2) out[parts[i]] = (parts[i + 1] ?? '').replace(/\t+/g, ' ').trim();
  return out;
}

/** Choices from a table of "a." cells, each followed by its text. */
function tableChoices(rows) {
  const out = [];
  for (const r of rows) {
    for (let i = 0; i < r.length; i++) {
      const m = /^\s*([a-z])\.\s*$/.exec(r[i].map(plainOf).join(''));
      if (!m) {
        if (r[i].map(plainOf).join('').trim() || r[i].some((p) => p.some((x) => x.img))) return null;
        continue;
      }
      out.push({ letter: m[1], html: (r[i + 1] ?? []).map(runsHtml).filter(Boolean).join('<br>') });
      i++;
    }
  }
  return out.length ? out.sort((a, b) => a.letter.localeCompare(b.letter)) : null;
}

export function importRtf(src) {
  if (!/^\s*\{\\rtf/.test(src)) throw new Error('Not an RTF file.');
  const { blocks, warnings } = readRtf(src);
  const questions = [];
  const quiz = {};
  let section = '';
  let q = null;
  let group = null; // matching: { intro, choices, items }
  let pendingIntro = []; // matching: the text before its choices
  let narrative = [];
  const flushNarrative = () => {
    const html = blocksHtml(narrative);
    narrative = [];
    if (html) questions.push({ id: uid(), type: 'description', name: '', questiontext: html, questiontextformat: 'html', generalfeedback: '', defaultgrade: 0, tags: [] });
  };

  const finishGroup = () => {
    if (group?.items.length) {
      questions.push({
        id: uid(),
        type: 'matching',
        name: '',
        questiontext: blocksHtml(group.intro) || '<p>Match each item with the correct answer.</p>',
        questiontextformat: 'html',
        defaultgrade: group.items.reduce((s, it) => s + it.pts, 0) || 1,
        shuffleanswers: true,
        subquestions: group.items.map((it) => ({ id: uid(), text: it.text, answer: it.answer })),
      });
    }
    group = null;
  };

  const finish = () => {
    if (!q) return;
    const cur = q;
    q = null;
    const n = cur.num;
    const f = cur.fields;
    if (!('ANS' in f)) {
      warnings.push(`Question ${n} has no "ANS:" line and was skipped.`);
      return;
    }
    const stem = blocksHtml(cur.stem);
    const extra = blocksHtml(cur.ansBlocks);
    const ansHtml = (f.ANS ? `<p>${escapeHtml(f.ANS)}</p>` : '') + extra;
    const pts = Number(String(f.PTS ?? '').replace(',', '.'));
    const tags = [f.TOP, f.KEY].filter(Boolean).flatMap((t) => t.split(/\s*[;|]\s*/)).filter(Boolean);
    const base = {
      id: uid(),
      name: '',
      questiontext: stem,
      questiontextformat: 'html',
      generalfeedback: (f.RAT || f.FEEDBACK ? `<p>${escapeHtml(f.RAT || f.FEEDBACK)}</p>` : '') + (SECTIONS[section] === 'essay' ? '' : extra),
      ...(pts > 0 ? { defaultgrade: pts } : {}),
      tags,
    };
    let type = SECTIONS[section];
    if (type === 'matching') {
      const choice = group?.choices.find((c) => c.letter === f.ANS.trim().toLowerCase());
      if (!choice) {
        warnings.push(`Question ${n}: its answer "${f.ANS}" is not one of the choices to match, so it was skipped.`);
        return;
      }
      group.items.push({ text: stem, answer: choice.html.replace(/<[^>]+>/g, '').trim(), pts: pts || 0 });
      return;
    }
    if (!type) type = cur.choices.length >= 2 ? 'multichoice' : /^[TF]$/i.test(f.ANS) ? 'truefalse' : 'essay';
    if (type === 'multichoice' && cur.choices.length < 2) type = 'essay';

    switch (type) {
      case 'multichoice': {
        const right = new Set(
          f.ANS.toLowerCase()
            .split(/[\s,;]+/)
            .filter(Boolean)
        );
        if (![...right].some((l) => cur.choices.some((c) => c.letter === l))) warnings.push(`Question ${n}: its answer "${f.ANS}" is not one of the choices.`);
        const single = right.size <= 1;
        questions.push({
          ...base,
          type,
          single,
          shuffleanswers: true,
          answernumbering: 'abc',
          answers: cur.choices.map((c) => ({ id: uid(), text: c.html, fraction: right.has(c.letter) ? (single ? 100 : +(100 / right.size).toFixed(5)) : 0, feedback: '' })),
        });
        break;
      }
      case 'truefalse':
        questions.push({ ...base, type, correct: /^\s*[TY]/i.test(f.ANS), feedbacktrue: '', feedbackfalse: '' });
        break;
      case 'shortanswer':
        questions.push({ ...base, type, usecase: false, answers: f.ANS.split(/\s*\|\s*|\n/).filter(Boolean).map((t) => ({ id: uid(), text: t, fraction: 100, feedback: '' })) });
        break;
      case 'numerical': {
        const value = f.ANS.replace(',', '.').trim();
        if (!Number.isFinite(Number(value))) {
          questions.push({ ...base, type: 'shortanswer', usecase: false, answers: [{ id: uid(), text: f.ANS, fraction: 100, feedback: '' }] });
          break;
        }
        questions.push({ ...base, type, answers: [{ id: uid(), text: value, fraction: 100, feedback: '', tolerance: 0 }], units: [] });
        break;
      }
      default:
        questions.push({ ...base, type: 'essay', generalfeedback: base.generalfeedback.replace(extra, ''), graderinfo: ansHtml });
    }
  };

  for (const bl of blocks) {
    if (bl.type === 'table') {
      const choices = tableChoices(bl.rows);
      if (SECTIONS[section] === 'matching' && choices && (!q || 'ANS' in q.fields)) {
        finish();
        finishGroup();
        group = { intro: pendingIntro, choices, items: [] };
        pendingIntro = [];
      } else if (q && !('ANS' in q.fields)) {
        if (choices) q.choices.push(...choices);
        else q.stem.push(bl);
      } else if (q?.collecting) q.ansBlocks.push(bl);
      continue;
    }
    const runs = bl.runs;
    const text = plainOf(runs);
    const trimmed = text.trim();
    if (!trimmed && !runs.some((r) => r.img)) continue;

    const head = trimmed.toUpperCase();
    if (SECTIONS[head] && trimmed === head) {
      finish();
      finishGroup();
      flushNarrative();
      section = head;
      pendingIntro = [];
      continue;
    }
    if (!section && !q && !quiz.name) {
      quiz.name = trimmed;
      continue;
    }
    const num = QNUM.exec(text);
    if (num) {
      finish();
      flushNarrative();
      q = { num: num[1], stem: [], choices: [], fields: {}, ansBlocks: [], collecting: false };
      const rest = dropStart(runs, num[0].length);
      if (plainOf(rest).trim() || rest.some((r) => r.img)) q.stem.push({ type: 'p', runs: rest });
      continue;
    }
    if (/^\s*(ANS|PTS|DIF|REF|OBJ|NAT|STA|LOC|TOP|KEY|MSC|NOT|RAT|FEEDBACK|BLM):/.test(text)) {
      if (!q) continue;
      const f = fields(text);
      Object.assign(q.fields, f);
      // Between "ANS:" and the line with the points: an essay's answer, or the explanation of the answer.
      q.collecting = 'ANS' in f && Object.keys(f).length === 1;
      continue;
    }
    if (q?.collecting) {
      q.ansBlocks.push(bl);
      continue;
    }
    const ch = CHOICE.exec(text);
    if (ch && (q ? !('ANS' in q.fields) : SECTIONS[section] === 'matching')) {
      const c = { letter: ch[1], html: runsHtml(dropStart(runs, ch[0].length)) };
      if (q) q.choices.push(c);
      else {
        if (!group || group.items.length) {
          finishGroup();
          group = { intro: pendingIntro, choices: [], items: [] };
          pendingIntro = [];
        }
        group.choices.push(c);
      }
      continue;
    }
    if (q && !('ANS' in q.fields)) {
      if (q.choices.length) {
        // More of the last choice.
        const last = q.choices.at(-1);
        last.html += `<br>${runsHtml(runs)}`;
      } else q.stem.push(bl);
    } else if (SECTIONS[section] === 'matching') {
      finish();
      pendingIntro.push(bl);
    } else {
      // Text between questions, such as a passage or pictures that the next questions use.
      finish();
      narrative.push(bl);
    }
  }
  finish();
  finishGroup();
  flushNarrative();

  if (!questions.length) warnings.push('No ExamView questions were found. Moodler reads the RTF files that ExamView exports, with numbered questions and "ANS:" lines.');
  return { quiz, questions, warnings };
}
