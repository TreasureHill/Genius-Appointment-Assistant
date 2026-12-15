import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { useAuth } from '../auth.jsx';
import { useTimezone } from '../timezone.jsx';
import { fmtDateTime, relativeTime } from '../time';
import { EMAIL_RE, LEVELS, LEVEL_LABEL, MODULES, MODULE_LABEL, PASSWORD_RULE, ROLE_LABEL, authErrorText, generatePassword, initialsOf, normalizeProfile, passwordProblem, usernameProblem } from '../access.js';
import { ActionDialog, useDialogFocus } from '../components/contracts/dialog.jsx';
import { copyText } from '../components/contracts/fmt.js';
import '../components/access.css';

// Users (/users, admins only; design §3–§5). Admins create accounts with a
// temporary password (no email is ever sent to staff), edit name / email /
// role / module access, reset passwords and deactivate or reactivate. The
// user must pick their own password at the next sign-in. API:
//   GET   /api/users                      → { items: [profile + createdAt, updatedBy] }
//   POST  /api/users                      { username, name, email, role, modules, password }
//   PATCH /api/users/:id                  { name, email, role, modules, active }
//   POST  /api/users/:id/reset-password   { password }
// The server answers 409 invalid_state when a change would leave no active
// admin, when an admin demotes or deactivates themself, or for a duplicate
// username / email; those messages are shown in the dialog.

// ---------------------------------------------------------------------------
// Small shared pieces (also used by Account and the sidebar)
// ---------------------------------------------------------------------------

export function UserAvatar({ user, size }) {
  return (
    <span className={`ax-avatar${size === 'lg' ? ' ax-avatar-lg' : ''}${user && user.active === false ? ' is-off' : ''}`} aria-hidden="true">
      {initialsOf(user)}
    </span>
  );
}

export function LevelBadge({ level }) {
  if (level === 'manager') return <span className="badge ax-lvl-manager">{LEVEL_LABEL.manager}</span>;
  if (level === 'staff') return <span className="badge ax-lvl-staff">{LEVEL_LABEL.staff}</span>;
  return <span className="ax-lvl-none">{LEVEL_LABEL.none}</span>;
}

function RoleBadge({ role }) {
  return <span className={`badge ${role === 'admin' ? 'ax-role-admin' : 'pending'}`}>{ROLE_LABEL[role] || ROLE_LABEL.member}</span>;
}

function Icon({ name }) {
  const paths = {
    plus: <path d="M12 5v14M5 12h14" />,
    more: (
      <>
        <circle cx="12" cy="5" r="1.6" />
        <circle cx="12" cy="12" r="1.6" />
        <circle cx="12" cy="19" r="1.6" />
      </>
    ),
    edit: (
      <>
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />
      </>
    ),
    key: (
      <>
        <circle cx="7.5" cy="15.5" r="4.5" />
        <path d="M10.7 12.3L21 2M16 7l3 3M13 10l3 3" />
      </>
    ),
    off: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M5.6 5.6l12.8 12.8" />
      </>
    ),
    on: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M8 12l3 3 5-6" />
      </>
    ),
    copy: (
      <>
        <rect x="9" y="9" width="12" height="12" rx="2" />
        <path d="M5 15V5a2 2 0 0 1 2-2h10" />
      </>
    ),
    refresh: (
      <>
        <path d="M21 12a9 9 0 1 1-2.6-6.4" />
        <path d="M21 3v6h-6" />
      </>
    ),
    check: <path d="M20 6L9 17l-5-5" />,
  };
  return (
    <svg className="ax-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name] || null}
    </svg>
  );
}

function CopyButton({ text, label = 'Copy', className = 'secondary small', disabled }) {
  const [state, setState] = useState('');
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className={className}
      disabled={disabled || !text}
      onClick={async () => {
        const ok = await copyText(text);
        setState(ok ? 'Copied' : 'Copy failed');
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setState(''), 1800);
      }}
    >
      <Icon name={state === 'Copied' ? 'check' : 'copy'} />
      <span aria-live="polite">{state || label}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const CONFLICT_TEXT = {
  create: 'That username or email is already used by another account.',
  edit: 'That change is not allowed: the email may already belong to another account, or it would leave no active admin (admins cannot demote or deactivate themselves).',
  deactivate: 'This account cannot be deactivated: it is your own account or the last active admin.',
  reactivate: 'This account cannot be reactivated right now.',
  reset: 'The password could not be reset for this account.',
};

// Server error → { message, fields }. Field messages come from a 400
// `problems` list or the `field` a 400 / 409 names; when the dialog shows
// that field (`shown`), the message sits under it and the line by the
// buttons only points at it.
function errorsFrom(e, context, shown = []) {
  const data = (e && e.data) || {};
  const serverMsg = typeof data.message === 'string' ? data.message : '';
  const fields = {};
  const problems = Array.isArray(data.problems) ? data.problems : [];
  for (const p of problems) {
    if (!p || !p.message) continue;
    const key = String(p.field || '').split('.')[0] || '_';
    if (!fields[key]) fields[key] = p.message;
  }
  const named = String(data.field || '').split('.')[0];
  if (named && serverMsg && !fields[named]) fields[named] = serverMsg;
  const visible = Object.keys(fields).filter((k) => shown.includes(k));
  let message;
  if (visible.length) message = visible.length > 1 || problems.length > 1 ? 'Check the highlighted fields.' : 'Check the highlighted field.';
  else if (Number(e && e.status) === 409) message = serverMsg || CONFLICT_TEXT[context] || CONFLICT_TEXT.edit;
  else if (data.error === 'weak_password') message = serverMsg || PASSWORD_RULE;
  else message = authErrorText(e, 'Could not save. Try again.');
  return { message, fields };
}

// ---------------------------------------------------------------------------
// Form pieces
// ---------------------------------------------------------------------------

let fieldSeq = 0;
function useIds(prefix) {
  const [id] = useState(() => {
    fieldSeq += 1;
    return `${prefix}-${fieldSeq}`;
  });
  return id;
}

function FieldError({ text, id }) {
  if (!text) return null;
  return (
    <div className="ax-field-error" id={id} role="alert">
      {text}
    </div>
  );
}

function LevelPicker({ name, value, onChange, disabled, labelledBy }) {
  return (
    <div className="chip-group ax-levels" role="radiogroup" aria-labelledby={labelledBy}>
      {LEVELS.map((l) => (
        <label key={l} className={`chip${value === l ? ' active' : ''}${disabled ? ' is-disabled' : ''}`}>
          <input type="radio" className="ax-sr-only" name={name} value={l} checked={value === l} disabled={disabled} onChange={() => onChange(l)} />
          {LEVEL_LABEL[l]}
        </label>
      ))}
    </div>
  );
}

function RolePicker({ name, value, onChange, disabled, hint }) {
  const options = [
    { value: 'member', title: 'Member', text: 'Works in the modules chosen below.' },
    { value: 'admin', title: 'Admin', text: 'Manages both modules, the users and system actions.' },
  ];
  return (
    <div className="ax-roles" role="radiogroup" aria-label="Role">
      {options.map((o) => (
        <label key={o.value} className={`ax-role${value === o.value ? ' active' : ''}${disabled ? ' is-disabled' : ''}`}>
          <input type="radio" name={name} value={o.value} checked={value === o.value} disabled={disabled} onChange={() => onChange(o.value)} />
          <span>
            <strong>{o.title}</strong>
            <span className="muted">{o.text}</span>
          </span>
        </label>
      ))}
      {hint && <div className="ax-hint">{hint}</div>}
    </div>
  );
}

function ModulesPicker({ idBase, modules, onChange, disabled }) {
  return (
    <div className="ax-modules">
      {MODULES.map((m) => (
        <div key={m} className="ax-module-row">
          <span id={`${idBase}-${m}`} className="ax-module-name">
            {MODULE_LABEL[m]}
          </span>
          <LevelPicker name={`${idBase}-${m}`} labelledBy={`${idBase}-${m}`} value={modules[m] || 'none'} disabled={disabled} onChange={(l) => onChange({ ...modules, [m]: l })} />
        </div>
      ))}
      <div className="ax-hint">Staff do the daily work of a module. Managers also change its settings and, in Alarm Monitoring, see Revenue.</div>
      {MODULES.every((m) => (modules[m] || 'none') === 'none') && (
        <div className="ax-hint ax-hint-warn">With no module they can sign in but will not see anything until you give them access.</div>
      )}
    </div>
  );
}

function PasswordField({ id, value, onChange, error, disabled, username }) {
  const problem = value ? passwordProblem(value, username) : null;
  return (
    <div>
      <label htmlFor={id}>Temporary password</label>
      <div className="ax-pw-row">
        <input id={id} className="ax-mono" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} autoComplete="new-password" spellCheck={false} aria-describedby={`${id}-hint`} aria-invalid={Boolean(error || problem) || undefined} />
        <button type="button" className="secondary small" onClick={() => onChange(generatePassword())} disabled={disabled} title="Generate a new random password">
          <Icon name="refresh" /> Generate
        </button>
        <CopyButton text={value} disabled={disabled} />
      </div>
      <div className="ax-hint" id={`${id}-hint`}>
        They will choose their own password the first time they sign in. Share this one in person or by phone: no email is sent.
      </div>
      <FieldError text={error || (problem && problem !== 'Enter a password.' ? problem : '')} />
    </div>
  );
}

// After a create or a reset: the sign-in details to hand over, once.
function Credentials({ user, password, onDone, created }) {
  const loginUrl = `${window.location.origin}/login`;
  const who = user.name || user.username;
  const both = `Sign in at ${loginUrl}\nUsername: ${user.username}\nTemporary password: ${password}`;
  const doneRef = useRef(null);
  useEffect(() => {
    if (doneRef.current) doneRef.current.focus({ preventScroll: true });
  }, []);
  return (
    <div className="ax-creds">
      <div className="ax-creds-head">
        <span className="ax-creds-check">
          <Icon name="check" />
        </span>
        <div>
          <strong>{created ? `${who} can now sign in` : `Password reset for ${who}`}</strong>
          <div className="muted" style={{ fontSize: 13 }}>
            {created
              ? 'Share these details with them. The temporary password is shown only now; they will choose their own at the first sign-in.'
              : 'They were signed out everywhere. Share the new temporary password; they will choose their own at the next sign-in.'}
          </div>
        </div>
      </div>
      <dl className="ax-creds-list">
        <dt>Sign-in page</dt>
        <dd className="ax-mono">{loginUrl}</dd>
        <dt>Username</dt>
        <dd className="ax-mono">{user.username}</dd>
        <dt>Temporary password</dt>
        <dd className="ax-mono">
          {password} <CopyButton text={password} />
        </dd>
      </dl>
      <div className="ct-actions">
        <button type="button" ref={doneRef} onClick={onDone}>
          Done
        </button>
        <CopyButton text={both} label="Copy all details" className="secondary" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create / edit dialog
// ---------------------------------------------------------------------------

function UserDialog({ mode, target, me, activeAdmins, onClose, onSaved }) {
  const creating = mode === 'create';
  const cardRef = useRef(null);
  const firstRef = useRef(null);
  const ids = useIds('ax-user');
  const self = !creating && target && me && (target.id === me.id || target.username === me.username);
  const lastAdmin = !creating && target && target.admin && target.active && activeAdmins <= 1;
  const [form, setForm] = useState(() =>
    creating
      ? { username: '', name: '', email: '', role: 'member', modules: { appointments: 'none', monitoring: 'none' }, password: generatePassword() }
      : { name: target.name || '', email: target.email || '', role: target.admin ? 'admin' : 'member', modules: { ...target.modules } }
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fields, setFields] = useState({});
  const [created, setCreated] = useState(null);
  useDialogFocus(cardRef, onClose, { closeDisabled: busy });
  useEffect(() => {
    if (firstRef.current) firstRef.current.focus({ preventScroll: true });
  }, []);

  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const roleLocked = !creating && (self || lastAdmin);
  const roleHint = !creating && self ? 'You cannot change your own role.' : lastAdmin ? 'This is the last active admin, so the role stays Admin.' : '';

  function validate() {
    const f = {};
    if (creating) {
      const u = usernameProblem(form.username);
      if (u) f.username = u;
    }
    if (form.email.trim() && !EMAIL_RE.test(form.email.trim())) f.email = 'Enter a valid email address, or leave it empty.';
    if (creating) {
      const p = passwordProblem(form.password, form.username.trim().toLowerCase());
      if (p) f.password = p;
    }
    return f;
  }

  function payload() {
    const body = { name: form.name.trim(), email: form.email.trim().toLowerCase(), role: form.role };
    if (form.role === 'member') body.modules = { ...form.modules };
    if (creating) return { ...body, username: form.username.trim().toLowerCase(), password: form.password, modules: form.role === 'member' ? { ...form.modules } : { appointments: 'manager', monitoring: 'manager' } };
    // Edit: only what changed, so an unchanged role / access never signs the user out.
    const out = {};
    if (body.name !== (target.name || '')) out.name = body.name;
    if (body.email !== (target.email || '')) out.email = body.email;
    const wasAdmin = Boolean(target.admin);
    if ((form.role === 'admin') !== wasAdmin) out.role = form.role;
    if (form.role === 'member' && (wasAdmin || MODULES.some((m) => (form.modules[m] || 'none') !== (target.modules[m] || 'none')))) out.modules = { ...form.modules };
    return out;
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const f = validate();
    setFields(f);
    if (Object.keys(f).length) {
      setError('Check the highlighted fields.');
      return;
    }
    const body = payload();
    if (!creating && !Object.keys(body).length) {
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const saved = creating ? await api.post('/api/users', body) : await api.patch(`/api/users/${target.id}`, body);
      if (creating) {
        setCreated({ user: normalizeProfile(saved) || { username: body.username, name: body.name }, password: body.password });
        onSaved({ keepOpen: true });
      } else {
        onSaved({ self, accessChanged: Boolean(body.role || body.modules) });
      }
    } catch (ex) {
      const shown = creating ? ['username', 'name', 'email', 'role', 'modules', 'password'] : ['name', 'email', 'role', 'modules'];
      const r = errorsFrom(ex, creating ? 'create' : 'edit', shown);
      setFields(r.fields);
      setError(r.message);
    } finally {
      setBusy(false);
    }
  }

  const titleId = `${ids}-title`;
  const accessChanging = !creating && (form.role !== (target.admin ? 'admin' : 'member') || (form.role === 'member' && MODULES.some((m) => (form.modules[m] || 'none') !== (target.modules[m] || 'none'))));

  return (
    <div className="modal-overlay" onClick={() => !busy && onClose()}>
      <form className="card ct-dialog ax-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={cardRef} onClick={(e) => e.stopPropagation()} onSubmit={submit} noValidate>
        <div className="ct-head">
          <h2 id={titleId}>{created ? 'User created' : creating ? 'New user' : `Edit ${target.name || target.username}`}</h2>
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary small" onClick={onClose} disabled={busy}>
            Close
          </button>
        </div>
        {created ? (
          <Credentials user={created.user} password={created.password} created onDone={onClose} />
        ) : (
          <>
            {!creating && (
              <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
                Username <span className="kbd">{target.username}</span>
                {target.createdAt ? ` · added ${fmtDateTime(target.createdAt)}` : ''}
              </p>
            )}
            <div className="ax-grid">
              {creating && (
                <div>
                  <label htmlFor={`${ids}-username`}>Username</label>
                  <input
                    id={`${ids}-username`}
                    ref={firstRef}
                    value={form.username}
                    onChange={(e) => set({ username: e.target.value.replace(/\s+/g, '').toLowerCase() })}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={40}
                    placeholder="e.g. jsmith"
                    aria-invalid={Boolean(fields.username) || undefined}
                  />
                  <FieldError text={fields.username} />
                </div>
              )}
              <div>
                <label htmlFor={`${ids}-name`}>Full name</label>
                <input
                  id={`${ids}-name`}
                  ref={creating ? undefined : firstRef}
                  value={form.name}
                  onChange={(e) => set({ name: e.target.value })}
                  disabled={busy}
                  autoComplete="off"
                  maxLength={100}
                  placeholder="e.g. Jordan Smith"
                  aria-invalid={Boolean(fields.name) || undefined}
                />
                <FieldError text={fields.name} />
              </div>
              <div className={creating ? 'ax-span' : ''}>
                <label htmlFor={`${ids}-email`}>
                  Email <span className="muted" style={{ fontWeight: 400 }}>(optional)</span>
                </label>
                <input
                  id={`${ids}-email`}
                  type="email"
                  value={form.email}
                  onChange={(e) => set({ email: e.target.value })}
                  disabled={busy}
                  autoComplete="off"
                  maxLength={254}
                  placeholder="name@company.com"
                  aria-invalid={Boolean(fields.email) || undefined}
                />
                <div className="ax-hint">They can sign in with it instead of the username. Nothing is emailed to it.</div>
                <FieldError text={fields.email} />
              </div>
            </div>

            <div className="ax-block">
              <div className="ax-block-title">Role</div>
              <RolePicker name={`${ids}-role`} value={form.role} onChange={(role) => set({ role })} disabled={busy || roleLocked} hint={roleHint} />
              <FieldError text={fields.role} />
            </div>

            <div className="ax-block">
              <div className="ax-block-title">Module access</div>
              {form.role === 'admin' ? (
                <div className="ax-hint" style={{ marginTop: 0 }}>
                  Admins are managers of {MODULE_LABEL.appointments} and {MODULE_LABEL.monitoring}.
                </div>
              ) : (
                <ModulesPicker idBase={`${ids}-mod`} modules={form.modules} onChange={(modules) => set({ modules })} disabled={busy} />
              )}
              <FieldError text={fields.modules} />
            </div>

            {creating && (
              <div className="ax-block">
                <PasswordField id={`${ids}-password`} value={form.password} onChange={(password) => set({ password })} error={fields.password} disabled={busy} username={form.username} />
              </div>
            )}

            {accessChanging && <div className="ax-callout">Saving signs {self ? 'you' : 'them'} out; the new access applies at the next sign-in.</div>}
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}
            <div className="ct-actions">
              <button type="submit" disabled={busy}>
                {busy ? 'Saving…' : creating ? 'Create user' : 'Save changes'}
              </button>
              <button type="button" className="secondary" onClick={onClose} disabled={busy}>
                Cancel
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Reset password dialog
// ---------------------------------------------------------------------------

function ResetDialog({ target, onClose, onSaved }) {
  const cardRef = useRef(null);
  const ids = useIds('ax-reset');
  const [password, setPassword] = useState(() => generatePassword());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  useDialogFocus(cardRef, onClose, { closeDisabled: busy });

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const p = passwordProblem(password, target.username);
    if (p) {
      // What is wrong with a typed password is already shown under the field
      // (PasswordField); only an empty one needs saying here.
      setError(password ? '' : p);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/users/${target.id}/reset-password`, { password });
      setDone(true);
      onSaved({ keepOpen: true });
    } catch (ex) {
      setError(errorsFrom(ex, 'reset').message);
    } finally {
      setBusy(false);
    }
  }

  const who = target.name || target.username;
  return (
    <div className="modal-overlay" onClick={() => !busy && onClose()}>
      <form className="card ct-dialog ax-dialog" role="dialog" aria-modal="true" aria-labelledby={`${ids}-title`} tabIndex={-1} ref={cardRef} onClick={(e) => e.stopPropagation()} onSubmit={submit} noValidate style={{ maxWidth: 560 }}>
        <div className="ct-head">
          <h2 id={`${ids}-title`}>{done ? 'Password reset' : `Reset password for ${who}`}</h2>
          <div style={{ flex: 1 }} />
          <button type="button" className="secondary small" onClick={onClose} disabled={busy}>
            Close
          </button>
        </div>
        {done ? (
          <Credentials user={target} password={password} onDone={onClose} />
        ) : (
          <>
            <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
              {who} is signed out on every device and must choose a new password at the next sign-in with this temporary one.
            </p>
            <PasswordField
              id={`${ids}-password`}
              value={password}
              onChange={(v) => {
                setPassword(v);
                setError('');
              }}
              disabled={busy}
              username={target.username}
            />
            {error && (
              <div className="error" role="alert">
                {error}
              </div>
            )}
            <div className="ct-actions">
              <button type="submit" className="danger" disabled={busy}>
                {busy ? 'Resetting…' : 'Reset password'}
              </button>
              <button type="button" className="secondary" onClick={onClose} disabled={busy}>
                Cancel
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row actions menu
// ---------------------------------------------------------------------------

function RowMenu({ label, items, onPick }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const popRef = useRef(null);

  function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    const r = btnRef.current.getBoundingClientRect();
    const below = window.innerHeight - r.bottom > 200;
    setPos(below ? { top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) } : { bottom: window.innerHeight - r.top + 4, right: Math.max(8, window.innerWidth - r.right) });
    setOpen(true);
  }

  useEffect(() => {
    if (!open) return undefined;
    const pop = popRef.current;
    const enabled = () => (pop ? [...pop.querySelectorAll('[role="menuitem"]:not(:disabled)')] : []);
    const first = enabled()[0];
    if (first) first.focus();
    function onDown(e) {
      if (pop && !pop.contains(e.target) && btnRef.current && !btnRef.current.contains(e.target)) setOpen(false);
    }
    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        if (btnRef.current) btnRef.current.focus();
        return;
      }
      if (e.key === 'Tab') {
        // The menu is at the end of <body>, so Tab goes on from its button,
        // as if the menu followed it: Tab to what comes after the button,
        // Shift+Tab back to the button.
        if (e.shiftKey) e.preventDefault();
        setOpen(false);
        if (btnRef.current) btnRef.current.focus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const els = enabled();
      if (!els.length) return;
      e.preventDefault();
      const i = els.indexOf(document.activeElement);
      let j = 0;
      if (e.key === 'End') j = els.length - 1;
      else if (e.key === 'ArrowDown') j = (i + 1) % els.length;
      else if (e.key === 'ArrowUp') j = (i - 1 + els.length) % els.length;
      els[j].focus();
    }
    const close = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  function pick(key) {
    setOpen(false);
    // Focus goes back to the menu button first, so the dialog that opens
    // returns focus there when it closes.
    if (btnRef.current) btnRef.current.focus();
    onPick(key);
  }

  return (
    <>
      <button ref={btnRef} type="button" className="secondary small ax-kebab" aria-haspopup="menu" aria-expanded={open} aria-label={label} title="Actions" onClick={toggle}>
        <Icon name="more" />
      </button>
      {/* In <body>, not in the row: the actions cell is pinned (sticky), and
          the pinned cells of the rows below would paint over a menu kept
          inside it. */}
      {open &&
        pos &&
        createPortal(
          <div ref={popRef} className="ax-menu" role="menu" aria-label={label} style={pos}>
            {items.map((it) =>
              it.sep ? (
                <div key={it.key} className="ax-menu-sep" role="separator" />
              ) : (
                <button key={it.key} type="button" role="menuitem" className={`ax-menu-item${it.danger ? ' is-danger' : ''}`} disabled={it.disabled} title={it.hint || undefined} onClick={() => pick(it.key)}>
                  <Icon name={it.icon} />
                  <span>{it.label}</span>
                  {it.hint ? <span className="ax-menu-hint">{it.hint}</span> : null}
                </button>
              )
            )}
          </div>,
          document.body
        )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

function sortUsers(list) {
  return list.slice().sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.admin !== b.admin) return a.admin ? -1 : 1;
    return String(a.name || a.username).localeCompare(String(b.name || b.username), undefined, { sensitivity: 'base' });
  });
}

export default function Users() {
  const { user: me, refresh: refreshMe } = useAuth();
  const { timezone: tz } = useTimezone();
  const [items, setItems] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [q, setQ] = useState('');
  const [show, setShow] = useState('all'); // all | active | inactive
  const [dialog, setDialog] = useState(null); // { kind: 'create' | 'edit' | 'reset' | 'deactivate' | 'reactivate', user }
  const [busy, setBusy] = useState(false);
  const [dlgErr, setDlgErr] = useState('');
  const [flash, setFlash] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await api.get('/api/users');
      const raw = Array.isArray(r) ? r : (r && r.items) || [];
      setItems(raw.map((u) => ({ ...normalizeProfile(u), createdAt: u.createdAt, updatedBy: u.updatedBy, lastLoginAt: u.lastLoginAt || null })).filter((u) => u.username));
      setLoadErr('');
    } catch (e) {
      setLoadErr(authErrorText(e, 'The users could not be loaded.'));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const list = useMemo(() => sortUsers(items || []), [items]);
  const activeAdmins = list.filter((u) => u.admin && u.active).length;
  const needle = q.trim().toLowerCase();
  const shown = list.filter((u) => (show === 'all' || (show === 'active') === u.active) && (!needle || [u.name, u.username, u.email].some((v) => String(v || '').toLowerCase().includes(needle))));
  const counts = { all: list.length, active: list.filter((u) => u.active).length, inactive: list.filter((u) => !u.active).length };

  const isMe = (u) => Boolean(me && (u.id === me.id || u.username === me.username));

  function closeDialog() {
    setDialog(null);
    setDlgErr('');
  }

  async function onSaved({ keepOpen, self, accessChanged } = {}) {
    await load();
    if (self) refreshMe();
    if (!keepOpen) {
      const who = dialog && dialog.user ? dialog.user.name || dialog.user.username : '';
      setFlash(accessChanged ? `Saved. ${who} was signed out and gets the new access at the next sign-in.` : `Saved changes to ${who}.`);
      closeDialog();
    }
  }

  async function setActive(u, active) {
    setBusy(true);
    setDlgErr('');
    try {
      await api.patch(`/api/users/${u.id}`, { active });
      await load();
      setFlash(active ? `${u.name || u.username} can sign in again.` : `${u.name || u.username} was deactivated and signed out.`);
      closeDialog();
    } catch (e) {
      setDlgErr(errorsFrom(e, active ? 'reactivate' : 'deactivate').message);
    } finally {
      setBusy(false);
    }
  }

  function menuFor(u) {
    const self = isMe(u);
    const lastAdmin = u.admin && u.active && activeAdmins <= 1;
    return [
      { key: 'edit', label: 'Edit user', icon: 'edit' },
      { key: 'reset', label: 'Reset password', icon: 'key', disabled: self || !u.active, hint: self ? 'use Account' : !u.active ? 'reactivate first' : '' },
      { key: 'sep', sep: true },
      u.active
        ? { key: 'deactivate', label: 'Deactivate', icon: 'off', danger: true, disabled: self || lastAdmin, hint: self ? 'you' : lastAdmin ? 'last admin' : '' }
        : { key: 'reactivate', label: 'Reactivate', icon: 'on' },
    ];
  }

  function onPick(u, key) {
    setFlash('');
    setDlgErr('');
    setDialog({ kind: key, user: u });
  }

  let body;
  if (!items && !loadErr) body = <div className="muted ax-empty">Loading users…</div>;
  else if (!items && loadErr)
    body = (
      <div className="ax-empty">
        <div className="error">{loadErr}</div>
        <button type="button" className="secondary small" onClick={load}>
          Retry
        </button>
      </div>
    );
  else
    body = (
      <div className="ax-table-wrap">
        <table className="compact-table ax-users-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Username</th>
              <th>Email</th>
              <th>Role</th>
              <th>{MODULE_LABEL.appointments}</th>
              <th>{MODULE_LABEL.monitoring}</th>
              <th>Status</th>
              <th>Last login</th>
              <th>
                <span className="ax-sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.id || u.username} className={u.active ? '' : 'is-off'}>
                <td>
                  <div className="ax-user-cell">
                    <UserAvatar user={u} />
                    <div style={{ minWidth: 0 }}>
                      <button type="button" className="ax-name-btn" onClick={() => onPick(u, 'edit')} title="Edit user">
                        {u.name || u.username}
                      </button>
                      {isMe(u) && <span className="ax-you">You</span>}
                    </div>
                  </div>
                </td>
                <td className="ax-mono">{u.username}</td>
                <td className="ax-email">{u.email || <span className="muted">—</span>}</td>
                <td>
                  <RoleBadge role={u.role} />
                </td>
                {MODULES.map((m) => (
                  <td key={m}>
                    <LevelBadge level={u.modules[m]} />
                  </td>
                ))}
                <td>
                  <div className="ax-status">
                    <span className={`badge ${u.active ? 'ok' : 'completed'}`}>{u.active ? 'Active' : 'Inactive'}</span>
                    {u.active && u.mustChangePassword && (
                      <span className="ax-temp" title="They have not chosen their own password yet: the next sign-in asks them to.">
                        Temporary password
                      </span>
                    )}
                  </div>
                </td>
                <td className="nowrap">
                  {u.lastLoginAt ? (
                    <span title={fmtDateTime(u.lastLoginAt, tz)}>{relativeTime(u.lastLoginAt)}</span>
                  ) : (
                    <span className="muted">Never</span>
                  )}
                </td>
                <td style={{ textAlign: 'right' }}>
                  <RowMenu label={`Actions for ${u.name || u.username}`} items={menuFor(u)} onPick={(key) => onPick(u, key)} />
                </td>
              </tr>
            ))}
            {shown.length === 0 && (
              <tr>
                <td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 22 }}>
                  {list.length ? 'No users match.' : 'No users yet.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    );

  const d = dialog;
  const who = d && d.user ? d.user.name || d.user.username : '';

  return (
    <div>
      <div className="page-head">
        <div>
          <h1 style={{ margin: 0 }}>Users</h1>
          <div className="muted" style={{ fontSize: 13, maxWidth: 760 }}>
            Who can sign in and what they can open. Admins manage both modules, the users and system actions; members get Staff or Manager access per module.
            New accounts start with a temporary password that you share; nothing is emailed.
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            setFlash('');
            setDialog({ kind: 'create' });
          }}
        >
          <Icon name="plus" /> New user
        </button>
      </div>

      {flash && (
        <div className="ax-flash" role="status">
          <Icon name="check" /> {flash}
        </div>
      )}
      {loadErr && items && (
        <div className="card alert alert-err" style={{ padding: '10px 14px' }}>
          Could not refresh the list: {loadErr}
        </div>
      )}

      <div className="toolbar">
        <input type="search" placeholder="Search name, username or email…" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 220 }} aria-label="Search users" />
        <div className="chip-group" role="group" aria-label="Show">
          {[
            ['all', 'All'],
            ['active', 'Active'],
            ['inactive', 'Inactive'],
          ].map(([k, l]) => (
            <button key={k} type="button" className={`chip${show === k ? ' active' : ''}`} aria-pressed={show === k} onClick={() => setShow(k)}>
              {l} ({counts[k]})
            </button>
          ))}
        </div>
      </div>

      <div className="card" style={{ padding: 0 }}>
        {body}
      </div>

      {d && (d.kind === 'create' || d.kind === 'edit') && <UserDialog mode={d.kind} target={d.user} me={me} activeAdmins={activeAdmins} onClose={closeDialog} onSaved={onSaved} />}
      {d && d.kind === 'reset' && <ResetDialog target={d.user} onClose={closeDialog} onSaved={onSaved} />}
      {d && d.kind === 'deactivate' && (
        <ActionDialog
          title={`Deactivate ${who}?`}
          intro={`${who} is signed out within 30 seconds and cannot sign in until reactivated. Their name stays on everything they did.`}
          confirmLabel="Deactivate"
          busyLabel="Deactivating…"
          danger
          busy={busy}
          error={dlgErr}
          onConfirm={() => setActive(d.user, false)}
          onClose={closeDialog}
        />
      )}
      {d && d.kind === 'reactivate' && (
        <ActionDialog
          title={`Reactivate ${who}?`}
          intro={`${who} can sign in again with their current password and the access shown in the list.${d.user.mustChangePassword ? ' They still have to choose their own password first.' : ''}`}
          confirmLabel="Reactivate"
          busyLabel="Reactivating…"
          busy={busy}
          error={dlgErr}
          onConfirm={() => setActive(d.user, true)}
          onClose={closeDialog}
        />
      )}
    </div>
  );
}
