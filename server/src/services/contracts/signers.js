// DocuSign signer list for a contract, the company's countersigner and the
// signer's personal signing-link token — pure (no DB, no network).
//
// Owner: DocuSign track (tests: contractDocusign.test.js, contractSign.test.js).
//
// Rules (plan decision 6 + reviewer corrections, docs/clients-portal-design.md §7):
//  - signers = contract.purchasers with signs !== false and a valid email;
//    `optedOut` (marketing) never stops a buyer signing
//  - dedupe on email + name (case-insensitive) — never on email alone, a
//    couple sharing one inbox both sign
//  - sequential routing: recipientId / routingOrder 1..n in purchaser order,
//    with the primary buyer first; if the primary has no email the first
//    purchaser who has one becomes recipient 1
//  - recipient 1 owns the required `monitoringPackage` radio group (when the
//    agreement offers more than one plan)
//  - clientUserId (embedded recipient, DocuSign sends no email):
//      signingMode 'in_person' → "<contractId>-<n>" (the tablet session; the
//        format envelopes already out were created with)
//      app delivery (§7.2, the app emails the signing link) → "r<n>-<contractId>"
//      otherwise none (DocuSign emails the signer)
//    A clientUserId never means "in person": that is signingMode alone.
//  - direct agreements add the company as the LAST signer (companySigner,
//    §7.4): embedded, the company anchors, never the plan radios
//  - nobody left → throw contractError('no_signer_email')

const jwt = require('jsonwebtoken');
const env = require('../../config/env');
const { contractError } = require('./errors');

// Anchor strings drawn (white, 6pt) into the agreement PDF and referenced by
// the DocuSign tabs. Single source for agreementPdf.js and docusign.js.
// n = the signer's 1-based position in buildSigners() output.
// Every anchor ends with a backslash so that no anchor is a prefix of another
// (\gpk1\ never matches inside \gpk10\).
const ANCHORS = Object.freeze({
  // Plan choice radio for row n (1-based) of the agreement's price table
  // (docs/clients-portal-design.md §2.1): the radio's value is that row's
  // package key, so any number of catalog or custom plans can be offered.
  packageFor: (n) => {
    if (!Number.isInteger(n) || n < 1) throw new RangeError(`packageFor expects a 1-based row number, got ${n}`);
    return `\\gpk${n}\\`;
  },
  signHere: (n) => `\\gsig${n}\\`,
  fullName: (n) => `\\gnam${n}\\`,
  dateSigned: (n) => `\\gdat${n}\\`,
  // The company's countersignature on a direct agreement (§7.4).
  companySignHere: '\\gcsig\\',
  companyName: '\\gcnam\\',
  companyDate: '\\gcdat\\',
});

const PACKAGE_GROUP = 'monitoringPackage';

// Deliberately loose: DocuSign does its own validation; this only filters
// blanks and obvious typos ("jane@", "n/a") before we build an envelope.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Dedupe key: same person = same email AND same name.
function signerKey(p) {
  return `${String((p && p.email) || '').trim().toLowerCase()}|${String((p && p.name) || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()}`;
}

/**
 * @typedef {Object} SignerSpec
 * @property {string} recipientId     '1'..'n'
 * @property {number} routingOrder    1..n (sequential)
 * @property {number} n               1-based anchor number (= routingOrder)
 * @property {string} name
 * @property {string} email           lowercase
 * @property {string} role            buyer | coBuyer | thirdBuyer
 * @property {number} purchaserIndex  index into contract.purchasers
 * @property {string|null} clientUserId  embedded recipients only (in person, app delivery, the company)
 * @property {boolean} ownsPackage    true for recipient 1 only
 * @property {{signHere:string, fullName:string, dateSigned:string}} anchors
 * @property {boolean} [isCompany]    the company's countersigner (companySignerSpec)
 */

/**
 * The embedded-recipient id of signer `n` (pure): in person "<contractId>-<n>",
 * app delivery "r<n>-<contractId>", otherwise null (DocuSign emails them).
 * @param {{mode?: 'remote'|'in_person', embedded?: boolean, contractId?: string, n: number}} a
 * @returns {string|null}
 */
function clientUserIdFor({ mode = 'remote', embedded = false, contractId = '', n }) {
  if (mode === 'in_person') return `${contractId}-${n}`;
  if (embedded) return `r${n}-${contractId}`;
  return null;
}

/**
 * The email a signer has on the DocuSign envelope (pure): trimmed, lower-case.
 * @param {{email?: string}} p purchaser or companySigner
 * @returns {string}
 */
function signerEmail(p) {
  return String((p && p.email) || '').trim().toLowerCase();
}

/**
 * The name a signer has on the DocuSign envelope (pure): trimmed, every run
 * of whitespace (double spaces, tabs, non-breaking spaces) folded to one
 * space; no name → the email. DocuSign identifies an embedded recipient by
 * name + email + clientUserId, so the envelope and every recipient view must
 * use exactly this value (a stored "Jane  Example" otherwise fails with
 * UNKNOWN_ENVELOPE_RECIPIENT).
 * @param {{name?: string, email?: string}} p purchaser or companySigner
 * @returns {string}
 */
function signerName(p) {
  const name = String((p && p.name) || '').trim().replace(/\s+/g, ' ');
  return name || signerEmail(p);
}

/**
 * @param {Array<{role,name,email,phone,signs}>} purchasers
 * @param {{mode?: 'remote'|'in_person', contractId?: string, embedded?: boolean}} opts
 *   embedded: app delivery (§7.2) — remote signers become embedded recipients
 *   that DocuSign never emails; the app sends each signer their link instead
 * @returns {SignerSpec[]}
 * @throws err.code 'no_signer_email'
 */
function buildSigners(purchasers, { mode = 'remote', contractId = '', embedded = false } = {}) {
  const out = [];
  const seen = new Set();
  (purchasers || []).forEach((p, purchaserIndex) => {
    if (!p || p.signs === false) return;
    const email = signerEmail(p);
    // A purchaser with no (valid) email can't receive or open an envelope.
    // They stay on the agreement as a listed purchaser but don't sign.
    if (!EMAIL_RE.test(email)) return;
    const key = signerKey({ email, name: p.name });
    if (seen.has(key)) return;
    seen.add(key);
    const n = out.length + 1;
    out.push({
      recipientId: String(n),
      routingOrder: n,
      n,
      // DocuSign requires a name; fall back to the address rather than fail.
      name: signerName(p),
      email,
      role: p.role || (n === 1 ? 'buyer' : 'coBuyer'),
      purchaserIndex,
      // Embedded signers get no DocuSign email; the id ties the tablet
      // session (or the app's signing page) to this recipient. Stable per
      // contract + position so a recipient view can be re-requested at any
      // time.
      clientUserId: clientUserIdFor({ mode, embedded, contractId, n }),
      ownsPackage: n === 1,
      anchors: { signHere: ANCHORS.signHere(n), fullName: ANCHORS.fullName(n), dateSigned: ANCHORS.dateSigned(n) },
    });
  });
  if (!out.length) {
    throw contractError('no_signer_email', 'At least one purchaser who signs needs a valid email address');
  }
  return out;
}

/**
 * The company's countersigner on a direct agreement (§7.4), signing LAST
 * (pure): routingOrder after every homeowner, embedded (the staff user signs
 * in the app, on the same device in person or from the contract's
 * Countersign button), the company anchors the agreement PDF prints for
 * direct agreements. Never owns the plan radios.
 * @param {{name?: string, email?: string}} who  the representative
 * @param {{after: number, contractId?: string}} opts after = the number of homeowner signers
 * @returns {SignerSpec}
 * @throws validation_failed when there is no usable email (DocuSign requires one)
 */
function companySignerSpec(who, { after, contractId = '' } = {}) {
  const email = String((who && who.email) || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    throw contractError(
      'validation_failed',
      "The company's countersignature needs an email address: add one to your user profile or to the brand details in Settings",
      { field: 'companySigner' }
    );
  }
  const n = Math.max(0, Number(after) || 0) + 1;
  const name = signerName({ name: who && who.name, email });
  return {
    recipientId: String(n),
    routingOrder: n,
    n,
    name,
    email,
    role: 'company',
    purchaserIndex: -1,
    clientUserId: `r${n}-${contractId}`,
    ownsPackage: false,
    isCompany: true,
    anchors: { signHere: ANCHORS.companySignHere, fullName: ANCHORS.companyName, dateSigned: ANCHORS.companyDate },
  };
}

// ---------------------------------------------------------------------------
// Signing-link token (§7.2): /portal/sign#t=<token>
// ---------------------------------------------------------------------------

const SIGN_LINK_TTL_DAYS = 45;
const SIGN_AUDIENCE = 'sign';

/**
 * A signer's personal signing-link token (pure): a JWT with audience 'sign',
 * signed with env.sign.jwtSecret (derived from JWT_SECRET, never the admin
 * or portal secret), claims cid (contract), rid (recipient), eid (envelope)
 * and v (purchasers[i].signLinkVersion: staff Resend bumps it, so an older
 * link answers link_replaced), 45-day expiry.
 * @param {{contractId: string, recipientId: string, envelopeId: string, version?: number}} a
 * @param {{now?: Date, secret?: string}} [opts]
 * @returns {{token: string, expiresAt: Date}}
 */
function issueSignToken({ contractId, recipientId, envelopeId, version = 0 }, { now = new Date(), secret } = {}) {
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + SIGN_LINK_TTL_DAYS * 24 * 60 * 60;
  const token = jwt.sign(
    { cid: String(contractId), rid: String(recipientId), eid: String(envelopeId), v: Number(version) || 0, iat, exp },
    secret || env.sign.jwtSecret,
    { algorithm: 'HS256', audience: SIGN_AUDIENCE }
  );
  return { token, expiresAt: new Date(exp * 1000) };
}

/**
 * Check a signing-link token (pure). Never throws.
 * @param {string} token
 * @param {{now?: Date, secret?: string}} [opts]
 * @returns {{ok: true, claims: {cid: string, rid: string, eid: string, v: number}} | {ok: false, reason: 'expired'|'invalid'}}
 */
function verifySignToken(token, { now, secret } = {}) {
  if (typeof token !== 'string' || !token || token.length > 2000) return { ok: false, reason: 'invalid' };
  try {
    const opts = { algorithms: ['HS256'], audience: SIGN_AUDIENCE };
    if (now) opts.clockTimestamp = Math.floor(now.getTime() / 1000);
    const p = jwt.verify(token, secret || env.sign.jwtSecret, opts);
    if (!p || !p.cid || !p.rid || !p.eid) return { ok: false, reason: 'invalid' };
    return { ok: true, claims: { cid: String(p.cid), rid: String(p.rid), eid: String(p.eid), v: Number(p.v) || 0 } };
  } catch (err) {
    return { ok: false, reason: err && err.name === 'TokenExpiredError' ? 'expired' : 'invalid' };
  }
}

module.exports = {
  ANCHORS,
  PACKAGE_GROUP,
  SIGN_LINK_TTL_DAYS,
  signerKey,
  signerName,
  signerEmail,
  buildSigners,
  clientUserIdFor,
  companySignerSpec,
  issueSignToken,
  verifySignToken,
};
