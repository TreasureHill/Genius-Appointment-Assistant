// Formatting for the homeowner portal (pure; no React). Money arrives from
// the server in cents and is only formatted here, never recomputed: the plan
// line is unitCents + taxCents = totalCents exactly as the server sent them.
// Dates are shown in the business time zone (GET /api/portal/me → timezone,
// Toronto), through the shared helpers in fmt.js and time.js; times use the
// Canadian "a.m." / "p.m." style.
import { fmtDay, fmtDayIn, formatTaxRate } from '../components/contracts/fmt.js';
import { isValidTimezone } from '../time.js';

const cad = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' });

/** 3728 → "$37.28"; '' for a missing amount. */
export function money(cents) {
  if (cents == null || cents === '' || !Number.isFinite(Number(cents))) return '';
  return cad.format(Number(cents) / 100);
}

/** 1300 → "13%". */
export function taxRate(bps) {
  return bps == null ? '' : formatTaxRate(bps);
}

const zone = (tz) => (isValidTimezone(tz) ? tz : 'America/Toronto');
const toDate = (d) => {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** An instant as "Dec 9, 2026" in the business time zone. */
export function dateShort(d, tz) {
  return toDate(d) ? fmtDayIn(d, zone(tz)) : '';
}

/** An instant as "December 9, 2026" (sentences, headings). */
export function dateLong(d, tz) {
  const date = toDate(d);
  if (!date) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone(tz), month: 'long', day: 'numeric', year: 'numeric' }).format(date);
}

/** A date-only value (stored at 12:00 UTC, e.g. the installation day) as "Nov 5, 2026". */
export function dayOnly(d) {
  return toDate(d) ? fmtDay(d) : '';
}

/**
 * The day of the month an instant falls on in the business time zone, as an
 * ordinal: "17th". Monthly payments repeat on this day.
 */
export function dayOrdinalOf(d, tz) {
  const date = toDate(d);
  if (!date) return '';
  const n = Number(new Intl.DateTimeFormat('en-CA', { timeZone: zone(tz), day: 'numeric' }).format(date));
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
  return `${n}${suffix}`;
}

/** "7:40 p.m." in the business time zone. */
export function timeOf(d, tz) {
  const date = toDate(d);
  if (!date) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone(tz), hour: 'numeric', minute: '2-digit' }).format(date);
}

/** "Dec 9, 2026 at 7:40 p.m." */
export function dateTime(d, tz) {
  const date = toDate(d);
  if (!date) return '';
  return `${dateShort(date, tz)} at ${timeOf(date, tz)}`;
}

/** The ISO string for a <time dateTime> attribute ('' when missing). */
export function isoOf(d) {
  const date = toDate(d);
  return date ? date.toISOString() : '';
}

/**
 * End a sentence with one period: "… at 7:40 p.m." never becomes "p.m..".
 * @param {string} text
 */
export function sentence(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/** "Jane Example" → "Jane". */
export function firstName(name) {
  const n = String(name || '').trim();
  return n ? n.split(/\s+/)[0] : '';
}

/** "Jane Example" → "JE"; "jane@example.com" → "J". */
export function initials(name, email) {
  const n = String(name || '').trim();
  if (n) {
    const parts = n.split(/\s+/).filter(Boolean);
    return (parts[0].charAt(0) + (parts.length > 1 ? parts[parts.length - 1].charAt(0) : '')).toUpperCase();
  }
  return String(email || '?').charAt(0).toUpperCase();
}

const CARD_BRANDS = { visa: 'Visa', mastercard: 'Mastercard', amex: 'American Express', discover: 'Discover', jcb: 'JCB', diners: 'Diners Club', unionpay: 'UnionPay', interac: 'Interac' };
/** Stripe's card brand key → "Visa". */
export function cardBrand(brand) {
  const b = String(brand || '').toLowerCase();
  return CARD_BRANDS[b] || (b ? b.charAt(0).toUpperCase() + b.slice(1) : 'Card');
}

/** "01/2028" from a card's expiry month and year. */
export function cardExpiry(card) {
  if (!card || !card.expMonth || !card.expYear) return '';
  return `${String(card.expMonth).padStart(2, '0')}/${card.expYear}`;
}

/**
 * Keeps "9 a.m." and "5 p.m." on one line (no-break space between the number
 * and a.m./p.m.), for office hours and other times in running text.
 */
export function keepTimesTogether(text) {
  return String(text || '').replace(/(\d) ([ap]\.m\.)/g, '$1\u00a0$2');
}

/**
 * A tel: link for a phone number. Ten digits get +1 (North America); 911 and
 * other short numbers are dialled as they are. '' when there are no digits.
 * @param {string} digitsOrPhone "4165550199", "416-555-0199" or "911"
 */
export function telHref(digitsOrPhone) {
  const d = String(digitsOrPhone || '').replace(/[^\d+]/g, '');
  if (!d) return '';
  if (d.startsWith('+')) return `tel:${d}`;
  if (d.length === 10) return `tel:+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `tel:+${d}`;
  return `tel:${d}`;
}

/** "14 Tailspin Crescent, Markham" for a contract's property, else its label. */
export function addressLine(c) {
  const p = (c && c.property) || {};
  const street = String(p.address || '').trim();
  const city = String(p.city || '').trim();
  if (street) return city && !street.toLowerCase().includes(city.toLowerCase()) ? `${street}, ${city}` : street;
  return String((c && c.propertyLabel) || '').trim();
}

/** "46 KB" */
export function fileSize(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** "15 minutes" for a retryAfter in seconds. */
export function waitFor(seconds) {
  const s = Math.max(1, Math.ceil(Number(seconds) || 0));
  if (s < 60) return `${s} ${s === 1 ? 'second' : 'seconds'}`;
  const m = Math.ceil(s / 60);
  return `${m} ${m === 1 ? 'minute' : 'minutes'}`;
}

// What a homeowner reads for an agreement's status, with a tone for the pill
// (the pill always shows the words too, never the colour alone).
const STATUS = Object.freeze({
  sent: { label: 'Awaiting signature', tone: 'brand', icon: 'pen' },
  awaiting_payment: { label: 'Payment needed', tone: 'warn', icon: 'clock' },
  active: { label: 'Active', tone: 'ok', icon: 'check' },
  past_due: { label: 'Payment overdue', tone: 'danger', icon: 'alert' },
  unpaid: { label: 'Payment overdue', tone: 'danger', icon: 'alert' },
  canceled: { label: 'Cancelled', tone: 'neutral', icon: 'minus' },
  draft: { label: 'Being prepared', tone: 'neutral', icon: 'clock' },
  declined: { label: 'Declined', tone: 'neutral', icon: 'minus' },
  voided: { label: 'Withdrawn', tone: 'neutral', icon: 'minus' },
});

/** {label, tone, icon} for a contract status. */
export function statusMeta(status) {
  return STATUS[status] || { label: String(status || 'Unknown'), tone: 'neutral', icon: 'minus' };
}

/** "NW-2026-00007 · Active" (the agreement switcher). */
export function agreementLabel(c) {
  if (!c) return '';
  return `${c.number || 'Agreement'} · ${statusMeta(c.status).label}`;
}

/** Statuses of a signed agreement that is running (payment set up or on its way). */
export const RUNNING = Object.freeze(['awaiting_payment', 'active', 'past_due', 'unpaid']);
export const isRunning = (c) => Boolean(c && RUNNING.includes(c.status) && c.isCurrent !== false);
export const isOverdue = (c) => Boolean(c && ['past_due', 'unpaid'].includes(c.status));
