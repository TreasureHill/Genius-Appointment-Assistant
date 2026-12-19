// PDF renderer for the generated homeowner documents (code sheet, welcome
// packet, proof of monitoring): the template's plain-text markup (design
// §4.3, §8.5) plus the generated blocks, drawn with pdfkit in the brand
// colours — dark header band with the logo and a brand-colour accent bar,
// headings with vector icons in a brand-colour disc, tinted callouts,
// label/value grids, tables with a header rule and light rows, cards, footer
// with the brand line and "Page x of y". Helvetica only, no image assets
// beyond the logo (the icons are drawn as paths).
//
// Owner: S3 (tests: contractTemplates.test.js, contractDocuments.test.js).
// Callers: templates.js (renderDocument) and contractDocuments.js through it.
//
// Invariants:
//  - parseMarkup is pure and never throws; renderDocumentPdf never throws on
//    an unknown block tag or bad block data (a muted "[tag not available]"
//    line is printed instead)
//  - every drawing helper tracks doc.y and calls ensureSpace() first, so text
//    never overlaps and tables / grids break across pages row by row; a
//    callout taller than a page is split page by page, tinted boxes never
//    extend past the bottom margin
//  - anything that must stay on one line (labels, header note, footer, table
//    headers) goes through fitLine(): pdfkit's lineBreak:false does NOT stop
//    wrapping when a width is given, so long brand or household names are
//    shrunk or ellipsised instead of overprinting the next line; the cover
//    measures the title and grows the band when a long name needs it
//  - header band on every page except a cover page's first page; footer on
//    every page; Letter, Helvetica, 54pt side margins
//  - colours come from the brand (validated; bad values fall back to the
//    defaults); the logo is a PNG/JPEG Buffer (anything else is skipped and
//    the company name is printed instead)
//
// Markup (one construct per line, blank line = paragraph break):
//   # Heading            ## Subheading          plain text = paragraph
//   # [icon:bell] Heading / ## [icon:key] Subheading — heading with an icon
//     (ICON_NAMES: check bell alert shield calendar flame house key user
//     people cancel lock phone info; an unknown name prints no icon)
//   - bullet             1. numbered step       > callout box
//   Term :: description  (consecutive rows form one definition table)
//   ---  page break      [[tag]]  generated block (see BLOCK_RENDERERS)
//   **whole paragraph** = bold paragraph
//   Inside bullets, steps and callouts an optional " :: " splits a bold title
//   from the description ("1. The siren sounds :: If it was a mistake …").

const PDFDocument = require('pdfkit');
const { normalizeColor, BRAND_DEFAULTS, mix, textOn, accentOn, logoNeedsPlate, PLATE_COLOR } = require('./templateDefaults');

const MARGIN = 54;
const HEADER_H = 68; // header band (logo + title/subtitle or header note)
const COVER_H = 300; // cover band on the first page of a cover document
const TOP = HEADER_H + 20; // content starts here on every page
const BOTTOM = 60; // bottom margin; the footer is drawn inside it
const FONT = 'Helvetica';
const BOLD = 'Helvetica-Bold';
const OBLIQUE = 'Helvetica-Oblique';
const LINE_GAP = 2.5;

// ---------------------------------------------------------------------------
// Colours (hex math shared with the emails: templateDefaults.js)
// ---------------------------------------------------------------------------

/** Theme derived from the brand colours (pure). */
function makeTheme(brand = {}) {
  const primary = normalizeColor(brand.primaryColor, BRAND_DEFAULTS.primaryColor);
  const dark = normalizeColor(brand.darkColor, BRAND_DEFAULTS.darkColor);
  return {
    primary,
    dark,
    tint: mix(primary, '#FFFFFF', 0.85), // 15% brand colour over white (#FEF2D9 for amber)
    labelOnTint: mix(primary, '#000000', 0.5),
    onPrimary: textOn(primary),
    onDark: textOn(dark),
    onDarkMuted: mix(textOn(dark), dark, 0.25),
    // Brand-coloured text on the dark band (subtitles, card labels): the
    // primary, lightened or darkened only when it would not read there.
    primaryOnDark: accentOn(primary, dark),
    ink: '#111111',
    muted: '#666666',
    rule: '#DDDDDD',
    ruleDark: '#444444',
    altRow: '#F7F7F7',
    cardBorder: '#D5D5D5',
  };
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

// Helvetica (a standard PDF font) only knows WinAnsi: keep Latin-1 plus the
// typographic characters WinAnsi has (dashes, curly quotes, bullets, …) and
// drop anything else (emoji would otherwise print as garbage).
const KEEP = /[^\x09\x0A\x20-\x7E\xA0-\xFFŒœŠšŸŽžƒˆ˜–—‘’‚“”„†‡•…‰‹›€™]/g;
function clean(s) {
  return String(s == null ? '' : s)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/ /g, ' ')
    .replace(/→/g, '->')
    .replace(/←/g, '<-')
    .replace(KEEP, '');
}

// " :: " splits a bold title from the description (pure).
function splitTitle(s) {
  const text = String(s || '');
  const i = text.indexOf(' :: ');
  if (i < 0) return { title: '', text: text.trim() };
  return { title: text.slice(0, i).trim(), text: text.slice(i + 4).trim() };
}

// "[icon:bell] Title" → { text: 'Title', icon: 'bell' } (no icon key without one).
const ICON_RE = /^\[icon:([a-z-]+)\]\s*/i;
function withIcon(raw) {
  const t = String(raw || '').trim();
  const m = ICON_RE.exec(t);
  if (!m) return { text: t };
  return { text: t.slice(m[0].length).trim(), icon: m[1].toLowerCase() };
}

/**
 * Parse the markup into renderable items (pure, never throws).
 * @param {string} bodyText rendered template body (placeholders already substituted)
 * @returns {Array<{type: 'heading'|'subheading'|'paragraph'|'bullets'|'steps'|'callout'|'definitions'|'pagebreak'|'block'}>}
 */
function parseMarkup(bodyText) {
  const out = [];
  const lines = String(bodyText == null ? '' : bodyText)
    .replace(/\r\n?/g, '\n')
    .split('\n');
  let para = [];
  let prev = ''; // type of the previous non-blank line ('' after a blank)
  const last = () => out[out.length - 1];
  const flushPara = () => {
    if (!para.length) return;
    let text = para.join(' ').replace(/\s+/g, ' ').trim();
    let bold = false;
    if (/^\*\*[^*]+\*\*$/.test(text)) {
      bold = true;
      text = text.slice(2, -2).trim();
    }
    if (text) out.push({ type: 'paragraph', text, bold });
    para = [];
  };
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      flushPara();
      prev = '';
      continue;
    }
    let m;
    if ((m = /^\[\[\s*([a-z0-9_-]+)\s*\]\]$/i.exec(trimmed))) {
      flushPara();
      out.push({ type: 'block', tag: m[1].toLowerCase() });
      prev = 'block';
      continue;
    }
    if (/^-{3,}$/.test(trimmed)) {
      flushPara();
      out.push({ type: 'pagebreak' });
      prev = 'pagebreak';
      continue;
    }
    if ((m = /^##\s+(.+)$/.exec(trimmed))) {
      flushPara();
      out.push({ type: 'subheading', ...withIcon(m[1]) });
      prev = 'subheading';
      continue;
    }
    if ((m = /^#\s+(.+)$/.exec(trimmed))) {
      flushPara();
      out.push({ type: 'heading', ...withIcon(m[1]) });
      prev = 'heading';
      continue;
    }
    if ((m = /^[-*•]\s+(.+)$/.exec(trimmed))) {
      flushPara();
      const item = splitTitle(m[1]);
      const l = last();
      if (l && l.type === 'bullets') l.items.push(item);
      else out.push({ type: 'bullets', items: [item] });
      prev = 'bullets';
      continue;
    }
    if ((m = /^(\d{1,3})[.)]\s+(.+)$/.exec(trimmed))) {
      flushPara();
      const item = splitTitle(m[2]);
      const l = last();
      if (l && l.type === 'steps') l.items.push(item);
      else out.push({ type: 'steps', items: [item] });
      prev = 'steps';
      continue;
    }
    if ((m = /^>\s?(.*)$/.exec(trimmed))) {
      flushPara();
      const l = last();
      if (prev === 'callout' && l && l.type === 'callout') {
        l.text = `${l.text} ${m[1].trim()}`.trim();
      } else {
        const c = splitTitle(m[1]);
        out.push({ type: 'callout', title: c.title, text: c.text });
      }
      prev = 'callout';
      continue;
    }
    if (trimmed.includes(' :: ')) {
      flushPara();
      const { title, text } = splitTitle(trimmed);
      const row = { term: title, text };
      const l = last();
      if (l && l.type === 'definitions') l.rows.push(row);
      else out.push({ type: 'definitions', rows: [row] });
      prev = 'definitions';
      continue;
    }
    para.push(trimmed);
    prev = 'paragraph';
  }
  flushPara();
  return out;
}

// ---------------------------------------------------------------------------
// Drawing primitives. R = { doc, th, brand, logo, blocks, template }
// ---------------------------------------------------------------------------

const contentWidth = (doc) => doc.page.width - doc.page.margins.left - doc.page.margins.right;
const maxY = (doc) => doc.page.height - doc.page.margins.bottom;
const atTop = (doc) => doc.y <= doc.page.margins.top + 0.5;

// Start a new page when `height` would not fit below the cursor. Heights
// larger than a page are capped so a long paragraph still flows (pdfkit
// continues it on the next page itself).
function ensureSpace(doc, height) {
  const h = Math.min(height, maxY(doc) - doc.page.margins.top);
  if (doc.y + h > maxY(doc)) doc.addPage();
}

function setFont(doc, { font = FONT, size = 10.5, color = '#111111' } = {}) {
  doc.font(font).fontSize(size).fillColor(color);
}

function heightOf(doc, str, { width, font = FONT, size = 10.5, lineGap = LINE_GAP } = {}) {
  doc.font(font).fontSize(size);
  const s = clean(str);
  if (!s) return 0;
  return doc.heightOfString(s, { width, lineGap });
}

// The longest prefix of `str` that fits on ONE line of `width` at this font
// and size, with an ellipsis when something had to go (pure given the font
// metrics). pdfkit's lineBreak:false only skips the default width — text
// drawn with an explicit width still wraps — so single-line values (labels,
// header note, footer, table headers) go through here first.
function fitLine(doc, str, { width, font = FONT, size = 10.5 } = {}) {
  const s = clean(str).replace(/\s+/g, ' ').trim();
  if (!s || !(width > 0)) return s;
  doc.font(font).fontSize(size);
  if (doc.widthOfString(s) <= width) return s;
  const ell = '…';
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (doc.widthOfString(`${s.slice(0, mid).trimEnd()}${ell}`) <= width) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${s.slice(0, lo).trimEnd()}${ell}` : ell;
}

// The first of `sizes` at which `str` fits on one line of `width` (else the
// smallest): long titles shrink before they are ellipsised.
function fitSize(doc, str, { width, font = FONT, sizes = [17, 15, 13] } = {}) {
  const s = clean(str).replace(/\s+/g, ' ').trim();
  for (const size of sizes) {
    doc.font(font).fontSize(size);
    if (doc.widthOfString(s) <= width) return size;
  }
  return sizes[sizes.length - 1];
}

// The first of `sizes` at which `str` wraps to at most `maxLines` lines of
// `width` (else the smallest). The cover title uses it.
function fitLines(doc, str, { width, font = FONT, sizes = [28, 24, 21, 18], lineGap = 1, maxLines = 2 } = {}) {
  for (const size of sizes) {
    doc.font(font).fontSize(size);
    const lineH = doc.currentLineHeight(true) + lineGap;
    if (heightOf(doc, str, { width, font, size, lineGap }) <= maxLines * lineH + 0.5) return size;
  }
  return sizes[sizes.length - 1];
}

// Draw text at (x, y) and leave doc.y below it. Empty strings draw nothing.
// single:true keeps it on one line (fitLine) — pass it for every label,
// header / footer line and table header cell.
function txt(doc, str, { x, y, width, font = FONT, size = 10.5, color = '#111111', align = 'left', lineGap = LINE_GAP, lineBreak = true, single = false } = {}) {
  const s = single ? fitLine(doc, str, { width, font, size }) : clean(str);
  if (!s) return;
  setFont(doc, { font, size, color });
  doc.text(s, x, y, { width, align, lineGap, lineBreak: single ? false : lineBreak });
}

// Logo inside a box (keeps the aspect ratio). false when there is no usable
// image; the cursor is left where it was. The image is opened once per
// document (R.logoImage) so pdfkit embeds it a single time however many
// pages carry it.
/**
 * Where a logo goes in its box (pure): fitted, centred (or left-aligned),
 * and when it needs a light plate on the dark band (templateDefaults
 * .logoNeedsPlate) the plate around it, inside the same box, so the band
 * layout does not move. Shared with agreementPdf.
 * @param {{width:number, height:number}} img pdfkit image (natural size)
 * @param {{x:number, y:number, w:number, h:number}} box
 * @param {{plate?: boolean, align?: 'center'|'left'}} [opts]
 * @returns {{x:number, y:number, w:number, h:number, plate: null|{x:number, y:number, w:number, h:number, r:number}}}
 */
function logoPlacement(img, { x, y, w, h }, { plate = false, align = 'center' } = {}) {
  const pad = plate ? Math.max(4, Math.min(8, Math.round(h * 0.14))) : 0;
  const bw = Math.max(1, w - pad * 2);
  const bh = Math.max(1, h - pad * 2);
  const iw = Number(img && img.width) || bw;
  const ih = Number(img && img.height) || bh;
  const scale = Math.min(bw / iw, bh / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  const dx = x + pad + (align === 'left' ? 0 : (bw - dw) / 2);
  const dy = y + pad + (bh - dh) / 2;
  return {
    x: dx,
    y: dy,
    w: dw,
    h: dh,
    plate: plate ? { x: dx - pad, y: dy - pad, w: dw + pad * 2, h: dh + pad * 2, r: Math.min(6, pad) } : null,
  };
}

function drawLogo(R, { x, y, w, h }) {
  const { doc } = R;
  if (R.logoImage === null) return false;
  if (!R.logoImage) {
    const logo = R.logo;
    if (!logo || !Buffer.isBuffer(logo) || !logo.length) {
      R.logoImage = null;
      return false;
    }
    try {
      R.logoImage = doc.openImage(logo);
    } catch (err) {
      R.logoImage = null;
      if (!drawLogo.warned) {
        drawLogo.warned = true;
        console.warn('[contracts] document logo could not be read (PNG or JPEG expected):', err.message);
      }
      return false;
    }
  }
  const { x: cx, y: cy } = doc;
  try {
    // A dark logo on the dark band gets a light plate (R4-08).
    if (R.logoPlate === undefined) R.logoPlate = logoNeedsPlate(R.logo, R.th.dark);
    const at = logoPlacement(R.logoImage, { x, y, w, h }, { plate: R.logoPlate });
    if (at.plate) doc.roundedRect(at.plate.x, at.plate.y, at.plate.w, at.plate.h, at.plate.r).fill(PLATE_COLOR);
    doc.image(R.logoImage, at.x, at.y, { width: at.w, height: at.h });
    return true;
  } catch (err) {
    R.logoImage = null;
    console.warn('[contracts] document logo could not be drawn:', err.message);
    return false;
  } finally {
    doc.x = cx;
    doc.y = cy;
  }
}

function notAvailable(R, label) {
  const { doc, th } = R;
  ensureSpace(doc, 20);
  txt(doc, `[${label}]`, { x: MARGIN, y: doc.y, width: contentWidth(doc), font: OBLIQUE, size: 9, color: th.muted });
  doc.y += 8;
}

// rows: [[label, value] …] or [{ label, value }] → [{ label, value }]
function normalizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => {
      if (Array.isArray(r)) return { label: String(r[0] == null ? '' : r[0]), value: String(r[1] == null ? '' : r[1]) };
      if (r && typeof r === 'object') return { label: String(r.label == null ? '' : r.label), value: String(r.value == null ? '' : r.value) };
      return null;
    })
    .filter((r) => r && (r.label || r.value));
}

const cellText = (v) => (v == null ? '' : String(v));

// ---------------------------------------------------------------------------
// Markup renderers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Icons: simple line glyphs on a 24-unit grid (stroke 2, round caps), drawn
// as vector paths in the text colour for the brand colour, on a brand-colour
// disc. No font or image is needed, so they print sharp at any size.
// ---------------------------------------------------------------------------

const ICONS = Object.freeze({
  check: [{ d: 'M5.5 12.5 L10 17 L18.5 7.5' }],
  bell: [{ d: 'M6.5 16.5 V11 C6.5 7.7 9 5.2 12 5.2 C15 5.2 17.5 7.7 17.5 11 V16.5 L19 18.2 H5 Z' }, { d: 'M10 20.3 C10.4 21.2 11.1 21.6 12 21.6 C12.9 21.6 13.6 21.2 14 20.3' }, { d: 'M12 3 V5.2' }],
  alert: [{ d: 'M12 3.5 L21.5 20 H2.5 Z' }, { d: 'M12 9.5 V14' }, { circle: [12, 17.2, 1.15], fill: true }],
  shield: [{ d: 'M12 2.8 L19.5 5.6 V11.5 C19.5 16.2 16.4 19.6 12 21.2 C7.6 19.6 4.5 16.2 4.5 11.5 V5.6 Z' }, { d: 'M8.8 12 L11.2 14.4 L15.4 9.8' }],
  calendar: [{ rect: [4, 5.5, 16, 15, 2] }, { d: 'M4 10.2 H20' }, { d: 'M8.5 3.5 V7.2' }, { d: 'M15.5 3.5 V7.2' }],
  flame: [{ d: 'M12 2.8 C13.2 6.5 17.5 8.6 17.5 14 C17.5 17.4 15 20.6 12 20.6 C9 20.6 6.5 17.4 6.5 14 C6.5 11.2 8.2 9.6 9.4 7.8 C10.2 9.6 10.7 10.6 11.2 11.6 C12.6 9.8 12.8 6.2 12 2.8 Z' }],
  house: [{ d: 'M3.5 11.2 L12 4 L20.5 11.2' }, { d: 'M6 9.5 V20 H18 V9.5' }, { d: 'M10 20 V14.5 H14 V20' }],
  key: [{ circle: [8, 12, 4] }, { d: 'M12 12 H20.5' }, { d: 'M17.5 12 V15' }, { d: 'M20.5 12 V14.3' }],
  user: [{ circle: [12, 8, 3.8] }, { d: 'M4.8 20.5 C5.6 16.3 8.4 14.2 12 14.2 C15.6 14.2 18.4 16.3 19.2 20.5' }],
  people: [{ circle: [9, 8.5, 3.3] }, { d: 'M2.8 20 C3.5 16.4 5.8 14.6 9 14.6 C12.2 14.6 14.5 16.4 15.2 20' }, { circle: [16.8, 9.2, 2.6] }, { d: 'M16.6 14.6 C19 14.8 20.6 16.4 21.2 19.4' }],
  cancel: [{ circle: [12, 12, 8.8] }, { d: 'M8.8 8.8 L15.2 15.2' }, { d: 'M15.2 8.8 L8.8 15.2' }],
  lock: [{ rect: [5, 10.8, 14, 10, 2] }, { d: 'M8 10.8 V8 C8 5.6 9.8 3.8 12 3.8 C14.2 3.8 16 5.6 16 8 V10.8' }, { circle: [12, 15.6, 1.3], fill: true }],
  phone: [{ d: 'M6.6 3.6 H9.4 L10.9 8 L8.9 9.4 C10 11.9 12.1 14 14.6 15.1 L16 13.1 L20.4 14.6 V17.4 C20.4 19 19.1 20.4 17.5 20.3 C10.2 19.8 4.2 13.8 3.7 6.5 C3.6 4.9 5 3.6 6.6 3.6 Z' }],
  info: [{ circle: [12, 12, 8.8] }, { d: 'M12 11 V16.3' }, { circle: [12, 7.9, 1.2], fill: true }],
});
const ICON_NAMES = Object.freeze(Object.keys(ICONS));

/** Draw icon `name` on a brand-colour disc of diameter `size` at (x, y); false for an unknown name. */
function drawIcon(R, name, { x, y, size }) {
  const { doc, th } = R;
  const icon = ICONS[name];
  if (!icon) return false;
  const r = size / 2;
  const ink = th.onPrimary;
  doc.save();
  doc.circle(x + r, y + r, r).fill(th.primary);
  const s = (size * 0.64) / 24;
  const off = (size - 24 * s) / 2;
  doc.translate(x + off, y + off).scale(s);
  doc.lineWidth(2.1).lineCap('round').lineJoin('round');
  for (const part of icon) {
    if (part.circle) {
      const [cx, cy, cr] = part.circle;
      if (part.fill) doc.circle(cx, cy, cr).fill(ink);
      else doc.circle(cx, cy, cr).stroke(ink);
    } else if (part.rect) {
      const [rx, ry, rw, rh, rr] = part.rect;
      doc.roundedRect(rx, ry, rw, rh, rr || 0).stroke(ink);
    } else if (part.d) {
      doc.path(part.d).stroke(ink);
    }
  }
  doc.restore();
  return true;
}

// Keeps the heading with what follows: it needs room for itself plus a
// couple of lines, or it moves to the next page. With an icon the text moves
// right of a 24pt disc centred on the first line.
function heading(R, text, icon) {
  const { doc, th } = R;
  ensureSpace(doc, 110);
  if (!atTop(doc)) doc.y += 4;
  const d = 24;
  const has = Boolean(icon && ICONS[icon]);
  const x = has ? MARGIN + d + 10 : MARGIN;
  const y = doc.y;
  if (has) drawIcon(R, icon, { x: MARGIN, y: y - 4, size: d });
  txt(doc, text, { x, y, width: contentWidth(doc) - (x - MARGIN), font: BOLD, size: 15, color: th.ink, lineGap: 1 });
  if (has) doc.y = Math.max(doc.y, y + d - 6);
  doc.rect(x, doc.y + 2, 36, 2.5).fill(th.primary);
  doc.y += 12;
}

function subheading(R, text, icon) {
  const { doc, th } = R;
  ensureSpace(doc, 70);
  if (!atTop(doc)) doc.y += R.compact ? 2 : 4;
  const d = 18;
  const has = Boolean(icon && ICONS[icon]);
  const x = has ? MARGIN + d + 8 : MARGIN;
  const y = doc.y;
  if (has) drawIcon(R, icon, { x: MARGIN, y: y - 3, size: d });
  txt(doc, text, { x, y, width: contentWidth(doc) - (x - MARGIN), font: BOLD, size: 11.5, color: th.ink, lineGap: 1 });
  if (has) doc.y = Math.max(doc.y, y + d - 4);
  doc.y += R.compact ? 4 : 6;
}

function paragraph(R, text, { bold = false } = {}) {
  const { doc, th } = R;
  const w = contentWidth(doc);
  const font = bold ? BOLD : FONT;
  ensureSpace(doc, Math.min(heightOf(doc, text, { width: w, font }), 60));
  txt(doc, text, { x: MARGIN, y: doc.y, width: w, font, size: 10.5, color: th.ink });
  doc.y += 8;
}

// Bold title line (optional) + description, indented by `indent`.
function titledText(R, { title, text }, { x, width, titleSize = 11, size = 10.5 }) {
  const { doc, th } = R;
  if (title) {
    txt(doc, title, { x, y: doc.y, width, font: BOLD, size: titleSize, color: th.ink, lineGap: 1 });
    if (text) doc.y += 2;
  }
  if (text) txt(doc, text, { x, y: doc.y, width, size, color: th.ink });
}

function titledHeight(R, { title, text }, { width, titleSize = 11, size = 10.5 }) {
  const { doc } = R;
  let h = 0;
  if (title) h += heightOf(doc, title, { width, font: BOLD, size: titleSize, lineGap: 1 }) + (text ? 2 : 0);
  if (text) h += heightOf(doc, text, { width, size });
  return h;
}

function bullets(R, items) {
  const { doc, th } = R;
  const x = MARGIN + 16;
  const w = contentWidth(doc) - 16;
  // Compact documents (the one-page code sheet) use smaller, closer lines.
  const size = R.compact ? 9.5 : 10.5;
  const gap = R.compact ? 3 : 6;
  for (const item of items) {
    const h = titledHeight(R, item, { width: w, titleSize: size + 0.5, size });
    ensureSpace(doc, Math.min(h, 48));
    const y = doc.y;
    doc.rect(MARGIN + 1, y + (R.compact ? 3 : 3.5), 5, 5).fill(th.primary);
    titledText(R, item, { x, width: w, titleSize: size + 0.5, size });
    doc.y = Math.max(doc.y, y + 12) + gap;
  }
  doc.y += gap;
}

function steps(R, items) {
  const { doc, th } = R;
  const r = 10;
  const x = MARGIN + 32;
  const w = contentWidth(doc) - 32;
  items.forEach((item, i) => {
    const h = titledHeight(R, item, { width: w });
    ensureSpace(doc, Math.min(Math.max(h, 2 * r), 48));
    const y = doc.y;
    doc.circle(MARGIN + r, y + r - 1, r).fill(th.primary);
    const keepY = doc.y;
    txt(doc, String(i + 1), { x: MARGIN, y: y + r - 7, width: 2 * r, font: BOLD, size: 10.5, color: th.onPrimary, align: 'center', single: true, lineGap: 0 });
    doc.y = keepY;
    titledText(R, item, { x, width: w });
    doc.y = Math.max(doc.y, y + 2 * r) + 8;
  });
  doc.y += 4;
}

// Test seam: meta.trace (an array) collects every box drawn (callouts,
// cards) with its page, top, height and the page's content bottom.
function trace(R, type, y, h) {
  if (R.trace) R.trace.push({ type, page: R.doc.bufferedPageRange().count, y, h, maxY: maxY(R.doc) });
}

// One tinted box of inner height `h` with the piece's title + text.
function calloutBox(R, piece, { pad, w, innerW, h }) {
  const { doc, th } = R;
  const y = doc.y;
  trace(R, 'callout', y, h + 2 * pad);
  doc.roundedRect(MARGIN, y, w, h + 2 * pad, 6).fill(th.tint);
  doc.y = y + pad;
  titledText(R, piece, { x: MARGIN + pad, width: innerW });
  doc.y = y + h + 2 * pad + 12;
}

// Split `text` into the longest word prefix whose block (with `title`) is at
// most `maxH` tall, and the rest (pure given the font metrics).
function splitText(R, { title, text }, { width, maxH }) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (titledHeight(R, { title, text: words.slice(0, mid).join(' ') }, { width }) <= maxH) lo = mid;
    else hi = mid - 1;
  }
  return { head: words.slice(0, lo).join(' '), tail: words.slice(lo).join(' ') };
}

// Callout box. One that does not fit below the cursor moves to the next
// page; one taller than a whole page is split page by page (each piece in
// its own tinted box, the title only on the first), so the tint never runs
// under the footer and no text is left outside a box.
function callout(R, { title, text }) {
  const { doc } = R;
  const pad = 12;
  const w = contentWidth(doc);
  const innerW = w - 2 * pad;
  const pageInner = maxY(doc) - doc.page.margins.top - 2 * pad;
  let rest = String(text || '');
  let first = true;
  for (let guard = 0; guard < 50; guard += 1) {
    const piece = { title: first ? title : '', text: rest };
    const h = titledHeight(R, piece, { width: innerW });
    let avail = maxY(doc) - doc.y - 2 * pad;
    if (h > avail && h <= pageInner) {
      doc.addPage(); // fits on a fresh page
      avail = maxY(doc) - doc.y - 2 * pad;
    }
    if (h <= avail) return calloutBox(R, piece, { pad, w, innerW, h });
    // Taller than a page: fill what is left of this page, continue on the next.
    if (avail < 60 && !atTop(doc)) {
      doc.addPage();
      continue;
    }
    const { head, tail } = splitText(R, piece, { width: innerW, maxH: avail });
    if (!head) {
      if (!atTop(doc)) {
        doc.addPage();
        continue;
      }
      return calloutBox(R, piece, { pad, w, innerW, h: Math.max(avail, 0) }); // a title taller than a page: draw it anyway
    }
    calloutBox(R, { title: piece.title, text: head }, { pad, w, innerW, h: titledHeight(R, { title: piece.title, text: head }, { width: innerW }) });
    doc.addPage();
    rest = tail;
    first = false;
  }
}

function definitions(R, rows) {
  const { doc, th } = R;
  const w = contentWidth(doc);
  const termW = Math.round(w * 0.27);
  const gap = 14;
  const textX = MARGIN + termW + gap;
  const textW = w - termW - gap;
  for (const row of rows) {
    const hT = heightOf(doc, row.term, { width: termW, font: BOLD, size: 10.5 });
    const hD = heightOf(doc, row.text, { width: textW, size: 10.5 });
    const rowH = Math.max(hT, hD) + 18;
    ensureSpace(doc, rowH);
    const y = doc.y;
    txt(doc, row.term, { x: MARGIN, y: y + 9, width: termW, font: BOLD, size: 10.5, color: th.ink });
    txt(doc, row.text, { x: textX, y: y + 9, width: textW, size: 10.5, color: th.ink });
    doc.y = y + rowH;
    doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + w, doc.y).lineWidth(0.5).strokeColor(th.rule).stroke();
  }
  doc.y += 10;
}

// ---------------------------------------------------------------------------
// Block renderers (tag → (R, data)). Data shapes: design §4.3.
// ---------------------------------------------------------------------------

// Two-column label/value grid ([[account]], [[system]], [[kv]]).
function grid(R, data) {
  const { doc, th } = R;
  const rows = normalizeRows(data && data.rows);
  if (!rows.length) return notAvailable(R, 'no details');
  const gap = 24;
  const w = contentWidth(doc);
  const colW = (w - gap) / 2;
  for (let i = 0; i < rows.length; i += 2) {
    const cells = rows.slice(i, i + 2);
    const rowH =
      Math.max(...cells.map((c) => heightOf(doc, c.value || '—', { width: colW, font: BOLD, size: 11, lineGap: 1 }))) + 12 + (R.compact ? 3 : 6);
    ensureSpace(doc, rowH);
    const y = doc.y;
    cells.forEach((c, j) => {
      const x = MARGIN + j * (colW + gap);
      txt(doc, c.label, { x, y, width: colW, size: 8.5, color: th.muted, single: true, lineGap: 0 });
      txt(doc, c.value || '—', { x, y: y + 12, width: colW, font: BOLD, size: 11, color: th.ink, lineGap: 1 });
    });
    doc.y = y + rowH;
  }
  doc.y += 4;
}

// Side-by-side tinted cards ([[codewords]]: Passcode / Duress phrase).
function codewords(R, data) {
  const { doc, th } = R;
  const items = (data && Array.isArray(data.items) ? data.items : []).filter((it) => it && (it.label || it.value));
  if (!items.length) return notAvailable(R, 'no code words');
  const perRow = items.length > 3 ? 2 : items.length;
  const gap = 20;
  const pad = R.compact ? 11 : 14;
  const valueSize = R.compact ? 17 : 20;
  const w = contentWidth(doc);
  const cardW = (w - gap * (perRow - 1)) / perRow;
  const innerW = cardW - 2 * pad;
  for (let i = 0; i < items.length; i += perRow) {
    const chunk = items.slice(i, i + perRow);
    const heights = chunk.map((it) => {
      const hv = heightOf(doc, it.value || '—', { width: innerW, font: BOLD, size: valueSize, lineGap: 1 });
      const hn = it.note ? heightOf(doc, it.note, { width: innerW, size: 9 }) + 5 : 0;
      return pad + 11 + 5 + hv + 3 + hn + pad;
    });
    ensureSpace(doc, Math.max(...heights));
    const y = doc.y;
    const cardH = Math.min(Math.max(...heights), maxY(doc) - y); // never past the bottom margin
    trace(R, 'codewords', y, cardH);
    chunk.forEach((it, j) => {
      const x = MARGIN + j * (cardW + gap);
      doc.roundedRect(x, y, cardW, cardH, 6).fill(th.tint);
      txt(doc, it.label, { x: x + pad, y: y + pad, width: innerW, font: BOLD, size: 9.5, color: th.labelOnTint, single: true, lineGap: 0 });
      txt(doc, it.value || '—', { x: x + pad, y: y + pad + 16, width: innerW, font: BOLD, size: valueSize, color: th.ink, lineGap: 1 });
      if (it.note) txt(doc, it.note, { x: x + pad, y: doc.y + 5, width: innerW, size: 9, color: th.muted });
    });
    doc.y = y + cardH + (R.compact ? 8 : 12);
  }
}

// Column widths as fractions of the content width.
function columnFractions(columns, data) {
  if (data && Array.isArray(data.widths) && data.widths.length === columns.length) {
    const sum = data.widths.reduce((a, b) => a + Number(b || 0), 0) || 1;
    return data.widths.map((f) => Number(f || 0) / sum);
  }
  if (columns.length === 4 && String(columns[0]).trim() === '#') return [0.07, 0.38, 0.25, 0.3];
  if (columns.length === 3) return [0.4, 0.2, 0.4];
  return columns.map(() => 1 / columns.length);
}

// Table with a header rule, light rules between rows and alternate row tint
// ([[usercodes]], [[calllist]]). opts.bold = column names drawn bold/larger.
function table(R, data, opts = {}) {
  const { doc, th } = R;
  const columns = data && Array.isArray(data.columns) ? data.columns.map(cellText) : [];
  const rows = data && Array.isArray(data.rows) ? data.rows.filter(Array.isArray) : [];
  if (!columns.length) return notAvailable(R, 'no table');
  const boldList = Array.isArray(opts.bold) ? opts.bold : Array.isArray(data.bold) ? data.bold : [];
  const boldCols = new Set(boldList.map((c) => String(c).toLowerCase()));
  const w = contentWidth(doc);
  const fr = columnFractions(columns, data);
  const widths = fr.map((f) => Math.floor(w * f));
  const xs = widths.map((_, i) => MARGIN + widths.slice(0, i).reduce((a, b) => a + b, 0));
  const padX = 6;
  // Compact (the one-page code sheet): closer rows, same type sizes.
  const padTop = R.compact ? 4 : 6;
  const padRow = R.compact ? 8 : 11;
  const cellOpts = (i) => (boldCols.has(columns[i].toLowerCase()) ? { font: BOLD, size: 12 } : { font: FONT, size: 10.5 });

  const drawHeader = () => {
    const y = doc.y;
    columns.forEach((c, i) => {
      txt(doc, c, { x: xs[i] + padX, y: y + 4, width: widths[i] - padX * 2, font: BOLD, size: 8.5, color: th.muted, single: true, lineGap: 0 });
    });
    doc.y = y + (R.compact ? 17 : 20);
    doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + w, doc.y).lineWidth(0.75).strokeColor(th.ruleDark).stroke();
  };

  ensureSpace(doc, 60);
  drawHeader();
  if (!rows.length) {
    txt(doc, cellText(data.empty) || 'None', { x: MARGIN + padX, y: doc.y + 8, width: w - padX * 2, size: 10.5, color: th.muted });
    doc.y += 8;
  }
  const pageH = maxY(doc) - doc.page.margins.top;
  rows.forEach((row, r) => {
    const cells = columns.map((_, i) => cellText(row[i]));
    const rowH = Math.max(...cells.map((c, i) => heightOf(doc, c || ' ', { width: widths[i] - padX * 2, ...cellOpts(i), lineGap: 1.5 }))) + padRow;
    if (doc.y + Math.min(rowH, pageH) > maxY(doc)) {
      doc.addPage();
      drawHeader();
    }
    const y = doc.y;
    if (r % 2 === 1) doc.rect(MARGIN, y, w, Math.min(rowH, maxY(doc) - y)).fill(th.altRow);
    cells.forEach((c, i) => {
      txt(doc, c, { x: xs[i] + padX, y: y + padTop, width: widths[i] - padX * 2, ...cellOpts(i), color: th.ink, lineGap: 1.5 });
    });
    doc.y = y + rowH;
    doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + w, doc.y).lineWidth(0.5).strokeColor(th.rule).stroke();
  });
  doc.y += 6;
}

// Two bordered cards ([[whotocall]]: Emergency / the company).
function whotocall(R, data) {
  const { doc, th } = R;
  const cards = (data && Array.isArray(data.cards) ? data.cards : []).filter((c) => c && (c.label || c.value));
  if (!cards.length) return notAvailable(R, 'no contacts');
  const perRow = cards.length === 1 ? 1 : 2;
  const gap = 20;
  const pad = 14;
  const w = contentWidth(doc);
  const cardW = (w - gap * (perRow - 1)) / perRow;
  const innerW = cardW - 2 * pad;
  for (let i = 0; i < cards.length; i += perRow) {
    const chunk = cards.slice(i, i + perRow);
    const heights = chunk.map((c) => {
      const hv = heightOf(doc, c.value || '—', { width: innerW, font: BOLD, size: 14, lineGap: 1 });
      const hn = c.note ? heightOf(doc, c.note, { width: innerW, size: 8.5 }) + 6 : 0;
      return pad + 11 + 6 + hv + hn + pad;
    });
    ensureSpace(doc, Math.max(...heights));
    const y = doc.y;
    const cardH = Math.min(Math.max(...heights), maxY(doc) - y); // never past the bottom margin
    trace(R, 'whotocall', y, cardH);
    chunk.forEach((c, j) => {
      const x = MARGIN + j * (cardW + gap);
      doc.roundedRect(x, y, cardW, cardH, 6).lineWidth(0.75).strokeColor(th.cardBorder).stroke();
      txt(doc, c.label, { x: x + pad, y: y + pad, width: innerW, size: 8.5, color: th.muted, single: true, lineGap: 0 });
      txt(doc, c.value || '—', { x: x + pad, y: y + pad + 15, width: innerW, font: BOLD, size: 14, color: th.ink, lineGap: 1 });
      if (c.note) txt(doc, c.note, { x: x + pad, y: doc.y + 6, width: innerW, size: 8.5, color: th.muted });
    });
    doc.y = y + cardH + 12;
  }
}

// Full-width tinted bar with centred bold text ([[emergencybar]]).
function emergencybar(R, data) {
  const { doc, th } = R;
  const text = data && data.text ? String(data.text) : '';
  if (!text) return notAvailable(R, 'no emergency line');
  const w = contentWidth(doc);
  const padY = R.compact ? 8 : 12;
  // Three numbers (emergency, monitoring centre, company) shrink to one line
  // before they wrap.
  const size = fitSize(doc, text, { width: w - 28, font: BOLD, sizes: [11, 10, 9] });
  const h = Math.max(R.compact ? 28 : 36, heightOf(doc, text, { width: w - 28, font: BOLD, size }) + padY * 2);
  ensureSpace(doc, h);
  const y = doc.y;
  doc.roundedRect(MARGIN, y, w, h, 6).fill(th.tint);
  txt(doc, text, { x: MARGIN + 14, y: y + padY, width: w - 28, font: BOLD, size, color: th.ink, align: 'center' });
  doc.y = y + h + 12;
}

// "Welcome aboard," / "The Apex Surveillance team" ([[signoff]]).
function signoff(R, data) {
  const { doc, th } = R;
  const lines = (data && Array.isArray(data.lines) ? data.lines : []).map(cellText).filter(Boolean);
  if (!lines.length) return notAvailable(R, 'no sign-off');
  ensureSpace(doc, Math.min(lines.length * 16 + 12, 100));
  doc.y += 6;
  lines.forEach((l, i) => {
    txt(doc, l, { x: MARGIN, y: doc.y, width: contentWidth(doc), font: i === 0 ? FONT : BOLD, size: 10.5, color: th.ink });
    doc.y += 2;
  });
  doc.y += 8;
}

// A [[cover]] tag that is not the first thing in the body: an inline dark
// band with the title and subtitle (the real cover is drawn by drawCover).
function coverInline(R, data) {
  const { doc, th, brand, template } = R;
  const title = (data && data.title) || template.title || `Welcome to ${brand.companyName || ''}`;
  const subtitle = (data && data.subtitle) || template.subtitle || '';
  const w = contentWidth(doc);
  // Measured, so a long title or subtitle grows the band instead of spilling out.
  const titleH = heightOf(doc, title, { width: w - 40, font: BOLD, size: 20, lineGap: 1 });
  const subH = subtitle ? heightOf(doc, subtitle, { width: w - 40, size: 11 }) : 0;
  const h = Math.max(96, 26 + titleH + (subtitle ? 6 + subH : 0) + 26);
  ensureSpace(doc, h + 10);
  const y = doc.y;
  doc.rect(MARGIN, y, w, h).fill(th.dark);
  txt(doc, title, { x: MARGIN + 20, y: y + 26, width: w - 40, font: BOLD, size: 20, color: th.onDark, align: 'center', lineGap: 1 });
  if (subtitle) txt(doc, subtitle, { x: MARGIN + 20, y: y + 26 + titleH + 6, width: w - 40, size: 11, color: th.primaryOnDark, align: 'center' });
  doc.y = y + h + 16;
}

// Dark "CONFIDENTIAL" band with a lock icon ([[confidential]], code sheet).
function confidential(R, data) {
  const { doc, th } = R;
  const text = clean(data && data.text).trim() || 'CONFIDENTIAL';
  const note = clean(data && data.note).trim();
  const w = contentWidth(doc);
  const pad = R.compact ? 11 : 14;
  const d = R.compact ? 24 : 26;
  const textX = MARGIN + pad + d + 12;
  const textW = w - (textX - MARGIN) - pad;
  const hT = heightOf(doc, text, { width: textW, font: BOLD, size: 13, lineGap: 1 });
  const hN = note ? heightOf(doc, note, { width: textW, size: 9, lineGap: 1.5 }) + 3 : 0;
  const h = Math.max(d, hT + hN) + pad * 2;
  ensureSpace(doc, h);
  const y = doc.y;
  trace(R, 'confidential', y, h);
  doc.rect(MARGIN, y, w, h).fill(th.dark);
  doc.rect(MARGIN, y, 4, h).fill(th.primary);
  drawIcon(R, 'lock', { x: MARGIN + pad, y: y + (h - d) / 2, size: d });
  const ty = y + (h - (hT + hN)) / 2;
  txt(doc, text, { x: textX, y: ty, width: textW, font: BOLD, size: 13, color: th.onDark, lineGap: 1 });
  if (note) txt(doc, note, { x: textX, y: ty + hT + 3, width: textW, size: 9, color: th.onDarkMuted, lineGap: 1.5 });
  doc.y = y + h + (R.compact ? 12 : 16);
}

// Who to call ([[contactcard]]): up to three cards side by side; the
// emphasised one (the emergency number) is dark.
function contactcard(R, data) {
  const { doc, th } = R;
  const cards = (data && Array.isArray(data.cards) ? data.cards : []).filter((c) => c && (c.label || c.value));
  if (!cards.length) return notAvailable(R, 'no contacts');
  const perRow = Math.min(3, cards.length);
  const gap = 12;
  const pad = 13;
  const w = contentWidth(doc);
  const cardW = (w - gap * (perRow - 1)) / perRow;
  const innerW = cardW - pad * 2 - 3;
  for (let i = 0; i < cards.length; i += perRow) {
    const chunk = cards.slice(i, i + perRow);
    const sizes = chunk.map((c) => fitSize(doc, c.value || '—', { width: innerW, font: BOLD, sizes: [17, 15, 13, 11.5] }));
    const heights = chunk.map((c, j) => {
      const hl = heightOf(doc, cellText(c.label).toUpperCase(), { width: innerW, font: BOLD, size: 8, lineGap: 0.5 });
      const hv = heightOf(doc, c.value || '—', { width: innerW, font: BOLD, size: sizes[j], lineGap: 1 });
      const hn = c.note ? heightOf(doc, c.note, { width: innerW, size: 8.5, lineGap: 1.5 }) + 6 : 0;
      return pad + hl + 5 + hv + hn + pad;
    });
    ensureSpace(doc, Math.max(...heights));
    const y = doc.y;
    const cardH = Math.min(Math.max(...heights), maxY(doc) - y);
    trace(R, 'contactcard', y, cardH);
    chunk.forEach((c, j) => {
      const x = MARGIN + j * (cardW + gap);
      const dark = Boolean(c.emphasis);
      if (dark) doc.roundedRect(x, y, cardW, cardH, 6).fill(th.dark);
      else {
        doc.roundedRect(x, y, cardW, cardH, 6).fill(th.tint);
        doc.rect(x, y + 8, 3, cardH - 16).fill(th.primary);
      }
      const tx = x + pad + 3;
      txt(doc, cellText(c.label).toUpperCase(), { x: tx, y: y + pad, width: innerW, font: BOLD, size: 8, color: dark ? th.primaryOnDark : th.labelOnTint, lineGap: 0.5 });
      txt(doc, c.value || '—', { x: tx, y: doc.y + 5, width: innerW, font: BOLD, size: sizes[j], color: dark ? th.onDark : th.ink, lineGap: 1 });
      if (c.note) txt(doc, c.note, { x: tx, y: doc.y + 6, width: innerW, size: 8.5, color: dark ? th.onDarkMuted : th.ink, lineGap: 1.5 });
    });
    doc.y = y + cardH + 12;
  }
}

// Company letterhead ([[letterhead]], proof of monitoring).
function letterhead(R, data) {
  const { doc, th } = R;
  const name = clean(data && data.name).trim();
  const lines = (data && Array.isArray(data.lines) ? data.lines : []).map(cellText).filter(Boolean);
  if (!name && !lines.length) return notAvailable(R, 'no letterhead');
  const w = contentWidth(doc);
  ensureSpace(doc, 36 + lines.length * 14);
  if (name) txt(doc, name, { x: MARGIN, y: doc.y, width: w, font: BOLD, size: 15, color: th.ink, lineGap: 1 });
  doc.y += 3;
  for (const l of lines) txt(doc, l, { x: MARGIN, y: doc.y, width: w, size: 9.5, color: th.muted, lineGap: 1.5 });
  doc.rect(MARGIN, doc.y + 8, 36, 2.5).fill(th.primary);
  doc.y += 26;
}

// Proof card ([[proof]]): label / value rows on a tinted card.
function proof(R, data) {
  const { doc, th } = R;
  const rows = normalizeRows(data && data.rows);
  if (!rows.length) return notAvailable(R, 'no details');
  const w = contentWidth(doc);
  const pad = 16;
  const innerW = w - pad * 2 - 4;
  const labelW = Math.round(innerW * 0.36);
  const valueW = innerW - labelW;
  const heights = rows.map(
    (r) => Math.max(heightOf(doc, r.label, { width: labelW - 10, size: 9.5, lineGap: 1.5 }), heightOf(doc, r.value || '—', { width: valueW, font: BOLD, size: 11, lineGap: 1.5 })) + 14
  );
  const h = heights.reduce((a, b) => a + b, 0) + pad * 2 - 14;
  ensureSpace(doc, h);
  const y = doc.y;
  trace(R, 'proof', y, h);
  doc.rect(MARGIN, y, w, h).fill(th.tint);
  doc.rect(MARGIN, y, 4, h).fill(th.primary);
  let cy = y + pad;
  rows.forEach((r, i) => {
    const x = MARGIN + 4 + pad;
    if (i > 0) doc.rect(x, cy - 7, innerW, 0.6).fill(mix(th.primary, '#FFFFFF', 0.55));
    txt(doc, r.label, { x, y: cy, width: labelW - 10, size: 9.5, color: th.labelOnTint, lineGap: 1.5 });
    txt(doc, r.value || '—', { x: x + labelW, y: cy, width: valueW, font: BOLD, size: 11, color: th.ink, lineGap: 1.5 });
    cy += heights[i];
  });
  doc.y = y + h + 16;
}

const BLOCK_RENDERERS = Object.freeze({
  cover: coverInline,
  account: grid,
  system: grid,
  kv: grid,
  codewords,
  usercodes: (R, data) => table(R, data, { bold: ['PIN'] }),
  calllist: (R, data) => table(R, data),
  whotocall,
  emergencybar,
  signoff,
  confidential,
  contactcard,
  letterhead,
  proof,
});

function renderBlock(R, tag) {
  const fn = BLOCK_RENDERERS[tag];
  if (!fn) return notAvailable(R, `${tag}: block not available`);
  const data = R.blocks ? R.blocks[tag] : undefined;
  if (data == null) return notAvailable(R, `${tag}: no data`);
  try {
    fn(R, data);
  } catch (err) {
    console.warn('[contracts] document block failed', tag, err.message);
    R.doc.x = MARGIN;
    notAvailable(R, `${tag}: could not be rendered`);
  }
}

function renderItem(R, item) {
  const { doc } = R;
  switch (item.type) {
    case 'heading':
      return heading(R, item.text, item.icon);
    case 'subheading':
      return subheading(R, item.text, item.icon);
    case 'paragraph':
      return paragraph(R, item.text, { bold: item.bold });
    case 'bullets':
      return bullets(R, item.items);
    case 'steps':
      return steps(R, item.items);
    case 'callout':
      return callout(R, item);
    case 'definitions':
      return definitions(R, item.rows);
    case 'pagebreak': {
      // Never a blank page; and a page that only holds the last lines of the
      // previous part (it ran over by a little, e.g. the sign-off of a long
      // welcome letter) is not left nearly empty: what follows continues on it.
      if (atTop(doc)) return undefined;
      const page = doc.bufferedPageRange().count - 1;
      const used = doc.y - doc.page.margins.top;
      if (page > 0 && page !== R.breakPage && used < (maxY(doc) - doc.page.margins.top) * 0.25) {
        doc.y += 14;
        return undefined;
      }
      doc.addPage();
      R.breakPage = doc.bufferedPageRange().count - 1;
      return undefined;
    }
    case 'block':
      return renderBlock(R, item.tag);
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Page chrome: cover band, header band, footer
// ---------------------------------------------------------------------------

function drawCover(R) {
  const { doc, th, brand, blocks, template } = R;
  const pw = doc.page.width;
  const w = contentWidth(doc);
  const data = (blocks && blocks.cover) || {};
  const title = clean(data.title || template.title || `Welcome to ${brand.companyName || ''}`);
  const subtitle = clean(data.subtitle || template.subtitle || '');
  // Measure before drawing: a long company or household name shrinks the
  // title (down to 18pt, at most two lines at the larger sizes), the subtitle
  // sits under the real title bottom, and the band grows when they need it.
  const titleY = 196;
  const titleSize = fitLines(doc, title, { width: w, font: BOLD, sizes: [28, 24, 21, 18], lineGap: 1, maxLines: 2 });
  const titleH = heightOf(doc, title, { width: w, font: BOLD, size: titleSize, lineGap: 1 });
  const subH = subtitle ? heightOf(doc, subtitle, { width: w, size: 13 }) : 0;
  const bandH = Math.max(COVER_H, titleY + titleH + (subtitle ? 8 + subH : 0) + 30);
  doc.rect(0, 0, pw, bandH).fill(th.dark);
  const logoW = 330;
  const logoH = 120;
  const drew = drawLogo(R, { x: (pw - logoW) / 2, y: 44, w: logoW, h: logoH });
  if (!drew && brand.companyName) {
    const size = fitSize(doc, brand.companyName, { width: w, font: BOLD, sizes: [30, 24, 20, 16] });
    txt(doc, brand.companyName, { x: MARGIN, y: 86 + (30 - size) / 2, width: w, font: BOLD, size, color: th.primaryOnDark, align: 'center', single: true, lineGap: 1 });
  }
  txt(doc, title, { x: MARGIN, y: titleY, width: w, font: BOLD, size: titleSize, color: th.onDark, align: 'center', lineGap: 1 });
  if (subtitle) txt(doc, subtitle, { x: MARGIN, y: titleY + titleH + 8, width: w, size: 13, color: th.primaryOnDark, align: 'center' });
  doc.rect(0, bandH, pw, 4).fill(th.primary);
  doc.x = MARGIN;
  doc.y = bandH + 30;
  coverCard(R, normalizeRows(data.rows));
}

// The household summary under the cover band: label / value pairs in two
// columns on a light card (Household, Property, Monitoring account, Plan …).
function coverCard(R, rows) {
  const { doc, th } = R;
  if (!rows.length) return;
  const w = contentWidth(doc);
  const pad = 16;
  const gap = 20;
  const colW = (w - pad * 2 - 4 - gap) / 2;
  const pairs = [];
  for (let i = 0; i < rows.length; i += 2) pairs.push(rows.slice(i, i + 2));
  const heights = pairs.map((cells) => Math.max(...cells.map((c) => heightOf(doc, c.value || '—', { width: colW, font: BOLD, size: 11, lineGap: 1.2 }))) + 13);
  const h = pad * 2 + heights.reduce((a, b) => a + b, 0) + (pairs.length - 1) * 10;
  ensureSpace(doc, h);
  const y = doc.y;
  trace(R, 'cover', y, h);
  doc.rect(MARGIN, y, w, h).fill('#F4F4F2');
  doc.rect(MARGIN, y, 4, h).fill(th.primary);
  let cy = y + pad;
  pairs.forEach((cells, i) => {
    cells.forEach((c, j) => {
      const x = MARGIN + 4 + pad + j * (colW + gap);
      txt(doc, c.label.toUpperCase(), { x, y: cy, width: colW, font: BOLD, size: 7.5, color: th.muted, single: true, lineGap: 0 });
      txt(doc, c.value || '—', { x, y: cy + 12, width: colW, font: BOLD, size: 11, color: th.ink, lineGap: 1.2 });
    });
    cy += heights[i] + 10;
  });
  doc.y = y + h + 22;
}

function drawHeader(R, { first }) {
  const { doc, th, brand, template } = R;
  const pw = doc.page.width;
  const w = contentWidth(doc);
  doc.rect(0, 0, pw, HEADER_H).fill(th.dark);
  doc.rect(0, HEADER_H, pw, 3).fill(th.primary);
  const logoW = 120;
  const logoH = 42;
  const drew = drawLogo(R, { x: MARGIN, y: (HEADER_H - logoH) / 2, w: logoW, h: logoH });
  if (!drew && brand.companyName) {
    txt(doc, brand.companyName, { x: MARGIN, y: HEADER_H / 2 - 8, width: 220, font: BOLD, size: 13, color: th.primaryOnDark, single: true, lineGap: 0 });
  }
  const rightX = MARGIN + 230;
  const rightW = w - 230;
  const title = template.title || '';
  const subtitle = template.subtitle || '';
  const note = template.headerNote || '';
  if (first && title) {
    // Shrink a long title before ellipsising it; everything stays on one line.
    const size = fitSize(doc, title, { width: rightW, font: BOLD, sizes: [17, 15, 13] });
    txt(doc, title, { x: rightX, y: (subtitle ? 19 : 27) + (17 - size) / 2, width: rightW, font: BOLD, size, color: th.onDark, align: 'right', single: true, lineGap: 0 });
    if (subtitle) txt(doc, subtitle, { x: rightX, y: 44, width: rightW, size: 9, color: th.primaryOnDark, align: 'right', single: true, lineGap: 0 });
  } else {
    const n = note || title;
    if (n) txt(doc, n, { x: rightX, y: HEADER_H / 2 - 5, width: rightW, size: 9, color: th.onDarkMuted, align: 'right', single: true, lineGap: 0 });
  }
}

// "Company   |   phone   |   email   |   website" on one line: parts are
// dropped from the end until the line fits, then the name is ellipsised.
function footerLine(doc, brand, width) {
  const parts = [brand.companyName, brand.phone, brand.email, brand.website].map((s) => clean(s).trim()).filter(Boolean);
  doc.font(FONT).fontSize(8);
  for (let n = parts.length; n > 0; n -= 1) {
    const line = parts.slice(0, n).join('   |   ');
    if (doc.widthOfString(line) <= width) return line;
  }
  return fitLine(doc, parts[0] || '', { width, size: 8 });
}

function drawFooter(R, index, count) {
  const { doc, th, brand } = R;
  const pw = doc.page.width;
  const w = contentWidth(doc);
  const y = doc.page.height - 46;
  doc.moveTo(MARGIN, y - 10).lineTo(pw - MARGIN, y - 10).lineWidth(1).strokeColor(th.primary).stroke();
  txt(doc, footerLine(doc, brand, w - 90), { x: MARGIN, y, width: w - 90, size: 8, color: th.muted, single: true, lineGap: 0 });
  txt(doc, `Page ${index + 1} of ${count}`, { x: pw - MARGIN - 90, y, width: 90, size: 8, color: th.muted, align: 'right', single: true, lineGap: 0 });
}

function drawChrome(R, hasCover) {
  const { doc } = R;
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    // Writing inside the bottom margin would make pdfkit add a page.
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    if (!(hasCover && i === 0)) drawHeader(R, { first: i === 0 });
    drawFooter(R, i, range.count);
    doc.page.margins.bottom = bottom;
  }
}

/**
 * Render a document.
 * @param {{template?: {title?: string, subtitle?: string, headerNote?: string, cover?: boolean, compact?: boolean},
 *   bodyText?: string, brand?: object, logo?: Buffer|null, blocks?: object,
 *   meta?: {number?: string, generatedAt?: Date, title?: string, compress?: boolean, trace?: object[]}}} args
 *   template fields are already rendered (placeholders substituted); bodyText
 *   is the rendered markup; blocks = { [tag]: data } (§4.3 shapes);
 *   template.compact = tighter spacing (the code sheet, meant to fit one page);
 *   meta.trace (tests) collects the boxes drawn.
 * @returns {Promise<Buffer>} starts with "%PDF"
 */
function renderDocumentPdf({ template = {}, bodyText = '', brand = {}, logo = null, blocks = {}, meta = {} } = {}) {
  return new Promise((resolve, reject) => {
    const th = makeTheme(brand);
    const tpl = {
      title: clean(template && template.title),
      subtitle: clean(template && template.subtitle),
      headerNote: clean(template && template.headerNote),
      cover: Boolean(template && template.cover),
      compact: Boolean(template && template.compact),
    };
    const b = { ...BRAND_DEFAULTS, ...(brand || {}) };
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: TOP, bottom: BOTTOM, left: MARGIN, right: MARGIN },
      bufferPages: true,
      compress: meta.compress !== false,
      info: {
        Title: tpl.title || meta.title || 'Document',
        Author: b.companyName || '',
        Subject: meta.number ? String(meta.number) : '',
        // Homeowner documents name the company, never this app (the "Genius" strings fix).
        Creator: b.companyName || '',
      },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      const R = {
        doc,
        th,
        brand: b,
        logo: Buffer.isBuffer(logo) ? logo : null,
        logoImage: undefined,
        logoPlate: undefined,
        breakPage: -1, // the last page a '---' started
        blocks: blocks || {},
        template: tpl,
        compact: tpl.compact,
        trace: Array.isArray(meta.trace) ? meta.trace : null,
      };
      const items = parseMarkup(bodyText);
      let start = 0;
      if (items[0] && items[0].type === 'block' && items[0].tag === 'cover') start = 1;
      const hasCover = tpl.cover || start === 1;
      if (hasCover) drawCover(R);
      else doc.y = TOP;
      for (let i = start; i < items.length; i += 1) {
        renderItem(R, items[i]);
        doc.x = MARGIN;
      }
      drawChrome(R, hasCover);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  MARGIN,
  HEADER_H,
  COVER_H,
  BLOCK_RENDERERS,
  ICON_NAMES,
  drawIcon,
  parseMarkup,
  splitTitle,
  renderDocumentPdf,
  makeTheme,
  mix,
  textOn,
  clean,
  ensureSpace,
  normalizeRows,
  fitLine,
  fitSize,
  fitLines,
  footerLine,
  logoPlacement,
  // test seams
  _renderers: {
    heading,
    subheading,
    paragraph,
    bullets,
    steps,
    callout,
    splitText,
    definitions,
    grid,
    codewords,
    table,
    whotocall,
    emergencybar,
    signoff,
    coverInline,
    coverCard,
    confidential,
    contactcard,
    letterhead,
    proof,
    drawCover,
    drawHeader,
    drawFooter,
  },
};
