import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { errField, errText, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { useContract } from './PortalData.jsx';
import { initials, sentence } from './format.js';
import { Card, Dialog, Field, LiveMessage, NEW_PASSWORD_HINT, PageHeader, PasswordInput, PasswordRule, Spinner, describedBy, updateThenFocus } from './ui.jsx';
import { validateContacts } from '../lib/setupRules.js';

// /portal/profile (§5.1): name (shown, changed by asking us), phone (editable;
// it is also the contact phone on the homeowner's current agreements), email
// (read only; it is the sign-in), change password (the server re-issues this
// browser's cookie and signs every other device out), sign out, and sign out
// of all devices (which also ends every emailed pay link).

const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;

export default function PortalProfile() {
  usePortalTitle('Profile');
  return (
    <>
      <PageHeader title="Profile" subtitle="Your details and how you sign in." />
      <div className="pt-stack">
        <DetailsCard />
        <PasswordCard />
        <SessionsCard />
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Your details
// ---------------------------------------------------------------------------

function DetailsCard() {
  const { me, patchMe } = usePortalAuth();
  const { link, reload } = useContract();
  const [phone, setPhone] = useState((me && me.phone) || '');
  const [saved, setSaved] = useState((me && me.phone) || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const inputRef = useRef(null);
  const saveRef = useRef(null);
  const changed = phone.trim() !== saved.trim();

  async function save(e) {
    e.preventDefault();
    setMsg('');
    if (!changed && phone.trim()) {
      setError('');
      setMsg('No change: that is already your number.');
      return;
    }
    const problem = validateContacts([{ name: 'me', phone }]).errors['contacts.0.phone'];
    if (problem) {
      setError(sentence(problem));
      if (inputRef.current) inputRef.current.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const r = await papi.patch('/api/portal/me', { phone });
      const next = (r && typeof r.phone === 'string' ? r.phone : phone).trim();
      patchMe({ phone: next });
      setPhone(next);
      setSaved(next);
      setMsg(r && Array.isArray(r.changed) && r.changed.length === 0 ? 'No change: that is already your number.' : 'Saved. Your agreement and the monitoring centre will use this number.');
      reload();
    } catch (err) {
      updateThenFocus(() => {
        setError(errText(err, 'Your phone number could not be saved. Please try again.'));
        setBusy(false);
      }, inputRef);
      return;
    }
    // Focus stays on the button that was pressed (it was disabled meanwhile).
    updateThenFocus(() => setBusy(false), saveRef);
  }

  const name = (me && me.name) || '';
  return (
    <Card title="Your details" icon="user">
      <div className="pt-profile-head">
        <span className="pt-avatar pt-avatar-lg" aria-hidden="true">
          {initials(me && me.name, me && me.email)}
        </span>
        <div>
          <p className="pt-profile-name">{name || 'Your name'}</p>
          <p className="pt-muted">{me && me.email}</p>
        </div>
      </div>
      <dl className="pt-facts">
        <div>
          <dt>Name</dt>
          <dd>
            {name || 'Not set'}
            <span className="pt-dd-hint">
              The name on your agreement.{' '}
              <Link to={link('/portal/help?about=update_details')} className="pt-link">
                Ask us to change{'\u00a0'}it
              </Link>
            </span>
          </dd>
        </div>
        <div>
          <dt>Email</dt>
          <dd>
            {(me && me.email) || ''}
            <span className="pt-dd-hint">
              You sign in with this email. To change it,{' '}
              <Link to={link('/portal/help?about=update_details')} className="pt-link">
                send us a{'\u00a0'}message
              </Link>
              .
            </span>
          </dd>
        </div>
      </dl>
      <form className="pt-form pt-inline-form" onSubmit={save} noValidate>
        <Field id="pt-profile-phone" label="Phone" hint="We also use this as the contact phone on your agreement, so the monitoring centre has your current number." error={error}>
          <div className="pt-input-row">
            <input
              id="pt-profile-phone"
              ref={inputRef}
              className="pt-input"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              value={phone}
              onChange={(e) => {
                setPhone(e.target.value);
                setMsg('');
                setError('');
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={describedBy('pt-profile-phone', { hint: true, error: Boolean(error) })}
              disabled={busy}
              maxLength={40}
            />
            <button type="submit" className="pt-btn pt-btn-secondary" disabled={busy} ref={saveRef}>
              {busy ? <Spinner /> : null}
              <span>{busy ? 'Saving…' : 'Save phone'}</span>
            </button>
          </div>
        </Field>
        <LiveMessage>{msg}</LiveMessage>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Change password
// ---------------------------------------------------------------------------

function PasswordCard() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState({ current: '', next: '', again: '', form: '' });
  const [msg, setMsg] = useState('');
  const refs = { current: useRef(null), next: useRef(null), again: useRef(null) };
  const submitRef = useRef(null);

  async function submit(e) {
    e.preventDefault();
    setMsg('');
    const errs = { current: '', next: '', again: '', form: '' };
    if (!current) errs.current = 'Enter your current password.';
    if (next.length < PASSWORD_MIN) errs.next = `Use at least ${PASSWORD_MIN} characters.`;
    else if (next.length > PASSWORD_MAX) errs.next = `Use at most ${PASSWORD_MAX} characters.`;
    else if (next === current) errs.next = 'Choose a new password that is different from the current one.';
    if (!errs.next && again !== next) errs.again = 'The two new passwords do not match.';
    const first = ['current', 'next', 'again'].find((k) => errs[k]);
    if (first) {
      setErrors(errs);
      if (refs[first].current) refs[first].current.focus();
      return;
    }
    setBusy(true);
    setErrors(errs);
    try {
      await papi.post('/api/portal/me/password', { currentPassword: current, newPassword: next });
      setCurrent('');
      setNext('');
      setAgain('');
      setMsg('Password changed. Other devices are signed out; this one stays signed in.');
    } catch (err) {
      const field = errField(err);
      const text = errText(err);
      const code = err.message;
      if (code === 'wrong_password' || field === 'currentPassword') {
        updateThenFocus(() => {
          setErrors({ ...errs, current: text });
          setCurrent('');
          setBusy(false);
        }, refs.current);
      } else if (code === 'weak_password' || field === 'newPassword' || field === 'password') {
        // The server's own words: too common, your email address, and so on.
        updateThenFocus(() => {
          setErrors({ ...errs, next: text });
          setBusy(false);
        }, refs.next);
      } else {
        updateThenFocus(() => {
          setErrors({ ...errs, form: text });
          setBusy(false);
        }, submitRef);
      }
      return;
    }
    updateThenFocus(() => setBusy(false), submitRef);
  }

  return (
    <Card title="Change password" icon="lock" subtitle="Changing it signs you out on every other device.">
      <form className="pt-form pt-form-narrow" onSubmit={submit} noValidate>
        <Field id="pt-pw-current" label="Current password" error={errors.current}>
          <PasswordInput
            id="pt-pw-current"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            autoComplete="current-password"
            invalid={Boolean(errors.current)}
            describedById={describedBy('pt-pw-current', { error: Boolean(errors.current) })}
            inputRef={refs.current}
            disabled={busy}
          />
        </Field>
        <Field id="pt-pw-new" label="New password" error={errors.next}>
          <PasswordInput
            id="pt-pw-new"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            autoComplete="new-password"
            invalid={Boolean(errors.next)}
            describedById={['pt-pw-new-rule', describedBy('pt-pw-new', { hint: true, error: Boolean(errors.next) })].join(' ')}
            inputRef={refs.next}
            disabled={busy}
          />
          <PasswordRule id="pt-pw-new-rule" value={next} min={PASSWORD_MIN} />
          <p className="pt-hint" id="pt-pw-new-hint">
            {NEW_PASSWORD_HINT}
          </p>
        </Field>
        <Field id="pt-pw-again" label="New password again" error={errors.again}>
          <PasswordInput
            id="pt-pw-again"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
            autoComplete="new-password"
            invalid={Boolean(errors.again)}
            describedById={describedBy('pt-pw-again', { error: Boolean(errors.again) })}
            inputRef={refs.again}
            disabled={busy}
          />
        </Field>
        {errors.form && (
          <p className="pt-inline-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{errors.form}</span>
          </p>
        )}
        <div className="pt-form-actions">
          <button type="submit" className="pt-btn pt-btn-primary" disabled={busy} ref={submitRef}>
            {busy ? <Spinner /> : null}
            <span>{busy ? 'Changing…' : 'Change password'}</span>
          </button>
        </div>
        <LiveMessage>{msg}</LiveMessage>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Sign out
// ---------------------------------------------------------------------------

function SessionsCard() {
  const { logout } = usePortalAuth();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  async function signOut() {
    setBusy(true);
    await logout();
    nav('/portal/login', { replace: true });
  }
  return (
    <Card title="Signing in" icon="key">
      <div className="pt-action-rows">
        <div className="pt-action-row">
          <div>
            <p className="pt-action-title">Sign out</p>
            <p className="pt-hint">Sign out of this browser.</p>
          </div>
          <button type="button" className="pt-btn pt-btn-secondary" onClick={signOut} disabled={busy}>
            <Icon name="logout" size={18} />
            <span>{busy ? 'Signing out…' : 'Sign out'}</span>
          </button>
        </div>
        <div className="pt-action-row">
          <div>
            <p className="pt-action-title">Sign out of all devices</p>
            <p className="pt-hint">Use this if you signed in on a shared computer or lost a phone. It also ends every payment link we emailed you.</p>
          </div>
          <button type="button" className="pt-btn pt-btn-secondary pt-btn-danger-quiet" onClick={() => setConfirming(true)} disabled={busy}>
            <Icon name="logout" size={18} />
            <span>Sign out everywhere</span>
          </button>
        </div>
      </div>
      {confirming && <SignOutAllDialog onClose={() => setConfirming(false)} />}
    </Card>
  );
}

function SignOutAllDialog({ onClose }) {
  const { logoutAll } = usePortalAuth();
  const brand = useBrand();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function go() {
    setBusy(true);
    setError('');
    try {
      await logoutAll();
      nav('/portal/login', { replace: true });
    } catch (err) {
      setError(errText(err, 'You could not be signed out everywhere. Please try again.'));
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="Sign out of all devices?"
      onClose={onClose}
      busy={busy}
      tone="danger"
      footer={
        <>
          <button type="button" className="pt-btn pt-btn-secondary" onClick={onClose} disabled={busy}>
            Keep me signed in
          </button>
          <button type="button" className="pt-btn pt-btn-danger" onClick={go} disabled={busy}>
            {busy ? <Spinner /> : <Icon name="logout" size={18} />}
            <span>{busy ? 'Signing out…' : 'Sign out everywhere'}</span>
          </button>
        </>
      }
    >
      <ul className="pt-bullets">
        <li>Every browser and phone signed in to your {brand.companyName} account is signed out, including this one.</li>
        <li>Every payment link we emailed you stops working. Sign in with your password to pay instead.</li>
        <li>We email you to confirm.</li>
      </ul>
      {error && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{error}</span>
        </p>
      )}
    </Dialog>
  );
}
