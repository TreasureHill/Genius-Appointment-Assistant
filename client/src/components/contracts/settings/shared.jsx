import { useEffect, useRef, useState } from 'react';
import { api } from '../../../api';
import { fmtDateTime } from '../../../time';
import { errText } from '../fmt.js';
import '../ct-admin.css';
import './ct-settings.css';

// Small pieces shared by the Monitoring → Settings forms (branding, packages,
// reminders, install defaults, email provider, template editors, webhook
// log). Each form keeps its own state; these only give them the same look:
// labelled fields with help text, switches, a save bar with the dirty marker,
// inline confirm panels and the "not available yet" hint for endpoints the
// server does not offer (yet).

// A feature the server does not offer: route not mounted (404), not
// implemented (501), integration off (503) or one of the known error codes.
// List and action endpoints treat every 404 as "unavailable" (an unmounted
// router answers them with the contracts router's generic not_found). For a
// single resource fetched by key, pass `resource: true`: a JSON `not_found`
// is then a real "no such template", which the caller shows as an ordinary
// error rather than as a deploy hint.
export function isUnavailable(e, { resource = false } = {}) {
  if (!e) return false;
  const status = Number(e.status);
  const code = (e.data && e.data.error) || e.message || '';
  if (status === 404) return !(resource && code === 'not_found');
  if (status === 501 || status === 503) return true;
  return ['not_configured', 'not_available', 'not_implemented'].includes(code);
}

export function Unavailable({ err, what = 'This part' }) {
  const code = err && ((err.data && err.data.error) || err.message);
  const notFound = err && Number(err.status) === 404;
  return (
    <div className="card alert alert-warn cts-unavailable" role="status">
      <strong>{what} is not available yet.</strong>{' '}
      {notFound
        ? 'The server does not have this endpoint — deploy the latest build (server and client) and reload.'
        : errText(err)}
      {code ? <span className="ct-mono muted"> ({[err.status, code].filter(Boolean).join(' ')})</span> : null}
    </div>
  );
}

// "Error: …" lines in red, everything else in green (same convention as the
// other contract screens).
export function Msg({ msg, style }) {
  if (!msg) return null;
  const isErr = /^(Error|Test failed)/.test(msg);
  return (
    <div className={isErr ? 'error' : 'success'} role="status" style={{ margin: 0, ...style }}>
      {msg}
    </div>
  );
}

export function Help({ children, style }) {
  if (!children) return null;
  return (
    <div className="cts-help" style={style}>
      {children}
    </div>
  );
}

export function Field({ label, help, htmlFor, children, wide, style }) {
  return (
    <div className={`cts-field${wide ? ' cts-wide' : ''}`} style={style}>
      {label && <label htmlFor={htmlFor}>{label}</label>}
      {children}
      <Help>{help}</Help>
    </div>
  );
}

export function Section({ title, hint, children, id }) {
  return (
    <section className="cts-section" id={id}>
      {title && <h3>{title}</h3>}
      <Help>{hint}</Help>
      {children}
    </section>
  );
}

// Checkbox drawn as a switch. Stays a native input (label click, space
// toggles, focus ring on the track).
export function Switch({ checked, onChange, label, help, disabled, id }) {
  return (
    <label className={`cts-switch${disabled ? ' is-disabled' : ''}`} htmlFor={id}>
      <input id={id} type="checkbox" role="switch" aria-checked={Boolean(checked)} checked={Boolean(checked)} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="cts-switch-track" aria-hidden="true">
        <span className="cts-switch-thumb" />
      </span>
      <span className="cts-switch-text">
        {label}
        <Help>{help}</Help>
      </span>
    </label>
  );
}

export function SaveBar({ busy, dirty, msg, onSave, saveLabel = 'Save', busyLabel = 'Saving…', disabled, children }) {
  return (
    <div className="cts-savebar">
      <button type="button" onClick={onSave} disabled={busy || disabled || !dirty}>
        {busy ? busyLabel : saveLabel}
      </button>
      {children}
      {dirty && !busy && <span className="cts-dirty">Unsaved changes</span>}
      <Msg msg={msg} />
    </div>
  );
}

// Validation problems under a form. Shown whenever there are any (the Save
// button is disabled meanwhile): red while the user is editing, amber when
// the values as saved already fail a check and nothing has been typed yet.
export function Problems({ list, dirty, style }) {
  if (!Array.isArray(list) || list.length === 0) return null;
  return (
    <div className={`cts-problems${dirty ? '' : ' is-saved'}`} style={style}>
      {!dirty && <div className="cts-problems-lead">The saved values fail these checks; correct them to enable Save:</div>}
      <ul>
        {list.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </div>
  );
}

// Inline confirmation for irreversible actions (replaces window.confirm).
export function ConfirmPanel({ text, confirmLabel = 'Confirm', cancelLabel = 'Cancel', onConfirm, onCancel, busy, danger }) {
  const ref = useRef(null);
  useEffect(() => {
    if (ref.current) ref.current.focus();
  }, []);
  return (
    <div className={`cts-confirm${danger ? ' danger' : ''}`} role="alertdialog" aria-live="polite" aria-label={typeof text === 'string' ? text : undefined}>
      <span style={{ flex: 1, minWidth: 200 }}>{text}</span>
      <button ref={ref} type="button" className={danger ? 'danger small' : 'small'} onClick={onConfirm} disabled={busy}>
        {busy ? 'Working…' : confirmLabel}
      </button>
      <button type="button" className="secondary small" onClick={onCancel} disabled={busy}>
        {cancelLabel}
      </button>
    </div>
  );
}

// Health line for a provider check ({ ok, checkedAt, message }); the time in
// the schedule timezone like every other timestamp on the monitoring pages.
export function HealthLine({ h, tz }) {
  if (!h || !h.checkedAt) return <span className="muted">not tested yet</span>;
  return (
    <>
      <span className={`badge ${h.ok ? 'ok' : 'err'}`}>{h.ok ? 'ok' : 'error'}</span>{' '}
      <span className="muted" style={{ fontSize: 12 }}>
        {h.message} · {fmtWhen(h.checkedAt, tz)}
      </span>
    </>
  );
}

export function Dot({ ok, label, title }) {
  return (
    <span style={{ marginRight: 12, whiteSpace: 'nowrap' }} title={title}>
      <span className={`badge ${ok ? 'ok' : 'err'}`}>{ok ? 'yes' : 'no'}</span>{' '}
      <span className="muted" style={{ fontSize: 12 }}>
        {label}
      </span>
    </span>
  );
}

// Integer list as chips: Enter / comma / space adds, Backspace on an empty
// box removes the last one. Values are kept unique and sorted.
export function IntChips({ value = [], onChange, min = 0, max = 365, placeholder = 'add…', id, disabled, ariaLabel }) {
  const [draft, setDraft] = useState('');
  const inputRef = useRef(null);

  function commit() {
    const n = Number(draft.trim());
    setDraft('');
    if (draft.trim() === '' || !Number.isInteger(n) || n < min || n > max) return;
    if (value.includes(n)) return;
    onChange([...value, n].sort((a, b) => a - b));
  }
  function onKey(e) {
    if (e.key === 'Enter' || e.key === ',' || e.key === ' ') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Backspace' && !draft && value.length) {
      e.preventDefault();
      onChange(value.slice(0, -1));
    }
  }
  return (
    <div className="cts-chips" onClick={() => inputRef.current && inputRef.current.focus()}>
      {value.map((v) => (
        <span key={v} className="cts-chip">
          {v}
          <button type="button" onClick={() => onChange(value.filter((x) => x !== v))} aria-label={`Remove ${v}`} disabled={disabled}>
            ×
          </button>
        </span>
      ))}
      <input
        ref={inputRef}
        id={id}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={draft}
        placeholder={value.length ? placeholder : `e.g. 1, 3, 7 (${min}–${max})`}
        aria-label={ariaLabel}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        onBlur={commit}
      />
    </div>
  );
}

// Warn before the tab closes while a form has unsaved changes.
export function useBeforeUnload(dirty) {
  useEffect(() => {
    if (!dirty) return undefined;
    const handler = (e) => {
      e.preventDefault();
      e.returnValue = '';
      return '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);
}

// Report a form's dirty state to the page (which guards tab switches) and
// clear it when the form unmounts.
export function useReportDirty(onDirty, dirty) {
  useEffect(() => {
    if (onDirty) onDirty(dirty);
    return () => onDirty && onDirty(false);
  }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
}

// api.js has no PUT; the template editor needs one. Same error shape as
// api.js (err.status, err.data, short code in err.message).
export async function putJson(url, body) {
  const res = await api.raw(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    const err = new Error((data && (data.error || data.message)) || res.statusText);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// Rows from a list endpoint whatever its envelope: [] | { items } | { rows } …
export function listOf(r, ...keys) {
  if (Array.isArray(r)) return r;
  if (!r || typeof r !== 'object') return [];
  for (const k of [...keys, 'items', 'rows', 'templates', 'events', 'data']) if (Array.isArray(r[k])) return r[k];
  return [];
}

export function fmtWhen(d, tz) {
  if (!d) return '';
  return fmtDateTime(d, tz);
}

// errText plus the other validation problems the route listed (data.problems).
export function errDetail(e) {
  const base = errText(e);
  const list = e && e.data && Array.isArray(e.data.problems) ? e.data.problems.map((x) => (x && x.message) || '').filter(Boolean) : [];
  const rest = list.filter((m) => m !== base);
  return rest.length ? `${base} Also: ${rest.join('; ')}` : base;
}

export const HEX_RE = /^#[0-9a-f]{6}$/i;
export const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

// "24.99" ↔ 2499
export function centsToDollars(c) {
  if (c == null || c === '' || !Number.isFinite(Number(c))) return '';
  return (Number(c) / 100).toFixed(2);
}
export function dollarsToCents(s) {
  const n = Number(String(s).replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100);
}
