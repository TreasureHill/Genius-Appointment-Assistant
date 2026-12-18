import { useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link } from 'react-router-dom';
import Icon from './icons.jsx';
import { addressLine, statusMeta } from './format.js';

// Building blocks shared by every portal page (and by the setup and signing
// pages that build on this shell). Classes are in portal.css (pt-*); colours
// come from the CSS variables there, the brand ones from brandVars().
//
// Conventions: one primary action per area (.pt-btn-primary), secondary
// actions .pt-btn-secondary, quiet ones .pt-btn-ghost, destructive
// .pt-btn-danger. Status is never shown by colour alone: pills and notices
// always carry words and an icon.

/** Page title block: optional eyebrow, the h1, a subtitle and actions on the right. */
export function PageHeader({ title, subtitle, eyebrow, actions, children }) {
  return (
    <header className="pt-pagehead">
      <div className="pt-pagehead-text">
        {eyebrow && <p className="pt-eyebrow">{eyebrow}</p>}
        <h1 className="pt-h1">{title}</h1>
        {subtitle && <p className="pt-pagehead-sub">{subtitle}</p>}
        {children}
      </div>
      {actions && <div className="pt-pagehead-actions">{actions}</div>}
    </header>
  );
}

// Phone numbers ("416-555-0100", "+1 416 555 0100") and clock times ("9 a.m.",
// "5:30 p.m.") inside running text.
const KEEP_TOGETHER = /((?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}|\b\d{1,2}(?::\d{2})? [ap]\.m\.)/;

/**
 * Running text in which phone numbers and times never break across lines
 * (no "416-555-" at the end of one line and "0100" on the next).
 */
export function KeepTogether({ text }) {
  if (text === null || text === undefined || text === '') return null;
  if (typeof text !== 'string') return text;
  const parts = text.split(KEEP_TOGETHER);
  if (parts.length === 1) return text;
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <span className="pt-nowrap" key={i}>
        {part}
      </span>
    ) : (
      part
    )
  );
}

/**
 * "14 Tailspin Crescent, Markham · Agreement NW-2026-00007" for page
 * subtitles; the agreement number never breaks across lines.
 */
export function AgreementLine({ c }) {
  if (!c) return null;
  const where = addressLine(c);
  return (
    <>
      {where && <span>{where}</span>}
      {where && c.number && <span aria-hidden="true"> · </span>}
      {c.number && <span className="pt-nowrap">Agreement {c.number}</span>}
    </>
  );
}

/**
 * A white card. `title` renders an h2 (with an optional icon and a subtitle);
 * `actions` sit on the right of the title row.
 */
export function Card({ title, subtitle, icon, actions, children, className = '', id, as: Tag = 'section', flush = false, ...rest }) {
  const autoId = useId();
  const headingId = title ? `${id || autoId}-title` : undefined;
  return (
    <Tag className={`pt-card${flush ? ' pt-card-flush' : ''} ${className}`.trim()} id={id} aria-labelledby={headingId} {...rest}>
      {title && (
        <div className="pt-card-head">
          {icon && (
            <span className="pt-card-icon" aria-hidden="true">
              <Icon name={icon} size={20} />
            </span>
          )}
          <div className="pt-card-titles">
            <h2 className="pt-h2" id={headingId}>
              {title}
            </h2>
            {subtitle && <p className="pt-card-sub">{subtitle}</p>}
          </div>
          {actions && <div className="pt-card-actions">{actions}</div>}
        </div>
      )}
      {children}
    </Tag>
  );
}

const TONE_ICON = { info: 'info', brand: 'info', ok: 'checkCircle', warn: 'warning', danger: 'alert', neutral: 'info' };

/**
 * A notice strip: tone info | brand | ok | warn | danger | neutral. Problems
 * (warn, danger) are announced (role alert) unless `quiet`.
 */
export function Notice({ tone = 'info', title, children, actions, icon, quiet = false, className = '' }) {
  const role = !quiet && (tone === 'danger' || tone === 'warn') ? 'alert' : undefined;
  return (
    <div className={`pt-notice pt-tone-${tone} ${className}`.trim()} role={role}>
      <span className="pt-notice-icon" aria-hidden="true">
        <Icon name={icon || TONE_ICON[tone] || 'info'} size={20} />
      </span>
      <div className="pt-notice-body">
        {title && <p className="pt-notice-title">{title}</p>}
        {children && (
          <div className="pt-notice-text">{typeof children === 'string' ? <KeepTogether text={children} /> : children}</div>
        )}
        {actions && <div className="pt-notice-actions">{actions}</div>}
      </div>
    </div>
  );
}

/** A small pill with an icon and words. */
export function Pill({ tone = 'neutral', icon, children, className = '' }) {
  return (
    <span className={`pt-pill pt-tone-${tone} ${className}`.trim()}>
      {icon && <Icon name={icon} size={14} strokeWidth={2} />}
      <span>{children}</span>
    </span>
  );
}

/** The homeowner wording of an agreement status as a pill. */
export function StatusPill({ status, className = '' }) {
  const m = statusMeta(status);
  return (
    <Pill tone={m.tone} icon={m.icon} className={className}>
      {m.label}
    </Pill>
  );
}

/** Grey placeholder blocks while data loads (same size as what follows, so nothing jumps). */
export function Skeleton({ width = '100%', height = 16, className = '', style }) {
  return <span className={`pt-skeleton ${className}`.trim()} style={{ width, height, ...style }} aria-hidden="true" />;
}

/** A loading card: a title bar and a few lines. Announces "Loading" once. */
export function LoadingCard({ lines = 3, label = 'Loading', tall = false }) {
  return (
    <div className={`pt-card pt-loading-card${tall ? ' is-tall' : ''}`} role="status" aria-live="polite">
      <span className="pt-sr-only">{label}…</span>
      <Skeleton width="40%" height={20} />
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} width={i === lines - 1 ? '60%' : '100%'} height={14} style={{ marginTop: 12 }} />
      ))}
    </div>
  );
}

/** Nothing to show yet: an icon, a sentence and maybe one action. */
export function EmptyState({ icon = 'info', title, children, action }) {
  return (
    <div className="pt-empty">
      <span className="pt-empty-icon" aria-hidden="true">
        <Icon name={icon} size={24} />
      </span>
      {title && <p className="pt-empty-title">{title}</p>}
      {children && <div className="pt-empty-text">{children}</div>}
      {action && <div className="pt-empty-action">{action}</div>}
    </div>
  );
}

/** A spinning ring for buttons and short waits (hidden from screen readers). */
export function Spinner({ size = 16 }) {
  return <span className="pt-spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}

/** A link styled as a button (react-router). */
export function ButtonLink({ to, variant = 'primary', icon, iconAfter, children, className = '', ...rest }) {
  return (
    <Link to={to} className={`pt-btn pt-btn-${variant} ${className}`.trim()} {...rest}>
      {icon && <Icon name={icon} size={18} />}
      <span>{children}</span>
      {iconAfter && <Icon name={iconAfter} size={18} />}
    </Link>
  );
}

/**
 * A link to another site (Stripe's pages): new tab, no opener, an icon, and
 * the words "opens in a new tab" for screen readers.
 */
export function ExternalLink({ href, children, className = '', variant, icon }) {
  const cls = variant ? `pt-btn pt-btn-${variant} ${className}` : `pt-link ${className}`;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={cls.trim()}>
      {icon && <Icon name={icon} size={18} />}
      <span>{children}</span>
      <Icon name="external" size={variant ? 16 : 14} className="pt-ext-icon" />
      <span className="pt-sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** A labelled form row: label, the control, a hint and an error tied to it. */
export function Field({ id, label, hint, error, optional = false, children, className = '' }) {
  return (
    <div className={`pt-field${error ? ' has-error' : ''} ${className}`.trim()}>
      <label className="pt-label" htmlFor={id}>
        {label}
        {optional && <span className="pt-optional"> (optional)</span>}
      </label>
      {children}
      {hint && (
        <p className="pt-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error && (
        <p className="pt-field-error" id={`${id}-error`} role="alert">
          <Icon name="alert" size={16} />
          <span>{error}</span>
        </p>
      )}
    </div>
  );
}

/**
 * After a failed submit: apply the state updates now (fields enabled again,
 * the error in the page), then move focus. Batched updates would leave the
 * field disabled when focus() runs, and focus would fall to the page.
 * @param {Function} update the setState calls
 * @param {{current?: HTMLElement}|HTMLElement|Function|null} [target] a ref, an element, or a function that returns one
 */
export function updateThenFocus(update, target) {
  flushSync(update);
  const el = typeof target === 'function' ? target() : target && 'current' in target ? target.current : target;
  if (el && typeof el.focus === 'function') el.focus();
}

/** aria-describedby for a Field's control. */
export function describedBy(id, { hint = false, error = false } = {}) {
  const ids = [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean);
  return ids.length ? ids.join(' ') : undefined;
}

/** A password input with a Show / Hide button. Never pre-filled, never logged. */
export function PasswordInput({ id, value, onChange, autoComplete = 'current-password', invalid = false, describedById, autoFocus = false, required = true, disabled = false, inputRef }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="pt-password">
      <input
        id={id}
        ref={inputRef}
        className="pt-input"
        type={shown ? 'text' : 'password'}
        value={value}
        onChange={onChange}
        autoComplete={autoComplete}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={invalid || undefined}
        aria-describedby={describedById}
        autoFocus={autoFocus}
        required={required}
        disabled={disabled}
      />
      <button type="button" className="pt-password-toggle" onClick={() => setShown((s) => !s)} aria-pressed={shown} aria-controls={id} disabled={disabled}>
        <Icon name={shown ? 'eyeOff' : 'eye'} size={18} />
        <span>{shown ? 'Hide' : 'Show'}</span>
      </button>
    </div>
  );
}

/** The rest of the new-password rule, shown before the first try (the server checks the same). */
export const NEW_PASSWORD_HINT = 'Do not use your email address or a common password. A short sentence is easy to remember and hard to guess.';

/**
 * The live length rule under a new-password field: always one line (no
 * layout shift), a circle that becomes a check when the password is long
 * enough. Screen readers hear only the moment it becomes long enough.
 */
export function PasswordRule({ id, value, min }) {
  const len = String(value || '').length;
  const met = len >= min;
  const left = min - len;
  return (
    <>
      <p className={`pt-rule${met ? ' is-met' : ''}`} id={id}>
        <Icon name={met ? 'checkCircle' : 'circle'} size={16} />
        <span>
          At least {min} characters
          {met ? ' · long enough' : len > 0 ? ` · ${left} more to go` : ''}
        </span>
      </p>
      <span className="pt-sr-only" aria-live="polite">
        {met ? 'The new password is long enough.' : ''}
      </span>
    </>
  );
}

/** An on/off switch (a checkbox with role="switch": keyboard and screen readers for free). */
export function Switch({ id, checked, onChange, disabled = false, label, description }) {
  return (
    <div className="pt-switch-row">
      <div className="pt-switch-text">
        <label htmlFor={id} className="pt-switch-label">
          {label}
        </label>
        {description && (
          <p className="pt-hint" id={`${id}-desc`}>
            {description}
          </p>
        )}
      </div>
      <span className="pt-switch-control">
        <span className="pt-switch-state" aria-hidden="true">
          {checked ? 'On' : 'Off'}
        </span>
        <span className="pt-switch">
          <input id={id} type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} disabled={disabled} aria-describedby={description ? `${id}-desc` : undefined} />
          <span className="pt-switch-track" aria-hidden="true">
            <span className="pt-switch-thumb" />
          </span>
        </span>
      </span>
    </div>
  );
}

/**
 * A polite live region that is always in the page (so a change is announced)
 * and shows `children` when there is something to say.
 */
export function LiveMessage({ tone = 'ok', children, className = '' }) {
  return (
    <div className={`pt-live ${className}`.trim()} role="status" aria-live="polite">
      {children ? (
        <span className={`pt-live-msg pt-tone-text-${tone}`}>
          <Icon name={tone === 'danger' ? 'alert' : tone === 'warn' ? 'warning' : 'checkCircle'} size={16} />
          <span>{children}</span>
        </span>
      ) : null}
    </div>
  );
}

/** Copy a short, non-secret value (the account number). */
export function CopyButton({ text, label = 'Copy' }) {
  const [done, setDone] = useState('');
  async function copy() {
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    setDone(ok ? 'Copied' : 'Select the number to copy it');
    setTimeout(() => setDone(''), 2500);
  }
  return (
    <span className="pt-copy">
      <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm" onClick={copy} aria-label={`${label} ${text}`}>
        <Icon name={done === 'Copied' ? 'check' : 'copy'} size={16} />
        <span>{done === 'Copied' ? 'Copied' : label}</span>
      </button>
      <span className="pt-sr-only" role="status" aria-live="polite">
        {done}
      </span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * Dialog behaviour: focus the dialog when it opens (its title is announced),
 * keep Tab inside, Escape closes (unless busy), the page behind does not
 * scroll, and focus returns to the opener on close.
 */
export function useDialog(ref, onClose, { busy = false, initialFocus } = {}) {
  const latest = useRef({ onClose, busy });
  latest.current = { onClose, busy };
  useEffect(() => {
    const opener = document.activeElement;
    const node = ref.current;
    const target = (initialFocus && initialFocus.current) || node;
    if (target) target.focus({ preventScroll: true });
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    function onKey(e) {
      if (e.key === 'Escape') {
        if (!latest.current.busy) {
          e.preventDefault();
          latest.current.onClose();
        }
        return;
      }
      if (e.key !== 'Tab' || !node) return;
      const els = [...node.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!els.length) {
        e.preventDefault();
        node.focus();
        return;
      }
      const first = els[0];
      const last = els[els.length - 1];
      const active = document.activeElement;
      if (!node.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === node)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      if (opener && opener !== document.body && document.contains(opener) && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
    };
  }, [ref]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * A modal dialog (a bottom sheet on phones). The parent mounts it to open it
 * and unmounts it to close it. `onSubmit` makes the body a form.
 */
export function Dialog({ title, description, onClose, busy = false, children, footer, onSubmit, size = 'md', initialFocus, tone }) {
  const ref = useRef(null);
  const ids = useId();
  useDialog(ref, onClose, { busy, initialFocus });
  const Body = onSubmit ? 'form' : 'div';
  return (
    <div className="pt-overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <Body
        className={`pt-dialog pt-dialog-${size}${tone ? ` pt-dialog-${tone}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${ids}-t`}
        aria-describedby={description ? `${ids}-d` : undefined}
        tabIndex={-1}
        ref={ref}
        onSubmit={
          onSubmit
            ? (e) => {
                e.preventDefault();
                if (!busy) onSubmit(e);
              }
            : undefined
        }
        noValidate={onSubmit ? true : undefined}
      >
        <div className="pt-dialog-head">
          <h2 className="pt-h2" id={`${ids}-t`}>
            {title}
          </h2>
          <button type="button" className="pt-icon-btn" onClick={onClose} disabled={busy} aria-label="Close">
            <Icon name="close" size={20} />
          </button>
        </div>
        <div className="pt-dialog-body">
          {description && (
            <p className="pt-dialog-desc" id={`${ids}-d`}>
              {description}
            </p>
          )}
          {children}
        </div>
        {footer && <div className="pt-dialog-foot">{footer}</div>}
      </Body>
    </div>
  );
}
