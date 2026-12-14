import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api';
import { fmtMoney, invalidatePricingConfig } from '../bits.jsx';
import { ShieldIcon } from '../LotContractCard.jsx';
import { Dot, Field, Help, Problems, SaveBar, Switch, centsToDollars, dollarsToCents, errDetail as errText, fmtWhen, useReportDirty } from './shared.jsx';

// Monitoring → Settings → Packages & pricing. The configurable package table
// (label, description, monthly price, features, on/off), the tax rate and
// label, and the one-click Stripe catalog sync. PATCH /api/settings/alarm/
// packages; POST /api/settings/alarm/packages/sync-stripe. Prices are
// snapshotted onto each contract when its package is chosen, so edits here
// never change what an existing homeowner pays.
//
// What the agreement's signing form can offer limits this form (GET
// /api/settings → alarm.signing { customPackages, signableKeys }): while
// customPackages is false the DocuSign radio group and the PDF anchors only
// know the signable keys (basic, smart), so the server refuses a new package
// and refuses switching a signable one off (pricing.packageSigningProblems).
// The form therefore hides "Add package" (a note says why) and locks the
// On/Off switch of those keys instead of letting the owner find out from the
// error after Save; alarm.warnings (live problems with the stored list) are
// shown at the top. A server that reports customPackages: true gets the full
// form back. An older server that sends no `signing` block is treated as the
// locked case (that is what it enforces).

const BUILTIN = ['basic', 'smart'];
const COUNT_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six'];

// { custom, locked } from alarm.signing: `locked` = the keys that must stay
// in the list and enabled (none when custom packages are allowed).
function signingOf(alarm) {
  const s = alarm && alarm.signing && typeof alarm.signing === 'object' ? alarm.signing : null;
  const custom = Boolean(s && s.customPackages === true);
  const keys = s && Array.isArray(s.signableKeys) ? s.signableKeys.map((k) => String(k).toLowerCase()).filter(Boolean) : [];
  return { custom, locked: custom ? [] : keys.length ? keys : BUILTIN };
}
// Mirrors pricing.LIMITS.keyPattern on the server.
const SLUG_RE = /^[a-z][a-z0-9_]{1,23}$/;
const DEFAULT_LIMITS = { maxPackages: 12, unitMin: 100, unitMax: 100000, labelMax: 60, descMax: 200, featuresMax: 10, taxBpsMax: 5000 };

function fromAlarm(alarm) {
  const list = Array.isArray(alarm.packages) ? alarm.packages : [];
  return {
    packages: list.map((p) => ({
      key: String(p.key || p.package || '').toLowerCase(),
      label: p.label || '',
      desc: p.desc || '',
      price: centsToDollars(p.unitCents),
      enabled: p.enabled !== false,
      features: Array.isArray(p.features) ? p.features.join('\n') : '',
      lookupKey: p.lookupKey || '',
      stripePriceId: p.stripePriceId || '',
    })),
    taxRate: taxBpsOf(alarm) != null ? String(Number(taxBpsOf(alarm)) / 100) : '13',
    taxLabel: (alarm.tax && alarm.tax.taxLabel) || alarm.taxLabel || 'HST',
  };
}

function taxBpsOf(alarm) {
  if (alarm.tax && alarm.tax.taxBps != null) return alarm.tax.taxBps;
  return alarm.taxBps != null ? alarm.taxBps : null;
}

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+|_+$/g, '')
    .slice(0, 24);
}

// Half-up to the cent, the way Stripe rounds a single-line invoice.
function taxFor(unitCents, bps) {
  return Math.round((Number(unitCents) * Number(bps)) / 10000);
}

// The sync-stripe answer: { ok, products: {key: prod_…}, prices: {key: price_…},
// taxRateId, mode, created[], updated[], skipped[], notes[], catalog: { ok,
// problems[] }, log[] }. Anything else falls back to the raw JSON.
function SyncResult({ result, labels }) {
  if (!result) return null;
  const prices = result.prices && typeof result.prices === 'object' && !Array.isArray(result.prices) ? result.prices : null;
  const products = (result.products && typeof result.products === 'object' && result.products) || {};
  const list = (k) => (Array.isArray(result[k]) ? result[k].map(String) : []);
  const created = list('created');
  const updated = list('updated');
  const skipped = list('skipped');
  const notes = list('notes');
  const log = list('log');
  const catalog = result.catalog || null;
  const failed = result.ok === false;
  const known = ['ok', 'message', 'prices', 'products', 'taxRateId', 'mode', 'created', 'updated', 'skipped', 'notes', 'catalog', 'log', 'alarm', 'problems'];
  const extra = Object.fromEntries(Object.entries(result).filter(([k]) => !known.includes(k)));
  const actionFor = (key) => (created.includes(key) ? 'created' : updated.includes(key) ? 'updated' : 'unchanged');
  return (
    <div className="cts-result" role="status">
      <div className={failed ? 'error' : 'success'} style={{ margin: 0 }}>
        {result.message ||
          (failed
            ? 'Stripe sync failed.'
            : `Stripe catalog synced${result.mode ? ` (${result.mode} mode)` : ''}: ${created.length} created, ${updated.length} updated${skipped.length ? `, ${skipped.length} skipped (disabled)` : ''}.`)}
      </div>
      {catalog && (
        <div style={{ marginTop: 6, fontSize: 13 }}>
          <span className={`badge ${catalog.ok ? 'ok' : 'err'}`}>{catalog.ok ? 'prices match' : 'catalog mismatch'}</span>{' '}
          <span className="muted" style={{ fontSize: 12 }}>
            {catalog.ok ? 'Checkout can start for every enabled package.' : 'Checkout stays blocked until this is fixed:'}
          </span>
          {!catalog.ok && Array.isArray(catalog.problems) && catalog.problems.length > 0 && (
            <ul className="error" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {catalog.problems.map((p, i) => (
                <li key={i}>{typeof p === 'string' ? p : p.message || JSON.stringify(p)}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {prices && Object.keys(prices).length > 0 && (
        <div className="ct-table-wrap" style={{ marginTop: 8 }}>
          <table className="compact-table" style={{ minWidth: 0 }}>
            <thead>
              <tr>
                <th>Package</th>
                <th>Stripe price</th>
                <th>Stripe product</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(prices).map(([key, id]) => (
                <tr key={key}>
                  <td>
                    <strong>{(labels && labels[key]) || key}</strong> <span className="cts-key">{key}</span>
                  </td>
                  <td className="ct-mono">{String(id)}</td>
                  <td className="ct-mono muted">{products[key] ? String(products[key]) : '—'}</td>
                  <td>
                    <span className={`badge ${actionFor(key) === 'unchanged' ? 'pending' : 'ok'}`}>{actionFor(key)}</span>
                  </td>
                </tr>
              ))}
              {skipped.map((key) => (
                <tr key={`skip-${key}`} className="is-off">
                  <td>
                    <strong>{(labels && labels[key]) || key}</strong> <span className="cts-key">{key}</span>
                  </td>
                  <td className="muted">—</td>
                  <td className="muted">—</td>
                  <td>
                    <span className="badge completed">skipped (off)</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {result.taxRateId && (
        <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
          Tax rate: <span className="ct-mono">{String(result.taxRateId)}</span>
        </div>
      )}
      {notes.length > 0 && (
        <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 13, color: 'var(--warn)' }}>
          {notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      {log.length > 0 && (
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12 }}>Sync log ({log.length} lines)</summary>
          <pre>{log.join('\n')}</pre>
        </details>
      )}
      {Object.keys(extra).length > 0 && <pre>{JSON.stringify(extra, null, 2)}</pre>}
    </div>
  );
}

export default function PackagesForm({ alarm = {}, stripe = {}, onSaved, onDirty, tz }) {
  const [form, setForm] = useState(() => fromAlarm(alarm));
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [syncResult, setSyncResult] = useState(null);
  const [add, setAdd] = useState({ label: '', key: '', price: '' });
  const justSaved = useRef(false);

  const baseline = useMemo(() => JSON.stringify(fromAlarm(alarm)), [alarm]);
  const dirty = JSON.stringify(form) !== baseline;
  useReportDirty(onDirty, dirty);
  // After our own Save or Stripe sync the page reloads /api/settings; take the
  // server's copy (normalised values, fresh stripePriceIds) as the form state
  // so the baseline and the form move together and nothing reads as dirty.
  useEffect(() => {
    if (justSaved.current) {
      justSaved.current = false;
      setForm(fromAlarm(alarm));
    }
  }, [alarm]);

  const L = { ...DEFAULT_LIMITS, ...(alarm.pricingLimits || {}) };
  const taxBps = Math.round(Number(form.taxRate || 0) * 100);
  const taxOk = Number.isFinite(taxBps) && taxBps >= 0 && taxBps <= L.taxBpsMax;
  const { custom, locked } = useMemo(() => signingOf(alarm), [alarm]);
  const lockedList = locked.join(', ');
  const warnings = Array.isArray(alarm.warnings) ? alarm.warnings.map((w) => (typeof w === 'string' ? w : (w && w.message) || '')).filter(Boolean) : [];

  const problems = useMemo(() => {
    const out = [];
    if (!taxOk) out.push(`Tax rate must be between 0 and ${L.taxBpsMax / 100}%.`);
    if (!form.taxLabel.trim()) out.push('Tax label is required (e.g. HST).');
    if (form.packages.length > L.maxPackages) out.push(`At most ${L.maxPackages} packages.`);
    const keys = new Set();
    for (const p of form.packages) {
      if (!SLUG_RE.test(p.key)) out.push(`“${p.key || '(blank)'}” is not a valid key: 2–24 lowercase letters, digits or _, starting with a letter.`);
      if (keys.has(p.key)) out.push(`Package key “${p.key}” is used twice.`);
      keys.add(p.key);
      if (!p.label.trim()) out.push(`Package “${p.key}” needs a label.`);
      if (p.label.trim().length > L.labelMax) out.push(`Package “${p.key}”: label is longer than ${L.labelMax} characters.`);
      if (p.desc.trim().length > L.descMax) out.push(`Package “${p.key}”: description is longer than ${L.descMax} characters.`);
      const cents = dollarsToCents(p.price);
      if (!Number.isFinite(cents) || cents < L.unitMin || cents > L.unitMax) out.push(`Package “${p.key}”: monthly price must be between ${fmtMoney(L.unitMin)} and ${fmtMoney(L.unitMax)}.`);
      const feats = p.features.split('\n').map((x) => x.trim()).filter(Boolean);
      if (feats.length > L.featuresMax) out.push(`Package “${p.key}”: at most ${L.featuresMax} features.`);
    }
    if (form.packages.length && !form.packages.some((p) => p.enabled)) out.push('At least one package must be enabled.');
    if (!form.packages.length) out.push('Add at least one package.');
    // Mirror of pricing.packageSigningProblems, so the message is instant and
    // Save stays off (the switches below are locked; this catches a stored
    // list from an older build and anything the form did not draw).
    for (const key of locked) {
      const row = form.packages.find((p) => p.key === key);
      if (!row) out.push(`The “${key}” package must stay in the list and enabled: the agreement’s signing form always offers it.`);
      else if (!row.enabled) out.push(`“${row.label.trim() || key}” must stay enabled: the agreement’s signing form always offers it.`);
    }
    if (!custom) {
      for (const p of form.packages) {
        if (p.enabled && !locked.includes(p.key)) out.push(`“${p.label.trim() || p.key}” cannot be offered yet: the agreement’s signing form only offers ${lockedList}. Keep it disabled until custom packages are supported.`);
      }
    }
    return out;
  }, [form, taxOk, L.taxBpsMax, L.maxPackages, L.labelMax, L.descMax, L.unitMin, L.unitMax, L.featuresMax, custom, locked, lockedList]);

  const updateRow = (i, patch) => setForm((f) => ({ ...f, packages: f.packages.map((p, j) => (j === i ? { ...p, ...patch } : p)) }));
  const removeRow = (i) => setForm((f) => ({ ...f, packages: f.packages.filter((_, j) => j !== i) }));
  const move = (i, dir) =>
    setForm((f) => {
      const list = [...f.packages];
      const j = i + dir;
      if (j < 0 || j >= list.length) return f;
      [list[i], list[j]] = [list[j], list[i]];
      return { ...f, packages: list };
    });

  function addPackage(e) {
    e.preventDefault();
    const key = add.key || slugify(add.label);
    if (!SLUG_RE.test(key)) return setMsg('Error: The key must be 2–24 lowercase letters, digits or _ and start with a letter (e.g. premium).');
    if (form.packages.length >= L.maxPackages) return setMsg(`Error: At most ${L.maxPackages} packages.`);
    if (form.packages.some((p) => p.key === key)) return setMsg(`Error: A package with key “${key}” already exists.`);
    if (!add.label.trim()) return setMsg('Error: Give the package a label.');
    setMsg('');
    setForm((f) => ({
      ...f,
      packages: [...f.packages, { key, label: add.label.trim(), desc: '', price: add.price ? centsToDollars(dollarsToCents(add.price)) : '', enabled: true, features: '', lookupKey: '', stripePriceId: '' }],
    }));
    setAdd({ label: '', key: '', price: '' });
  }

  async function save() {
    if (problems.length) return setMsg(`Error: ${problems[0]}`);
    setBusy('save');
    setMsg('');
    try {
      await api.patch('/api/settings/alarm/packages', {
        packages: form.packages.map((p) => ({
          key: p.key,
          label: p.label.trim(),
          desc: p.desc.trim(),
          unitCents: dollarsToCents(p.price),
          enabled: Boolean(p.enabled),
          features: p.features
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
          lookupKey: p.lookupKey || undefined,
          stripePriceId: p.stripePriceId || undefined,
        })),
        taxBps,
        taxLabel: form.taxLabel.trim(),
      });
      justSaved.current = true;
      // The other admin screens cache the configured names / tax label
      // (bits.jsx usePricingConfig): make them re-read.
      invalidatePricingConfig();
      setMsg('Saved. New contracts use these prices; existing contracts keep theirs. Run “Sync prices to Stripe” so checkout matches.');
      onSaved && onSaved();
    } catch (e) {
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  async function syncStripe() {
    setBusy('sync');
    setSyncResult(null);
    try {
      const r = await api.post('/api/settings/alarm/packages/sync-stripe', {});
      setSyncResult(r && typeof r === 'object' ? r : { ok: true, message: String(r || 'Synced.') });
      // The sync stores the new price ids on the packages: re-seed the form
      // from the reload (otherwise it reads as dirty and a Save would send
      // the old blank ids back).
      justSaved.current = true;
      onSaved && onSaved();
    } catch (e) {
      setSyncResult({ ok: false, message: errText(e), ...(e.data && Array.isArray(e.data.problems) ? { problems: e.data.problems } : {}) });
    } finally {
      setBusy('');
    }
  }

  const enabledCount = form.packages.filter((p) => p.enabled).length;

  return (
    <div className="card">
      <div className="ct-head">
        <h2>
          <ShieldIcon /> Packages &amp; pricing
        </h2>
        <div style={{ flex: 1 }} />
        {stripe.mode === 'test' && <span className="ct-test-mode">TEST MODE</span>}
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        What homeowners can choose when they sign, and what Stripe charges every month. Tax is added on top and rounded per line the way Stripe
        does, so the amount shown here is the amount charged.
      </p>
      <div className="cts-note warn">
        <strong>Existing contracts keep their price.</strong> A package’s price is copied onto each agreement when the homeowner chooses it. Changing
        it here only affects agreements signed from now on; Stripe subscriptions already running are not touched.
      </div>
      {warnings.length > 0 && (
        <div className="cts-note warn" role="alert">
          <strong>The saved package list has a problem the agreement cannot work around:</strong>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="cts-grid" style={{ maxWidth: 520 }}>
        <Field label="Tax rate (%)" htmlFor="pk-tax" help="Ontario HST is 13. Used for every new quote and the Stripe tax rate check.">
          <input id="pk-tax" type="number" step="0.01" min={0} max={L.taxBpsMax / 100} value={form.taxRate} onChange={(e) => setForm((f) => ({ ...f, taxRate: e.target.value }))} className="cts-small-input" />
        </Field>
        <Field label="Tax label" htmlFor="pk-taxlabel" help="Printed next to the tax line (HST, GST, Tax).">
          <input id="pk-taxlabel" value={form.taxLabel} onChange={(e) => setForm((f) => ({ ...f, taxLabel: e.target.value }))} className="cts-small-input" maxLength={20} />
        </Field>
      </div>

      <div className="ct-table-wrap" style={{ marginTop: 12 }}>
        <table className="compact-table cts-pkg-table" style={{ minWidth: 980 }}>
          <thead>
            <tr>
              <th style={{ width: 110 }}>Key</th>
              <th style={{ minWidth: 170 }}>Label</th>
              <th style={{ minWidth: 200 }}>Description</th>
              <th style={{ width: 120 }} className="cts-num">
                Monthly
              </th>
              <th style={{ width: 90 }} className="cts-num">
                {form.taxLabel || 'Tax'}
              </th>
              <th style={{ width: 110 }} className="cts-num">
                Charged
              </th>
              <th style={{ minWidth: 190 }}>Features (one per line)</th>
              <th style={{ width: 150 }}>Stripe</th>
              <th style={{ width: 80 }}>On</th>
              <th style={{ width: 110 }} />
            </tr>
          </thead>
          <tbody>
            {form.packages.map((p, i) => {
              const cents = dollarsToCents(p.price);
              const okCents = Number.isFinite(cents) && cents >= L.unitMin && cents <= L.unitMax;
              const tax = okCents && taxOk ? taxFor(cents, taxBps) : null;
              return (
                <tr key={p.key || `new-${i}`} className={p.enabled ? '' : 'is-off'}>
                  <td className="cts-pkg-key">
                    {p.key}
                    {BUILTIN.includes(p.key) && (
                      <div>
                        <span className="badge pending" style={{ marginTop: 3 }}>
                          built-in
                        </span>
                      </div>
                    )}
                  </td>
                  <td>
                    <input value={p.label} onChange={(e) => updateRow(i, { label: e.target.value })} aria-label={`${p.key} label`} maxLength={L.labelMax} />
                  </td>
                  <td>
                    <input value={p.desc} onChange={(e) => updateRow(i, { desc: e.target.value })} aria-label={`${p.key} description`} placeholder="Shown under the name" maxLength={L.descMax} />
                  </td>
                  <td>
                    <div className="cts-money">
                      <input value={p.price} onChange={(e) => updateRow(i, { price: e.target.value })} onBlur={() => okCents && updateRow(i, { price: centsToDollars(cents) })} inputMode="decimal" aria-label={`${p.key} monthly price in dollars`} style={{ borderColor: okCents ? undefined : 'var(--danger)' }} />
                    </div>
                  </td>
                  <td className="cts-num muted">{tax == null ? '—' : fmtMoney(tax)}</td>
                  <td className="cts-num">
                    <strong>{tax == null ? '—' : fmtMoney(cents + tax)}</strong>
                    <div className="muted" style={{ fontSize: 11 }}>
                      per month
                    </div>
                  </td>
                  <td>
                    <textarea value={p.features} onChange={(e) => updateRow(i, { features: e.target.value })} aria-label={`${p.key} features`} placeholder={'24/7 monitoring\nMobile app'} rows={3} />
                  </td>
                  <td className="ct-mono" style={{ fontSize: 11 }}>
                    {p.stripePriceId ? (
                      <span title={p.lookupKey ? `lookup key ${p.lookupKey}` : ''}>{p.stripePriceId}</span>
                    ) : (
                      <span className="muted">
                        {p.lookupKey || 'not synced yet'}
                      </span>
                    )}
                  </td>
                  <td>
                    {/* A signable key cannot be switched off (the agreement always offers it); a
                        stored one that is off (older build) can still be switched back on. */}
                    <span title={locked.includes(p.key) ? `Always offered by the agreement’s signing form, so it cannot be switched off` : undefined} style={{ display: 'inline-block' }}>
                      <Switch
                        checked={p.enabled}
                        onChange={(v) => updateRow(i, { enabled: v })}
                        disabled={locked.includes(p.key) && p.enabled}
                        label={<span className="muted" style={{ fontSize: 11 }}>{p.enabled ? (locked.includes(p.key) ? 'always on' : 'on') : 'off'}</span>}
                        id={`pk-on-${p.key}`}
                      />
                    </span>
                  </td>
                  <td className="cts-pkg-actions">
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      <button type="button" className="secondary small" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move ${p.key} up`} title="Move up">
                        ↑
                      </button>
                      <button type="button" className="secondary small" onClick={() => move(i, 1)} disabled={i === form.packages.length - 1} aria-label={`Move ${p.key} down`} title="Move down">
                        ↓
                      </button>
                      {!BUILTIN.includes(p.key) && (
                        <button type="button" className="danger small" onClick={() => removeRow(i)} title="Remove from the list (saved on Save)">
                          Remove
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            {form.packages.length === 0 && (
              <tr>
                <td colSpan={10} className="muted" style={{ textAlign: 'center', padding: 18 }}>
                  {custom ? 'No packages configured. Add one below.' : 'No packages configured. Discard the changes to get the built-in packages back.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Help>
        {custom
          ? 'Built-in packages (basic, smart) can be renamed, re-priced or switched off but not removed: the agreement’s package choice maps to them. Switched-off packages stay on existing contracts.'
          : `Built-in packages (${lockedList}) can be renamed and re-priced but not removed or switched off: the agreement’s signing form always offers exactly these. A package that is switched off stays on the contracts that already use it.`}
      </Help>

      {custom ? (
        <form className="cts-pkg-add" onSubmit={addPackage}>
          <div>
            <label htmlFor="pk-add-label">New package label</label>
            <input id="pk-add-label" value={add.label} onChange={(e) => setAdd((a) => ({ ...a, label: e.target.value, key: a.key && a.key !== slugify(a.label) ? a.key : slugify(e.target.value) }))} placeholder="Premium Monitoring" />
          </div>
          <div style={{ flex: '0 1 160px' }}>
            <label htmlFor="pk-add-key">Key (slug)</label>
            <input id="pk-add-key" value={add.key} onChange={(e) => setAdd((a) => ({ ...a, key: slugify(e.target.value) }))} placeholder="premium" className="ct-mono" />
          </div>
          <div style={{ flex: '0 1 140px' }}>
            <label htmlFor="pk-add-price">Monthly ($)</label>
            <div className="cts-money">
              <input id="pk-add-price" value={add.price} onChange={(e) => setAdd((a) => ({ ...a, price: e.target.value }))} placeholder="39.99" inputMode="decimal" />
            </div>
          </div>
          <div style={{ flex: '0 0 auto' }}>
            <button type="submit" className="secondary">
              Add package
            </button>
          </div>
        </form>
      ) : (
        <div className="muted cts-pkg-locked" role="note" style={{ fontSize: 13, marginTop: 10 }}>
          Custom packages need the signing-form update; the {COUNT_WORDS[locked.length] || locked.length} built-in packages ({lockedList}) can be renamed and
          re-priced.
        </div>
      )}

      <Problems list={problems} dirty={dirty} />
      <SaveBar busy={busy === 'save'} dirty={dirty} msg={msg} onSave={save} saveLabel="Save packages" disabled={problems.length > 0}>
        {dirty && (
          <button type="button" className="secondary" onClick={() => setForm(fromAlarm(alarm))} disabled={!!busy}>
            Discard changes
          </button>
        )}
        <span className="muted" style={{ fontSize: 12 }}>
          {enabledCount} of {form.packages.length} enabled
          {alarm.pricingSource === 'code' || alarm.pricingSource === 'defaults' ? ' · code defaults (not saved yet)' : ''}
          {alarm.pricingUpdatedAt ? ` · last changed ${fmtWhen(alarm.pricingUpdatedAt, tz)}${alarm.pricingUpdatedBy ? ` by ${alarm.pricingUpdatedBy}` : ''}` : ''}
        </span>
      </SaveBar>

      <div className="cts-section">
        <h3>Stripe catalog</h3>
        <Help>
          Checkout refuses to start unless Stripe has a price for every enabled package at exactly the amount above and a tax rate matching the
          percentage. “Sync prices to Stripe” creates or updates those prices (idempotent, by lookup key) and records the ids here.
        </Help>
        <div style={{ margin: '8px 0' }}>
          <Dot ok={stripe.configured} label="Stripe key" />
          <Dot ok={stripe.taxRateSet} label="Tax rate id" title="STRIPE_TAX_RATE_ID in .env" />
          <Dot ok={stripe.catalogOk} label="Prices match" title="The last Stripe check found a price for every package at the configured amount" />
          <span className="muted" style={{ fontSize: 12 }}>
            {alarm.lastStripeCatalogSyncAt ? `Last synced ${fmtWhen(alarm.lastStripeCatalogSyncAt, tz)}` : 'Never synced from here'}
          </span>
        </div>
        <div className="cts-inline">
          <button type="button" onClick={syncStripe} disabled={!!busy || !stripe.configured || dirty} title={dirty ? 'Save your changes first' : !stripe.configured ? 'Set STRIPE_SECRET_KEY in .env first' : 'Create or update the Stripe prices for these packages'}>
            {busy === 'sync' ? 'Syncing…' : 'Sync prices to Stripe'}
          </button>
          {dirty && <span className="muted" style={{ fontSize: 12 }}>Save first, then sync.</span>}
          {!stripe.configured && (
            <span className="muted" style={{ fontSize: 12 }}>
              Stripe is not configured (STRIPE_SECRET_KEY).
            </span>
          )}
        </div>
        <SyncResult result={syncResult} labels={Object.fromEntries(form.packages.map((p) => [p.key, p.label]))} />
        {syncResult && Array.isArray(syncResult.problems) && syncResult.problems.length > 0 && (
          <ul className="error" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {syncResult.problems.map((p, i) => (
              <li key={i}>{typeof p === 'string' ? p : p.message || JSON.stringify(p)}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
