import { Link } from 'react-router-dom';
import Icon from '../icons.jsx';
import { errText, useBrand, usePortalAuth, usePortalTitle } from '../portalAuth.jsx';
import { telHref } from '../format.js';
import { Card } from '../ui.jsx';

// Pieces of the signing pages (§7.2): the centred message card, the problem
// screens of a link that cannot be used, the "what happens next" list and
// the call-us line. No token ever appears in what these render.

/** "Questions? Call Northwind Home Security at 416-555-0100." */
export function CallLine({ prefix = 'Questions?' }) {
  const brand = useBrand();
  if (!brand.phone) return null;
  return (
    <p className="pt-fine pt-sign-call">
      {prefix ? `${prefix} ` : ''}Call {brand.companyName} at{' '}
      <a href={telHref(brand.phoneDigits || brand.phone)} className="pt-nowrap">
        {brand.phone}
      </a>
      .
    </p>
  );
}

/** The header's right side: a call button (the signing pages need no sign-in). */
export function HeaderCall() {
  const brand = useBrand();
  if (!brand.phone) return null;
  return (
    <a href={telHref(brand.phoneDigits || brand.phone)} className="pt-btn pt-btn-secondary pt-btn-sm" aria-label={`Call ${brand.companyName} at ${brand.phone}`}>
      <Icon name="phone" size={16} />
      <span className="pt-sign-call-text">{brand.phone}</span>
    </a>
  );
}

/** A centred card with a badge, a heading (h1, takes focus) and text. */
export function CenterCard({ icon = 'info', tone = '', title, children, actions, titleId = 'pt-sign-title' }) {
  return (
    <Card className="pt-center-card pt-sign-center" aria-labelledby={titleId}>
      <span className={`pt-auth-badge${tone ? ` is-${tone}` : ''}`} aria-hidden="true">
        <Icon name={icon} size={26} />
      </span>
      <h1 className="pt-h1" id={titleId} tabIndex={-1}>
        {title}
      </h1>
      {children}
      {actions && <div className="pt-center-actions">{actions}</div>}
    </Card>
  );
}

// The heading says what happened; the text says what to do (the server's own
// sentence would repeat the heading, so it is used only for other codes).
const PROBLEMS = {
  no_token: { icon: 'mail', title: 'Open the link from your email', page: 'Signing link needed' },
  invalid_token: {
    icon: 'alert',
    tone: 'warn',
    title: 'This signing link does not work',
    page: 'Signing link not valid',
    text: 'Part of it may be missing. Open the link in the most recent email we sent you.',
  },
  link_expired: {
    icon: 'clock',
    tone: 'warn',
    title: 'This signing link has expired',
    page: 'Signing link expired',
    text: 'Call us and we will email you a new one.',
  },
  link_replaced: {
    icon: 'mail',
    title: 'We sent you a newer link',
    page: 'Newer signing link sent',
    signIn: true,
    text: 'This link stopped working when we sent the new one. Open the link in the most recent email we sent you.',
  },
  agreement_changed: {
    icon: 'file',
    title: 'This agreement was replaced',
    page: 'Agreement replaced',
    signIn: true,
    text: 'We sent you a new agreement to sign. Open the link in the most recent email we sent you.',
  },
  not_available: {
    icon: 'info',
    title: 'This agreement can no longer be signed online',
    page: 'Agreement not available',
    text: 'It may have been declined, withdrawn or replaced.',
  },
  rate_limited: {
    icon: 'clock',
    tone: 'warn',
    title: 'Too many tries',
    page: 'Please wait',
    retry: true,
    text: 'Please wait a few minutes, then select Try again.',
  },
};

/**
 * Why the link cannot be used, in plain words, with what to do next.
 * @param {{error?: Error|null, code?: string, onRetry?: Function}} p
 */
export function SignProblem({ error, code: given, onRetry }) {
  const brand = useBrand();
  const { me } = usePortalAuth();
  const code = given || (error && ((error.data && error.data.error) || error.message)) || '';
  const p = PROBLEMS[code] || { icon: 'alert', tone: 'warn', title: 'We could not open your agreement', page: 'Signing', retry: true };
  usePortalTitle(p.page);

  let text;
  if (code === 'no_token') {
    text = `This page needs the signing link we emailed you. Open the most recent email from ${brand.companyName} and select the button in it.`;
  } else if (p.text) {
    text = p.text;
  } else {
    text = errText(error, 'Something went wrong. Please try again.');
  }

  const actions = [];
  if (p.retry && onRetry) {
    actions.push(
      <button key="retry" type="button" className="pt-btn pt-btn-primary pt-btn-lg" onClick={onRetry}>
        <Icon name="refresh" size={18} />
        <span>Try again</span>
      </button>
    );
  }
  if (p.signIn) {
    actions.push(
      <Link key="account" to="/portal" className={`pt-btn ${actions.length ? 'pt-btn-secondary' : 'pt-btn-primary'} pt-btn-lg`}>
        <Icon name="user" size={18} />
        <span>{me ? 'Go to my account' : 'Sign in to my account'}</span>
      </Link>
    );
  }

  return (
    <CenterCard icon={p.icon} tone={p.tone} title={p.title} actions={actions.length ? actions : null}>
      {text && <p className="pt-lead">{text}</p>}
      {p.signIn && <p className="pt-muted">If you have a portal password, you can also sign in: your account shows the agreement waiting for you.</p>}
      <CallLine />
    </CenterCard>
  );
}

/** What happens after everyone signed (the welcome email carries the links). */
export function SignedNextSteps() {
  const { me } = usePortalAuth();
  const steps = [
    {
      icon: 'mail',
      title: 'Check your email',
      text: 'We are sending you a welcome email with a copy of the signed agreement. It can take a few minutes. If you do not see it, check your junk or spam folder.',
    },
    me
      ? null
      : {
          icon: 'lock',
          title: 'Create your password',
          text: 'Use the link in the welcome email to create a password for your online account.',
        },
    {
      icon: 'card',
      title: 'Set up your monthly payment',
      text: 'Add a card from the welcome email or your account. Your first payment is taken when you do.',
    },
    {
      icon: 'shield',
      title: 'Add your emergency contacts and codes',
      text: 'Tell us who to call and choose the words that prove it is really you. It takes about 5 minutes.',
    },
  ].filter(Boolean);
  return (
    <ol className="pt-sign-steps">
      {steps.map((s, i) => (
        <li key={s.title} className="pt-sign-step">
          <span className="pt-sign-step-mark" aria-hidden="true">
            <Icon name={s.icon} size={18} />
          </span>
          <div className="pt-sign-step-body">
            <p className="pt-sign-step-title">
              <span className="pt-sr-only">{`Step ${i + 1}: `}</span>
              {s.title}
            </p>
            <p className="pt-sign-step-text">{s.text}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}
