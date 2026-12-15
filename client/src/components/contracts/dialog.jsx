import { useEffect, useRef, useState } from 'react';
import './ct-admin.css';

// Dialog behaviour shared by the monitoring contract screens (the prepare /
// edit agreement dialog, the cancel-monitoring dialog, the small confirm and
// prompt dialogs that replaced window.prompt() / window.confirm()). Same
// contract as the Clients page dialogs (design §5: real components,
// keyboard-accessible):
//   - the card is focused when the dialog opens, so its title is announced
//     (give it role="dialog" aria-modal="true" aria-labelledby tabIndex={-1})
//   - Tab / Shift+Tab stay inside the card
//   - Escape closes (unless `closeDisabled`, e.g. while a request runs)
//   - focus returns to the element that opened the dialog when it unmounts
// The latest onClose is read through a ref, so a handler the parent creates
// inline does not re-run the effect (and re-focus the card on every parent
// render).

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function useDialogFocus(cardRef, onClose, { closeDisabled = false } = {}) {
  const latest = useRef({ onClose, closeDisabled });
  latest.current = { onClose, closeDisabled };
  useEffect(() => {
    const opener = document.activeElement;
    const card = cardRef.current;
    if (card) card.focus({ preventScroll: true });
    function onKey(e) {
      if (e.key === 'Escape') {
        if (!latest.current.closeDisabled) {
          e.preventDefault();
          latest.current.onClose();
        }
        return;
      }
      if (e.key !== 'Tab' || !card) return;
      const els = [...card.querySelectorAll(FOCUSABLE)];
      if (!els.length) {
        e.preventDefault();
        card.focus();
        return;
      }
      const first = els[0];
      const last = els[els.length - 1];
      const active = document.activeElement;
      if (!card.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === card)) {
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
      if (opener && opener !== document.body && document.contains(opener) && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
    };
  }, [cardRef]);
}

let dialogSeq = 0;

// A small confirm / prompt dialog on the hook above (replaces window.confirm
// and window.prompt). Props:
//   title, intro          — heading and the sentence under it
//   fields                — optional inputs: [{ key, label, type ('text' |
//                           'email' | 'tel' | 'textarea'), placeholder,
//                           initial, required, hint }]; the first one is
//                           focused when the dialog opens
//   confirmLabel, busyLabel, cancelLabel, danger
//   busy                  — the request is running: controls disabled, no close
//   error                 — a sentence shown in red (the parent's message)
//   onConfirm(values)     — values keyed by field key, trimmed
//   onClose()
// The dialog does not close itself: the parent unmounts it when the request
// has succeeded (and keeps it open, with `error`, when it failed).
export function ActionDialog({ title, intro, fields = [], confirmLabel = 'Confirm', busyLabel = 'Working…', cancelLabel = 'Cancel', danger = false, busy = false, error = '', onConfirm, onClose }) {
  const cardRef = useRef(null);
  const firstRef = useRef(null);
  const [ids] = useState(() => {
    dialogSeq += 1;
    return { title: `ct-dialog-title-${dialogSeq}`, desc: `ct-dialog-desc-${dialogSeq}`, field: `ct-dialog-field-${dialogSeq}` };
  });
  const [values, setValues] = useState(() => Object.fromEntries(fields.map((f) => [f.key, f.initial == null ? '' : String(f.initial)])));
  useDialogFocus(cardRef, onClose, { closeDisabled: busy });
  // A prompt starts in its first field (the hook focused the card so the
  // title is announced first; the field is the next thing to do).
  useEffect(() => {
    if (firstRef.current) firstRef.current.focus({ preventScroll: true });
  }, []);

  const missing = fields.filter((f) => f.required && !String(values[f.key] || '').trim());
  function submit(e) {
    e.preventDefault();
    if (busy || missing.length) return;
    onConfirm(Object.fromEntries(fields.map((f) => [f.key, String(values[f.key] || '').trim()])));
  }

  return (
    <div className="modal-overlay" onClick={() => !busy && onClose()}>
      <form
        className="card ct-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={ids.title}
        aria-describedby={intro ? ids.desc : undefined}
        tabIndex={-1}
        ref={cardRef}
        onClick={(e) => e.stopPropagation()}
        onSubmit={submit}
        style={{ maxWidth: 520 }}
      >
        <div className="ct-head">
          <h2 id={ids.title}>{title}</h2>
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary small" onClick={onClose} disabled={busy} aria-label="Close">
            Close
          </button>
        </div>
        {intro && (
          <p id={ids.desc} className="muted" style={{ marginTop: 0, fontSize: 13 }}>
            {intro}
          </p>
        )}
        {fields.map((f, i) => {
          const id = `${ids.field}-${f.key}`;
          const common = {
            id,
            value: values[f.key],
            placeholder: f.placeholder,
            disabled: busy,
            autoComplete: 'off',
            ref: i === 0 ? firstRef : undefined,
            onChange: (e) => setValues((v) => ({ ...v, [f.key]: e.target.value })),
          };
          return (
            <div key={f.key}>
              <label htmlFor={id}>
                {f.label}
                {f.required ? '' : <span className="muted" style={{ fontWeight: 400 }}> (optional)</span>}
              </label>
              {f.type === 'textarea' ? <textarea rows={3} maxLength={f.maxLength || 500} {...common} /> : <input type={f.type || 'text'} maxLength={f.maxLength || 200} {...common} />}
              {f.hint && (
                <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                  {f.hint}
                </div>
              )}
            </div>
          );
        })}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        <div className="ct-actions" style={{ marginTop: 12 }}>
          <button type="submit" className={danger ? 'danger' : ''} disabled={busy || missing.length > 0} title={missing.length ? `${missing[0].label} is required` : undefined}>
            {busy ? busyLabel : confirmLabel}
          </button>
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            {cancelLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
