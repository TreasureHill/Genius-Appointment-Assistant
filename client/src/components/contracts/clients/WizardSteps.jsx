import { useEffect } from 'react';
import { useAuth } from '../../../auth.jsx';
import { MonIcon } from '../MonitoringNav.jsx';
import OfferBuilder, { OfferSummary } from '../OfferBuilder.jsx';
import { DETAIL_FIELDS, NOT_SOLICITED, contactedUsFirst, rememberTitle, rememberedTitle, withDetailDefaults } from '../directDetails.js';
import { DETAIL_LIMITS, LIMITS, MAX_PEOPLE, PROVINCES, STEPS, addressLine, detailsRequired, emptyPerson, filledPeople, isDirect, signs } from './wizardModel.js';

// The four steps of the New client wizard (NewClientWizard.jsx holds the
// state, the checks and the requests; these only draw the form). Every
// input has a real <label>, its hint and error are tied to it with
// aria-describedby, and an error is never shown by colour alone (icon and
// words). Ids are `wz-<field>` so the error summary can link to them.

export const fieldId = (field) => `wz-${String(field).replace(/\./g, '-')}`;

function FieldError({ id, children }) {
  if (!children) return null;
  return (
    <div id={id} className="ct-wz-error">
      <MonIcon name="alert" size={14} />
      <span>{children}</span>
    </div>
  );
}

export function TextField({ field, label, value, onChange, error, hint, optional = false, required = !optional, type = 'text', autoComplete, inputMode, maxLength, placeholder, multiline = false, rows = 3 }) {
  const id = fieldId(field);
  const describedBy = [hint ? `${id}-hint` : '', error ? `${id}-err` : ''].filter(Boolean).join(' ') || undefined;
  const common = {
    id,
    value: value == null ? '' : value,
    onChange: (e) => onChange(e.target.value),
    'aria-invalid': error ? true : undefined,
    'aria-describedby': describedBy,
    maxLength,
    placeholder,
  };
  return (
    <div className={`ct-wz-field${error ? ' has-error' : ''}`}>
      <label htmlFor={id}>
        {label}
        {optional && <span className="ct-wz-optional"> (optional)</span>}
      </label>
      {hint && (
        <div id={`${id}-hint`} className="ct-wz-hint">
          {hint}
        </div>
      )}
      {multiline ? <textarea {...common} rows={rows} /> : <input {...common} type={type} autoComplete={autoComplete} inputMode={inputMode} required={required} />}
      <FieldError id={`${id}-err`}>{error}</FieldError>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stepper: done steps and steps already reached are buttons; later steps
// are plain text (they open once the steps before them are complete).
// ---------------------------------------------------------------------------
export function Stepper({ current, reached, onGo }) {
  return (
    <nav className="ct-wz-steps-nav" aria-label="New client steps">
      <ol className="ct-wz-steps">
        {STEPS.map((s, i) => {
          const done = i < current;
          const state = i === current ? 'current' : done ? 'done' : i <= reached ? 'reached' : 'todo';
          const dot = <span className="ct-wz-dot">{done ? <MonIcon name="check" size={14} /> : i + 1}</span>;
          const text = (
            <span className="ct-wz-step-label">
              <span className="ct-sr-only">{`Step ${i + 1}: `}</span>
              {s.label}
              {done && <span className="ct-sr-only"> (done)</span>}
            </span>
          );
          return (
            <li key={s.key} className={`is-${state}`}>
              {i !== current && i <= reached ? (
                <button type="button" className="ct-wz-step" onClick={() => onGo(i)}>
                  {dot}
                  {text}
                </button>
              ) : (
                <span className="ct-wz-step" aria-current={i === current ? 'step' : undefined}>
                  {dot}
                  {text}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

// ---------------------------------------------------------------------------
// Error summary: shown when Next (or Save) finds problems; focused so it is
// read out, each line jumps to its field.
// ---------------------------------------------------------------------------
export function ErrorSummary({ problems, summaryRef, title = 'Check these before you continue' }) {
  if (!problems || !problems.length) return null;
  function jump(e, field) {
    const el = document.getElementById(fieldId(field));
    if (!el) return;
    e.preventDefault();
    el.focus();
  }
  return (
    <div className="ct-wz-summary" role="alert" tabIndex={-1} ref={summaryRef} aria-labelledby="ct-wz-summary-title">
      <div className="ct-wz-summary-title" id="ct-wz-summary-title">
        <MonIcon name="alert" size={16} />
        {title}
      </div>
      <ul>
        {problems.map((p, i) => (
          <li key={`${p.field}-${i}`}>
            {document.getElementById(fieldId(p.field)) ? (
              <a href={`#${fieldId(p.field)}`} onClick={(e) => jump(e, p.field)}>
                {p.message}
              </a>
            ) : (
              p.message
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 1: Client
// ---------------------------------------------------------------------------
export function ClientStep({ form, update, errorFor }) {
  const people = form.people;
  const filled = filledPeople(people).length;
  const setPerson = (i, patch) => update((f) => ({ ...f, people: f.people.map((p, j) => (j === i ? { ...p, ...patch } : p)) }));
  const setProp = (patch) => update((f) => ({ ...f, property: { ...f.property, ...patch } }));
  function addPerson() {
    if (people.length >= MAX_PEOPLE) return;
    update((f) => ({ ...f, people: [...f.people, emptyPerson()] }));
    // Focus the new person's name once it is on the page.
    setTimeout(() => {
      const el = document.getElementById(fieldId(`people.${people.length}.name`));
      if (el) el.focus();
    }, 0);
  }
  function removePerson(i) {
    update((f) => ({ ...f, people: f.people.filter((_, j) => j !== i) }));
    setTimeout(() => {
      const el = document.getElementById(fieldId(`people.${Math.max(0, i - 1)}.name`));
      if (el) el.focus();
    }, 0);
  }
  const groupErr = errorFor('people');
  return (
    <>
      <fieldset className="ct-wz-group">
        <legend>People on the agreement</legend>
        <p className="ct-wz-intro">Add everyone who should be on the agreement, up to {MAX_PEOPLE}. Person 1 is the main contact and picks the plan when there is a choice.</p>
        {people.map((p, i) => {
          const name = (p.name || '').trim();
          const noEmail = name && !(p.email || '').trim() && signs(p, people);
          return (
            <div className="ct-wz-person" key={i}>
              <div className="ct-wz-person-head">
                <h3>
                  Person {i + 1}
                  {i === 0 && <span className="ct-wz-person-sub"> · main contact</span>}
                </h3>
                {i > 0 && (
                  <button type="button" className="ct-link-btn danger" onClick={() => removePerson(i)} aria-label={`Remove person ${i + 1}${name ? `, ${name}` : ''}`}>
                    Remove
                  </button>
                )}
              </div>
              <TextField field={`people.${i}.name`} label="Full name" value={p.name} onChange={(v) => setPerson(i, { name: v })} error={errorFor(`people.${i}.name`)} autoComplete="off" maxLength={LIMITS.name} />
              <div className="ct-wz-row2">
                <TextField
                  field={`people.${i}.email`}
                  label="Email"
                  type="email"
                  inputMode="email"
                  autoComplete="off"
                  value={p.email}
                  onChange={(v) => setPerson(i, { email: v })}
                  error={errorFor(`people.${i}.email`)}
                  hint={i === 0 ? 'For signing, the signed copy and the client portal.' : undefined}
                  required={false}
                  maxLength={LIMITS.email}
                />
                <TextField
                  field={`people.${i}.phone`}
                  label="Phone"
                  type="tel"
                  inputMode="tel"
                  autoComplete="off"
                  value={p.phone}
                  onChange={(v) => setPerson(i, { phone: v })}
                  error={errorFor(`people.${i}.phone`)}
                  hint={i === 0 ? 'With the area code.' : undefined}
                  optional
                  maxLength={LIMITS.phone}
                />
              </div>
              {people.length > 1 && (
                <label className="ct-wz-check">
                  <input type="checkbox" checked={p.signs !== false} onChange={(e) => setPerson(i, { signs: e.target.checked })} />
                  <span>Signs the agreement</span>
                </label>
              )}
              {noEmail && !errorFor(`people.${i}.email`) && (
                <p className="ct-wz-note">
                  <MonIcon name="mail" size={14} />
                  <span>Without an email, {name} can only sign a paper agreement.</span>
                </p>
              )}
            </div>
          );
        })}
        <FieldError id={`${fieldId('people')}-err`}>{groupErr}</FieldError>
        {people.length < MAX_PEOPLE ? (
          <button type="button" className="secondary small ct-wz-add" onClick={addPerson}>
            <MonIcon name="plus" size={14} /> Add a person
          </button>
        ) : (
          <p className="ct-wz-hint">An agreement can have up to {MAX_PEOPLE} people.</p>
        )}
        {filled > 1 && <p className="ct-wz-hint">People who do not sign are still named on the agreement.</p>}
      </fieldset>

      <fieldset className="ct-wz-group">
        <legend>Service address</legend>
        <p className="ct-wz-intro">Where the alarm system is monitored.</p>
        <TextField field="property.address" label="Street address" value={form.property.address} onChange={(v) => setProp({ address: v })} error={errorFor('property.address')} autoComplete="off" maxLength={LIMITS.address} hint="Include the unit number, if any." />
        <div className="ct-wz-row3">
          <TextField field="property.city" label="City" value={form.property.city} onChange={(v) => setProp({ city: v })} error={errorFor('property.city')} autoComplete="off" maxLength={LIMITS.city} />
          <div className="ct-wz-field">
            <label htmlFor={fieldId('property.province')}>Province</label>
            <select id={fieldId('property.province')} value={form.property.province} onChange={(e) => setProp({ province: e.target.value })}>
              {PROVINCES.map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <TextField
            field="property.postalCode"
            label="Postal code"
            value={form.property.postalCode}
            onChange={(v) => setProp({ postalCode: v })}
            error={errorFor('property.postalCode')}
            autoComplete="off"
            maxLength={LIMITS.postalCode}
            optional
          />
        </div>
      </fieldset>
    </>
  );
}

// ---------------------------------------------------------------------------
// Step 2: Plans
// ---------------------------------------------------------------------------
export function PlansStep({ form, update, pricing, showErrors, serverProblems }) {
  return (
    <div className="ct-wz-group">
      <OfferBuilder
        value={form.offer}
        onChange={(rows) => update((f) => ({ ...f, offer: rows }))}
        catalog={pricing.packages}
        taxBps={pricing.taxBps}
        taxLabel={pricing.taxLabel}
        problems={serverProblems}
        showErrors={showErrors}
        heading="Plans to offer"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 3: Signing
// ---------------------------------------------------------------------------
export const MODE_META = {
  remote: { label: 'Remote', icon: 'mail', line: 'Each person signs on their own phone or computer.' },
  in_person: { label: 'In person', icon: 'users', line: 'Each person signs on this device with you. Then you sign for the company.' },
  paper: { label: 'Paper', icon: 'fileSigned', line: 'The agreement is printed and signed on paper. You record the signed copy on the contract page.' },
};

/** How signing links reach remote signers (§7.1): the app's email or DocuSign's. */
export function deliveryNote(settings) {
  const a = (settings && settings.alarm) || {};
  if (a.signingEmailEffective === 'app') return 'We email each person their own signing link, one after the other.';
  if (a.signingEmailNote) return `${a.signingEmailNote} Each person gets theirs in turn.`;
  return 'DocuSign emails each person their signing link, one after the other.';
}

// Full-width rows in the two-column details grid; who completes the
// agreement and their job title share the last row.
const WIDE_DETAILS = new Set(['place', 'solicitedBy', 'negotiatedBy']);

export function SigningStep({ form, update, settings, errorFor }) {
  const { user } = useAuth();
  const mode = form.signingMode;
  const direct = isDirect(form);
  // Signed or explained in person: sent from this wizard, so every detail
  // is needed now. Paper: an empty one prints as a line to fill in by hand.
  const needed = detailsRequired(form);
  const setDetails = (patch) => update((f) => ({ ...f, details: { ...f.details, ...patch } }));
  const modeErr = errorFor('signingMode');
  const firstContact = contactedUsFirst(form.details);

  // The details start from the signed-in staff user (who explained it, who
  // completes it, the job title they last used), once per wizard.
  useEffect(() => {
    if (!direct) return;
    update((f) => (f.details.defaulted ? f : { ...f, details: { ...withDetailDefaults(f.details, { staffName: user && user.name, title: rememberedTitle(user) }), defaulted: true } }));
  }, [direct]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (direct) rememberTitle(user, form.details);
  }, [direct, form.details.concludedBy, form.details.representativeTitle]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <fieldset className="ct-wz-group" aria-describedby={modeErr ? `${fieldId('signingMode')}-err` : undefined}>
        <legend>How does the client sign?</legend>
        <div className="ct-wz-modes" id={fieldId('signingMode')} tabIndex={-1}>
          {['remote', 'in_person', 'paper'].map((m) => {
            const meta = MODE_META[m];
            const checked = mode === m;
            return (
              <label key={m} className={`ct-wz-mode${checked ? ' is-checked' : ''}`}>
                <input type="radio" name="ct-wz-mode" value={m} checked={checked} onChange={() => update((f) => ({ ...f, signingMode: m }))} />
                <span className="ct-wz-mode-body">
                  <span className="ct-wz-mode-title">
                    <MonIcon name={meta.icon} size={16} />
                    {meta.label}
                  </span>
                  <span className="ct-wz-mode-line">{meta.line}</span>
                  {m === 'remote' && <span className="ct-wz-mode-note">{deliveryNote(settings)}</span>}
                </span>
              </label>
            );
          })}
        </div>
        <FieldError id={`${fieldId('signingMode')}-err`}>{modeErr}</FieldError>
      </fieldset>

      {mode === 'remote' && (
        <div className="ct-wz-group">
          <label className="ct-wz-check">
            <input type="checkbox" checked={Boolean(form.details.negotiatedInPerson)} onChange={(e) => setDetails({ negotiatedInPerson: e.target.checked })} aria-describedby="ct-wz-direct-hint" />
            <span>We met the client in person to explain this agreement</span>
          </label>
          <p id="ct-wz-direct-hint" className="ct-wz-hint ct-wz-check-hint">
            Then it counts as an agreement made in person: someone from the company countersigns it and the details below are printed on it.
          </p>
        </div>
      )}

      {direct && (
        <fieldset className="ct-wz-group">
          <legend>Agreement details</legend>
          <p className="ct-wz-intro">
            {needed
              ? 'The law asks for these on agreements made in person. They are printed on the agreement, so each one is needed before it is sent.'
              : 'The law asks for these on agreements made in person. They are printed on the agreement. A detail left empty prints as a line to fill in by hand, and each one is needed when you record the signed copy.'}
          </p>
          <div className="ct-wz-details">
            {DETAIL_FIELDS.map((d) => {
              const field = `signingDetails.${d.key}`;
              const wide = WIDE_DETAILS.has(d.key) ? { gridColumn: '1 / -1' } : undefined;
              if (d.key !== 'solicitedBy') {
                return (
                  <div key={d.key} style={wide}>
                    <TextField
                      field={field}
                      label={d.label}
                      hint={d.hint}
                      value={form.details[d.key]}
                      onChange={(v) => setDetails({ [d.key]: v })}
                      error={errorFor(field)}
                      maxLength={DETAIL_LIMITS[d.key]}
                      autoComplete="off"
                      required={needed}
                    />
                  </div>
                );
              }
              return (
                <div key={d.key} style={wide}>
                  {!firstContact && (
                    <TextField
                      field={field}
                      label={d.label}
                      hint={d.hint}
                      value={form.details[d.key]}
                      onChange={(v) => setDetails({ [d.key]: v })}
                      error={errorFor(field)}
                      maxLength={DETAIL_LIMITS[d.key]}
                      autoComplete="off"
                      required={needed}
                    />
                  )}
                  <label className="ct-wz-check">
                    <input
                      type="checkbox"
                      checked={firstContact}
                      onChange={(e) => setDetails({ solicitedBy: e.target.checked ? NOT_SOLICITED : '' })}
                      aria-describedby="ct-wz-first-contact-hint"
                    />
                    <span>The client contacted us first</span>
                  </label>
                  <p id="ct-wz-first-contact-hint" className="ct-wz-hint ct-wz-check-hint">
                    Nobody approached them about this service. The agreement then says “{NOT_SOLICITED}”.
                  </p>
                </div>
              );
            })}
          </div>
        </fieldset>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Step 4: Review
// ---------------------------------------------------------------------------
function ReviewBlock({ title, onEdit, editLabel, children }) {
  return (
    <section className="ct-wz-review-block" aria-label={title}>
      <div className="ct-wz-review-head">
        <h3>{title}</h3>
        <button type="button" className="ct-link-btn" onClick={onEdit} aria-label={editLabel || `Change ${title.toLowerCase()}`}>
          Change
        </button>
      </div>
      {children}
    </section>
  );
}

export function ReviewStep({ form, update, pricing, settings, onEdit, preview }) {
  const people = filledPeople(form.people);
  const direct = isDirect(form);
  const meta = MODE_META[form.signingMode] || MODE_META.remote;
  const details = DETAIL_FIELDS.map((d) => ({
    ...d,
    value: d.key === 'solicitedBy' && contactedUsFirst(form.details) ? 'The client contacted us first' : (form.details[d.key] || '').trim(),
  })).filter((d) => d.value);
  return (
    <>
      <ReviewBlock title="Client" onEdit={() => onEdit(0)} editLabel="Change the client’s details">
        <ul className="ct-wz-people">
          {people.map((p, i) => (
            <li key={i}>
              <span className="ct-wz-people-name">
                {p.name}
                {i === 0 && <span className="ct-tag">Main contact</span>}
                {people.length > 1 && p.signs === false && <span className="ct-tag">Does not sign</span>}
              </span>
              <span className="ct-wz-people-meta">{[p.email, p.phone].filter((v) => (v || '').trim()).join(' · ') || 'No email or phone'}</span>
            </li>
          ))}
        </ul>
        <div className="ct-wz-review-line">
          <MonIcon name="home" size={14} />
          <span>{addressLine(form)}</span>
        </div>
      </ReviewBlock>

      <ReviewBlock title="Plans" onEdit={() => onEdit(1)} editLabel="Change the plans">
        <OfferSummary rows={form.offer} catalog={pricing.packages} taxBps={pricing.taxBps} taxLabel={pricing.taxLabel} />
      </ReviewBlock>

      <ReviewBlock title="Signing" onEdit={() => onEdit(2)} editLabel="Change how the client signs">
        <div className="ct-wz-review-line">
          <MonIcon name={meta.icon} size={14} />
          <span>
            <strong>{meta.label}.</strong> {meta.line}
            {form.signingMode === 'remote' && ` ${deliveryNote(settings)}`}
          </span>
        </div>
        {form.signingMode === 'remote' && form.details.negotiatedInPerson && (
          <div className="ct-wz-review-line">
            <MonIcon name="users" size={14} />
            <span>Explained to the client in person, so the company countersigns it.</span>
          </div>
        )}
        {direct && details.length > 0 && (
          <dl className="ct-wz-dl">
            {details.map((d) => (
              <div key={d.key}>
                <dt>{d.label}</dt>
                <dd>{d.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </ReviewBlock>

      <section className="ct-wz-review-block ct-wz-preview" aria-label="Agreement preview">
        <div className="ct-wz-review-head">
          <h3>Agreement preview</h3>
        </div>
        {preview}
      </section>

      <div className="ct-wz-group">
        <TextField
          field="notes"
          label="Notes for your team"
          hint="Not printed on the agreement and never shown to the client."
          value={form.notes}
          onChange={(v) => update((f) => ({ ...f, notes: v }))}
          multiline
          rows={3}
          maxLength={LIMITS.notes}
          optional
        />
      </div>
    </>
  );
}
