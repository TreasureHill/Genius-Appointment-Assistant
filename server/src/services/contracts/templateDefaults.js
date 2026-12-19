// Default document + email templates for the alarm monitoring product, the
// locked agreement blocks, and the brand defaults they are rendered with.
// Pure data and pure helpers: no DB, no network, safe to require from tests,
// models and the client-facing routes.
//
// Owner: S3 (templates / emails / PDFs). Tests: contractTemplates.test.js,
// contractTemplateUpgrade.test.js. Design: docs/clients-portal-design.md §6, §8.
//
// Every key here is a DocumentTemplate row after seedDocumentTemplates()
// (templates.js inserts the missing ones at boot); "Reset to default" copies
// this text back. Bodies use Handlebars placeholders from the context
// ({{homeowner.name}}, {{brand.phone}} …, see templates.placeholderCatalog):
//   - PDF bodies (kind 'pdf') are plain-text markup. The agreement is drawn
//     by agreementPdf.js ("## " = numbered section, "Term :: text" rows,
//     [[box]] … [[/box]], the locked {{> partial}} blocks); the welcome
//     packet, code sheet and proof letter by documentPdf.js ("# [icon:bell]
//     Heading", steps, callouts, [[block]] tags for generated content).
//   - Email bodies (kind 'email') are HTML with inline styles (mail clients
//     drop <style>) and the email helpers: {{{button url "Label"}}},
//     {{#callout title="…"}}…{{/callout}}, {{#facts}}{{{fact "Label" value}}}
//     {{/facts}} and {{{divider}}}. emails.brandLayout wraps the body in the
//     branded shell (header, card, contact line, regards, footer), so a
//     template holds only the message itself.
//
// Invariants (tested): no default contains a real person's name, address or
// account number; no default contains a literal monthly price or package
// name (they come from {{pricing.*}}, {{plan.*}} and the price table); no
// email default references the call list, codes or setup values (§6.2);
// the agreement contains every REQUIRED_AGREEMENT_BLOCKS partial exactly once.

const crypto = require('crypto');

// Brand defaults = Setting.alarm.brand schema defaults (models/Setting.js),
// the same object as branding.DEFAULT_BRAND. Kept here as well so rendering
// never depends on a database read: a blank or missing field falls back to
// these.
const BRAND_DEFAULTS = Object.freeze({
  companyName: 'Apex Surveillance',
  legalName: 'Apex Surveillance',
  tagline: 'Professional alarm monitoring',
  monitoringCentreName: 'Apex Monitoring',
  phone: '1-844-420-APEX (2739)',
  phoneDigits: '18444202739',
  email: 'Info@apexsurveillance.com',
  website: 'apexsurveillance.com',
  address: '',
  emergencyNumber: '911',
  primaryColor: '#F5A800',
  darkColor: '#0B0B0B',
  emailFromName: '',
  logoAsset: '',
  portalTitle: 'Homeowner portal',
  monitoringCentrePhone: '',
  monitoringCentrePhoneDigits: '',
  officeHours: '',
});

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

// '#abc' / '#AABBCC' → '#AABBCC'; anything else → fallback. pdfkit throws on
// malformed colour strings, so every brand colour goes through here.
function normalizeColor(value, fallback) {
  const s = String(value == null ? '' : value).trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toUpperCase();
  return fallback;
}

function hexToRgb(hex) {
  const h = normalizeColor(hex, '#000000').slice(1);
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function rgbToHex([r, g, b]) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`.toUpperCase();
}

// mix(a, b, t): t of the way from colour a to colour b.
// mix(primary, '#FFFFFF', 0.85) = the pale tint (15% brand colour over white).
function mix(a, b, t) {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return rgbToHex(x.map((v, i) => v * (1 - t) + y[i] * t));
}

/** WCAG relative luminance of a colour (0 = black, 1 = white). */
function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two colours (1 … 21). */
function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Black or white, whichever reads better on the colour (WCAG luminance).
function textOn(hex) {
  return luminance(hex) > 0.4 ? '#111111' : '#FFFFFF';
}

// ---------------------------------------------------------------------------
// The logo on the dark band (R4-08, R6-10)
// ---------------------------------------------------------------------------
// Every PDF header and email header puts the logo on brand.darkColor. A
// see-through logo with dark lettering would lose its name there, so it
// gets a light plate behind it; a light logo (the bundled one) stays on the
// band. Decided from the pixels, so the owner does not have to know.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const LOGO_DECODE_MAX = 64 * 1024 * 1024; // decoded bytes we are willing to look at
const INK_BUCKETS = 64;
const PLATE_COLOR = '#FFFFFF';

// A non-interlaced PNG's scanlines, unfiltered (pure). null when it is not a
// PNG we can read.
function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let pos = 8;
  let ihdr = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 8 + len;
    if (end + 4 > buf.length) return null;
    const data = buf.subarray(pos + 8, end);
    if (type === 'IHDR' && len >= 13) {
      ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], colorType: data[9], interlace: data[12] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos = end + 4;
  }
  if (!ihdr || !idat.length || ihdr.interlace !== 0) return null;
  const { width, height, depth, colorType } = ihdr;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || !width || !height || (colorType === 3 && !palette)) return null;
  if ((colorType === 2 || colorType === 4 || colorType === 6) && depth < 8) return null;
  const bits = channels * depth;
  const stride = Math.ceil((width * bits) / 8);
  const bpp = Math.max(1, bits >> 3);
  const expected = (stride + 1) * height;
  if (expected > LOGO_DECODE_MAX) return null;
  let raw;
  try {
    raw = require('zlib').inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 65536 });
  } catch {
    return null;
  }
  if (raw.length < expected) return null;
  const pixels = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const at = y * (stride + 1);
    const filter = raw[at];
    if (filter > 4) return null;
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev[i];
      let v = raw[at + 1 + i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const c = i >= bpp ? prev[i - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[i] = v & 0xff;
    }
    prev = out;
  }
  return { width, height, depth, colorType, channels, stride, pixels, palette, trns };
}

// [r, g, b, a] (0-255) of one pixel of a decoded PNG.
function pngPixel(img, x, y) {
  const { depth, colorType, channels, stride, pixels, palette, trns } = img;
  const row = y * stride;
  const sample = (i) => {
    if (depth === 8) return pixels[row + i];
    if (depth === 16) return pixels[row + i * 2];
    const bit = i * depth;
    return (pixels[row + (bit >> 3)] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
  };
  const base = x * channels;
  if (colorType === 3) {
    const idx = sample(base);
    const alpha = trns && idx < trns.length ? trns[idx] : 255;
    return [palette[idx * 3] || 0, palette[idx * 3 + 1] || 0, palette[idx * 3 + 2] || 0, alpha];
  }
  if (colorType === 0) {
    const v = sample(base);
    const key = trns && trns.length >= 2 ? (depth === 16 ? trns[0] : trns.readUInt16BE(0)) : -1;
    const g = depth >= 8 ? v : Math.round((v * 255) / ((1 << depth) - 1));
    return [g, g, g, v === key ? 0 : 255];
  }
  if (colorType === 4) return [sample(base), sample(base), sample(base), sample(base + 1)];
  const r = sample(base);
  const g = sample(base + 1);
  const b = sample(base + 2);
  if (colorType === 6) return [r, g, b, sample(base + 3)];
  const keyed = trns && trns.length >= 6 && (depth === 16 ? [trns[0], trns[2], trns[4]] : [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)]);
  return [r, g, b, keyed && keyed[0] === r && keyed[1] === g && keyed[2] === b ? 0 : 255];
}

const inkCache = new Map(); // sha1 of the image → profile (a few entries)
// sRGB channel (0-255) → linear light, for the WCAG luminance of a pixel.
const LINEAR = Array.from({ length: 256 }, (_, v) => {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
});

/**
 * What a logo is drawn with (pure): { clear, ink } where clear is the share
 * of see-through pixels and ink the luminance histogram (INK_BUCKETS
 * buckets, shares adding up to 1) of the visible ones; null for a JPEG
 * (it brings its own background) and for a PNG we cannot read. Samples at
 * most about 200 × 200 pixels.
 * @param {Buffer} buffer
 */
function logoInk(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  const key = crypto.createHash('sha1').update(buffer).digest('hex');
  if (inkCache.has(key)) return inkCache.get(key);
  let profile = null;
  const img = decodePng(buffer);
  if (img) {
    const stepX = Math.max(1, Math.floor(img.width / 200));
    const stepY = Math.max(1, Math.floor(img.height / 200));
    const ink = new Array(INK_BUCKETS).fill(0);
    let seen = 0;
    let visible = 0;
    for (let y = 0; y < img.height; y += stepY) {
      for (let x = 0; x < img.width; x += stepX) {
        const [r, g, b, a] = pngPixel(img, x, y);
        seen += 1;
        if (a < 128) continue;
        visible += 1;
        const l = 0.2126 * LINEAR[r] + 0.7152 * LINEAR[g] + 0.0722 * LINEAR[b];
        ink[Math.min(INK_BUCKETS - 1, Math.floor(l * INK_BUCKETS))] += 1;
      }
    }
    if (visible) profile = { clear: (seen - visible) / seen, ink: ink.map((n) => n / visible) };
  }
  if (inkCache.size >= 8) inkCache.delete(inkCache.keys().next().value);
  inkCache.set(key, profile);
  return profile;
}

// Share of the ink with less than 2:1 contrast on a colour.
function faintShare(profile, hex) {
  const bg = luminance(hex);
  let share = 0;
  profile.ink.forEach((n, i) => {
    const l = (i + 0.5) / INK_BUCKETS;
    if ((Math.max(l, bg) + 0.05) / (Math.min(l, bg) + 0.05) < 2) share += n;
  });
  return share;
}

/**
 * Does the logo need a light plate on the band colour? (pure) Yes for a
 * see-through logo when a quarter or more of its ink almost disappears on
 * the band (under 2:1, e.g. dark lettering on a dark header) and less of it
 * would on the plate. An opaque logo brings its own background; a JPEG or
 * an unreadable image stays as it is.
 * @param {Buffer|{clear:number, ink:number[]}|null} logo the image or its logoInk profile
 * @param {string} bandColor e.g. brand.darkColor
 */
function logoNeedsPlate(logo, bandColor) {
  const profile = Buffer.isBuffer(logo) ? logoInk(logo) : logo;
  if (!profile || !Array.isArray(profile.ink) || profile.ink.length !== INK_BUCKETS || !(profile.clear > 0.02)) return false;
  const band = normalizeColor(bandColor, BRAND_DEFAULTS.darkColor);
  const onBand = faintShare(profile, band);
  return onBand >= 0.25 && faintShare(profile, PLATE_COLOR) < onBand;
}

/**
 * A brand colour for text on a background (pure): the colour itself when it
 * reads there (contrast >= min), else mixed toward black or white (whichever
 * reads on the background) until it does. Amber on near-black stays amber;
 * a mid blue on navy becomes a lighter blue.
 * @param {string} color hex
 * @param {string} bg hex
 * @param {number} [min] 4.5 for small text
 */
function accentOn(color, bg, min = 4.5) {
  const c = normalizeColor(color, BRAND_DEFAULTS.primaryColor);
  const back = normalizeColor(bg, BRAND_DEFAULTS.darkColor);
  if (contrastRatio(c, back) >= min) return c;
  const toward = textOn(back) === '#FFFFFF' ? '#FFFFFF' : '#000000';
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const m = mix(c, toward, t);
    if (contrastRatio(m, back) >= min) return m;
  }
  return toward;
}

/**
 * Link colour for white email cards (§6.1): the brand's dark colour when it
 * reads on white (≥ 4.5:1), else the primary darkened until it does. Amber
 * #F5A800 on white is 2:1, so the default brand links in its near-black.
 */
function linkColorFor(brand = {}) {
  const dark = normalizeColor(brand.darkColor, BRAND_DEFAULTS.darkColor);
  if (contrastRatio(dark, '#FFFFFF') >= 4.5) return dark;
  const primary = normalizeColor(brand.primaryColor, BRAND_DEFAULTS.primaryColor);
  for (let t = 0; t <= 1.0001; t += 0.05) {
    const c = mix(primary, '#000000', t);
    if (contrastRatio(c, '#FFFFFF') >= 4.5) return c;
  }
  return '#111111';
}

/**
 * Brand for rendering (pure): Setting.alarm.brand merged over the defaults by
 * branding.brandFor (blanks = default; the phone digits follow a changed
 * phone), colours validated, plus the derived helpers the templates use:
 * phoneHref, websiteUrl, monitoringCentrePhoneHref, linkColor, centrePhone
 * (the monitoring centre's line, or the company phone when none is set) and
 * operatingAs (the trade name when it differs from the legal name).
 * @param {object} [setting] Setting doc / lean / plain object (or nothing)
 */
function resolveBrand(setting) {
  const s = setting && typeof setting.toObject === 'function' ? setting.toObject() : setting;
  const raw = (s && s.alarm && s.alarm.brand) || {};
  // Lazy: branding.js is pure at load, but keeping it out of the top level
  // keeps this file loadable on its own.
  const out = { ...require('./branding').brandFor({ brand: raw }) };
  out.primaryColor = normalizeColor(out.primaryColor, BRAND_DEFAULTS.primaryColor);
  out.darkColor = normalizeColor(out.darkColor, BRAND_DEFAULTS.darkColor);
  out.linkColor = linkColorFor(out);
  out.centrePhone = out.monitoringCentrePhone || out.phone;
  out.centrePhoneHref = out.monitoringCentrePhone ? out.monitoringCentrePhoneHref || '' : out.phoneHref;
  out.operatingAs = out.companyName && out.companyName !== out.legalName ? out.companyName : '';
  // Optional, and printed only when the owner fills it in (Settings →
  // Branding): what the agreement says about the centre's listing. Blank =
  // the agreement says nothing about certification.
  out.monitoringCentreCertification = cleanCertification(raw.monitoringCentreCertification);
  for (const k of Object.keys(out)) if (out[k] == null) out[k] = '';
  return out;
}

// The monitoring centre's listing as the agreement prints it after "The
// monitoring centre is": one line, at most 200 characters, without the
// final period (the template adds it). '' for anything that is not text.
const CERTIFICATION_MAX = 200;
function cleanCertification(v) {
  if (typeof v !== 'string') return '';
  return v
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, CERTIFICATION_MAX)
    .replace(/[\s.]+$/, '');
}

// ---------------------------------------------------------------------------
// Email building blocks (inline styles; the shell sets the font and colour)
// ---------------------------------------------------------------------------

const P = 'margin:0 0 16px;';
const SMALL = 'margin:0 0 16px;font-size:13px;line-height:1.5;color:#6B7280;';
const p = (inner) => `<p style="${P}">${inner}</p>`;
const small = (inner) => `<p style="${SMALL}">${inner}</p>`;
const strongLine = (inner) => `<p style="margin:0 0 8px;font-weight:bold;">${inner}</p>`;
const li = (inner) => `<li style="margin:0 0 6px;">${inner}</li>`;
// An item is its text, or { if, text }: an item printed only when {{#if}} holds.
const list = (items) =>
  `<ul style="margin:0 0 16px;padding:0 0 0 22px;">${items.map((i) => (typeof i === 'string' ? li(i) : `{{#if ${i.if}}}${li(i.text)}{{/if}}`)).join('')}</ul>`;
const GREETING = p('{{#if recipient.name}}Dear {{recipient.name}},{{else}}Hello,{{/if}}');
// A phone number in running text: kept on one line (it would break at a hyphen).
const PHONE = '<span style="white-space:nowrap;">{{brand.phone}}</span>';

// Monthly amount breakdown — hidden when the contract has no price yet.
const AMOUNTS = [
  '{{#if pricing.total}}',
  '{{#facts}}',
  '{{{fact "Plan" package.label}}}',
  '{{{fact "Monthly fee" pricing.unit}}}',
  '{{{fact pricing.taxHeading pricing.tax}}}',
  '{{{fact "Total per month" pricing.total bold=true}}}',
  '{{/facts}}',
  '{{/if}}',
].join('\n');

const ONE_TIME_LINK_NOTE = small(
  'This link is personal to you and can be used once. It expires in 7 days; after that, use "Forgot password" on the log-in page to get a new one.'
);
const NO_CODES_BY_EMAIL = 'For your safety we never send codes or contact details by email.';

// ---------------------------------------------------------------------------
// Agreement: the locked blocks (§8.2). Registered as Handlebars partials on
// the text engine (templates.js); the agreement template must use each one
// exactly once. They hold the wording the law or the plan depends on, so the
// editor shows them as locked chips and nobody edits them by accident.
// ---------------------------------------------------------------------------

// O. Reg. 17/05 s. 35(2) (direct agreements), the 2005 text as given in
// docs/legal/ontario-monitoring-clauses.md §11 — to be checked word for word
// against the current e-Laws text (ministry name included) before use.
const STATUTORY_STATEMENT = [
  '### Your Rights under the Consumer Protection Act, 2002',
  'You may cancel this agreement at any time during the period that ends ten (10) days after the day you receive a written copy of the agreement. You do not need to give the supplier a reason for cancelling during this 10-day period.',
  '',
  'If the supplier does not make delivery within 30 days after the delivery date specified in this agreement or if the supplier does not begin performance of his, her or its obligations within 30 days after the commencement date specified in this agreement, you may cancel this agreement at any time before delivery or commencement of performance. You lose the right to cancel if, after the 30-day period has expired, you agree to accept delivery or authorize commencement of performance.',
  '',
  'If the delivery date or commencement date is not specified in this agreement and the supplier does not deliver or commence performance within 30 days after the date this agreement is entered into, you may cancel this agreement at any time before delivery or commencement of performance. You lose the right to cancel if, after the 30-day period has expired, you agree to accept delivery or authorize commencement of performance.',
  '',
  'In addition, there are other grounds that allow you to cancel this agreement. You may also have other rights, duties and remedies at law. For more information, you may contact the Ministry of Consumer and Business Services.',
  '',
  'To cancel this agreement, you must give notice of cancellation to the supplier, at the address set out in the agreement, by any means that allows you to prove the date on which you gave notice. If no address is set out in the agreement, use any address of the supplier that is on record with the Government of Ontario or the Government of Canada or is known by you.',
  '',
  'If you cancel this agreement, the supplier has fifteen (15) days to refund any payment you have made and return to you all goods delivered under a trade-in arrangement (or refund an amount equal to the trade-in allowance).',
  '',
  'However, if you cancel this agreement after having solicited the goods or services from the supplier and having requested that delivery be made or performance be commenced within ten (10) days after the date this agreement is entered into, the supplier is entitled to reasonable compensation for the goods and services that you received before the earlier of the 11th day after the date this agreement was entered into and the date on which you gave notice of cancellation to the supplier, except goods that can be repossessed by or returned to the supplier.',
].join('\n');

const AGREEMENT_PARTIALS = Object.freeze({
  // 1. Page 1 summary box. Direct agreements end with the 12 pt bold pointer
  // to the statutory statement on page 2.
  planAtAGlance: [
    '[[box]]',
    '### Your plan at a glance',
    '{{#if plan.isFixed}}',
    'Plan :: {{plan.label}}',
    'Monthly total :: {{plan.total}} ({{plan.unit}} + {{pricing.taxLabel}} {{plan.tax}}), charged to your card each month',
    '{{else}}',
    'Plans offered :: {{plan.count}} plans. You choose one when you sign (see "Your plan choice").',
    '{{#each plan.rows}}',
    '{{label}} :: {{total}} a month ({{unit}} + {{taxLabel}} {{tax}})',
    '{{/each}}',
    '{{/if}}',
    'One-time fees :: None under this agreement',
    'Monitoring starts :: {{monitoring.startText}}',
    'Length :: Month to month, with no minimum term and no cancellation fee',
    'To cancel :: Any time: "Cancel my service" in your homeowner portal, email {{brand.email}} or call {{brand.phone}}',
    'Possible extra charges :: Police false-alarm fees, passed on at cost (see "Price, HST and every charge")',
    'Monitoring centre :: {{brand.monitoringCentreName}}',
    '{{#if signing.isDirect}}',
    '### Your rights under the Consumer Protection Act, 2002 are on page 2 of this agreement.',
    '{{/if}}',
    '[[/box]]',
  ].join('\n'),

  // 2. Direct agreements only: always page 2, boxed, never split.
  statutoryStatement: ['{{#if signing.isDirect}}', '[[statement]]', STATUTORY_STATEMENT, '[[/statement]]', '{{/if}}'].join('\n'),

  // 3. Internet agreements only (CPA ss. 38–40).
  internetRights: [
    '{{#unless signing.isDirect}}',
    '## Signing online: your review, your copy and your rights',
    'Before you sign, you see a summary of your plan, the full price including {{pricing.taxLabel}}, and every term of this agreement. You can go back to correct any mistake, sign to accept, or decline by not signing or by choosing "Decline".',
    '',
    'Your copy: as soon as everyone has signed, we email you the complete signed agreement as a PDF you can save and print. It also stays in your homeowner portal. If you do not receive it within one business day, tell us and we will send it again.',
    '',
    'Your cancellation rights for online agreements under the Consumer Protection Act, 2002: if we did not give you the required information, or the chance to accept, decline or correct errors before you signed, you may cancel within {{limits.disclosureCancelDays}} days after you receive your copy. If we do not send you your copy within {{limits.copyDays}} days after you sign, you may cancel within {{limits.internetCancelDays}} days after you signed. We refund everything you paid within {{limits.refundDays}} days after you cancel.',
    '{{/unless}}',
  ].join('\n'),

  // 8. Price, tax and every charge that may apply (fee pass-through).
  feesDisclosure: [
    '## Price, HST and every charge',
    '{{#if plan.isFixed}}',
    'Monthly monitoring fee :: {{plan.unit}}',
    '{{pricing.taxLabel}} ({{plan.taxRate}}) :: {{plan.tax}}',
    'Total each month :: {{plan.total}}, charged monthly in advance',
    '{{else}}',
    'Your monthly fee is the one for the plan you choose in "Your plan choice" near the end of this agreement, where each plan\'s fee, {{pricing.taxLabel}} and monthly total are printed. It is charged monthly in advance.',
    '{{/if}}',
    'One-time fees under this agreement :: None',
    '',
    'Charges that may apply later, only if they happen:',
    '- {{fees.falseAlarmText}}',
    '',
    'There is no cancellation fee, no early-termination fee and no other charge. All amounts are in Canadian dollars.',
  ].join('\n'),

  // 12. Cancel any time; the refund rule frozen on the contract at send.
  cancellationRights: [
    '## You can cancel at any time',
    'You can cancel this agreement at any time, for any reason: choose "Cancel my service" in your homeowner portal, email {{brand.email}}, call {{brand.phone}}{{#if brand.address}}, or write to us at {{brand.address}}{{/if}}. We confirm every cancellation in writing.',
    '',
    '{{cancel.policyText}}',
    '',
    'There is no cancellation fee. Before monitoring stops, we remind you that your home will no longer be monitored and that we will not call police or fire services for you after that date.',
  ].join('\n'),

  // 13. Refunds when the client cancels under the CPA.
  refundsUnderLaw: [
    '## Refunds when you cancel under the law',
    'If you cancel under a right given by the Consumer Protection Act, 2002{{#if signing.isDirect}}, including the {{limits.coolingOffDays}}-day cooling-off period{{/if}}, we refund all payments you made under this agreement within {{limits.refundDays}} days after you give notice.',
    '{{#if signing.isDirect}}',
    '',
    'If you asked us to start monitoring within the {{limits.coolingOffDays}}-day period, we may keep a reasonable amount for the monitoring you received before you cancelled, as the Consumer Protection Act, 2002 allows, and never more than the daily share of your monthly fee for each day you were monitored.',
    '{{/if}}',
    '',
    'If we do not start monitoring within {{limits.lateStartDays}} days after you sign, you may cancel at any time before monitoring starts, and we refund everything you paid.',
  ].join('\n'),

  // 14. Changes to price or terms: 30–90 days' notice by email and the right
  // to cancel; a direct agreement needs the client's explicit consent.
  priceChanges: [
    '## Changes to your price or this agreement',
    'We may propose changes to the monthly fee, the services included in your plan, or other terms of this agreement. We will not propose a price increase more than once in any 12-month period.',
    '',
    'We give you written notice by email and in your homeowner portal at least {{limits.noticeMinDays}} days, and no more than {{limits.noticeMaxDays}} days, before a change would take effect. The notice includes an updated summary of this agreement, the new wording of every term that changes, the date the change takes effect, and a free and easy way to respond.',
    '',
    'You may then accept the change, or cancel this agreement at no cost and for any reason, effective on or before the change date. We refund any amount you paid for days after your cancellation.',
    '',
    '{{#if signing.isDirect}}The change applies only if you accept it. If you do not, your current terms stay in place unless this agreement is ended under "If we end this agreement".{{else}}If you do not respond, the change takes effect on the date in the notice, or {{limits.noticeMinDays}} days after you receive the notice if that is later.{{/if}}',
    '',
    'We never add a new service or charge to your account unless you agree to it.',
  ].join('\n'),

  // 36. Direct agreements: date, place and who solicited, explained and
  // concluded it (CPA s. 42 / O. Reg. 17/05 s. 33).
  agreementDetails: [
    '{{#if signing.isDirect}}',
    '## Agreement details',
    'Date signed :: {{#if signing.dateText}}{{signing.dateText}}{{else}}The date beside your signature below{{/if}}',
    'Place signed :: {{signing.placeText}}',
    'First contacted you about this service :: {{signing.solicitedByText}}',
    'Explained this agreement to you :: {{signing.negotiatedByText}}',
    'Completed this agreement with you for us :: {{signing.concludedByText}}',
    '{{/if}}',
  ].join('\n'),
});

/** The partials every agreement template must use exactly once (§8.2). */
const REQUIRED_AGREEMENT_BLOCKS = Object.freeze([
  'planAtAGlance',
  'statutoryStatement',
  'internetRights',
  'cancellationRights',
  'refundsUnderLaw',
  'priceChanges',
  'feesDisclosure',
  'agreementDetails',
]);

// The builder addendum's equipment sentence, word for word (lot clients), and
// the one-time price note that goes with it. agreementPdf exports the same.
const EQUIPMENT_TEXT =
  'Alarm System - Includes 1 keypad (standard or smart touchscreen), alarm control panel, 3 door contacts, and 2 interior motion sensors. System includes professional rough-in, installation, and training.';
const EQUIPMENT_PRICE_NOTE =
  'The one-time alarm system price ($980.00) is included in your Agreement of Purchase and Sale addendum and is not billed under this agreement. This agreement covers the monthly monitoring only.';
const CUSTOM_EQUIPMENT_TEXT = 'You own your equipment; this agreement covers monitoring only.';

/** Settings default for fees.falseAlarmText (Setting.alarm.falseAlarmFeeText). */
const FALSE_ALARM_FEE_TEXT =
  'If police or fire services charge a false-alarm fee for your alarm, we pass it on at cost after sending you an invoice. GTA police services currently charge about $130 to $240 plus HST per false alarm.';

// Email kinds whose templates must never see these context groups (§6.2):
// the call list, the codes and the setup values are third-party or secret
// data that never goes into an email.
const EMAIL_FORBIDDEN_PATHS = Object.freeze(['callList', 'codes', 'setup', 'alarm.users']);

// ---------------------------------------------------------------------------
// The defaults
// ---------------------------------------------------------------------------

const AGREEMENT_BODY = [
  '# Alarm Monitoring Agreement',
  '{{> planAtAGlance}}',
  '{{> statutoryStatement}}',
  '{{> internetRights}}',
  '## Who this agreement is between',
  'This agreement is between you{{#if homeowner.allNames}}, {{homeowner.allNames}}{{/if}}{{#if client.address}}, for the property at {{client.address}}{{/if}} ("you"), and {{brand.legalName}}{{#if brand.operatingAs}}, operating as {{brand.operatingAs}}{{/if}} ("we" or "us").',
  '',
  'How to reach us: phone {{brand.phone}}, email {{brand.email}}{{#if brand.address}}, or by mail or in person at {{brand.address}}{{/if}}. Website: {{sentence brand.website}}{{#if brand.officeHours}} Office hours: {{sentence brand.officeHours}}{{/if}}',
  '',
  'How we reach you: we use the email address, phone number and mailing address you give us for anything to do with this agreement. Please keep them up to date in your homeowner portal.',
  '## What we provide',
  'We monitor the alarm system{{#if client.address}} at {{client.address}}{{/if}} 24 hours a day, 7 days a week, and respond to alarm signals as described in this agreement and in the monitoring instructions you set in your homeowner portal.',
  '',
  'This agreement covers monitoring only. Under it we do not sell, lease, install, repair or maintain equipment. Any equipment warranty comes from your builder, your installer or the manufacturer.',
  '',
  'What your system needs for monitoring to work: a working control panel that is compatible with our monitoring centre and programmed to report to it; a working cellular or internet communicator; household power; and a charged backup battery. If your system cannot send signals, we cannot monitor it.',
  '## Who answers your alarms',
  // The listing sentence and its disclaimer only when Settings → Branding
  // records a listing (docs/legal/ontario-monitoring-clauses.md §4: every
  // statement about a certification must be true).
  'Your alarm signals are received and handled for us by {{brand.monitoringCentreName}}{{#if brand.monitoringCentrePhone}}, which you can reach at {{brand.monitoringCentrePhone}}{{/if}}.{{#if brand.monitoringCentreCertification}} The monitoring centre is {{sentence brand.monitoringCentreCertification}} This listing is a private certification: it is not a government or police approval, and it does not guarantee that police or fire services will respond.{{/if}}',
  '## When monitoring starts',
  '{{#if monitoring.started}}Monitoring started on {{monitoring.startedAt}}.{{else}}Monitoring starts on the day we confirm by email that your system is communicating with the monitoring centre.{{/if}} We start monitoring even if you have not finished entering your emergency contacts and codes; until you do, we call the phone numbers on your account.',
  '',
  'If we do not start monitoring within {{limits.lateStartDays}} days after you sign, you may cancel this agreement at any time before monitoring starts, and we refund everything you paid within {{limits.refundDays}} days.',
  '{{> feesDisclosure}}',
  '## How you pay',
  'You pay by credit or debit card. By signing, you authorize us to save your card with our payment processor, Stripe, and to charge it {{#if plan.isFixed}}{{plan.total}} (including {{pricing.taxLabel}}){{else}}the monthly total of the plan you choose (including {{pricing.taxLabel}}){{/if}} once a month, on the same day of the month as your first payment, until this agreement ends. We email you a receipt every time we charge your card.',
  '',
  'We do not charge your saved card any other amount unless this agreement allows it and we have first sent you an invoice at least {{limits.invoiceNoticeDays}} days before the charge (for example, a police false-alarm fee).',
  '',
  'You can update your card and see your receipts in your homeowner portal at any time. Stripe, not us, stores your full card number.',
  '## If a payment does not go through',
  'If a monthly payment fails, we email you and try your card again automatically. You can pay or update your card in your homeowner portal at any time.',
  '',
  'If the amount is still unpaid after that, we may pause monitoring, but only after giving you at least {{limits.pauseNoticeDays}} days\' written notice, and we may end this agreement as described in "If we end this agreement".',
  '',
  'We do not charge late fees, failed-payment fees or interest.',
  '## How long this agreement lasts',
  'This agreement has no fixed end date. It continues from month to month until you or we end it as described below. There is no minimum term, no automatic renewal for a new fixed term and no early-termination fee.',
  '{{> cancellationRights}}',
  '{{> refundsUnderLaw}}',
  '{{> priceChanges}}',
  '## Adding or removing services',
  'We only add a service, upgrade your plan or add a charge if you agree to it, by signing an updated plan summary or accepting it in your homeowner portal. We keep a record of your agreement. If you ask us to remove a service, we lower your monthly fee from your next billing date.',
  '## Alarms, verification and false alarms',
  'How we respond to a burglary alarm: we try to confirm it before asking police to attend. We call your home or main phone first, then the people on your contact list, in order. Many police services, including Toronto, York Region and Durham Region, do not attend a burglar alarm unless it is confirmed, for example by audio, video, more than one sensor, or a person who sees signs of a break-in.',
  '',
  'Panic and duress: we report panic, hold-up and duress alarms to police right away where the local police service allows it. A duress alarm cannot be cancelled.',
  '',
  'Police and fire decisions are theirs: police may decline to attend, attend late, or stop responding to alarms at your address after repeated false alarms. For example, Toronto Police may suspend response for one year after four false alarms in 12 months.',
  '',
  'False-alarm fees are explained in "Price, HST and every charge". To avoid false alarms, make sure everyone who uses your system knows how to arm, disarm and cancel an alarm; keep your contacts up to date; tell us about renovations, cleaners, new pets or guests; and call us right away if you set off an alarm by mistake.',
  '## Fire, smoke and carbon monoxide',
  'If your plan includes fire or carbon monoxide (CO) monitoring, the monitored detectors connected to your alarm system are in addition to, not instead of, the smoke alarms and CO alarms the Ontario Fire Code requires in your home. Keep those alarms installed, test them every month and replace them when the manufacturer recommends.',
  '',
  'If a smoke, heat or CO alarm sounds, get everyone out first and call {{brand.emergencyNumber}} from a safe place. Do not wait for our call. Some municipalities, including Toronto, charge property owners directly for false fire alarms; those charges are between you and the municipality.',
  '## What we need from you',
  '- Test your system with us at least once a month: call us first so we can put it on test.',
  '- Keep your emergency contacts, phone numbers, passcode and pet information up to date in your homeowner portal.',
  '- Make sure everyone who has a code or a key knows how to use the system and how to cancel an alarm, and that keyholders can come to your home within about {{limits.keyholderMinutes}} minutes if needed.',
  '- Keep your house number clearly visible from the street.',
  '- Tell us before you renovate, go away for a long time, change your internet or phone service, or sell or rent out your home.',
  '- Keep your equipment, including batteries, in good working order.',
  '## Your emergency contacts',
  'After you sign, you enter your emergency contacts in your homeowner portal: up to {{limits.maxContacts}} people, in the order we should call them, with each person\'s name, best phone number, relationship to you, and whether they have a key.',
  '',
  'By adding someone, you confirm that they have agreed to be listed and to be called about alarms at your home. We use their information only to verify alarms and respond to emergencies at your home, and we delete it when you remove the contact or when this agreement ends. If none of your contacts can be reached, we follow the rest of your monitoring instructions, which may include asking police to attend where they allow it.',
  '## Your passcode, duress word and keypad codes',
  'Passcode (your "disarm phrase"): a word or phrase that you, your household and your contacts give us to prove an alarm call is genuine and to cancel a false alarm. We ask for it on every alarm call and never say it first.',
  '',
  'Duress word: a different word you say only if someone is forcing you to cancel an alarm. If you give it, the operator acts as if everything is normal but sends police right away. Your keypad may also have a duress code that disarms it but silently sends us a duress alarm.',
  '',
  'You set your passcode, duress word and codes in your homeowner portal. We store them encrypted; only authorized staff can view them, only when needed, and every view is recorded. We never ask for your codes by email or text and never put them in an email. Keep your codes private, and change them right away in your portal, or by calling us, if you think someone else knows them.',
  '## What can interrupt monitoring',
  'Monitoring depends on things we do not control, including your equipment, household power, backup batteries, internet service, cellular networks and the receivers at the monitoring centre. Storms, outages, network changes and equipment faults can delay or stop signals. Cellular carriers sometimes shut down older networks; if that affects your communicator, we tell you as soon as we know, and you will need to upgrade it to keep monitoring.',
  '',
  'If we stop receiving your system\'s regular test signal, we try to contact you. We cannot guarantee that every signal will reach us, or that police, fire or ambulance services will arrive within any particular time.',
  '## We are not an insurer',
  'We are not an insurance company. Our fee is based on the value of the monitoring service, not on the value of your home, your belongings or the people in it. Monitoring can reduce risk but cannot prevent every loss, so please keep home insurance that suits your needs. Nothing in this section reduces your rights under the Consumer Protection Act, 2002.',
  '## Limit on our responsibility',
  'If we fail to do something we promised in this agreement, you can claim your actual losses. Except as set out in the next paragraph, our total responsibility for any loss or damage connected with the monitoring service is limited to the greater of $500 or the total fees you paid us in the 12 months before the event.',
  '',
  'This limit does not apply to, and nothing in this agreement limits: (a) your rights under the Consumer Protection Act, 2002, including the guarantee that our services will be of reasonably acceptable quality; (b) death or personal injury caused by our negligence; (c) loss caused by our gross negligence, fraud or wilful misconduct; or (d) our duty to protect your personal information. Nothing in this agreement shortens the time you have to make a claim.',
  '## Your rights that this agreement cannot take away',
  'Nothing in this agreement takes away or limits any right you have under the Consumer Protection Act, 2002 or any other Ontario or Canadian law. In particular:',
  '- you can sue us in court, including Small Claims Court, and you can start or join a class action; nothing in this agreement requires arbitration;',
  '- the time limits for making a claim are those set by Ontario\'s Limitations Act, 2002, and this agreement does not shorten them;',
  '- you are free to post honest reviews about us and to complain to Consumer Protection Ontario;',
  '- if any part of this agreement is unclear, it is read in the way most favourable to you.',
  '## Your equipment',
  '{{#if client.isLot}}',
  'Your alarm system is supplied with your home under your Agreement of Purchase and Sale:',
  '',
  EQUIPMENT_TEXT,
  '',
  `> ${EQUIPMENT_PRICE_NOTE}`,
  '{{else}}',
  CUSTOM_EQUIPMENT_TEXT,
  '{{/if}}',
  '',
  'We have no ownership, lease or security interest in your equipment. If we set or changed your panel\'s installer (programming) code, we give it to you, or to the new provider you name, within 5 business days after this agreement ends, at no charge.',
  '## Your privacy',
  'What we collect: your name, service address, phone numbers and email; your plan and billing history (not your full card number); your emergency contacts; your passcode, duress word and any codes you give us; your alarm signals and event history; and recordings of calls with us and the monitoring centre.',
  '',
  'Why we collect it: to monitor your system, verify and respond to alarms, bill you, provide customer service and meet our legal obligations.',
  '',
  'Who we share it with: the monitoring centre; police, fire and ambulance services when responding to an alarm or emergency; and service providers who work for us under contract, including Stripe (payments), DocuSign (electronic signatures) and our email and hosting providers. Some of them store information outside Canada, including in the United States, where courts and authorities may be able to access it under local law. We do not sell your information.',
  '',
  'Call recording: calls with us and with the monitoring centre are recorded to keep an accurate record of how alarms were handled, and for quality and training.',
  '',
  'Your choices: you can ask to see or correct your information, or withdraw consent for optional uses, by contacting {{privacy.contact}}. You can also complain to the Office of the Privacy Commissioner of Canada.',
  '## After this agreement ends',
  'Within {{limits.retentionDays}} days after this agreement ends, we delete your passcode, duress word, keypad codes and emergency contacts, and we ask the monitoring centre to do the same.',
  '',
  'We keep your signed agreement, billing records, alarm event history and call recordings for 7 years after the agreement ends, or longer if the law requires it or there is a dispute, then destroy them securely.',
  '## Electronic signatures and messages',
  'You agree that you and we may sign this agreement, and any changes to it, electronically, and that an electronic signature has the same effect as a handwritten one.',
  '',
  'You agree to receive this agreement, receipts, notices, payment reminders and other information about your account by email and in your homeowner portal. You can ask for a paper copy of any of them at no charge. We send promotional messages only if you agree, and every one includes a way to unsubscribe.',
  '## If we end this agreement',
  'We may end this agreement for any reason by giving you at least 30 days\' written notice.',
  '',
  'We may end it sooner, after giving you at least {{limits.pauseNoticeDays}} days\' written notice, if an amount is still unpaid after our reminders, or if your system has been unable to communicate with us for more than 30 days.',
  '',
  'We may end it immediately, with written notice, if you ask us to; if we can no longer monitor your system because of a law or a police decision; if you gave us false information to get the service; or if you or someone at your home threatens or abuses our staff. If we end this agreement, we refund within {{limits.refundDays}} days any amount you paid for days after the end date.',
  '## Starting again after cancellation',
  'If your agreement ends and you want monitoring again, we send you a new agreement to review and sign, with a new payment authorization. You have all the rights that come with a new agreement. Before monitoring restarts, we ask you to confirm or update your emergency contacts and codes.',
  '## Moving or selling your home',
  'If you sell or move out of your home, please tell us. This agreement does not pass to the new owner automatically, but we will gladly offer them their own agreement.',
  '',
  'We may transfer this agreement to another company that takes over our monitoring business or our customer accounts, if that company agrees to honour it. We give you at least 30 days\' notice, all your rights continue against the new company, and you may cancel without charge if you do not want to continue with it.',
  '## Notices',
  'You can give us any notice, including a notice of cancellation, in any way that tells us what you want: through your homeowner portal, by email to {{brand.email}}, by phone at {{brand.phone}}{{#if brand.address}}, or by mail or delivery to {{brand.address}}{{/if}}. If you are using a right under the Consumer Protection Act, 2002, use a method that lets you prove the date you sent it, such as email; your notice counts from the day you send it.',
  '',
  'We send notices to the email address on your account, and to your mailing address where the law requires.',
  '## The whole agreement',
  'This agreement, your plan summary and our privacy notice are the whole agreement between us about the monitoring service. If they conflict, the plan summary governs prices and services. This does not limit any rights you have if we, or anyone acting for us, gave you false or misleading information. If a court or tribunal decides that any part of this agreement is invalid, the rest of it continues to apply.',
  '## Questions, complaints and the law that applies',
  'If you have a concern, contact us at {{brand.email}} or {{brand.phone}}. We reply within 5 business days and aim to resolve it within 30 days.',
  '',
  'You can also contact Consumer Protection Ontario at 416-326-8800 or 1-800-889-9768 (TTY 416-229-6086 or 1-877-666-6545), by email at consumer@ontario.ca, or at ontario.ca/consumerprotection.',
  '',
  'This agreement is governed by the laws of Ontario and the federal laws of Canada that apply there. You may bring a claim in the Ontario courts, including Small Claims Court.',
  '## Accessibility',
  'If you need this agreement, your code sheet or any notice in another format, such as large print, an accessible PDF, or read to you by phone, contact us and we provide it at no charge.',
  '{{> agreementDetails}}',
  '## {{#if plan.isFixed}}Your plan{{else}}Your plan choice{{/if}}',
  '[[packages]]',
  '## Signatures',
  '[[signatures]]',
].join('\n');

const DEFAULTS = Object.freeze({
  // ---- PDF: agreement text ------------------------------------------------
  // Drawn by agreementPdf.js. The {{> …}} blocks are locked (§8.2): the
  // template must keep each one exactly once. [[packages]] (the plan choice
  // with the DocuSign anchors) and [[signatures]] are fixed parts; a stored
  // template without them still gets them at the end.
  agreement: {
    kind: 'pdf',
    name: 'Agreement text',
    description:
      'The monitoring agreement, section by section. The plan box, statutory statement, online-signing rights, prices and fees, cancellation and refund rights, price changes and agreement details are locked blocks; the plan choice and signature blocks are fixed.',
    title: '',
    subtitle: '',
    headerNote: '',
    cover: false,
    body: AGREEMENT_BODY,
  },

  // ---- PDF: code sheet (on demand, never stored, never emailed) ------------
  code_sheet: {
    kind: 'pdf',
    name: 'Code sheet',
    description:
      'One confidential page made on demand in the homeowner portal or by staff: account number, monitoring centre phone, the disarm phrase and duress word (optional), keypad PINs with the duress PIN, and the emergency contacts in call order. Never stored and never emailed.',
    title: 'Code sheet',
    // The print date tells an old sheet from the current one.
    subtitle: 'Printed {{dates.today}}',
    headerNote: 'Code sheet · {{homeowner.name}}',
    cover: false,
    body: [
      '[[confidential]]',
      '[[account]]',
      '{{#if codes.passcode}}',
      '## [icon:key] Spoken words for the monitoring centre',
      '[[codewords]]',
      '{{/if}}',
      // Monitoring-only (custom) clients keep their own keypad codes: no
      // PIN section and no PIN advice unless we program their panel.
      '{{#if codes.pinsRequired}}',
      '## [icon:lock] Keypad codes',
      '[[usercodes]]',
      '{{/if}}',
      '## [icon:people] Emergency contacts, in call order',
      '[[calllist]]',
      '## [icon:info] How to use this sheet',
      '- When the monitoring centre calls about an alarm, give your disarm phrase. The operator never says it first.',
      '{{#if codes.pinsRequired}}',
      '- Say your duress word, or disarm with the duress PIN, only if someone is forcing you. Help is sent quietly.',
      '{{else}}',
      '- Say your duress word only if someone is forcing you. Help is sent quietly.',
      '{{/if}}',
      '- If you think someone else knows a code, change it in your homeowner portal or call us.',
      '- We never ask for your codes by email or text.',
      '[[emergencybar]]',
    ].join('\n'),
  },

  // ---- PDF: welcome packet ---------------------------------------------------
  welcome_packet: {
    kind: 'pdf',
    name: 'Welcome packet',
    description:
      'The homeowner guide: cover with the account summary, next steps, what happens when an alarm goes off, false alarms, panic and duress, the monthly test, fire and CO, keyholders, keeping details current, cancelling, privacy and who to call.',
    title: 'Welcome to {{brand.companyName}}',
    subtitle: 'Prepared for {{homeowner.name}}',
    headerNote: 'Welcome packet · {{homeowner.name}}',
    cover: true,
    body: [
      '[[cover]]',
      'Dear {{homeowner.name}},',
      '',
      // The packet goes out with the first payment, usually before the system
      // is connected and tested: say "monitored" only once it is.
      'Thank you for choosing {{sentence brand.companyName}} {{#if monitoring.started}}Your alarm system has been monitored 24 hours a day by {{brand.monitoringCentreName}} since {{monitoring.startedAt}}.{{else}}Once your system is connected and tested, it is monitored 24 hours a day by {{sentence brand.monitoringCentreName}} We email you when monitoring starts.{{/if}}',
      '',
      'This guide explains what to do next, what happens when an alarm goes off, how to avoid false alarms and how to reach us. Keep it with your home documents.',
      '',
      '[[signoff]]',
      '---',
      '# [icon:check] Your next steps',
      '1. Set up your contacts and codes :: In your homeowner portal, add up to {{limits.maxContacts}} emergency contacts in the order we should call them, and choose your disarm phrase and duress word{{#if client.pinsRequired}}, the keypad PINs and a duress PIN{{/if}}.',
      '{{#if client.isCustom}}',
      '2. Connect & test :: We connect your panel to {{brand.monitoringCentreName}} and run a test with you. Monitoring starts once the test signal is received and we confirm it by email.',
      '{{else}}',
      '2. Test your system :: Call us to put your system on test, set off the alarm, and confirm the signal reached the monitoring centre.',
      '{{/if}}',
      // "Name at number": a phone like "1-844-420-APEX (2739)" in brackets reads badly.
      '3. Save our numbers :: {{#if brand.monitoringCentrePhone}}Add {{brand.monitoringCentreName}} at {{brand.monitoringCentrePhone}} and {{brand.companyName}} at {{brand.phone}} to your phone contacts{{else}}Add {{brand.companyName}} at {{brand.phone}} to your phone contacts{{/if}}, so you recognise our calls.',
      '4. Show your household :: Make sure everyone who uses the system knows how to arm, disarm and cancel an alarm.',
      '',
      '# [icon:bell] When your alarm goes off',
      '1. The siren sounds :: If it was a mistake, disarm right away with your PIN.',
      '2. The alarm is sent :: After a short delay the panel sends the alarm to the monitoring centre.',
      '3. The monitoring centre calls :: An operator calls your home or main phone, then your contacts in order, to check whether the alarm is real.',
      '4. Give your disarm phrase :: If it is a false alarm, give your disarm phrase and the operator cancels it. The operator may call it your passcode.',
      '5. Help is sent :: If no one answers or the disarm phrase is wrong, the operator asks police to attend where they allow it. Fire and carbon monoxide alarms go to the fire department.',
      '',
      '# [icon:alert] False alarms',
      '- Cancel a mistake :: Disarm right away and answer the monitoring centre\'s call with your disarm phrase.',
      '- Fees :: {{fees.falseAlarmText}}',
      '- Police verification :: Many police services attend a burglar alarm only when it is confirmed, and may stop responding to an address after repeated false alarms.',
      '- Tell us first :: Call us before renovations, or when cleaners, guests or new pets will be in your home.',
      '',
      '# [icon:shield] Panic and duress',
      'Panic button :: Use it for police, fire or medical help when you cannot call. It goes to the monitoring centre right away.',
      'Duress :: If someone forces you to disarm, {{#if client.pinsRequired}}use your duress PIN, or {{/if}}give your duress word when the monitoring centre calls. Everything looks normal and the operator quietly sends police. A duress alarm cannot be cancelled.',
      '',
      '# [icon:calendar] Test your system every month',
      'Call us first so we can put your system on test. Arm it, open a door and let the alarm sound for about a minute, then disarm. Call back to confirm the alarm was received and to take the system off test.',
      '',
      '# [icon:flame] Fire, smoke and carbon monoxide',
      'Monitored detectors are in addition to, not instead of, the smoke and CO alarms the Ontario Fire Code requires. Test those alarms every month. If a smoke or CO alarm sounds, get everyone out first and call {{brand.emergencyNumber}} from a safe place. Do not wait for our call.',
      '',
      '# [icon:house] Keep your house number visible',
      'Police, fire and ambulance crews need to find your home quickly, day and night. Keep your house number clearly visible from the street.',
      '',
      '# [icon:key] Keyholders',
      'Keep your emergency contacts current, and make sure the people with a key can come to your home within about {{limits.keyholderMinutes}} minutes if we call.',
      '',
      '# [icon:user] Keep your details current',
      'Update your phone numbers, contacts, codes and pet information in your homeowner portal whenever they change. Changes go to the monitoring centre. {{brand.companyName}} never asks for your codes by email.',
      '',
      '# [icon:cancel] How to cancel the service',
      'You can cancel at any time: choose "Cancel my service" in your homeowner portal, email {{brand.email}} or call {{brand.phone}}. There is no cancellation fee. Your agreement explains your rights and refunds.',
      '',
      '# [icon:lock] Your privacy',
      'We use your information, and your contacts\' information, only to monitor your system, respond to alarms, bill you and serve you. Questions about your privacy: {{privacy.contact}}.',
      '',
      '# [icon:phone] Who to call',
      '[[contactcard]]',
      '',
      '**Your monitoring account number is {{account.number}}. Have it ready when you call.**',
    ].join('\n'),
  },

  // ---- PDF: proof of monitoring (on demand) -----------------------------------
  proof_of_monitoring: {
    kind: 'pdf',
    name: 'Proof of monitoring',
    description:
      'A one-page letter for an insurer or anyone who asks: the property, the monitoring account, monitoring since the start date, the status today and how to verify it. Made on demand for active, monitored contracts.',
    title: 'Proof of monitoring',
    subtitle: '{{dates.today}}',
    headerNote: 'Proof of monitoring · {{account.number}}',
    cover: false,
    body: [
      '[[letterhead]]',
      '{{dates.today}}',
      '',
      'To whom it may concern,',
      '',
      '# Proof of alarm monitoring',
      'This letter confirms that the property below is monitored by {{brand.legalName}} under monitoring account {{account.number}}.',
      '',
      '[[proof]]',
      '',
      'To verify this letter, contact {{brand.legalName}} at {{brand.phone}} or {{brand.email}}{{#if brand.officeHours}} ({{brand.officeHours}}){{/if}} and quote account {{account.number}}.',
      '',
      '> This letter is not a ULC certificate.',
      '',
      'Sincerely,',
      '',
      '**{{brand.legalName}}**',
    ].join('\n'),
  },

  // ---- Emails ---------------------------------------------------------------
  email_welcome: {
    kind: 'email',
    name: 'Welcome (agreement signed)',
    description:
      'Sent to each homeowner when the agreement is signed, with the signed PDF attached. Shows the pay button first when a payment link is included, then the create-password / log-in link.',
    subject: 'Your {{brand.companyName}} alarm monitoring agreement is signed — set up your account',
    body: [
      GREETING,
      p(
        'Thank you for signing your {{brand.companyName}} alarm monitoring agreement{{#if property.address}} for {{property.address}}{{/if}}. A copy of the signed agreement is attached to this email for your records.'
      ),
      AMOUNTS,
      '{{#if links.payNow}}',
      p(
        'Set up your monthly payment now. It takes a minute and no password is needed. Your first payment of <strong>{{pricing.total}}</strong> (including {{pricing.taxLabel}}) is charged when you complete it, then automatically on the same day each month.'
      ),
      '{{{button links.payNow "Set up your monthly payment"}}}',
      '{{#if flags.hasPassword}}',
      p('You can also log in to your homeowner account at any time to see your agreement, payments and receipts.'),
      '{{{button links.action "Log in to your account"}}}',
      '{{else}}',
      p('Then create a password for your homeowner account, where you can see your agreement, payments and receipts.'),
      '{{{button links.action "Create your password"}}}',
      ONE_TIME_LINK_NOTE,
      '{{/if}}',
      '{{else}}',
      '{{#if flags.hasPassword}}',
      p(
        'You already have a homeowner account. Log in with your email and password to see your agreement{{#if flags.awaitingPayment}} and set up your monthly payment{{/if}}.'
      ),
      '{{#if flags.awaitingPayment}}{{{button links.action "Log in and set up payment"}}}{{else}}{{{button links.action "Log in to your account"}}}{{/if}}',
      '{{else}}',
      p('Next, create a password for your homeowner account. You will use it to see your agreement, payments and receipts.'),
      '{{{button links.action "Create your password"}}}',
      ONE_TIME_LINK_NOTE,
      '{{/if}}',
      '{{#if flags.awaitingPayment}}{{#if pricing.total}}',
      p(
        '{{#if flags.hasPassword}}After you log in{{else}}Once your password is set{{/if}} you will be taken to our secure payment page. Your first payment of <strong>{{pricing.total}}</strong> (including {{pricing.taxLabel}}) is charged when you complete it, and then automatically on the same day each month.'
      ),
      '{{/if}}{{/if}}',
      '{{/if}}',
    ].join('\n'),
  },

  email_pay_link: {
    kind: 'email',
    name: 'Payment link',
    description: 'The one-click "set up your payment" email (personal link, no password needed). Sent on signing and whenever staff resend the link.',
    subject: 'Set up your {{brand.companyName}} monitoring payment',
    body: [
      GREETING,
      p(
        'Your {{brand.companyName}} alarm monitoring agreement{{#if property.address}} for {{property.address}}{{/if}} is signed. The last step is to set up your monthly payment. No password is needed: the button below opens our secure payment page.'
      ),
      AMOUNTS,
      '{{#if links.payNow}}{{{button links.payNow "Set up your monthly payment"}}}{{else}}{{{button links.pay "Set up your monthly payment"}}}{{/if}}',
      strongLine('What happens next'),
      list([
        'Your first payment of {{pricing.total}} (including {{pricing.taxLabel}}) is charged when you complete the page, then automatically on the same day each month.',
        // Payment does not start monitoring: staff confirm it by email once
        // the system is connected and tested (agreement, "When monitoring starts").
        '{{#if monitoring.started}}You get a receipt by email for each payment.{{else}}We connect your system to {{brand.monitoringCentreName}}, test it and email you when monitoring starts. You get a receipt by email for each payment.{{/if}}',
        'You set up your emergency contacts, disarm phrase and duress word in your homeowner account. Codes are never sent by email.',
      ]),
      small('This link is personal to you{{#if settings.payLinkTtlDays}} and expires in {{settings.payLinkTtlDays}} days{{/if}}. If it has expired, reply to this email and we will send a new one.'),
    ].join('\n'),
  },

  email_welcome_packet: {
    kind: 'email',
    name: 'Welcome packet',
    description:
      'Sent when the first monthly payment is received (Settings → Reminders & email hours, "Email the welcome packet when the first payment lands"), and whenever staff send the packet again. The welcome packet PDF is attached.',
    subject: 'Your {{brand.companyName}} welcome packet',
    body: [
      GREETING,
      p(
        'Welcome to {{sentence brand.companyName}} Your welcome packet is attached to this email: it explains how to use your system, what happens when an alarm goes off, how to avoid false alarms and who to call.'
      ),
      '{{#if account.number}}',
      p('Your monitoring account number is <strong>{{account.number}}</strong>. Have it ready when you call us.'),
      '{{/if}}',
      p('Your disarm phrase, duress word and emergency contacts are managed in your homeowner account, where you can review or change them at any time.'),
      '{{{button links.portal "Open your homeowner account"}}}',
      small(NO_CODES_BY_EMAIL),
    ].join('\n'),
  },

  email_payment_nudge: {
    kind: 'email',
    name: 'Payment setup reminder',
    description: 'Reminder sent while a signed agreement is still waiting for the monthly payment to be set up.',
    subject: 'One last step: set up your {{brand.companyName}} monitoring payment',
    body: [
      GREETING,
      p("Your {{brand.companyName}} alarm monitoring agreement is signed, but your monthly payment hasn't been set up yet."),
      AMOUNTS,
      p('It only takes a minute. Your first payment is charged when you finish, then monthly on the same day.'),
      '{{#if links.payNow}}{{{button links.payNow "Set up your payment"}}}{{else}}{{{button links.pay "Set up your payment"}}}{{/if}}',
      '{{#unless flags.setupDone}}',
      '{{#callout title="Next: set up your contacts and codes"}}Once your payment is set up, add your emergency contacts and choose your disarm phrase and duress word in your homeowner account.{{/callout}}',
      '{{/unless}}',
      small('Haven\'t created your password yet? Use "Forgot password" on the log-in page and we\'ll email you a new link.'),
    ].join('\n'),
  },

  email_upcoming_payment: {
    kind: 'email',
    name: 'Upcoming payment reminder',
    description: 'Sent a few days before each monthly charge (Settings → reminder days before).',
    subject: 'Upcoming {{brand.companyName}} monitoring payment{{#if billing.nextChargeDate}} on {{billing.nextChargeDate}}{{/if}}: {{pricing.total}}',
    body: [
      GREETING,
      p(
        "This is a reminder that we'll charge <strong>{{pricing.total}}</strong> ({{package.label}} {{pricing.unit}} + {{pricing.taxLabel}} {{pricing.tax}}) to {{#if billing.cardLast4}}your card ending in {{billing.cardLast4}}{{else}}your card on file{{/if}}{{#if billing.nextChargeDate}} on <strong>{{billing.nextChargeDate}}</strong>{{/if}}."
      ),
      '{{#facts}}',
      '{{{fact package.label pricing.unit}}}',
      '{{{fact pricing.taxHeading pricing.tax}}}',
      '{{{fact "Total per month" pricing.total bold=true}}}',
      '{{{fact "Charge date" billing.nextChargeDate}}}',
      '{{#if billing.cardLast4}}{{{fact "Card" billing.cardText}}}{{/if}}',
      '{{/facts}}',
      // The portal's Billing page has the "Update card" button and the
      // "Payment reminders" switch (client/src/portal/PortalBilling.jsx).
      // No Update card button when the card cannot be changed online for this
      // agreement (PortalBilling.jsx shows how to call instead): so the phone.
      p(`Nothing to do if your card is up to date. To change it, <a href="{{links.portalBilling}}">log in to your account</a> and choose Update card on the Billing page. If you do not see Update card, call us at ${PHONE}.`),
      small('To stop these reminders, turn off Payment reminders on the <a href="{{links.portalBilling}}">Billing page</a> of your homeowner account.'),
    ].join('\n'),
  },

  email_receipt: {
    kind: 'email',
    name: 'Receipt',
    description: 'Receipt for every paid monthly invoice.',
    subject: 'Receipt for your {{brand.companyName}} monitoring payment{{#if payment.number}} ({{payment.number}}){{/if}}',
    body: [
      GREETING,
      p('Thank you. We received your payment of <strong>{{payment.amountPaid}}</strong> for {{brand.companyName}} alarm monitoring.'),
      '{{#facts}}',
      '{{{fact "Invoice number" payment.number}}}',
      '{{{fact "Paid on" payment.paidOn}}}',
      '{{{fact "Service period" payment.period}}}',
      '{{{fact package.label payment.subtotal}}}',
      '{{{fact pricing.taxHeading payment.tax}}}',
      '{{{fact "Total" payment.total bold=true}}}',
      '{{#if flags.partialPayment}}{{{fact "Amount paid" payment.amountPaid}}}{{/if}}',
      '{{#if billing.cardLast4}}{{{fact "Card" billing.cardText}}}{{/if}}',
      '{{/facts}}',
      '{{#if payment.invoiceUrl}}',
      p('<a href="{{payment.invoiceUrl}}">View invoice</a>{{#if payment.pdfUrl}} &nbsp;|&nbsp; <a href="{{payment.pdfUrl}}">Download PDF</a>{{/if}}'),
      '{{/if}}',
      '{{#if pricing.taxNumber}}',
      small('{{pricing.taxLabel}} registration number: {{pricing.taxNumber}}'),
      '{{/if}}',
      small('All your receipts are also in your <a href="{{links.portal}}">homeowner account</a>.'),
    ].join('\n'),
  },

  email_payment_failed: {
    kind: 'email',
    name: 'Payment failed',
    description: 'Sent when a monthly charge fails, and again on the failed-payment reminder cadence while it stays unpaid.',
    subject: 'Action needed: your {{brand.companyName}} monitoring payment did not go through',
    body: [
      GREETING,
      p(
        "We couldn't process your {{brand.companyName}} alarm monitoring payment of <strong>{{payment.amountDue}}</strong>{{#if payment.number}} (invoice {{payment.number}}){{/if}}."
      ),
      '{{#if payment.failureReason}}',
      p('Reason given by the card issuer: {{payment.failureReason}}'),
      '{{/if}}',
      '{{#if payment.nextAttempt}}',
      p("We'll try again automatically on <strong>{{payment.nextAttempt}}</strong>. Updating your card before then avoids any interruption."),
      '{{else}}',
      p('Please update your card so we can collect the payment and keep your monitoring active.'),
      '{{/if}}',
      '{{{button links.portalBilling "Update your card"}}}',
      small(`If you do not see Update card on the Billing page, call us at ${PHONE}.`),
      '{{#if payment.invoiceUrl}}',
      small('You can also <a href="{{payment.invoiceUrl}}">pay this invoice online</a>. We never charge late fees.'),
      '{{/if}}',
    ].join('\n'),
  },

  email_card_expiring: {
    kind: 'email',
    name: 'Card expiring',
    description: 'Sent when the card on file expires before the next monthly charge.',
    subject: 'Your card on file expires before your next {{brand.companyName}} monitoring payment',
    body: [
      GREETING,
      p(
        'The {{#if billing.cardLast4}}card ending in {{billing.cardLast4}}{{else}}card on file{{/if}} for your {{brand.companyName}} alarm monitoring expires {{billing.cardExpiry}}{{#if billing.nextChargeDate}}, before your next payment on <strong>{{billing.nextChargeDate}}</strong>{{/if}}.'
      ),
      p("Please add your new card so your monitoring isn't interrupted."),
      '{{{button links.portalBilling "Update your card"}}}',
      small(`If you do not see Update card on the Billing page, call us at ${PHONE}.`),
    ].join('\n'),
  },

  email_password_reset: {
    kind: 'email',
    name: 'Password reset',
    description: 'Forgot-password email (1-hour link), also used to re-send a 7-day set-password link to an account that never had one.',
    subject: 'Reset your {{brand.companyName}} homeowner account password',
    body: [
      GREETING,
      p('We received a request to reset the password for your {{brand.companyName}} homeowner account.'),
      '{{{button links.action "Choose a new password"}}}',
      small(
        "This link can be used once and expires in {{#if flags.isInvite}}7 days{{else}}1 hour{{/if}}. If you didn't ask for this, you can ignore this email; your password won't change."
      ),
    ].join('\n'),
  },

  email_canceled: {
    kind: 'email',
    name: 'Cancellation',
    description:
      'The one cancellation email (§3.4): cancelled now, ending at the end of the paid period, or ended for a restart with a new agreement on its way. Worded for who ended it (the client or us), says what is still due and shows the refund when there is one. The internal reason is never included.',
    subject:
      '{{#if cancel.isRestart}}Your {{brand.companyName}} agreement has ended: a new agreement is on its way{{else}}{{#if cancel.scheduled}}Your {{brand.companyName}} alarm monitoring will end{{#if cancel.effectiveAt}} on {{cancel.effectiveAt}}{{/if}}{{else}}{{#if cancel.monitored}}Your {{brand.companyName}} alarm monitoring has been cancelled{{else}}Your {{brand.companyName}} monitoring agreement has been cancelled{{/if}}{{/if}}{{/if}}',
    body: [
      GREETING,
      '{{#if cancel.isRestart}}',
      p('Your agreement{{#if contract.number}} {{contract.number}}{{/if}} ended today; a new agreement is on its way to sign. We will email it to you shortly so you can review and sign it.'),
      p(`Until you sign the new agreement and set up payment, alarms from your system are not monitored under an agreement with us. If you have questions, call us at ${PHONE}.`),
      '{{else}}{{#if cancel.scheduled}}',
      '{{#if cancel.byCompany}}',
      p('We are ending your {{brand.companyName}} alarm monitoring agreement. Monitoring ends{{#if cancel.effectiveAt}} on <strong>{{cancel.effectiveAt}}</strong>{{else}} at the end of the current billing period{{/if}}.'),
      '{{else}}',
      p('As requested, your {{brand.companyName}} alarm monitoring will end{{#if cancel.effectiveAt}} on <strong>{{cancel.effectiveAt}}</strong>{{else}} at the end of the current billing period{{/if}}.'),
      '{{/if}}',
      '{{else}}',
      '{{#if cancel.byCompany}}',
      p('We have ended your {{brand.companyName}} alarm monitoring agreement{{#if cancel.effectiveAt}} as of <strong>{{cancel.effectiveAt}}</strong>{{/if}}.'),
      '{{else}}',
      p('Your {{brand.companyName}} {{#if cancel.monitored}}alarm monitoring{{else}}monitoring agreement{{/if}} has been cancelled{{#if cancel.effectiveAt}} as of <strong>{{cancel.effectiveAt}}</strong>{{/if}}.'),
      '{{/if}}',
      '{{/if}}{{/if}}',
      '{{#if cancel.chargeText}}',
      p('{{cancel.chargeText}}'),
      '{{/if}}',
      '{{#if cancel.refundText}}',
      p('{{cancel.refundText}}'),
      '{{/if}}',
      '{{#unless cancel.isRestart}}{{#if cancel.monitored}}',
      '{{#callout title="Your home will not be monitored"}}{{#if cancel.scheduled}}After {{#if cancel.effectiveAt}}{{cancel.effectiveAt}}{{else}}that date{{/if}}{{else}}From now on{{/if}}, alarms from your system are not monitored and we will not call police or fire services for you.{{/callout}}',
      '{{/if}}{{/unless}}',
      p('Your signed agreement and past receipts stay available in your <a href="{{links.portal}}">homeowner account</a>.'),
      '{{#unless cancel.isRestart}}',
      '{{#if cancel.byCompany}}',
      p(`If you have questions about this, reply to this email or call us at ${PHONE}.`),
      '{{else}}',
      p("If this is a mistake, or you'd like to restart monitoring, just reply to this email."),
      '{{/if}}',
      '{{/unless}}',
    ].join('\n'),
  },

  email_admin_alert: {
    kind: 'email',
    name: 'Internal alert',
    description:
      'Staff-only alert (declined envelope, missing package, failed payment, setup changes, portal requests …). Sent to the contracts inbox. Minimal alerts carry only the title, the account number and the link.',
    subject: '[{{brand.companyName}} monitoring] {{alert.title}}',
    body: [
      '<p style="margin:0 0 12px;font-size:17px;font-weight:bold;">{{alert.title}}</p>',
      '{{#if alert.minimal}}',
      '{{#if account.number}}' + p('Monitoring account {{account.number}}') + '{{/if}}',
      '{{else}}',
      '{{#if contract.number}}',
      p('Agreement {{contract.number}}{{#if property.address}}, {{property.address}}{{/if}}{{#if homeowner.name}}, {{homeowner.name}}{{/if}}'),
      '{{/if}}',
      '{{#if alert.lines}}',
      '<ul style="margin:0 0 16px;padding:0 0 0 22px;">{{#each alert.lines}}<li style="margin:0 0 6px;">{{this}}</li>{{/each}}</ul>',
      '{{/if}}',
      '{{/if}}',
      '{{#if links.contractAdmin}}{{{button links.contractAdmin "Open the contract"}}}{{/if}}',
      small('Automatic alert ({{alert.kind}}) from the alarm monitoring system.'),
    ].join('\n'),
  },

  email_sign_request: {
    kind: 'email',
    name: 'Signing request',
    description: 'Sent by the app to the signer whose turn it is, with their personal signing link (app delivery).',
    subject: 'Please review and sign your {{brand.companyName}} alarm monitoring agreement',
    body: [
      GREETING,
      p('{{brand.companyName}} has prepared your alarm monitoring agreement{{#if property.address}} for {{property.address}}{{/if}}. Please review it and sign online.'),
      '{{#facts}}',
      '{{{fact "Agreement" contract.number}}}',
      '{{{fact "Plan" plan.summary}}}',
      '{{/facts}}',
      '{{{button links.sign "Review and sign"}}}',
      p('Before you sign you will see the whole agreement, the price including {{pricing.taxLabel}} and every term. You can download a copy, ask us to correct anything, or decline.'),
      small('This link is personal to you{{#if sign.expiresAt}} and works until {{sign.expiresAt}}{{/if}}. Please do not forward this email.'),
    ].join('\n'),
  },

  email_sign_reminder: {
    kind: 'email',
    name: 'Signing reminder',
    description: 'Sent 2 and 5 days after a signer\'s turn began while they have not signed (Settings → signing reminders).',
    subject: 'Reminder: your {{brand.companyName}} alarm monitoring agreement is waiting for your signature',
    body: [
      GREETING,
      p('Your {{brand.companyName}} alarm monitoring agreement{{#if property.address}} for {{property.address}}{{/if}} is still waiting for your signature.'),
      '{{{button links.sign "Review and sign"}}}',
      p(`If you have a question about the agreement, or you do not want to go ahead, reply to this email or call us at ${PHONE}.`),
      small('This link is personal to you{{#if sign.expiresAt}} and works until {{sign.expiresAt}}{{/if}}. Please do not forward this email.'),
    ].join('\n'),
  },

  // Staff voided an agreement that was out for signing in the app ("Void the
  // agreement", or "Withdraw and start again"). No prices and no codes: it
  // only says the old link is dead and that a new agreement, if any, comes
  // in its own email.
  email_agreement_withdrawn: {
    kind: 'email',
    name: 'Agreement withdrawn',
    description:
      'Sent to the signers when staff void an agreement that was sent for signing, or withdraw it to start again. Says the signing link no longer works and that nothing is needed from them.',
    subject: 'The {{brand.companyName}} agreement we sent you for signing has been withdrawn',
    body: [
      GREETING,
      p(
        'The {{brand.companyName}} alarm monitoring agreement we sent you{{#if withdrawn.sentAt}} on {{withdrawn.sentAt}}{{/if}}{{#if property.address}} for {{property.address}}{{/if}} has been withdrawn. The signing link in our earlier email no longer works.'
      ),
      p('You do not need to do anything.'),
      '{{#if withdrawn.replaced}}',
      p('We are sending you a new agreement in a separate email. Please use the link in that email instead.'),
      '{{else}}',
      p('If we send you a new agreement, it comes in a separate email with its own signing link.'),
      '{{/if}}',
    ].join('\n'),
  },

  email_agreement_copy: {
    kind: 'email',
    name: 'Signed agreement copy',
    description: 'The signed agreement PDF, sent on its own when the welcome email cannot go out yet (your copy under the Consumer Protection Act, 2002).',
    subject: 'Your signed {{brand.companyName}} alarm monitoring agreement',
    body: [
      GREETING,
      p(
        'Thank you for signing. Your complete signed agreement{{#if contract.number}} ({{contract.number}}){{/if}} is attached to this email as a PDF. Please save it for your records: it sets out your plan, your price and your rights, including how to cancel.'
      ),
      p('We will email you separately about the next steps for your account.'),
    ].join('\n'),
  },

  email_setup_reminder: {
    kind: 'email',
    name: 'Setup reminder',
    description:
      'Reminds the homeowner to enter their emergency contacts and codes in the portal. Carries a fresh set-password link when they have no password yet (Settings → setup reminders).',
    subject: 'Set up your emergency contacts and codes for {{brand.companyName}} monitoring',
    body: [
      GREETING,
      p(
        'To finish setting up your alarm monitoring{{#if property.address}} at {{property.address}}{{/if}}, please add your emergency contacts and choose your codes in your homeowner account. It takes about five minutes.'
      ),
      list([
        'Up to {{limits.maxContacts}} emergency contacts, in the order we should call them',
        'A disarm phrase that you give the monitoring centre when they call',
        'A duress word, used only if someone forces you to cancel an alarm',
        // Lot clients, and custom clients whose panel we program (client.pinsRequired).
        { if: 'client.pinsRequired', text: 'A 4-digit keypad PIN for each person who uses the alarm, and a duress PIN' },
      ]),
      '{{#if flags.hasPassword}}',
      '{{{button links.setup "Set up contacts and codes"}}}',
      '{{else}}',
      p('First create a password for your homeowner account; you then go straight to the setup page.'),
      '{{{button links.action "Create your password"}}}',
      ONE_TIME_LINK_NOTE,
      '{{/if}}',
      small(`Until you finish, the monitoring centre calls the phone numbers on your account. ${NO_CODES_BY_EMAIL}`),
    ].join('\n'),
  },

  email_setup_received: {
    kind: 'email',
    name: 'Setup received',
    description: 'Confirms that the contacts and codes were submitted (or confirmed); when staff entered them, invites the homeowner to review them.',
    subject: '{{#if submission.enteredByStaff}}Please review your monitoring contacts and codes{{else}}We received your monitoring contacts and codes{{/if}}',
    body: [
      GREETING,
      '{{#if submission.enteredByStaff}}',
      p('Our team has entered your emergency contacts and codes for your alarm monitoring{{#if property.address}} at {{property.address}}{{/if}}. Please log in to your homeowner account and check that everything is correct.'),
      '{{{button links.setup "Review contacts and codes"}}}',
      '{{else}}',
      p('Thank you. {{#if submission.confirmed}}You confirmed your emergency contacts and codes{{else}}We received your emergency contacts and codes{{/if}}{{#if submission.at}} on {{submission.at}}{{/if}}. We pass them to the monitoring centre and let you know if anything is missing.'),
      '{{/if}}',
      small(`${NO_CODES_BY_EMAIL} You can review or change them at any time in your <a href="{{links.portal}}">homeowner account</a>.`),
    ].join('\n'),
  },

  email_request_received: {
    kind: 'email',
    name: 'Request received',
    description: 'Confirms a message sent from the homeowner portal ("Send us a message").',
    subject: 'We received your request{{#if request.label}}: {{request.label}}{{/if}}',
    body: [
      GREETING,
      p('Thank you. We received your request{{#if request.label}} ({{request.label}}){{/if}} and will get back to you{{#if brand.officeHours}} during our office hours ({{brand.officeHours}}){{else}} soon{{/if}}.'),
      p(`If it is urgent, call us at ${PHONE}. In an emergency, call {{brand.emergencyNumber}}.`),
      small('Never send your disarm phrase or codes by email or in a portal message.'),
    ].join('\n'),
  },

  email_cancel_requested: {
    kind: 'email',
    name: 'Cancellation request received',
    description:
      'Confirms a "Cancel my service" request made in the homeowner portal: when it ends (today, or the end of the paid period), the refund the client can expect and what is still due. Staff then complete the cancellation.',
    subject: 'We received your request to cancel your {{brand.companyName}} monitoring',
    body: [
      GREETING,
      p('We received your request{{#if request.requestedAt}} on {{request.requestedAt}}{{/if}} to cancel your {{brand.companyName}} alarm monitoring{{#if property.address}} at {{property.address}}{{/if}}.'),
      '{{#facts}}',
      '{{#if request.monitored}}{{{fact "Monitoring ends" request.endsText bold=true}}}{{else}}{{{fact "Your agreement ends" request.endsText bold=true}}}{{/if}}',
      '{{{fact "Refund" request.refundRule}}}',
      '{{#if request.chargeText}}{{{fact "Payments" request.chargeText}}}{{/if}}',
      '{{/facts}}',
      '{{#if request.monitored}}',
      '{{#callout title="Your home will not be monitored"}}{{#if request.isToday}}From now on{{else}}After {{#if request.effectiveAt}}{{request.effectiveAt}}{{else}}your cancellation takes effect{{/if}}{{/if}}, alarms from your system are not monitored and we will not call police or fire services for you.{{/callout}}',
      '{{/if}}',
      '{{#if request.isToday}}',
      p(`We will confirm by email once the cancellation is complete. If this was a mistake, call us right away at ${PHONE}.`),
      '{{else}}',
      p(`We will confirm by email once the cancellation is complete. If you change your mind, reply to this email or call us at ${PHONE} before that date.`),
      '{{/if}}',
    ].join('\n'),
  },

  email_monitoring_started: {
    kind: 'email',
    name: 'Monitoring started',
    description: 'Sent when staff mark monitoring as live for the contract.',
    subject: 'Your {{brand.companyName}} alarm monitoring is now live',
    body: [
      GREETING,
      p('Good news: {{brand.monitoringCentreName}} is now monitoring your alarm system{{#if property.address}} at {{property.address}}{{/if}}, 24 hours a day.'),
      '{{#facts}}',
      '{{{fact "Monitoring since" monitoring.startedAt bold=true}}}',
      '{{{fact "Monitoring account" account.number}}}',
      '{{{fact "Monitoring centre" brand.monitoringCentreName}}}',
      '{{{fact "Monitoring centre phone" brand.monitoringCentrePhone}}}',
      '{{/facts}}',
      '{{#callout title="Test your system every month"}}Call us first so we can put your system on test, then set off the alarm and confirm the signal was received.{{/callout}}',
      '{{{button links.portal "Open your homeowner account"}}}',
    ].join('\n'),
  },

  email_payment_action: {
    kind: 'email',
    name: 'Payment needs your confirmation',
    description: 'Sent when the bank asks the homeowner to confirm a monthly payment (for example 3D Secure). Follows the failed-payment email switch.',
    subject: 'Action needed: confirm your {{brand.companyName}} monitoring payment',
    body: [
      GREETING,
      p('Your bank needs you to confirm your {{brand.companyName}} alarm monitoring payment{{#if payment.actionAmount}} of <strong>{{payment.actionAmount}}</strong>{{/if}} before it can go through.'),
      '{{#if payment.dueOn}}' + p('Please confirm it by <strong>{{payment.dueOn}}</strong> to keep your monitoring active.') + '{{/if}}',
      '{{#if links.invoice}}{{{button links.invoice "Confirm the payment"}}}{{else}}{{{button links.portal "Confirm the payment"}}}{{/if}}',
      small('The confirmation happens on your bank\'s secure page. We never ask for your card number by email.'),
    ].join('\n'),
  },

  email_security_notice: {
    kind: 'email',
    name: 'Security notice',
    description: 'Sent to every portal user of the contract when codes, contacts or the password change, and on "sign out everywhere". Never includes the values.',
    subject: 'Security notice for your {{brand.companyName}} homeowner account',
    body: [
      GREETING,
      // security.at ends in "a.m." or "p.m." (templates.fmtDateTime), which closes the sentence.
      p('{{security.whatText}}{{#if security.at}} on {{security.at}}{{else}}.{{/if}}'),
      p(`If this was you, there is nothing to do. If it was not you, call us right away at ${PHONE} and change your password.`),
      '{{{button links.portal "Open your homeowner account"}}}',
      small(NO_CODES_BY_EMAIL),
    ].join('\n'),
  },
});

const TEMPLATE_KEYS = Object.freeze(Object.keys(DEFAULTS));
const PDF_TEMPLATE_KEYS = Object.freeze(TEMPLATE_KEYS.filter((k) => DEFAULTS[k].kind === 'pdf'));
const EMAIL_TEMPLATE_KEYS = Object.freeze(TEMPLATE_KEYS.filter((k) => DEFAULTS[k].kind === 'email'));

function isTemplateKey(key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(DEFAULTS, key);
}

// 'email_welcome' → 'welcome' (the emails.js kind); null for PDF keys.
function emailKindOf(key) {
  return isTemplateKey(key) && DEFAULTS[key].kind === 'email' ? key.replace(/^email_/, '') : null;
}

// The editable fields of a template (what PUT accepts, what history keeps).
const EDITABLE_FIELDS = Object.freeze(['subject', 'title', 'subtitle', 'headerNote', 'cover', 'body']);

// A full template object for a key, straight from the defaults (pure).
function defaultTemplate(key) {
  if (!isTemplateKey(key)) return null;
  const d = DEFAULTS[key];
  return {
    key,
    kind: d.kind,
    name: d.name,
    description: d.description || '',
    subject: d.subject || '',
    title: d.title || '',
    subtitle: d.subtitle || '',
    headerNote: d.headerNote || '',
    cover: Boolean(d.cover),
    body: d.body || '',
    enabled: true,
    version: 1,
    updatedAt: null,
    updatedBy: '',
    isDefault: true,
    stored: false,
    history: [],
  };
}

/**
 * sha256 of a template's editable content (pure): the fields in
 * EDITABLE_FIELDS order, line endings normalised and trimmed, cover as 1/0.
 * Two templates with the same fingerprint print the same thing.
 */
function templateFingerprint(t) {
  const parts = EDITABLE_FIELDS.map((f) => (f === 'cover' ? (t && t[f] ? '1' : '0') : String((t && t[f]) || '').replace(/\r\n?/g, '\n').trim()));
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Fingerprints of every default this file has shipped before (§6.4). A stored
// template still equal to one of them was never edited by a person, so
// templates.upgradeDefaults() replaces it with today's default (as a new
// version, author 'system-upgrade'); anything else only gets the "update
// available" banner. The agreement is listed for the banner but never
// replaced automatically.
const LEGACY_FINGERPRINTS = Object.freeze({
  // design v2 (December 2026); then the v3 texts from before the
  // emails-and-documents fixes (monitoring starts only when we confirm it,
  // Billing page links, office hours, the plan line, PIN-free custom code
  // sheets), which reached test databases only
  agreement: Object.freeze([
    '860919157a15d653c8f1b906c2777ce6f9a6d44befcdbc4235375bb85959b252',
    'a5756c048b31c551adc98a9662b3145217e40f3ac4551a0ecea0389397278244',
  ]),
  code_sheet: Object.freeze([
    'e373554bf5edcd6ccfae9b948083bcc373fd0aaedfe7b72f4638137de45e8218',
    '89347bb56b7838133538d40a9eb511bfa9c23811829a8dca5ec2a15c92c30d02',
  ]),
  welcome_packet: Object.freeze([
    '7fc4bc2dc5e7950b36e8905ba24eb26ec5a606f215ecc9b4e131a557d69ff279',
    'c7e6cf8848a11540656d36bd03085f362400ecf33c66c52d7187100f0338c873',
    // v3 before "disarm phrase" throughout (the operator's "passcode" named once) and the PIN step
    '47b5eb2b255146a8bebedf0a9ca9a97e000544ded8b59a2f652cfbb23721741c',
  ]),
  email_welcome: Object.freeze(['c9c71c82ea9e9ec68fdc1f87b0d1936782782a47f4b0d21ca9bcac63cae3ec5f']),
  email_pay_link: Object.freeze([
    '2ab8e8a746fcc2571679c111993d79d2bd4bbcdb0fd9aea4d01b8b0da8b11f55',
    'd441832a54235ab48f5274a0ffe2712d912b24c24b5be715c2c9f9d27429a47b',
    // v3 before "disarm phrase" (was "passcode")
    '889e0b304e396005eaeee26f9367b7e06f34fdc394aed5511151bc6c34176271',
  ]),
  email_welcome_packet: Object.freeze([
    '30b59c37d5b65924632a65b20baad71c6f879afe87dae40fb7bbcf28900f5fa0',
    'f9da6f36ea20e0c37435a903e2eb6afb30a1d02478fe42fe550aecae60ed5274',
    // v3 before "disarm phrase" (was "passcode")
    'd823529133b910029b26d84b73d126263f8dfc35fde015356d7576bf942cb5c9',
  ]),
  email_payment_nudge: Object.freeze([
    'bf5891c1c095dddfcee3caa44e0f294b9d1abc6f114146fba10a024d8362f5e4',
    'bfa1d8693eb0cf2b59833660407d58b20b1070b19a2bb42684b482a6fd192fcf',
    // v3 before "disarm phrase" (was "passcode")
    'ea54ee2d323f63141475b786babc7c43848850d33cffb7f5d9fa08815f8e8352',
  ]),
  email_upcoming_payment: Object.freeze([
    'fd46e1f1448f09f9b0cfa1fe951e4e651fac4216f07e6f8aff056e6576aa4e1a',
    '32dd61cec17f1a2fd7eaa2b55942fb7c6a9689ca0d289f048ddaa3587908e564',
    // v3 before the "call us" line for clients who do not see Update card
    '22939f69800cdc1b295fd53ca9d5550536603058b037f76168fdfd8c95240979',
  ]),
  email_receipt: Object.freeze(['2e6cf44aad2ef73f02ff9e65f68b3fa4aa1e8ed7142a7c7cbd40a4d29fe22979']),
  email_payment_failed: Object.freeze([
    'f4586b56818eac49053a35f3acd611f639439d20a251c0474d37fa82e92c5fad',
    'e70d22b09c10fd940add178af89418998f0b0921e4de2e615f76bffda06e8be2',
    // v3 before the "call us" line for clients who do not see Update card
    '8c39cef3d58f217a012280f365afcf8a03201ebe096f06b765644ecc41e90cb5',
  ]),
  email_card_expiring: Object.freeze([
    '8450b7951b4023bb64130a7fa66f7b932e13e9faba22735acd57ca40a07f8939',
    '2ef480f875f1cd23240240ef80ee6b2d7cf0666981472653924bd3d1138ce2e8',
    // v3 before the "call us" line for clients who do not see Update card
    'bfce35e7f53efc6e9a2b8717dd11f78547315ae4e440175eaeccc0dfde6ef574',
  ]),
  email_password_reset: Object.freeze(['e40f8e5036b8f7ece9db439167d29fa52c6555c4f213e81b5943686f99531d2f']),
  email_canceled: Object.freeze([
    '9b885c8b6221e5ba954659a83ee15d8b3a67cad39676fc6a1b01772d453f1763',
    // v3 before the cancel fixes (no company / overdue / never-monitored wording)
    'e1176e049faee5fa489edf01049694c490dbc124d3d0d3b5c222e6a986169d8d',
  ]),
  // v3 before "disarm phrase" (was "passcode") and, in the setup reminder,
  // the keypad PIN line for a client whose PINs we hold
  email_setup_reminder: Object.freeze(['30aee07e8a3bf050f25d918d967150ab66f490635f8e576311eed7d0969596d8']),
  email_request_received: Object.freeze(['d21e943ec2aba15cdc004e3ff5d87ab569edd408c2b038b7aa1f3f7d1da7d10a']),
  // v3 before the cancel fixes (no statutory refund, no "today" wording)
  email_cancel_requested: Object.freeze(['d8f364a0834a46ac8a3db5f74c29cd4d1bff84aa2145f31119ed8ccaa226f90f']),
  email_admin_alert: Object.freeze(['07fc52a9910567ca5c7509679d50e752d0d4b3a7d1c6904c165659be4d852dda']),
  // v3 before times printed as "10:05 a.m." (which ends the sentence itself)
  email_security_notice: Object.freeze(['319c706e6677b6cdbb2d1fbc134849df182fec09f3a01eadf84eb36e0f582799']),
});

module.exports = {
  BRAND_DEFAULTS,
  DEFAULTS,
  TEMPLATE_KEYS,
  PDF_TEMPLATE_KEYS,
  EMAIL_TEMPLATE_KEYS,
  EDITABLE_FIELDS,
  AGREEMENT_PARTIALS,
  REQUIRED_AGREEMENT_BLOCKS,
  STATUTORY_STATEMENT,
  EQUIPMENT_TEXT,
  EQUIPMENT_PRICE_NOTE,
  CUSTOM_EQUIPMENT_TEXT,
  FALSE_ALARM_FEE_TEXT,
  EMAIL_FORBIDDEN_PATHS,
  LEGACY_FINGERPRINTS,
  templateFingerprint,
  normalizeColor,
  hexToRgb,
  rgbToHex,
  mix,
  luminance,
  contrastRatio,
  accentOn,
  textOn,
  linkColorFor,
  logoInk,
  logoNeedsPlate,
  PLATE_COLOR,
  cleanCertification,
  resolveBrand,
  isTemplateKey,
  emailKindOf,
  defaultTemplate,
};
