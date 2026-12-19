// The details a direct agreement must state (signed in person or on paper,
// or explained in person: docs/clients-portal-design.md §7.4;
// docs/legal/ontario-monitoring-clauses.md §2): where it is signed, who
// first contacted the client, who explained it, who completes it for the
// company and that person's job title. Shared by the send dialog and the
// New client wizard. The server repeats the check before it sends or
// records the agreement (services/contracts/envelopeSync.js
// DIRECT_DETAIL_RULES) and answers 400 validation_failed naming the field.
// Pure apart from the remembered job title (this browser only).

// What "the client contacted us first" prints. The agreement speaks to the
// client, hence "you".
export const NOT_SOLICITED = 'No one (you contacted us first)';

export const DETAIL_LIMITS = Object.freeze({ place: 120, solicitedBy: 80, negotiatedBy: 80, concludedBy: 80, representativeTitle: 80 });
// Form order: who completes it and their job title share a row.
export const DETAIL_KEYS = ['place', 'solicitedBy', 'negotiatedBy', 'concludedBy', 'representativeTitle'];

export const DETAIL_FIELDS = [
  { key: 'place', label: 'Where it is signed', hint: 'The address, for example the client’s home or the builder’s sales centre. Write Online if the client signs on their own device.' },
  { key: 'solicitedBy', label: 'Who first contacted the client', hint: 'Name the person who first told the client about this service, builder staff included.' },
  { key: 'negotiatedBy', label: 'Who explained the agreement' },
  { key: 'concludedBy', label: 'Who completes the agreement for us' },
  { key: 'representativeTitle', label: 'Their job title' },
];

// Same words as the server.
const MESSAGES = Object.freeze({
  place: 'Enter where the agreement is signed, for example the client’s home in Toronto.',
  solicitedBy: 'Enter who first contacted the client about this service, or tick “The client contacted us first”.',
  negotiatedBy: 'Enter who explained the agreement to the client.',
  concludedBy: 'Enter who completes the agreement for the company.',
  representativeTitle: 'Enter the job title of the person who completes the agreement for the company.',
});

const line = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
const same = (a, b) => line(a).toLowerCase() === line(b).toLowerCase();

/**
 * The details a direct agreement still lacks → [{field: 'signingDetails.<key>',
 * message}] in form order ([] when complete).
 */
export function detailProblems(details) {
  const d = details || {};
  return DETAIL_KEYS.filter((k) => !line(d[k])).map((k) => ({ field: `signingDetails.${k}`, message: MESSAGES[k] }));
}

/** Did the client contact us first (nobody solicited them)? */
export const contactedUsFirst = (details) => line(details && details.solicitedBy) === NOT_SOLICITED;

/**
 * The details with their blanks filled from the signed-in staff user: they
 * explained the agreement and complete it, with the job title they last
 * used for themself. Typed values are kept; the place and who first
 * contacted the client are never guessed.
 * @param {object} details
 * @param {{staffName?: string, title?: string}} [staff]
 */
export function withDetailDefaults(details, { staffName = '', title = '' } = {}) {
  const d = { ...(details || {}) };
  const name = line(staffName);
  if (!name) return d;
  if (!line(d.negotiatedBy)) d.negotiatedBy = name.slice(0, DETAIL_LIMITS.negotiatedBy);
  if (!line(d.concludedBy)) d.concludedBy = name.slice(0, DETAIL_LIMITS.concludedBy);
  if (!line(d.representativeTitle) && line(title) && same(d.concludedBy, name)) d.representativeTitle = line(title).slice(0, DETAIL_LIMITS.representativeTitle);
  return d;
}

// The job title a staff user last entered for themself, kept in this
// browser so the next agreement starts with it.
const titleKey = (user) => `contracts:repTitle:${user.id}`;

export function rememberedTitle(user) {
  if (!user || !user.id) return '';
  try {
    return line(window.localStorage.getItem(titleKey(user))).slice(0, DETAIL_LIMITS.representativeTitle);
  } catch {
    return '';
  }
}

/** Remember the title when the staff user completes the agreement themself. */
export function rememberTitle(user, details) {
  const d = details || {};
  const title = line(d.representativeTitle);
  if (!user || !user.id || !line(user.name) || !title || !same(d.concludedBy, user.name)) return;
  try {
    window.localStorage.setItem(titleKey(user), title.slice(0, DETAIL_LIMITS.representativeTitle));
  } catch {
    /* storage turned off: nothing is remembered */
  }
}
