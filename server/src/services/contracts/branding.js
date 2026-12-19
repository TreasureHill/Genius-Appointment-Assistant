// Branding for the monitoring product (Apex Surveillance by default): the
// company name, contact details, colours and logo that every PDF, contract
// email and the homeowner portal use. Settings → Branding edits
// Setting.alarm.brand; blanks there mean "use the default", so brandFor()
// always returns a complete object (nothing undefined, nothing blank unless the
// default is blank).
//
// Pure helpers (DEFAULT_BRAND, brandFor, validateBrandInput, logoUrl) plus two
// tiny loaders for the logo bytes: the uploaded BrandAsset 'logo' or the
// bundled server/src/assets/apex-logo.png, cached for 60 s. No network; the DB
// is only touched when mongoose is connected (tests get the bundled file).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOGO_PATH = path.resolve(__dirname, '../../assets/apex-logo.png');
const LOGO_ASSET_KEY = 'logo';
const LOGO_CACHE_MS = 60 * 1000;
const PUBLIC_LOGO_PATH = '/api/brand/logo';

// Mirrors the Setting.alarm.brand schema defaults (models/Setting.js).
const DEFAULT_BRAND = Object.freeze({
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
  // The monitoring centre's own line (the agreement names who answers the
  // alarms, the code sheet and welcome packet print the number). Blank = the
  // company phone is used wherever a number must be printed.
  monitoringCentrePhone: '',
  monitoringCentrePhoneDigits: '',
  // "Monday to Friday, 9 am to 5 pm" for the contact card and the footers.
  officeHours: '',
});

// Fields Settings → Branding may edit (logoAsset is set by the logo upload).
const EDITABLE_FIELDS = Object.freeze(Object.keys(DEFAULT_BRAND).filter((k) => k !== 'logoAsset'));
const COLOR_FIELDS = Object.freeze(['primaryColor', 'darkColor']);
const DIGIT_FIELDS = Object.freeze(['phoneDigits', 'monitoringCentrePhoneDigits']);
const MAX_LEN = 120;
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const HEX6_RE = /^#[0-9a-f]{6}$/i;
const HEX3_RE = /^#[0-9a-f]{3}$/i;

const str = (v, max = MAX_LEN) => String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, max);
const plain = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v);

// Letters on a phone keypad → digits, for vanity numbers ("APEX" → 2739).
const KEYPAD = { a: 2, b: 2, c: 2, d: 3, e: 3, f: 3, g: 4, h: 4, i: 4, j: 5, k: 5, l: 5, m: 6, n: 6, o: 6, p: 7, q: 7, r: 7, s: 7, t: 8, u: 8, v: 8, w: 9, x: 9, y: 9, z: 9 };

/**
 * Dialable digits for a display phone number. "1-844-420-APEX (2739)" →
 * "18444202739" (the digits alone already spell the number); "1-844-420-APEX"
 * → "18444202739" (letters mapped); a leading "+" is dropped.
 */
function phoneDigitsFrom(phone) {
  const s = String(phone || '');
  const digitsOnly = s.replace(/\D+/g, '');
  if (digitsOnly.length >= 10) return digitsOnly;
  const mapped = s
    .toLowerCase()
    .split('')
    .map((ch) => (/[0-9]/.test(ch) ? ch : KEYPAD[ch] != null ? String(KEYPAD[ch]) : ''))
    .join('');
  return mapped.length >= 10 ? mapped : digitsOnly;
}

/** "apexsurveillance.com" → "https://apexsurveillance.com" (already-absolute URLs untouched). */
function websiteUrl(website) {
  const w = str(website);
  if (!w) return '';
  return /^https?:\/\//i.test(w) ? w : `https://${w}`;
}

// The stored brand group from whatever the caller has: a Setting document, a
// lean setting, `{ alarm: { brand } }`, `{ brand }` or a bare brand object.
function rawBrandOf(setting) {
  const s = plain(setting);
  if (!s || typeof s !== 'object') return {};
  const alarm = plain(s.alarm);
  if (alarm && typeof alarm === 'object' && 'brand' in alarm) return plain(alarm.brand) || {};
  if (s.brand && typeof s.brand === 'object') return plain(s.brand) || {};
  return s;
}

/**
 * Complete brand object: defaults overridden by the non-blank stored fields,
 * phoneDigits derived from the phone when blank, plus the derived helpers
 * phoneHref ("tel:+1…"), websiteUrl and monitoringCentrePhoneHref (blank
 * when no monitoring centre phone is set). Pure.
 */
function brandFor(setting) {
  const raw = rawBrandOf(setting);
  const brand = { ...DEFAULT_BRAND };
  for (const k of Object.keys(DEFAULT_BRAND)) {
    const v = raw[k];
    if (v == null) continue;
    const clean = str(v, k === 'address' ? 200 : MAX_LEN);
    if (clean) brand[k] = clean;
  }
  // A custom phone must not keep the Apex digits: a hydrated Setting always
  // carries the schema default phoneDigits, so the default counts as "not set"
  // once the phone differs from the default phone.
  const phoneChanged = brand.phone !== DEFAULT_BRAND.phone;
  const explicitDigits = str(raw.phoneDigits).replace(/\D+/g, '');
  const digitsAreDefault = explicitDigits === DEFAULT_BRAND.phoneDigits;
  if (explicitDigits && !(digitsAreDefault && phoneChanged)) brand.phoneDigits = explicitDigits;
  else brand.phoneDigits = phoneDigitsFrom(brand.phone) || DEFAULT_BRAND.phoneDigits;
  brand.phoneHref = brand.phoneDigits ? `tel:+${brand.phoneDigits}` : '';
  brand.websiteUrl = websiteUrl(brand.website);
  // The centre's digits follow its own phone (no default to go stale).
  if (brand.monitoringCentrePhone && !brand.monitoringCentrePhoneDigits) {
    brand.monitoringCentrePhoneDigits = phoneDigitsFrom(brand.monitoringCentrePhone);
  } else if (brand.monitoringCentrePhoneDigits) {
    brand.monitoringCentrePhoneDigits = brand.monitoringCentrePhoneDigits.replace(/\D+/g, '');
  }
  brand.monitoringCentrePhoneHref = brand.monitoringCentrePhone && brand.monitoringCentrePhoneDigits ? `tel:+${brand.monitoringCentrePhoneDigits}` : '';
  return brand;
}

/**
 * Clean + validate a Settings → Branding body (pure). Only known fields are
 * returned, only those present in the body; blank = back to the default.
 * Colours must be #rrggbb (#rgb is expanded), the email must be valid, every
 * value is one line of ≤ 120 chars (address ≤ 200). phoneDigits and
 * monitoringCentrePhoneDigits, when given, must be 7–15 digits.
 * @returns {{ brand: object, problems: Array<{field: string, message: string}> }}
 */
function validateBrandInput(body) {
  const problems = [];
  const brand = {};
  const b = plain(body);
  if (!b || typeof b !== 'object' || Array.isArray(b)) {
    return { brand, problems: [{ field: 'brand', message: 'Send the brand fields as an object' }] };
  }
  for (const k of EDITABLE_FIELDS) {
    if (!(k in b) || b[k] === undefined) continue;
    const v = b[k];
    if (v !== null && typeof v !== 'string' && typeof v !== 'number') {
      problems.push({ field: k, message: `${k} must be text` });
      continue;
    }
    const max = k === 'address' ? 200 : MAX_LEN;
    const raw = v == null ? '' : String(v);
    if (raw.replace(/[\r\n\t]+/g, ' ').trim().length > max) {
      problems.push({ field: k, message: `${k} must be at most ${max} characters` });
      continue;
    }
    let clean = str(raw, max);
    if (COLOR_FIELDS.includes(k) && clean) {
      if (HEX3_RE.test(clean)) clean = `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`;
      if (!HEX6_RE.test(clean)) {
        problems.push({ field: k, message: `${k} must be a hex colour like #F5A800` });
        continue;
      }
      clean = clean.toUpperCase();
    }
    if (k === 'email' && clean && !EMAIL_RE.test(clean)) {
      problems.push({ field: k, message: `"${clean}" is not a valid email` });
      continue;
    }
    if (k === 'website' && clean && /\s/.test(clean)) {
      problems.push({ field: k, message: 'Website must not contain spaces' });
      continue;
    }
    if (DIGIT_FIELDS.includes(k) && clean) {
      clean = clean.replace(/\D+/g, '');
      if (clean.length < 7 || clean.length > 15) {
        problems.push({ field: k, message: 'Phone digits must be 7–15 digits' });
        continue;
      }
    }
    if (k === 'emergencyNumber' && clean && !/^[0-9+()\- ]{3,20}$/.test(clean)) {
      problems.push({ field: k, message: 'Emergency number must be digits (e.g. 911)' });
      continue;
    }
    brand[k] = clean;
  }
  return { brand, problems };
}

/** Public URL of the current logo; `version` (e.g. a sha prefix) busts browser caches after an upload. */
function logoUrl({ version = '' } = {}) {
  const v = String(version || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 32);
  return v ? `${PUBLIC_LOGO_PATH}?v=${v}` : PUBLIC_LOGO_PATH;
}

// ---------------------------------------------------------------------------
// Logo bytes
// ---------------------------------------------------------------------------

let bundled = null; // { buffer, contentType, sha256, source }
let cache = null; // { at, logo }

function bundledLogo() {
  if (bundled) return bundled;
  const buffer = fs.readFileSync(LOGO_PATH);
  bundled = { buffer, contentType: 'image/png', sha256: crypto.createHash('sha256').update(buffer).digest('hex'), source: 'bundled' };
  return bundled;
}

/**
 * The stored bytes as a Buffer, whatever shape the driver hands back: a
 * Buffer / MongooseBuffer (hydrated doc), a plain Uint8Array view (lean read),
 * or a bson Binary whose `.buffer` is a Uint8Array VIEW over a larger backing
 * store (the whole BSON response) and whose `position` is the real length.
 * Views are copied by offset + length — never Buffer.from(view.buffer), which
 * would return the entire backing store. null for anything else.
 */
function toBuffer(d) {
  if (!d) return null;
  if (Buffer.isBuffer(d)) return d;
  if (d instanceof Uint8Array) return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  const u8 = d.buffer;
  if (u8 instanceof Uint8Array) {
    const len = Number.isInteger(d.position) && d.position >= 0 && d.position <= u8.byteLength ? d.position : u8.byteLength;
    return Buffer.from(u8.buffer, u8.byteOffset, len);
  }
  return null;
}

/**
 * The current logo: `{ buffer, contentType, sha256, source: 'asset'|'bundled' }`.
 * The uploaded BrandAsset 'logo' when the DB is connected and has one, else
 * the bundled PNG. Cached 60 s; never throws (falls back to the bundled file).
 */
async function getLogo({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < LOGO_CACHE_MS) return cache.logo;
  let logo = null;
  try {
    const mongoose = require('mongoose');
    if (mongoose.connection && mongoose.connection.readyState === 1) {
      const BrandAsset = require('../../models/BrandAsset');
      const row = await BrandAsset.findOne({ key: LOGO_ASSET_KEY });
      const buffer = row ? toBuffer(row.data) : null;
      if (buffer && buffer.length) {
        logo = {
          buffer,
          contentType: row.contentType || 'image/png',
          sha256: row.sha256 || crypto.createHash('sha256').update(buffer).digest('hex'),
          source: 'asset',
        };
      }
    }
  } catch (err) {
    console.warn('[branding] could not read the uploaded logo, using the bundled one:', err.message);
  }
  if (!logo) logo = bundledLogo();
  cache = { at: Date.now(), logo };
  return logo;
}

/** @returns {Promise<Buffer>} the current logo's bytes (PDF renderers). */
async function getLogoBuffer(opts) {
  return (await getLogo(opts)).buffer;
}

/** Call after a logo upload / delete so the next read sees it. */
function invalidateLogoCache() {
  cache = null;
}

module.exports = {
  DEFAULT_BRAND,
  EDITABLE_FIELDS,
  LOGO_PATH,
  LOGO_ASSET_KEY,
  PUBLIC_LOGO_PATH,
  brandFor,
  validateBrandInput,
  phoneDigitsFrom,
  websiteUrl,
  logoUrl,
  getLogo,
  getLogoBuffer,
  invalidateLogoCache,
  toBuffer,
};
