import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { ENVELOPE_META } from './bits.jsx';
import { agoText, clockText, errText, sentence, sentences, untilText } from './fmt.js';
import './ct-widgets.css';

// The quick DocuSign check (docs/clients-portal-design.md §9).
//
//   <RefreshButton contractId={id} lastCheckedAt={..} nextCheckAt={..}
//                  envelopeStatus={..} onRefreshed={(detail) => ...} />
//
// POST /api/contracts/:id/refresh → { refresh: { checked, reason, envelope,
// stripe, warnings, lastCheckedAt, nextCheckAt, completion? }, ...detail }.
// reason: checked | too_soon | final | no_envelope | not_configured. A check
// that is not due yet is a neutral note, never an error ("DocuSign allows
// one check every 15 minutes — next at 3:45 p.m."). The result is announced
// in a polite live region and shown in a small bubble under the button; the
// bubble is positioned on the page (fixed), so table cells and scrolling
// wrappers never cut it off and nothing around the button moves.
//
// variant="compact": icon only (table rows). variant="labelled": icon +
// "Check DocuSign" + a quiet "Checked 4 min ago" (page headers).

const FINAL = new Set(['completed', 'declined', 'voided']);
const NOTE_MS = 10000;

/** Hover / focus text: "Checked 4 min ago · next DocuSign check in about 11 min". */
export function refreshTooltip({ lastCheckedAt, nextCheckAt, envelopeStatus, now = new Date() }) {
  if (FINAL.has(envelopeStatus)) {
    const label = (ENVELOPE_META[envelopeStatus] || {}).label || 'Final';
    return `${label} — DocuSign is not checked again`;
  }
  const last = lastCheckedAt ? `Checked ${agoText(lastCheckedAt, now)}` : 'Not checked yet';
  const next = nextCheckAt ? `next DocuSign check ${untilText(nextCheckAt, now)}` : 'DocuSign is checked every 5 minutes';
  return `${last} · ${next}`;
}

/** The sentence for a refresh answer (`refresh` of the response). Pure. */
export function refreshNote(refresh, { tz, envelopeStatus } = {}) {
  const r = refresh || {};
  const warnings = (Array.isArray(r.warnings) ? r.warnings : []).filter(Boolean);
  const env = r.envelope || {};
  let text = '';
  let tone = 'info';
  if (r.reason === 'too_soon') {
    const wait = Number(env.retryAfter) || 0;
    if (wait > 0 && wait < 60) text = `Checked a moment ago. Try again in ${wait} s.`;
    else text = `DocuSign allows one check every 15 minutes — next at ${clockText(r.nextCheckAt, tz) || 'a few minutes from now'}.`;
  } else if (r.reason === 'final') {
    const label = ((ENVELOPE_META[env.envelopeStatus || envelopeStatus] || {}).label || '').toLowerCase();
    text = label ? `This agreement is final (${label}), so DocuSign is not checked again.` : 'This agreement is final, so DocuSign is not checked again.';
  } else if (r.reason === 'no_envelope') {
    text = 'There is nothing to check with DocuSign yet.';
  } else if (r.reason === 'not_configured') {
    tone = 'warn';
    text = 'DocuSign is not set up, so it cannot be checked.';
  } else if (r.checked) {
    tone = 'ok';
    const changed = env.changed || env.signersChanged || env.completed;
    const label = ((ENVELOPE_META[env.envelopeStatus] || {}).label || '').toLowerCase();
    text = changed ? `Checked with DocuSign. Updated${label ? ` (${label})` : ''}.` : 'Checked with DocuSign. Nothing new yet.';
  } else {
    text = 'Checked.';
  }
  if (r.completion && r.completion.done) text = sentences(text, 'The signed copy and the next steps are done');
  if (r.stripe && !r.stripe.error) text = sentences(text, 'Payments synced with Stripe');
  const notConfigured = warnings.filter((w) => /not configured/i.test(w));
  const other = warnings.filter((w) => !/not configured/i.test(w) && !(r.reason === 'not_configured' && /docusign/i.test(w)));
  if (other.length) tone = 'warn';
  const extra = [...other, ...notConfigured.filter((w) => !(r.reason === 'not_configured' && /docusign/i.test(w)))];
  return { tone, text: sentences(text, ...extra.map(sentence)) };
}

function RefreshIcon({ size = 16 }) {
  return (
    <svg className="ct-refresh-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

export default function RefreshButton({
  contractId,
  lastCheckedAt = null,
  nextCheckAt = null,
  envelopeStatus = '',
  variant = 'compact',
  label = 'Check DocuSign',
  tz,
  onRefreshed,
  disabled = false,
  disabledReason = '',
  align = 'end',
  className = '',
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null); // { tone, text }
  const [hover, setHover] = useState(false);
  const [times, setTimes] = useState({ last: lastCheckedAt, next: nextCheckAt });
  const [now, setNow] = useState(() => new Date());
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const timer = useRef(null);
  const mounted = useRef(true);
  const tipId = useId();
  const liveId = useId();

  // New props (a parent re-read) win over what the last click returned.
  useEffect(() => {
    setTimes({ last: lastCheckedAt, next: nextCheckAt });
  }, [lastCheckedAt, nextCheckAt]);

  // Set again on every mount: StrictMode mounts, unmounts and mounts again.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const tooltip = disabled && disabledReason ? disabledReason : refreshTooltip({ lastCheckedAt: times.last, nextCheckAt: times.next, envelopeStatus, now });
  const open = Boolean(note) || hover;

  const place = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const width = Math.min(300, window.innerWidth - 16);
    let left = align === 'start' ? r.left : r.right - width;
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    const below = r.bottom + 8;
    const top = below + 90 > window.innerHeight && r.top > 110 ? null : below;
    setPos({ left, width, top, bottom: top == null ? window.innerHeight - r.top + 8 : null });
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return undefined;
    place();
    const onMove = () => place();
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [open, place]);

  useEffect(() => {
    if (!note) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setNote(null);
    };
    const onDown = (e) => {
      if (btnRef.current && !btnRef.current.contains(e.target)) setNote(null);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [note]);

  function showNote(n) {
    if (timer.current) clearTimeout(timer.current);
    setNote(n);
    timer.current = setTimeout(() => {
      if (mounted.current) setNote(null);
    }, NOTE_MS);
  }

  async function check() {
    if (busy || disabled || !contractId) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await api.post(`/api/contracts/${contractId}/refresh`, {});
      if (!mounted.current) return;
      const r = (res && res.refresh) || {};
      if (r.lastCheckedAt !== undefined || r.nextCheckAt !== undefined) {
        setTimes({ last: r.lastCheckedAt ?? times.last, next: r.nextCheckAt ?? null });
      }
      showNote(refreshNote(r, { tz, envelopeStatus }));
      if (onRefreshed) onRefreshed(res);
    } catch (e) {
      if (mounted.current) showNote({ tone: 'err', text: sentence(errText(e)) });
    } finally {
      if (mounted.current) {
        setBusy(false);
        setNow(new Date());
      }
    }
  }

  const enter = () => {
    setNow(new Date());
    setHover(true);
  };
  const leave = () => setHover(false);

  const labelled = variant === 'labelled';
  const status = labelled && !FINAL.has(envelopeStatus) && times.last ? `Checked ${agoText(times.last, now)}` : '';

  return (
    <span className={`ct-refresh${labelled ? ' is-labelled' : ''}${className ? ` ${className}` : ''}`}>
      <button
        ref={btnRef}
        type="button"
        className={labelled ? 'secondary small ct-refresh-btn' : 'ct-icon-btn ct-refresh-btn'}
        onClick={check}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onFocus={enter}
        onBlur={leave}
        disabled={disabled || busy}
        aria-busy={busy || undefined}
        aria-label={labelled ? undefined : busy ? 'Checking DocuSign' : label}
        aria-describedby={tipId}
        data-busy={busy ? 'true' : undefined}
      >
        <RefreshIcon size={labelled ? 15 : 16} />
        {labelled && <span>{busy ? 'Checking…' : label}</span>}
      </button>
      {status && (
        <span className="ct-refresh-status muted" aria-hidden="true">
          {status}
        </span>
      )}
      <span id={tipId} className="sr-only">
        {tooltip}
      </span>
      <span id={liveId} className="sr-only" role="status" aria-live="polite">
        {note ? note.text : ''}
      </span>
      {open && pos && (
        <span
          className={`ct-bubble${note ? ` is-${note.tone}` : ' is-tip'}`}
          style={{ left: pos.left, width: pos.width, top: pos.top ?? undefined, bottom: pos.bottom ?? undefined }}
          aria-hidden="true"
        >
          <span className="ct-bubble-inner">{note ? note.text : tooltip}</span>
        </span>
      )}
    </span>
  );
}
