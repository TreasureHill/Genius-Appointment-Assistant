import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { usePricingConfig } from './bits.jsx';
import { dollars, priceLine, taxCentsFor } from './fmt.js';
import './ct-widgets.css';

// The plans offered to one client (docs/clients-portal-design.md §2.2), for
// the send dialog and the new-client wizard. Edits the server's offer shape:
//
//   [{ key, source: 'catalog' | 'custom', label, desc, unitCents }]   (max 6, in offer order)
//
//   catalog: a Settings plan; label/desc '' = the catalog text; unitCents
//            null = the catalog price, a number = this client's own price.
//   custom:  a one-off plan; name 1–60, description ≤ 200, price required.
//            New rows have key '' (the server makes c_xxxxxx); a row keeps
//            the key it came with.
//
// Controlled: <OfferBuilder value={rows} onChange={setRows} />. Rows may carry
// client-only fields starting with "_" (_uid, _price); send
// cleanOffer(rows) to the API. offerProblems(rows, catalog) mirrors the
// server's checks so a Send button can be disabled with a reason; server
// problems ({field: 'offer.2.unitCents', message}) passed as `problems` are
// shown at their row. Money: cents from the server, tax exactly as the
// server computes it (taxCentsFor), "+ HST" and totals per row.
//
// A field's own message shows once something was typed in it (or after the
// first try, showErrors), never on blur: a message that appears on blur moves
// the buttons below while the mouse is down on one of them, and the click is
// lost (Next, Send).

export const MAX_OFFER_ROWS = 6;
export const OFFER_LIMITS = Object.freeze({ unitMin: 100, unitMax: 100000, labelMax: 60, descMax: 200 });
const CUSTOM_KEY_RE = /^c_[a-z0-9]{6}$/;

let uidSeq = 0;
const newUid = () => `r${Date.now().toString(36)}${(uidSeq += 1)}`;
const line = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();

function catalogOf(list) {
  return (Array.isArray(list) ? list : []).filter((p) => p && p.key);
}

/** "24.99" / "$1,000" → 2499 / 100000; '' → null; anything else → NaN. */
export function parseDollars(text) {
  const s = String(text == null ? '' : text).replace(/[$,\s]/g, '');
  if (!s) return null;
  const m = /^(\d{1,7})(?:\.(\d{0,2}))?$/.exec(s);
  if (!m) return NaN;
  return Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
}

const centsToText = (c) => (Number.isInteger(c) ? (c / 100).toFixed(2) : '');

/** The name a row is shown with (and that the agreement prints). */
export function offerRowName(row, catalog) {
  const r = row || {};
  if (r.source === 'custom') return line(r.label) || 'Custom plan';
  const plan = catalogOf(catalog).find((p) => p.key === r.key);
  return line(r.label) || (plan && plan.label) || r.key || 'Plan';
}

/** The monthly price a row will be offered at (cents), or null when unknown. */
export function offerRowPrice(row, catalog) {
  const r = row || {};
  if (Number.isNaN(r.unitCents)) return null;
  if (Number.isInteger(r.unitCents) && r.unitCents > 0) return r.unitCents;
  if (r.source === 'custom') return null;
  const plan = catalogOf(catalog).find((p) => p.key === r.key);
  return plan && Number.isInteger(plan.unitCents) ? plan.unitCents : null;
}

/**
 * The starting offer: the Settings pre-ticked plans (offerDefaults), else
 * every enabled catalog plan, at most 6, catalog prices.
 */
export function initialOffer(catalog, offerDefaults = []) {
  const enabled = catalogOf(catalog).filter((p) => p.enabled !== false);
  const wanted = new Set((Array.isArray(offerDefaults) ? offerDefaults : []).filter(Boolean));
  const picked = wanted.size ? enabled.filter((p) => wanted.has(p.key)) : enabled;
  return picked.slice(0, MAX_OFFER_ROWS).map((p) => ({ key: p.key, source: 'catalog', label: '', desc: '', unitCents: null, _uid: newUid() }));
}

/**
 * A contract's offer as editable rows: its stored `offer`, else (a legacy
 * contract offers every enabled plan) initialOffer(catalog).
 */
export function offerFromContract(contract, catalog) {
  const rows = contract && Array.isArray(contract.offer) ? contract.offer : [];
  if (!rows.length) return initialOffer(catalog, []);
  return rows.map((r) => ({
    key: line(r.key),
    source: r.source === 'custom' || (!r.source && CUSTOM_KEY_RE.test(line(r.key))) ? 'custom' : 'catalog',
    label: line(r.label),
    desc: line(r.desc),
    unitCents: Number.isInteger(r.unitCents) ? r.unitCents : null,
    _uid: newUid(),
  }));
}

/** Rows for the API: client-only fields dropped, text trimmed, prices as cents or null. */
export function cleanOffer(rows) {
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    key: r.source === 'custom' ? (CUSTOM_KEY_RE.test(line(r.key)) ? line(r.key) : '') : line(r.key),
    source: r.source === 'custom' ? 'custom' : 'catalog',
    label: line(r.label),
    desc: line(r.desc),
    unitCents: Number.isInteger(r.unitCents) ? r.unitCents : null,
  }));
}

function priceProblem(cents) {
  if (Number.isNaN(cents)) return 'Enter the price in dollars and cents, like 24.99.';
  if (cents < OFFER_LIMITS.unitMin) return 'The monthly price must be at least $1.00.';
  if (cents > OFFER_LIMITS.unitMax) return 'The monthly price can be at most $1,000.00.';
  return '';
}

/**
 * The server's offer checks (offer.normalizeOffer), in the browser: [{field,
 * message}] with fields 'offer' or 'offer.<i>.<key|label|desc|unitCents>'.
 * Empty = the server will accept it (unless Settings changed meanwhile).
 */
export function offerProblems(rows, catalog) {
  const list = Array.isArray(rows) ? rows : [];
  const plans = catalogOf(catalog);
  const out = [];
  if (!list.length) return [{ field: 'offer', message: 'Choose at least one plan to offer.' }];
  if (list.length > MAX_OFFER_ROWS) out.push({ field: 'offer', message: `Offer at most ${MAX_OFFER_ROWS} plans.` });
  const seenKeys = new Set();
  const seenNames = new Set();
  list.forEach((r, i) => {
    const f = (name) => `offer.${i}.${name}`;
    const label = line(r.label);
    const desc = line(r.desc);
    if (label.length > OFFER_LIMITS.labelMax) out.push({ field: f('label'), message: `Plan names can be at most ${OFFER_LIMITS.labelMax} characters.` });
    if (desc.length > OFFER_LIMITS.descMax) out.push({ field: f('desc'), message: `Descriptions can be at most ${OFFER_LIMITS.descMax} characters.` });
    const price = r.unitCents;
    if (r.source === 'custom') {
      if (!label) out.push({ field: f('label'), message: 'Give the custom plan a name.' });
      if (price == null) out.push({ field: f('unitCents'), message: 'Enter a monthly price for the custom plan.' });
      else if (priceProblem(price)) out.push({ field: f('unitCents'), message: priceProblem(price) });
    } else {
      const plan = plans.find((p) => p.key === r.key);
      if (!plan) out.push({ field: f('key'), message: `“${r.key}” is no longer a plan in Settings. Remove it.` });
      else if (plan.enabled === false) out.push({ field: f('key'), message: `“${plan.label}” is turned off in Settings. Remove it or turn it back on.` });
      if (price != null && priceProblem(price)) out.push({ field: f('unitCents'), message: priceProblem(price) });
      if (seenKeys.has(r.key)) out.push({ field: f('key'), message: `“${offerRowName(r, plans)}” is offered twice.` });
      seenKeys.add(r.key);
    }
    // An unnamed custom plan already has its own message ("Give the custom plan a name.").
    const name = r.source === 'custom' && !label ? '' : offerRowName(r, plans).toLowerCase();
    if (name && seenNames.has(name)) out.push({ field: f('label'), message: `Two plans are called “${offerRowName(r, plans)}”.` });
    if (name) seenNames.add(name);
  });
  return out;
}

/** "The client chooses between Basic and Smart." / "The client signs for Smart (fixed plan)." */
export function offerSentence(rows, catalog) {
  const names = (Array.isArray(rows) ? rows : []).map((r) => offerRowName(r, catalog));
  if (!names.length) return 'No plan chosen yet.';
  if (names.length === 1) return `The client signs for ${names[0]} (fixed plan).`;
  const head = names.slice(0, -1).join(', ');
  return `The client chooses between ${head} and ${names[names.length - 1]}.`;
}

function ArrowIcon({ dir }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dir === 'up' ? <path d="M12 19V5M5 12l7-7 7 7" /> : <path d="M12 5v14M19 12l-7 7-7-7" />}
    </svg>
  );
}

function FieldError({ id, children }) {
  if (!children) return null;
  return (
    <div id={id} className="ct-offer-error">
      {children}
    </div>
  );
}

/**
 * Read-only list of an offer (the wizard's review step, confirmations):
 * name, price + HST = total per row.
 */
export function OfferSummary({ rows, catalog, taxBps, taxLabel }) {
  const cfg = usePricingConfig();
  const plans = catalog || cfg.packages;
  const bps = taxBps ?? cfg.taxBps;
  const tl = taxLabel || cfg.taxLabel;
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return <p className="muted">No plan chosen yet.</p>;
  return (
    <div className="ct-offer-summary">
      <ul>
        {list.map((r, i) => {
          const price = offerRowPrice(r, plans);
          const tax = price == null ? null : taxCentsFor(price, bps);
          return (
            <li key={r._uid || `${r.key}-${i}`}>
              <span className="ct-offer-summary-name">
                {offerRowName(r, plans)}
                {r.source === 'custom' && <span className="ct-tag">Custom</span>}
              </span>
              <span className="ct-offer-summary-price">{price == null ? 'No price yet' : `${priceLine(price, tax, tl)} a month`}</span>
            </li>
          );
        })}
      </ul>
      <p className="ct-offer-sentence">{offerSentence(list, plans)}</p>
    </div>
  );
}

export default function OfferBuilder({
  value,
  onChange,
  catalog,
  taxBps,
  taxLabel,
  problems,
  showErrors = false,
  disabled = false,
  heading = 'Plans to offer',
  hideHeading = false,
  compact = false,
}) {
  const cfg = usePricingConfig();
  const plans = useMemo(() => catalogOf(catalog || cfg.packages), [catalog, cfg.packages]);
  const bps = taxBps ?? cfg.taxBps;
  const tl = taxLabel || cfg.taxLabel || 'HST';
  const rows = useMemo(() => (Array.isArray(value) ? value : []).map((r) => (r && r._uid ? r : { ...r, _uid: newUid() })), [value]);
  const baseId = useId();
  const [touched, setTouched] = useState({});
  const focusNext = useRef(null);
  const rootRef = useRef(null);

  // After add / move / remove: put the focus where the person expects it.
  useEffect(() => {
    const sel = focusNext.current;
    if (!sel || !rootRef.current) return;
    focusNext.current = null;
    const el = rootRef.current.querySelector(sel);
    if (el && typeof el.focus === 'function') el.focus();
  });

  // Before Settings has been read there is no real catalog to check against.
  if (!catalog && !cfg.configured) {
    return (
      <div className={`ct-offer${compact ? ' is-compact' : ''}`}>
        <p className="muted" role="status">
          Loading the plans from Settings…
        </p>
      </div>
    );
  }

  const full = rows.length >= MAX_OFFER_ROWS;
  const included = new Set(rows.filter((r) => r.source !== 'custom').map((r) => r.key));
  const available = plans.filter((p) => !included.has(p.key) && p.enabled !== false);

  const local = offerProblems(rows, plans);
  const server = Array.isArray(problems) ? problems : [];
  const problemFor = (i, name) => {
    const field = `offer.${i}.${name}`;
    const s = server.find((p) => p.field === field);
    if (s) return s.message;
    const uid = rows[i] && rows[i]._uid;
    if (!showErrors && !(touched[`${uid}.${name}`] || name === 'key')) return '';
    const l = local.find((p) => p.field === field);
    return l ? l.message : '';
  };
  const topProblem = (server.find((p) => p.field === 'offer') || {}).message || (showErrors ? (local.find((p) => p.field === 'offer') || {}).message : '');

  const emit = (next) => onChange && onChange(next);
  const touch = (uid, name) => setTouched((t) => (t[`${uid}.${name}`] ? t : { ...t, [`${uid}.${name}`]: true }));
  const patchRow = (uid, patch) => emit(rows.map((r) => (r._uid === uid ? { ...r, ...patch } : r)));

  function addCatalog(plan) {
    if (full || disabled) return;
    const uid = newUid();
    focusNext.current = `[data-row="${uid}"] input[type="checkbox"]`;
    emit([...rows, { key: plan.key, source: 'catalog', label: '', desc: '', unitCents: null, _uid: uid }]);
  }
  function addCustom() {
    if (full || disabled) return;
    const uid = newUid();
    focusNext.current = `[data-row="${uid}"] [data-field="label"]`;
    emit([...rows, { key: '', source: 'custom', label: '', desc: '', unitCents: null, _price: '', _uid: uid }]);
  }
  function remove(i) {
    const next = rows.filter((_, j) => j !== i);
    const after = next[i] || next[i - 1];
    focusNext.current = after ? `[data-row="${after._uid}"] [data-focus="main"]` : `[data-add="custom"]`;
    emit(next);
  }
  function move(i, delta) {
    const j = i + delta;
    if (j < 0 || j >= rows.length) return;
    const next = rows.slice();
    [next[i], next[j]] = [next[j], next[i]];
    const uid = rows[i]._uid;
    const edge = (delta < 0 && j === 0) || (delta > 0 && j === rows.length - 1);
    focusNext.current = `[data-row="${uid}"] [data-move="${edge ? (delta < 0 ? 'down' : 'up') : delta < 0 ? 'up' : 'down'}"]`;
    emit(next);
  }
  function setPrice(row, text) {
    const cents = parseDollars(text);
    patchRow(row._uid, { _price: text, unitCents: cents });
    if (String(text).trim()) touch(row._uid, 'unitCents');
  }

  return (
    <div className={`ct-offer${compact ? ' is-compact' : ''}`} ref={rootRef}>
      {!hideHeading && (
        <div className="ct-offer-head">
          <h3 className="ct-offer-title">{heading}</h3>
          <span className="ct-offer-count" aria-live="polite">
            {rows.length} of {MAX_OFFER_ROWS} plans
          </span>
        </div>
      )}

      {rows.length > 0 ? (
        <ol className="ct-offer-list" aria-label="Plans offered, in the order the client sees them">
          {rows.map((r, i) => {
            const custom = r.source === 'custom';
            const plan = custom ? null : plans.find((p) => p.key === r.key);
            const name = offerRowName(r, plans);
            const price = offerRowPrice(r, plans);
            const tax = price == null ? null : taxCentsFor(price, bps);
            const rid = `${baseId}-${i}`;
            const keyErr = problemFor(i, 'key');
            const labelErr = problemFor(i, 'label');
            const descErr = problemFor(i, 'desc');
            const priceErr = problemFor(i, 'unitCents');
            const priceText = r._price !== undefined ? r._price : centsToText(r.unitCents);
            return (
              <li key={r._uid} className={`ct-offer-row${custom ? ' is-custom' : ''}${keyErr ? ' has-error' : ''}`} data-row={r._uid}>
                <div className="ct-offer-row-head">
                  {custom ? (
                    <span className="ct-offer-name" data-focus="main" tabIndex={-1}>
                      <span className="ct-offer-pos" aria-hidden="true">
                        {i + 1}
                      </span>
                      {line(r.label) || 'New custom plan'}
                      <span className="ct-tag">Custom</span>
                    </span>
                  ) : (
                    <label className="ct-offer-check">
                      <input type="checkbox" checked onChange={() => remove(i)} disabled={disabled} data-focus="main" aria-describedby={keyErr ? `${rid}-key` : undefined} />
                      <span className="ct-offer-pos" aria-hidden="true">
                        {i + 1}
                      </span>
                      <span className="ct-offer-name">{name}</span>
                    </label>
                  )}
                  <span className="ct-offer-tools">
                    {rows.length > 1 && (
                      <>
                        <button type="button" className="ct-icon-btn" onClick={() => move(i, -1)} disabled={disabled || i === 0} aria-label={`Move ${name} up`} title="Move up" data-move="up">
                          <ArrowIcon dir="up" />
                        </button>
                        <button type="button" className="ct-icon-btn" onClick={() => move(i, 1)} disabled={disabled || i === rows.length - 1} aria-label={`Move ${name} down`} title="Move down" data-move="down">
                          <ArrowIcon dir="down" />
                        </button>
                      </>
                    )}
                    {custom && (
                      <button type="button" className="ct-link-btn danger" onClick={() => remove(i)} disabled={disabled}>
                        Remove
                      </button>
                    )}
                  </span>
                </div>
                <FieldError id={`${rid}-key`}>{keyErr}</FieldError>

                <div className="ct-offer-fields">
                  {custom && (
                    <>
                      <div className="ct-offer-field is-name">
                        <label htmlFor={`${rid}-label`}>Plan name</label>
                        <input
                          id={`${rid}-label`}
                          data-field="label"
                          value={r.label}
                          maxLength={OFFER_LIMITS.labelMax}
                          onChange={(e) => {
                            patchRow(r._uid, { label: e.target.value });
                            if (e.target.value.trim()) touch(r._uid, 'label');
                          }}
                          disabled={disabled}
                          placeholder="Cottage monitoring"
                          aria-invalid={labelErr ? true : undefined}
                          aria-describedby={labelErr ? `${rid}-label-err` : undefined}
                        />
                        <FieldError id={`${rid}-label-err`}>{labelErr}</FieldError>
                      </div>
                      <div className="ct-offer-field is-desc">
                        <label htmlFor={`${rid}-desc`}>
                          Short description <span className="muted">(optional)</span>
                        </label>
                        <input
                          id={`${rid}-desc`}
                          value={r.desc}
                          maxLength={OFFER_LIMITS.descMax}
                          onChange={(e) => {
                            patchRow(r._uid, { desc: e.target.value });
                            if (e.target.value.trim()) touch(r._uid, 'desc');
                          }}
                          disabled={disabled}
                          placeholder="24/7 monitoring for a second property"
                          aria-invalid={descErr ? true : undefined}
                          aria-describedby={descErr ? `${rid}-desc-err` : undefined}
                        />
                        <FieldError id={`${rid}-desc-err`}>{descErr}</FieldError>
                      </div>
                    </>
                  )}
                  <div className="ct-offer-field is-price">
                    <label htmlFor={`${rid}-price`}>{custom ? 'Monthly price' : 'Price for this client'}</label>
                    <div className="ct-money-input">
                      <span aria-hidden="true">$</span>
                      <input
                        id={`${rid}-price`}
                        inputMode="decimal"
                        autoComplete="off"
                        value={priceText}
                        onChange={(e) => setPrice(r, e.target.value)}
                        disabled={disabled}
                        placeholder={custom ? '0.00' : plan && Number.isInteger(plan.unitCents) ? centsToText(plan.unitCents) : ''}
                        aria-invalid={priceErr ? true : undefined}
                        aria-describedby={`${rid}-price-help${priceErr ? ` ${rid}-price-err` : ''}`}
                      />
                    </div>
                    <div id={`${rid}-price-help`} className="ct-offer-help">
                      {custom ? 'Before tax, from $1.00 to $1,000.00.' : plan && Number.isInteger(plan.unitCents) ? `Leave blank for the usual ${dollars(plan.unitCents)}.` : 'Leave blank for the usual price.'}
                    </div>
                    <FieldError id={`${rid}-price-err`}>{priceErr}</FieldError>
                  </div>
                  <div className="ct-offer-total" aria-label={`${name} monthly total`}>
                    {price != null && !Number.isNaN(price) ? (
                      <>
                        <span className="ct-offer-total-line">{priceLine(price, tax, tl)}</span>
                        <span className="muted"> a month</span>
                        {!custom && plan && Number.isInteger(r.unitCents) && r.unitCents !== plan.unitCents && <span className="ct-tag is-info">Client price</span>}
                      </>
                    ) : (
                      <span className="muted">Total shows once a price is entered</span>
                    )}
                  </div>
                </div>
                {!custom && plan && plan.desc && <p className="ct-offer-desc muted">{plan.desc}</p>}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="ct-offer-empty">No plan chosen yet. Tick a plan below or add a custom plan.</p>
      )}

      {available.length > 0 && (
        <div className="ct-offer-more">
          <div className="ct-offer-more-title">{rows.length ? 'Other plans' : 'Plans in Settings'}</div>
          <ul>
            {available.map((p) => (
              <li key={p.key}>
                <label className={`ct-offer-check${full ? ' is-disabled' : ''}`}>
                  <input type="checkbox" checked={false} onChange={() => addCatalog(p)} disabled={disabled || full} aria-describedby={full ? `${baseId}-full` : undefined} />
                  <span className="ct-offer-name">{p.label}</span>
                  {Number.isInteger(p.unitCents) && <span className="ct-offer-price muted">{dollars(p.unitCents)} a month + {tl}</span>}
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="ct-offer-actions">
        <button type="button" className="secondary small" onClick={addCustom} disabled={disabled || full} data-add="custom" aria-describedby={full ? `${baseId}-full` : undefined}>
          + Add custom plan
        </button>
        {full && (
          <span id={`${baseId}-full`} className="ct-offer-help">
            You can offer at most {MAX_OFFER_ROWS} plans. Remove one to add another.
          </span>
        )}
      </div>

      <p className={`ct-offer-sentence${rows.length ? '' : ' is-empty'}`} aria-live="polite">
        {rows.length ? offerSentence(rows, plans) : 'Choose at least one plan to offer.'}
      </p>
      {topProblem && (
        <div className="ct-offer-error" role="alert">
          {topProblem}
        </div>
      )}
    </div>
  );
}
