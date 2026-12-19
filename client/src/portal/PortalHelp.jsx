import { useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import Icon from './icons.jsx';
import { papi } from './portalApi.js';
import { errField, errText, useBrand, usePortalAuth, usePortalTitle } from './portalAuth.jsx';
import { useContract } from './PortalData.jsx';
import { dateLong, dateTime, keepTimesTogether, sentence, telHref } from './format.js';
import { Card, Notice, PageHeader, Spinner, describedBy, updateThenFocus } from './ui.jsx';
import { EmergencyNumbers, emergencyOf } from './parts.jsx';

// /portal/help (§5.1): what to do when the alarm goes off, false alarms,
// panic and duress, the monthly test, fire and carbon monoxide, how to reach
// us, "Send us a message" (POST …/requests, 5 a day) and the way to "Cancel my
// service" (§3.5, its own page).

export default function PortalHelp() {
  usePortalTitle('Help');
  const { contract, summary } = useContract();
  return (
    <>
      <PageHeader title="Help" subtitle="What to do with your alarm, and how to reach us." />
      <div className="pt-stack">
        <Card title="In an emergency" icon="siren" className="pt-emergency-card">
          <EmergencyNumbers contract={contract} />
        </Card>
        <Faq contract={contract} />
        <div className="pt-grid-help">
          {summary ? <MessageCard /> : null}
          <div className="pt-stack">
            <ContactCard contract={contract} />
            {contract && <CancelCard c={contract} />}
          </div>
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Common questions
// ---------------------------------------------------------------------------

function Faq({ contract }) {
  const brand = useBrand();
  const e = emergencyOf(contract, brand);
  const centre = e.monitoringCentrePhone ? (
    <a href={telHref(e.monitoringCentrePhoneDigits || e.monitoringCentrePhone)}>{e.monitoringCentrePhone}</a>
  ) : (
    'the monitoring centre'
  );
  const custom = contract && contract.clientType === 'custom';
  const items = [
    {
      icon: 'bell',
      q: 'When your alarm goes off',
      a: (
        <>
          <p>The monitoring centre gets the signal right away and calls you first, then your emergency contacts in the order you chose.</p>
          <ul>
            <li>Answer the call. If everything is fine, give your disarm phrase so they know it is really you.</li>
            <li>If something is wrong, tell them. They send the police, fire department or an ambulance.</li>
            <li>If no one can be reached, they follow the instructions on your account.</li>
          </ul>
        </>
      ),
    },
    {
      icon: 'warning',
      q: 'False alarms and fees',
      a: (
        <>
          <p>Most false alarms happen when someone forgets the code, or a door or window is left open.</p>
          <ul>
            <li>Turn the alarm off at the keypad or in the app, then answer the monitoring centre's call and give your disarm phrase.</li>
            <li>Many police services charge a fee when they attend a false alarm, and may stop responding after repeated ones.</li>
            <li>Show everyone who uses your alarm how to turn it off and what to say on the phone.</li>
          </ul>
        </>
      ),
    },
    {
      icon: 'shield',
      q: 'Panic and duress',
      a: (
        <>
          <p>
            <strong>Panic:</strong> press and hold the panic button on your keypad or in the app to call for help at once.
          </p>
          <p>
            <strong>Duress:</strong> if someone forces you to turn off the alarm, {custom ? 'use your duress code if your system has one, or ' : 'enter your duress PIN, or '}say your duress word when the monitoring centre calls. Everything looks normal, but they quietly send help.
          </p>
        </>
      ),
    },
    {
      icon: 'calendar',
      q: 'Test your alarm every month',
      a: (
        <>
          <p>A quick monthly test makes sure the monitoring centre receives your signals.</p>
          <ol>
            <li>Call the monitoring centre at {centre} and ask them to put your system on test.</li>
            <li>Set off the alarm, then turn it off with your code.</li>
            <li>Call back to confirm they received the signal and to take your system off test.</li>
          </ol>
          <p>Planning a test for another day? Send us a message below and choose “Put my system on test”.</p>
        </>
      ),
    },
    {
      icon: 'flame',
      q: 'Fire, smoke and carbon monoxide',
      a: (
        <>
          <p>If a smoke or carbon monoxide alarm sounds, get everyone outside first. Then call {e.emergencyNumber || '911'} from outside. Do not wait for the monitoring centre's call.</p>
          <ul>
            <li>Test smoke and carbon monoxide alarms every month.</li>
            <li>Replace them when the maker recommends, usually every 7 to 10 years.</li>
          </ul>
        </>
      ),
    },
    {
      icon: 'user',
      q: 'Keep your details current',
      a: (
        <>
          <p>Responders can only help if they can reach someone and find your home.</p>
          <ul>
            <li>Keep your emergency contacts current. Contacts with keys should be able to get to your home within about 30 minutes.</li>
            <li>Keep your house number easy to see from the street, day and night.</li>
            <li>Update your contacts and codes on the Setup page, or send us a message if anything else changes.</li>
          </ul>
        </>
      ),
    },
  ];
  return (
    <Card title="Common questions" icon="help" flush>
      <div className="pt-faq">
        {items.map((it) => (
          <details key={it.q} className="pt-faq-item">
            <summary>
              <span className="pt-faq-icon" aria-hidden="true">
                <Icon name={it.icon} size={18} />
              </span>
              <span className="pt-faq-q">{it.q}</span>
              <Icon name="chevronDown" size={18} className="pt-faq-chevron" />
            </summary>
            <div className="pt-faq-a">{it.a}</div>
          </details>
        ))}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Send us a message
// ---------------------------------------------------------------------------

const TOPICS = [
  { value: 'question', label: 'A question', hint: 'About your plan, payments or this portal.' },
  { value: 'update_details', label: 'Update my details', hint: 'A new name, email or other change.' },
  { value: 'service_visit', label: 'Service visit', hint: 'Something is not working, or you need a technician.' },
  { value: 'system_test', label: 'Put my system on test', hint: 'Tell us the day you plan to test, so no one is sent.' },
];
const MESSAGE_MAX = 2000;

function MessageCard() {
  const brand = useBrand();
  const { me } = usePortalAuth();
  const { id, summary, contract } = useContract();
  const [params] = useSearchParams();
  const about = params.get('about');
  const [topic, setTopic] = useState(TOPICS.some((t) => t.value === about) ? about : '');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState({ topic: '', message: '', form: '' });
  const [sent, setSent] = useState(null);
  const uid = useId();
  const textRef = useRef(null);
  const topicRef = useRef(null);
  const doneRef = useRef(null);
  const e = emergencyOf(contract, brand);

  useEffect(() => {
    if (sent && doneRef.current) doneRef.current.focus();
  }, [sent]);

  async function submit(ev) {
    ev.preventDefault();
    const next = { topic: '', message: '', form: '' };
    if (!topic) next.topic = 'Choose what your message is about.';
    if (!message.trim()) next.message = 'Write your message.';
    else if (message.length > MESSAGE_MAX) next.message = `Messages can be at most ${MESSAGE_MAX} characters.`;
    if (next.topic || next.message) {
      setErrors(next);
      if (next.topic && topicRef.current) topicRef.current.focus();
      else if (textRef.current) textRef.current.focus();
      return;
    }
    setBusy(true);
    setErrors(next);
    try {
      const r = await papi.post(`/api/portal/contracts/${encodeURIComponent(id)}/requests`, { type: topic, message });
      setSent((r && r.request) || { label: TOPICS.find((t) => t.value === topic).label, at: new Date().toISOString() });
      setMessage('');
      setTopic('');
    } catch (err) {
      const field = errField(err);
      const text = errText(err, 'Your message could not be sent. Please try again, or call us.');
      // The form is enabled again before focus goes back to it (the text is kept).
      updateThenFocus(() => {
        setErrors({ topic: field === 'type' ? text : '', message: field === 'message' ? text : '', form: field === 'type' || field === 'message' ? '' : text });
        setBusy(false);
      }, field === 'type' ? topicRef : textRef);
      return;
    }
    setBusy(false);
  }

  if (sent) {
    return (
      <Card title="Send us a message" icon="message">
        <div className="pt-success" tabIndex={-1} ref={doneRef} role="status">
          <span className="pt-success-icon" aria-hidden="true">
            <Icon name="checkCircle" size={28} />
          </span>
          <div>
            <p className="pt-success-title">Message sent</p>
            <p>
              {/* sentence(): a time already ends in "a.m." / "p.m.", so no second period. */}
              {sentence(`We received your message${sent.label ? ` (${sent.label})` : ''} on ${dateTime(sent.at, me && me.timezone)}`)} We emailed you a
              confirmation and will reply by email or phone.
            </p>
          </div>
        </div>
        <button type="button" className="pt-btn pt-btn-secondary" onClick={() => setSent(null)}>
          Send another message
        </button>
      </Card>
    );
  }

  const count = message.length;
  return (
    <Card title="Send us a message" icon="message" subtitle={summary && summary.number ? `About agreement ${summary.number}` : ''}>
      <form className="pt-form" onSubmit={submit} noValidate>
        <fieldset className={`pt-fieldset${errors.topic ? ' has-error' : ''}`} aria-describedby={errors.topic ? `${uid}-topic-error` : undefined}>
          <legend className="pt-label">What is it about?</legend>
          <div className="pt-choice-grid">
            {TOPICS.map((t, i) => (
              <label key={t.value} className={`pt-choice${topic === t.value ? ' is-checked' : ''}`}>
                <input type="radio" name={`${uid}-topic`} value={t.value} checked={topic === t.value} onChange={() => setTopic(t.value)} ref={i === 0 ? topicRef : undefined} disabled={busy} />
                <span className="pt-choice-text">
                  <span className="pt-choice-label">{t.label}</span>
                  <span className="pt-choice-hint">{t.hint}</span>
                </span>
              </label>
            ))}
          </div>
          {errors.topic && (
            <p className="pt-field-error" id={`${uid}-topic-error`}>
              <Icon name="alert" size={16} />
              <span>{errors.topic}</span>
            </p>
          )}
        </fieldset>

        {topic === 'system_test' && e.monitoringCentrePhone && (
          <Notice tone="info" quiet>
            <p>
              Testing today? Call the monitoring centre at <a href={telHref(e.monitoringCentrePhoneDigits || e.monitoringCentrePhone)}>{e.monitoringCentrePhone}</a> instead. Messages are read during office hours.
            </p>
          </Notice>
        )}

        <div className={`pt-field${errors.message ? ' has-error' : ''}`}>
          <label className="pt-label" htmlFor={`${uid}-message`}>
            Your message
          </label>
          <p className="pt-codes-warning" id={`${uid}-warning`}>
            <Icon name="lock" size={16} />
            <span>Never type your codes, PINs or disarm phrase here.</span>
          </p>
          <textarea
            id={`${uid}-message`}
            ref={textRef}
            className="pt-input pt-textarea"
            rows={6}
            value={message}
            onChange={(ev) => setMessage(ev.target.value)}
            maxLength={MESSAGE_MAX}
            aria-invalid={errors.message ? true : undefined}
            aria-describedby={[`${uid}-warning`, describedBy(`${uid}-message`, { hint: true, error: Boolean(errors.message) })].filter(Boolean).join(' ')}
            disabled={busy}
            autoComplete="off"
          />
          <p className="pt-hint pt-hint-row" id={`${uid}-message-hint`}>
            <span>You can send up to 5 messages a day.</span>
            <span className={count > MESSAGE_MAX - 100 ? 'pt-count is-near' : 'pt-count'}>
              {count} of {MESSAGE_MAX}
            </span>
          </p>
          {errors.message && (
            <p className="pt-field-error" id={`${uid}-message-error`}>
              <Icon name="alert" size={16} />
              <span>{errors.message}</span>
            </p>
          )}
        </div>

        {errors.form && (
          <p className="pt-inline-error" role="alert">
            <Icon name="alert" size={16} />
            <span>{errors.form}</span>
          </p>
        )}

        <div className="pt-form-actions">
          <button type="submit" className="pt-btn pt-btn-primary" disabled={busy}>
            {busy ? <Spinner /> : <Icon name="send" size={18} />}
            <span>{busy ? 'Sending…' : 'Send message'}</span>
          </button>
          <p className="pt-hint">
            Urgent? Call us{brand.phone ? (
              <>
                {' '}
                at <a href={telHref(brand.phoneDigits || brand.phone)}>{brand.phone}</a>
              </>
            ) : null}
            .
          </p>
        </div>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Contact details
// ---------------------------------------------------------------------------

function ContactCard({ contract }) {
  const brand = useBrand();
  const e = emergencyOf(contract, brand);
  return (
    <Card title="Contact us" subtitle={brand.companyName} icon="phone">
      <ul className="pt-contact-list">
        {e.phone && (
          <li>
            <Icon name="phone" size={18} />
            <div>
              <a href={telHref(e.phoneDigits || e.phone)}>{e.phone}</a>
              {e.officeHours && <p className="pt-hint">{keepTimesTogether(e.officeHours)}</p>}
            </div>
          </li>
        )}
        {brand.email && (
          <li>
            <Icon name="mail" size={18} />
            <div>
              <a href={`mailto:${brand.email}`}>{brand.email}</a>
              <p className="pt-hint">Never email your codes, PINs or disarm phrase.</p>
            </div>
          </li>
        )}
        {brand.address && (
          <li>
            <Icon name="mapPin" size={18} />
            <div>
              <p>{brand.address}</p>
            </div>
          </li>
        )}
      </ul>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Cancel my service (the flow is on its own page)
// ---------------------------------------------------------------------------

function CancelCard({ c }) {
  const { me } = usePortalAuth();
  const { contracts, link, select } = useContract();
  const tz = me && me.timezone;
  const cs = c.cancelService || {};
  if (c.status === 'sent') return null;
  let body;
  if (cs.request) {
    body = <p>You asked to cancel on {dateLong(cs.request.requestedAt, tz)}. {cs.request.effectiveAt ? `Your service ends on ${dateLong(cs.request.effectiveAt, tz)}.` : 'We are finishing your request.'}</p>;
  } else if (cs.scheduledEndAt) {
    body = <p>Your service ends on {dateLong(cs.scheduledEndAt, tz)}. You will not be charged again.</p>;
  } else if (c.status === 'canceled') {
    const replacement = c.replacedBy ? (contracts || []).find((x) => x.id === c.replacedBy) : null;
    body = replacement ? (
      <>
        <p>This agreement has ended. Agreement {replacement.number} replaces it.</p>
        <button type="button" className="pt-btn pt-btn-secondary" onClick={() => select(replacement.id, { path: '/portal' })}>
          <span>Open your new agreement</span>
          <Icon name="arrowRight" size={18} />
        </button>
      </>
    ) : (
      <p>This agreement has ended. To start again, call us and we will prepare a new agreement.</p>
    );
  } else if (cs.available) {
    body = (
      <>
        <p>You choose when your service ends and see exactly what happens before you confirm.</p>
        <Link to={link('/portal/help/cancel')} className="pt-btn pt-btn-secondary">
          <span>Cancel my service</span>
          <Icon name="arrowRight" size={18} />
        </Link>
      </>
    );
  } else {
    body = <p>To cancel this agreement, please call us.</p>;
  }
  return (
    <Card title="Cancel my service" icon="calendar" className="pt-cancel-card">
      {body}
    </Card>
  );
}
