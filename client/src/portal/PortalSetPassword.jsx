import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { PortalAuthFrame } from './PortalShell.jsx';
import { errField, errText, readHashToken, safeReturnPath, stripHash, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { Field, NEW_PASSWORD_HINT, PasswordInput, PasswordRule, Spinner, describedBy, updateThenFocus } from './ui.jsx';

const MIN_PASSWORD_LENGTH = 10; // server: portalTokens.MIN_PASSWORD_LENGTH
const MAX_PASSWORD_LENGTH = 200;

// /portal/set-password (welcome invite) and /portal/reset (forgot password).
// Either page accepts either kind of link. The one-time token arrives in the
// fragment (#t=…), which browsers never send to a server; it is read once and
// taken out of the address bar. The link's `?next=` (for example
// /setup?contract=… in a setup reminder) is sent as the server expects, and
// the server answers the portal page to continue to.

export default function PortalSetPassword({ mode = 'set' }) {
  const { setPassword } = usePortalAuth();
  const brand = useBrand();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const linkNext = params.get('next') || '';
  // Read once, before the effect below strips it from the address bar.
  const [token] = useState(readHashToken);
  // checking | ready | expired
  const [phase, setPhase] = useState(token ? 'checking' : 'expired');
  const [emailMasked, setEmailMasked] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [errors, setErrors] = useState({ pw: '', pw2: '', form: '' });
  const [busy, setBusy] = useState(false);
  const pwRef = useRef(null);
  const pw2Ref = useRef(null);
  const isReset = mode === 'reset';
  usePortalTitle(isReset ? 'Choose a new password' : 'Create your password');

  useEffect(() => {
    stripHash();
  }, []);

  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    papi
      .post('/api/portal/auth/token-info', { token })
      .then((r) => {
        if (cancelled) return;
        if (r && r.valid) {
          setEmailMasked(r.emailMasked || '');
          setPhase('ready');
        } else {
          setPhase('expired');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        // A rate limit or an outage is not an expired link: let them try the form.
        if (err.status === 429 || !err.status || err.status >= 500) {
          setErrors({ pw: '', pw2: '', form: errText(err) });
          setPhase('ready');
        } else {
          setPhase('expired');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function submit(e) {
    e.preventDefault();
    const errs = { pw: '', pw2: '', form: '' };
    if (pw.length < MIN_PASSWORD_LENGTH) errs.pw = `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
    else if (pw.length > MAX_PASSWORD_LENGTH) errs.pw = `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
    else if (pw !== pw2) errs.pw2 = 'The two passwords do not match.';
    if (errs.pw || errs.pw2) {
      setErrors(errs);
      const el = errs.pw ? pwRef.current : pw2Ref.current;
      if (el) el.focus();
      return;
    }
    setBusy(true);
    setErrors(errs);
    try {
      const r = await setPassword(mode, token, pw, linkNext || undefined);
      nav(safeReturnPath(r && r.next) || '/portal', { replace: true });
    } catch (err) {
      if (err.message === 'invalid_token') {
        setBusy(false);
        setPhase('expired');
        return;
      }
      // The server's own words for a password it refuses (too common, your
      // email address...), next to the field.
      const onPassword = err.message === 'weak_password' || errField(err) === 'password';
      updateThenFocus(() => {
        setBusy(false);
        setErrors(onPassword ? { ...errs, pw: errText(err) } : { ...errs, form: errText(err) });
      }, pwRef);
    }
  }

  const title = isReset ? 'Choose a new password' : 'Create your password';

  if (phase === 'expired') {
    return (
      <PortalAuthFrame label="Link expired">
        <span className="pt-auth-badge is-warn" aria-hidden="true">
          <Icon name="clock" size={26} />
        </span>
        <h1 className="pt-auth-title">This link has expired</h1>
        <p className="pt-auth-sub">Links in our emails work once, and only for a limited time. Ask for a new one and we will email it to you.</p>
        <Link to="/portal/forgot" className="pt-btn pt-btn-primary pt-btn-block pt-btn-lg">
          <Icon name="mail" size={18} />
          <span>Email me a new link</span>
        </Link>
        <Link to="/portal/login" className="pt-btn pt-btn-ghost pt-btn-block">
          Already have a password? Sign in
        </Link>
      </PortalAuthFrame>
    );
  }

  if (phase === 'checking') {
    return (
      <PortalAuthFrame label={title}>
        <h1 className="pt-auth-title">{title}</h1>
        <p className="pt-auth-sub pt-checking" role="status">
          <span className="pt-spinner-inline" aria-hidden="true">
            <Spinner />
          </span>
          <span>Checking your link…</span>
        </p>
      </PortalAuthFrame>
    );
  }

  return (
    <PortalAuthFrame onSubmit={submit} label={title}>
      <h1 className="pt-auth-title">{title}</h1>
      <p className="pt-auth-sub">
        {emailMasked ? (
          <>
            For <strong>{emailMasked}</strong>. You will use it to sign in to your {brand.companyName} account.
          </>
        ) : (
          `Choose a password for your ${brand.companyName} account.`
        )}
      </p>
      <Field id="portal-new-password" label="New password" error={errors.pw}>
        <PasswordInput
          id="portal-new-password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          autoComplete="new-password"
          autoFocus
          inputRef={pwRef}
          invalid={Boolean(errors.pw)}
          describedById={['portal-new-password-rule', describedBy('portal-new-password', { hint: true, error: Boolean(errors.pw) })].join(' ')}
          disabled={busy}
        />
        <PasswordRule id="portal-new-password-rule" value={pw} min={MIN_PASSWORD_LENGTH} />
        <p className="pt-hint" id="portal-new-password-hint">
          {NEW_PASSWORD_HINT}
        </p>
      </Field>
      <Field id="portal-new-password2" label="New password again" error={errors.pw2}>
        <PasswordInput
          id="portal-new-password2"
          value={pw2}
          onChange={(e) => setPw2(e.target.value)}
          autoComplete="new-password"
          inputRef={pw2Ref}
          invalid={Boolean(errors.pw2)}
          describedById={describedBy('portal-new-password2', { error: Boolean(errors.pw2) })}
          disabled={busy}
        />
      </Field>
      {errors.form && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{errors.form}</span>
        </p>
      )}
      <button type="submit" className="pt-btn pt-btn-primary pt-btn-block pt-btn-lg" disabled={busy}>
        {busy ? <Spinner /> : null}
        <span>{busy ? 'Saving…' : isReset ? 'Save new password' : 'Create password and continue'}</span>
      </button>
    </PortalAuthFrame>
  );
}
