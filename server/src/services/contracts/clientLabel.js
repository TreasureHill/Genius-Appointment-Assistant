// Who the household is and where the service is, for every place that prints
// it: DocuSign subject, agreement, Stripe customer description, admin alerts,
// emails, the portal and the staff lists (docs/clients-portal-design.md §1.2).
//
// A client is a builder lot (clientType 'lot', clientKey 'lot:<lotId>') or a
// custom client with no lot (clientType 'custom', clientKey
// 'client:<24-hex>'). Reads are mostly lean(), so a contract stored before
// clients existed has no clientType: it is a lot client when it has a lot.
//
// Pure (no DB, no network). Accepts lean objects and Mongoose documents, with
// `lot` / `project` as ids or populated documents.

const CLIENT_TYPES = ['lot', 'custom'];
const CLIENT_KEY_RE = /^(?:lot|client):[0-9a-f]{24}$/;

const S = (v) => (v == null ? '' : String(v));
const line = (v) => S(v).replace(/\s+/g, ' ').trim();

// The id of an ObjectId, a populated document or a hex string ('' for none).
function idOf(v) {
  if (!v) return '';
  if (typeof v === 'object' && v._id) return S(v._id);
  return S(v);
}

/**
 * True for a custom client (no builder lot). An explicit clientType decides;
 * a contract without one (stored before clients existed) is custom only when
 * it has no lot. Callers that project fields must include clientType and lot.
 * @param {object} c contract
 * @returns {boolean}
 */
function isCustomClient(c) {
  if (!c) return false;
  if (c.clientType === 'custom') return true;
  if (c.clientType === 'lot') return false;
  return !c.lot;
}

/** 'custom' or 'lot' (see isCustomClient). */
function clientTypeOf(c) {
  return isCustomClient(c) ? 'custom' : 'lot';
}

/**
 * Whether keypad PINs (one per holder, plus a duress PIN) are part of this
 * client's codes: always for a lot client; for a custom (monitoring-only)
 * client only when we program their panel (Setting alarm.programCustomPanels
 * is exactly true). The one rule for the code generator, the setup page, the
 * Clients rows, the code sheet and the previews (docs/clients-portal-design.md
 * §1.4).
 * @param {object} c contract (clientType, lot)
 * @param {object|null} setting the Setting singleton (or { alarm })
 * @returns {boolean}
 */
function pinsRequiredFor(c, setting) {
  const alarmS = (setting && setting.alarm) || {};
  return !isCustomClient(c) || alarmS.programCustomPanels === true;
}

/**
 * Mongo filter for one kind of client. Lot clients are matched as "not
 * custom" so contracts stored before clientType existed are included.
 * @param {'lot'|'custom'} type
 * @returns {object}
 */
function clientTypeFilter(type) {
  return type === 'custom' ? { clientType: 'custom' } : { clientType: { $ne: 'custom' } };
}

/** 'lot:<lotId>' (the clientKey of a lot client). */
function lotClientKey(lotId) {
  const id = idOf(lotId);
  return id ? `lot:${id}` : '';
}

/** 'client:<id>' (the clientKey of a custom client, from the first contract's id). */
function customClientKey(id) {
  const hex = idOf(id);
  return hex ? `client:${hex}` : '';
}

// "Toronto, ON M5H 1A1" (whatever parts are filled in).
function cityLine(pr) {
  const city = line(pr.city);
  const tail = [line(pr.province), line(pr.postalCode)].filter(Boolean).join(' ');
  if (city && tail) return `${city}, ${tail}`;
  return city || tail;
}

/**
 * Short "where": a lot client is "Lot 12, Maple Grove" (the contract's
 * property snapshot, else the populated lot / project, else the street
 * address); a custom client is "14 King St W, Toronto".
 * @param {object} c contract
 * @returns {string} '' when nothing is known
 */
function propertyLabel(c) {
  if (!c) return '';
  const pr = c.property || {};
  if (isCustomClient(c)) {
    return [line(pr.address), line(pr.city)].filter(Boolean).join(', ');
  }
  const lot = c.lot && typeof c.lot === 'object' && !c.lot._bsontype ? c.lot : null;
  const project = c.project && typeof c.project === 'object' && !c.project._bsontype ? c.project : null;
  const lotNumber = line(pr.lotNumber) || line(lot && lot.lotNumber);
  const projectName = line(pr.projectName) || line(project && project.name);
  const parts = [lotNumber ? `Lot ${lotNumber}` : '', projectName].filter(Boolean);
  if (parts.length) return parts.join(', ');
  return line(pr.address) || line(lot && lot.address);
}

/**
 * The postal address as lines: [street, "City, ON M5H 1A1"] (blank parts
 * left out). A lot client with no address on file gets [propertyLabel(c)].
 * @param {object} c contract
 * @returns {string[]}
 */
function propertyAddressLines(c) {
  if (!c) return [];
  const pr = c.property || {};
  const lines = [line(pr.address), cityLine(pr)].filter(Boolean);
  if (lines.length || isCustomClient(c)) return lines;
  const label = propertyLabel(c);
  return label ? [label] : [];
}

// "Jordan and Casey Example" for a shared surname, "A, B and C" otherwise;
// the same name in any casing once. Same rule as templates.familyNames (kept
// here so this module stays dependency-free).
function joinNames(list) {
  if (list.length <= 1) return list[0] || '';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}
function familyNames(names) {
  const seen = new Set();
  const list = [];
  for (const n of names) {
    const s = line(n);
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    list.push(s);
  }
  if (list.length <= 1) return list[0] || '';
  const parts = list.map((n) => n.split(' '));
  const rest = parts.map((p) => p.slice(1).join(' ').toLowerCase());
  if (parts.every((p) => p.length > 1) && rest.every((r) => r === rest[0])) {
    return `${joinNames(parts.map((p) => p[0]))} ${parts[0].slice(1).join(' ')}`;
  }
  return joinNames(list);
}

/**
 * The household as people say it: the purchasers' names ("Jordan and Casey
 * Example"), else the first purchaser email, else ''.
 * @param {object} c contract
 * @returns {string}
 */
function householdName(c) {
  const purchasers = (c && Array.isArray(c.purchasers) ? c.purchasers : []).filter(Boolean);
  const names = familyNames(purchasers.map((p) => p.name));
  if (names) return names;
  const withEmail = purchasers.find((p) => line(p.email));
  return withEmail ? line(withEmail.email).toLowerCase() : '';
}

/**
 * Mongo filter for every contract of this household (restart chain):
 * {clientKey} when set, else {lot} for a lot contract stored before keys
 * existed, else the contract itself. Never {lot: null}, which would match
 * every custom client.
 * @param {object} c contract
 * @returns {object}
 */
function historyFilter(c) {
  if (!c) return { _id: { $in: [] } };
  if (typeof c.clientKey === 'string' && c.clientKey) return { clientKey: c.clientKey };
  const lotId = idOf(c.lot);
  if (lotId) return { lot: c.lot && c.lot._id ? c.lot._id : c.lot };
  return c._id ? { _id: c._id } : { _id: { $in: [] } };
}

module.exports = {
  CLIENT_TYPES,
  CLIENT_KEY_RE,
  isCustomClient,
  clientTypeOf,
  pinsRequiredFor,
  clientTypeFilter,
  lotClientKey,
  customClientKey,
  propertyLabel,
  propertyAddressLines,
  householdName,
  historyFilter,
};
