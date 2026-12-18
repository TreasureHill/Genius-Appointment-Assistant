// The New client wizard's data (docs/clients-portal-design.md §1.3 POST
// /api/contracts with `client`, PATCH /api/contracts/:id for the draft it
// made, §7.4 signingDetails): the empty form, the checks the server repeats
// (routes/contracts.js cleanPurchasers / cleanProperty /
// cleanSigningDetails), and the request bodies. Pure: no React, no requests.
import { cleanOffer, offerProblems } from '../OfferBuilder.jsx';
import { DETAIL_KEYS, DETAIL_LIMITS, detailProblems } from '../directDetails.js';

export { DETAIL_KEYS, DETAIL_LIMITS };

export const MAX_PEOPLE = 3;
export const STEPS = [
  { key: 'client', label: 'Client' },
  { key: 'plans', label: 'Plans' },
  { key: 'signing', label: 'Signing' },
  { key: 'review', label: 'Review' },
];
export const SIGNING_MODES = ['remote', 'in_person', 'paper'];
// Same limits as the server (str() 200, email 254, phone 40, signing details).
export const LIMITS = Object.freeze({ name: 120, email: 254, phone: 40, address: 200, city: 100, postalCode: 10, notes: 2000 });

export const PROVINCES = [
  ['ON', 'Ontario'],
  ['AB', 'Alberta'],
  ['BC', 'British Columbia'],
  ['MB', 'Manitoba'],
  ['NB', 'New Brunswick'],
  ['NL', 'Newfoundland and Labrador'],
  ['NS', 'Nova Scotia'],
  ['NT', 'Northwest Territories'],
  ['NU', 'Nunavut'],
  ['PE', 'Prince Edward Island'],
  ['QC', 'Quebec'],
  ['SK', 'Saskatchewan'],
  ['YT', 'Yukon'],
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const POSTAL_RE = /^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/;
const line = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();

export const emptyPerson = () => ({ name: '', email: '', phone: '', signs: true });

/** The form a new wizard starts with (offer filled once Settings are read). */
export function emptyForm({ signingMode = 'remote' } = {}) {
  return {
    people: [emptyPerson()],
    property: { address: '', city: '', province: 'ON', postalCode: '' },
    offer: [],
    signingMode: SIGNING_MODES.includes(signingMode) ? signingMode : 'remote',
    details: { place: '', solicitedBy: '', negotiatedBy: '', concludedBy: '', representativeTitle: '', negotiatedInPerson: false },
    notes: '',
  };
}

/** One idempotency key per wizard session ([A-Za-z0-9_-]{8,100}, §1.3). */
export function newCreateKey() {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return `nc-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** People who count: a row with a name or an email (empty extra rows are ignored). */
export function filledPeople(people) {
  return (Array.isArray(people) ? people : []).filter((p) => p && (line(p.name) || line(p.email)));
}

/** Does this person sign? With one person, always. */
export function signs(person, people) {
  return filledPeople(people).length <= 1 || (person && person.signs !== false);
}

/** A direct agreement (§7.4): signed in person or on paper, or negotiated in person. */
export function isDirect(form) {
  const f = form || {};
  return f.signingMode === 'in_person' || f.signingMode === 'paper' || Boolean(f.details && f.details.negotiatedInPerson);
}

/**
 * Client step checks → [{field, message}] with fields people.<i>.name|email|
 * phone, people, property.address|city|postalCode. A signer's missing email
 * is checked in the Signing step (paper agreements do not need one).
 */
export function clientProblems(form) {
  const f = form || {};
  const out = [];
  const people = Array.isArray(f.people) ? f.people : [];
  people.forEach((p, i) => {
    const name = line(p.name);
    const email = line(p.email);
    const phone = line(p.phone);
    const blankExtra = i > 0 && !name && !email && !phone;
    if (blankExtra) return;
    if (!name) out.push({ field: `people.${i}.name`, message: i === 0 ? 'Enter the client’s full name.' : `Enter person ${i + 1}’s full name, or remove them.` });
    if (email && !EMAIL_RE.test(email)) out.push({ field: `people.${i}.email`, message: 'Enter an email address like jane@example.com.' });
    if (phone) {
      const digits = phone.replace(/\D/g, '').length;
      if (digits < 10 || digits > 15) out.push({ field: `people.${i}.phone`, message: 'Enter a phone number with the area code, like 416-555-0100.' });
    }
  });
  const filled = filledPeople(people);
  if (filled.length > 1 && !filled.some((p) => p.signs !== false)) out.push({ field: 'people', message: 'At least one person must sign the agreement.' });
  const prop = f.property || {};
  if (!line(prop.address)) out.push({ field: 'property.address', message: 'Enter the street address.' });
  if (!line(prop.city)) out.push({ field: 'property.city', message: 'Enter the city.' });
  if (line(prop.postalCode) && !POSTAL_RE.test(line(prop.postalCode))) out.push({ field: 'property.postalCode', message: 'Enter a postal code like M5H 1A1, or leave it empty.' });
  return out;
}

/** Plans step checks (the OfferBuilder rules) → [{field, message}]. */
export function planProblems(form, catalog) {
  return offerProblems((form && form.offer) || [], catalog);
}

/** Must the details be complete in this wizard? Signed or explained in person: it is sent from here. */
export function detailsRequired(form) {
  return isDirect(form) && form.signingMode !== 'paper';
}

/**
 * Signing step checks → [{field, message}]: remote and in-person signing
 * need an email for every person who signs (DocuSign and the signed copy use
 * it); a paper agreement does not. An agreement signed or explained in
 * person needs every detail it prints (fields signingDetails.<key>, the
 * server's own words). A paper agreement may leave some empty: the printed
 * copy shows a line to fill in by hand, and the contract page asks for each
 * one when the signed copy is recorded (the server refuses the record
 * without them).
 */
export function signingProblems(form) {
  const f = form || {};
  const out = [];
  if (!SIGNING_MODES.includes(f.signingMode)) out.push({ field: 'signingMode', message: 'Choose how the client signs.' });
  if (f.signingMode !== 'paper') {
    const missing = filledPeople(f.people).filter((p) => signs(p, f.people) && !line(p.email));
    if (missing.length) {
      const names = missing.map((p) => line(p.name) || 'A person').join(' and ');
      out.push({
        field: 'signingMode',
        message: `${names} ${missing.length > 1 ? 'have' : 'has'} no email. Add one in the Client step, or choose Paper if the agreement is signed on paper.`,
      });
    }
  }
  if (SIGNING_MODES.includes(f.signingMode) && detailsRequired(f)) out.push(...detailProblems(f.details));
  return out;
}

/** Every check, by step key. */
export function problemsByStep(form, catalog) {
  return { client: clientProblems(form), plans: planProblems(form, catalog), signing: signingProblems(form), review: [] };
}

/** The purchasers for the API (names, emails, phones, who signs). */
export function purchasersFor(form) {
  const people = filledPeople(form && form.people);
  return people.map((p) => ({
    name: line(p.name),
    email: line(p.email).toLowerCase(),
    phone: line(p.phone),
    signs: people.length <= 1 ? true : p.signs !== false,
  }));
}

/** The service address for the API (province upper-case, postal code as typed; the server normalises it). */
export function propertyFor(form) {
  const p = (form && form.property) || {};
  return { address: line(p.address), city: line(p.city), province: line(p.province).toUpperCase(), postalCode: line(p.postalCode).toUpperCase() };
}

/**
 * signingDetails for the API. Direct agreements send what was typed; an
 * internet agreement sends blanks so nothing stale is printed later.
 */
export function signingDetailsFor(form) {
  const d = (form && form.details) || {};
  const direct = isDirect(form);
  const out = { negotiatedInPerson: form && form.signingMode === 'remote' ? Boolean(d.negotiatedInPerson) : false };
  for (const k of DETAIL_KEYS) out[k] = direct ? line(d[k]).slice(0, DETAIL_LIMITS[k]) : '';
  return out;
}

/** POST /api/contracts body for a custom client (§1.3). */
export function createBody(form, { createKey, confirmDuplicate = false, send = false } = {}) {
  return {
    client: { purchasers: purchasersFor(form), property: propertyFor(form) },
    createKey,
    confirmDuplicate: Boolean(confirmDuplicate),
    offer: cleanOffer((form && form.offer) || []),
    signingMode: form.signingMode,
    signingDetails: signingDetailsFor(form),
    notes: String((form && form.notes) || '').trim().slice(0, LIMITS.notes),
    send: Boolean(send) && form.signingMode !== 'paper',
  };
}

/** PATCH /api/contracts/:id body for the draft this wizard made (draft-only fields). */
export function patchBody(form) {
  return {
    purchasers: purchasersFor(form),
    property: propertyFor(form),
    offer: cleanOffer((form && form.offer) || []),
    signingMode: form.signingMode,
    signingDetails: signingDetailsFor(form),
    notes: String((form && form.notes) || '').trim().slice(0, LIMITS.notes),
  };
}

/** What a save sends, as one string: equal strings = nothing to save. */
export function snapshotOf(form) {
  return JSON.stringify(patchBody(form));
}

/**
 * A server field (400 validation_failed `field`) → the step that holds it:
 * client.* / purchasers.* / property.* → client, offer* → plans,
 * signingMode / signingDetails* → signing, anything else → review.
 */
export function stepForField(field) {
  const f = String(field || '');
  if (/^(client|purchasers|property)\b/.test(f)) return 'client';
  if (/^offer\b/.test(f)) return 'plans';
  if (/^(signingMode|signingDetails)\b/.test(f)) return 'signing';
  return 'review';
}

/** "14 King St W, Toronto, ON M5H 1A1" for the review step. */
export function addressLine(form) {
  const p = propertyFor(form);
  const tail = [p.province, p.postalCode].filter(Boolean).join(' ');
  return [p.address, p.city, tail].filter(Boolean).join(', ');
}
