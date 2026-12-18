import { useEffect, useMemo, useRef, useState } from 'react';
import Icon from '../icons.jsx';
import { Notice, PasswordInput, Pill, Spinner, describedBy, updateThenFocus } from '../ui.jsx';
import { LIMITS, MAX_PIN_USERS, validateCodes } from '../../lib/setupRules.js';
import { CHECK_FIELDS, FieldError, LabelRow, SecretInput, SetupIcon, readSaveError } from './parts.jsx';
import { suggestPhrase, suggestPin } from './suggest.js';

// Choosing the codes (§4.2): the spoken disarm phrase and duress word, a
// 4-digit PIN per keypad user and the duress PIN (no PINs for a
// monitoring-only custom client: pinsRequired false). Suggest buttons, show /
// hide, the same rules and words as the server, autocomplete off everywhere.
// The values live in this component's state only; onSave({codes,
// currentPassword}) sends them to PUT …/setup/codes and nowhere else.

let keySeq = 0;
const newKey = () => `p${(keySeq += 1)}`;

function initialPins(view) {
  const saved = (view.codes && Array.isArray(view.codes.pins) ? view.codes.pins : []).filter((p) => p && p.name);
  const names = saved.length ? saved.map((p) => p.name) : (view.ruleContext && view.ruleContext.purchaserNames) || [];
  const rows = names.slice(0, MAX_PIN_USERS).map((name, i) => ({ key: newKey(), name, pin: '', type: i === 0 ? 'main' : 'user' }));
  return rows.length ? rows : [{ key: newKey(), name: '', pin: '', type: 'main' }];
}

const PHRASE_HINT = `${LIMITS.phraseMin} to ${LIMITS.phraseMax} letters, digits, spaces, apostrophes or hyphens. Not the name of a person on the agreement.`;
const PIN_HINT = 'Exactly 4 digits. No repeats or runs like 1111 or 1234, not the last 4 digits of a phone number or your street number, and each PIN different.';

export default function CodesEditor({ view, onSave, onCancel, saveLabel = 'Save codes', busyLabel = 'Saving…', cancelLabel = 'Cancel', idPrefix = 'pt-cd', intro }) {
  const pinsRequired = view.pinsRequired !== false;
  const needsPassword = Boolean(view.codes && view.codes.changeNeedsPassword);
  const names = useMemo(() => (view.ruleContext && view.ruleContext.purchaserNames) || [], [view]);
  const exclude = useMemo(() => (view.ruleContext && view.ruleContext.exclude) || [], [view]);

  const [passcode, setPasscode] = useState('');
  const [duressPhrase, setDuressPhrase] = useState('');
  const [duressPin, setDuressPin] = useState('');
  const [pins, setPins] = useState(() => initialPins(view));
  const [shown, setShown] = useState({});
  const [currentPassword, setCurrentPassword] = useState('');
  const [touched, setTouched] = useState({});
  const [showAll, setShowAll] = useState(false);
  const [serverErrors, setServerErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState('');
  const focusNext = useRef('');
  const formErrorRef = useRef(null);
  const alive = useRef(true);
  // Set on every mount (React runs effects twice in development).
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!focusNext.current) return;
    const el = document.getElementById(focusNext.current);
    focusNext.current = '';
    if (el) el.focus();
  });

  const input = useMemo(
    () => ({
      passcode,
      duressPhrase,
      duressPin: pinsRequired ? duressPin : '',
      pins: pinsRequired ? pins.map((p) => ({ name: p.name, type: p.type, pin: p.pin })) : [],
    }),
    [passcode, duressPhrase, duressPin, pins, pinsRequired]
  );
  const check = useMemo(() => validateCodes(input, { purchasers: names.map((name) => ({ name })), pinsRequired, exclude }), [input, names, pinsRequired, exclude]);

  // pins.1.pin → the row key, so errors follow the row.
  const clientErrors = useMemo(() => {
    const out = {};
    for (const [path, msg] of Object.entries(check.errors)) {
      const m = /^pins\.(\d+)\.(\w+)$/.exec(path);
      if (m && pins[Number(m[1])]) out[`${pins[Number(m[1])].key}.${m[2]}`] = msg;
      else out[path] = msg;
    }
    return out;
  }, [check, pins]);

  const errorFor = (k) => serverErrors[k] || (showAll || touched[k] ? clientErrors[k] || '' : '');
  const touch = (k) => setTouched((t) => (t[k] ? t : { ...t, [k]: true }));
  const clearServer = (k) => {
    if (serverErrors[k]) {
      setServerErrors((e) => {
        const next = { ...e };
        delete next[k];
        return next;
      });
    }
  };
  const toggle = (k) => setShown((s) => ({ ...s, [k]: !s[k] }));

  function setPinField(key, field, value) {
    setPins((ps) => ps.map((p) => (p.key === key ? { ...p, [field]: field === 'pin' ? value.replace(/\D/g, '').slice(0, 4) : value } : p)));
    clearServer(`${key}.${field}`);
  }

  function suggestWord(field) {
    const other = field === 'passcode' ? duressPhrase : passcode;
    const value = suggestPhrase({ avoid: [other], names });
    if (field === 'passcode') setPasscode(value);
    else setDuressPhrase(value);
    setShown((s) => ({ ...s, [field]: true }));
    touch(field);
    clearServer(field);
    setLive(field === 'passcode' ? 'A disarm phrase was suggested. It is shown so you can learn it.' : 'A duress word was suggested. It is shown so you can learn it.');
  }

  function suggestPinFor(key) {
    const taken = [...pins.filter((p) => p.key !== key).map((p) => p.pin), key === 'duress' ? '' : duressPin].filter(Boolean);
    const value = suggestPin({ exclude, taken });
    if (key === 'duress') {
      setDuressPin(value);
      touch('duressPin');
      clearServer('duressPin');
      setShown((s) => ({ ...s, duressPin: true }));
      setLive('A duress PIN was suggested. It is shown so you can learn it.');
      return;
    }
    setPins((ps) => ps.map((p) => (p.key === key ? { ...p, pin: value } : p)));
    touch(`${key}.pin`);
    clearServer(`${key}.pin`);
    setShown((s) => ({ ...s, [key]: true }));
    const row = pins.find((p) => p.key === key);
    setLive(`A PIN was suggested for ${(row && row.name.trim()) || 'this person'}. It is shown so you can learn it.`);
  }

  function addPin() {
    if (pins.length >= MAX_PIN_USERS) return;
    const row = { key: newKey(), name: '', pin: '', type: 'user' };
    setPins((ps) => [...ps, row]);
    focusNext.current = `${idPrefix}-${row.key}-name`;
    setLive(`Person ${pins.length + 1} added.`);
  }

  function removePin(index) {
    const row = pins[index];
    setPins((ps) => ps.filter((_, i) => i !== index));
    const next = pins[index + 1] || pins[index - 1];
    focusNext.current = next ? `${idPrefix}-${next.key}-name` : `${idPrefix}-add-pin`;
    setLive(`${row.name.trim() || `Person ${index + 1}`} removed.`);
  }

  function firstProblemId(errs) {
    const order = ['passcode', 'duressPhrase'];
    for (const k of order) if (errs[k]) return `${idPrefix}-${k}`;
    if (pinsRequired) {
      for (const p of pins) {
        if (errs[`${p.key}.name`]) return `${idPrefix}-${p.key}-name`;
        if (errs[`${p.key}.pin`]) return `${idPrefix}-${p.key}-pin`;
      }
      if (errs.duressPin) return `${idPrefix}-duressPin`;
    }
    if (errs.currentPassword) return `${idPrefix}-current`;
    return '';
  }

  async function save(e) {
    e.preventDefault();
    if (busy) return;
    setShowAll(true);
    const errs = { ...clientErrors };
    if (needsPassword && !currentPassword) errs.currentPassword = 'Enter your password.';
    if (Object.keys(errs).length) {
      updateThenFocus(() => {
        setServerErrors(needsPassword && !currentPassword ? { currentPassword: 'Enter your password.' } : {});
        setFormError(CHECK_FIELDS);
      }, () => problemField(errs));
      return;
    }
    setBusy(true);
    setFormError('');
    setServerErrors({});
    const v = check.value;
    try {
      await onSave({
        codes: { passcode: v.passcode, duressPhrase: v.duressPhrase, duressPin: v.duressPin, pins: v.pins.map((p) => ({ name: p.name, type: p.type, pin: p.pin })) },
        currentPassword: needsPassword ? currentPassword : undefined,
      });
      if (!alive.current) return;
      setBusy(false);
    } catch (err) {
      if (!alive.current) return;
      const r = readSaveError(err, 'Your codes were not saved. Please try again.');
      const mapped = {};
      for (const [path, msg] of Object.entries(r.fields)) {
        const m = /^pins\.(\d+)\.(\w+)$/.exec(path);
        if (m && pins[Number(m[1])]) mapped[`${pins[Number(m[1])].key}.${m[2]}`] = msg;
        else if (path === 'password') mapped.currentPassword = msg;
        else mapped[path] = msg;
      }
      // Fields are enabled again before focus moves (they were disabled
      // while saving).
      updateThenFocus(() => {
        if (mapped.currentPassword) setCurrentPassword('');
        setServerErrors(mapped);
        setFormError(r.form);
        setBusy(false);
      }, () => problemField(mapped));
    }
  }

  // The first field with a problem, else the form message.
  function problemField(errs) {
    const id = firstProblemId(errs);
    return (id && document.getElementById(id)) || formErrorRef.current;
  }

  // "Check the highlighted fields" only while a field still shows a problem
  // (R5-07); any other message stays until the next save.
  const fieldsInError = Object.values(serverErrors).some(Boolean) || (showAll && Object.keys(clientErrors).length > 0);
  const shownFormError = formError === CHECK_FIELDS && !fieldsInError ? '' : formError;

  const phraseField = (field, label, help, suggestLabel) => {
    const id = `${idPrefix}-${field}`;
    const err = errorFor(field);
    const value = field === 'passcode' ? passcode : duressPhrase;
    const set = field === 'passcode' ? setPasscode : setDuressPhrase;
    return (
      <div className={`pt-field${err ? ' has-error' : ''}`}>
        <LabelRow
          htmlFor={id}
          label={label}
          action={
            <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm pt-setup-suggest" onClick={() => suggestWord(field)} disabled={busy} aria-label={suggestLabel}>
              <Icon name="sparkle" size={16} />
              <span>Suggest</span>
            </button>
          }
        />
        <SecretInput
          id={id}
          label={label.toLowerCase()}
          value={value}
          onChange={(e) => {
            set(e.target.value);
            clearServer(field);
          }}
          onBlur={() => touch(field)}
          shown={Boolean(shown[field])}
          onToggle={() => toggle(field)}
          invalid={Boolean(err)}
          describedById={`${err ? `${id}-error ` : ''}${id}-help ${id}-hint`}
          disabled={busy}
        />
        <FieldError id={`${id}-error`}>{err}</FieldError>
        {/* Below the box, so the two boxes side by side line up. */}
        <p className="pt-hint pt-setup-help" id={`${id}-help`}>
          {help}
        </p>
        <p className="pt-hint" id={`${id}-hint`}>
          {PHRASE_HINT}
        </p>
      </div>
    );
  };

  const full = pins.length >= MAX_PIN_USERS;
  return (
    <form className="pt-setup-form" onSubmit={save} noValidate autoComplete="off" aria-label="Codes">
      {intro}
      {errorFor('codes') && (
        <p className="pt-inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{errorFor('codes')}</span>
        </p>
      )}

      <fieldset className="pt-setup-group">
        <legend className="pt-setup-group-title">
          <Icon name="message" size={18} />
          <span>Spoken words</span>
        </legend>
        <p className="pt-muted pt-setup-group-lead">When the monitoring centre calls, you say one of these words.</p>
        <div className="pt-grid-2 pt-setup-codes-grid">
          {phraseField('passcode', 'Disarm phrase', 'Proves it is really you, so the operator can cancel a false alarm.', 'Suggest a disarm phrase')}
          {phraseField('duressPhrase', 'Duress word', 'Say it instead of the disarm phrase if someone is forcing you. The operator sounds normal and sends help.', 'Suggest a duress word')}
        </div>
      </fieldset>

      {pinsRequired ? (
        <fieldset className="pt-setup-group">
          <legend className="pt-setup-group-title">
            <Icon name="key" size={18} />
            <span>Keypad PINs</span>
          </legend>
          <p className="pt-muted pt-setup-group-lead">Each person who uses the alarm keypad gets their own 4-digit PIN.</p>
          <p className="pt-hint" id={`${idPrefix}-pin-hint`}>
            {PIN_HINT}
          </p>
          {errorFor('pins') && (
            <p className="pt-inline-error" role="alert">
              <Icon name="alert" size={16} />
              <span>{errorFor('pins')}</span>
            </p>
          )}
          <ol className="pt-pin-rows">
            {pins.map((p, i) => {
              const nameId = `${idPrefix}-${p.key}-name`;
              const pinId = `${idPrefix}-${p.key}-pin`;
              const nameErr = errorFor(`${p.key}.name`);
              const pinErr = errorFor(`${p.key}.pin`);
              const who = p.name.trim() || `person ${i + 1}`;
              return (
                <li key={p.key} className="pt-pin-row">
                  <div className="pt-pin-row-head">
                    <span className="pt-pin-row-title">{`Person ${i + 1}`}</span>
                    {i === 0 && <Pill tone="brand">Main user</Pill>}
                    {i > 0 && (
                      <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm pt-setup-remove" onClick={() => removePin(i)} disabled={busy} aria-label={`Remove ${who}`}>
                        <SetupIcon name="trash" size={16} />
                        <span className="pt-setup-remove-text">Remove</span>
                      </button>
                    )}
                  </div>
                  <div className="pt-pin-row-fields">
                    <div className={`pt-field${nameErr ? ' has-error' : ''}`}>
                      <label className="pt-label" htmlFor={nameId}>
                        Name
                      </label>
                      <input
                        id={nameId}
                        className="pt-input"
                        value={p.name}
                        onChange={(e) => setPinField(p.key, 'name', e.target.value)}
                        onBlur={() => touch(`${p.key}.name`)}
                        autoComplete="off"
                        maxLength={LIMITS.nameMax + 20}
                        aria-invalid={nameErr ? true : undefined}
                        aria-describedby={describedBy(nameId, { error: Boolean(nameErr) })}
                        disabled={busy}
                      />
                      <FieldError id={`${nameId}-error`}>{nameErr}</FieldError>
                    </div>
                    <div className={`pt-field${pinErr ? ' has-error' : ''}`}>
                      <LabelRow
                        htmlFor={pinId}
                        label="PIN"
                        action={
                          <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm pt-setup-suggest" onClick={() => suggestPinFor(p.key)} disabled={busy} aria-label={`Suggest a PIN for ${who}`}>
                            <Icon name="sparkle" size={16} />
                            <span>Suggest</span>
                          </button>
                        }
                      />
                      <SecretInput
                        id={pinId}
                        label={`PIN for ${who}`}
                        numeric
                        value={p.pin}
                        onChange={(e) => setPinField(p.key, 'pin', e.target.value)}
                        onBlur={() => touch(`${p.key}.pin`)}
                        shown={Boolean(shown[p.key])}
                        onToggle={() => toggle(p.key)}
                        invalid={Boolean(pinErr)}
                        describedById={`${idPrefix}-pin-hint${pinErr ? ` ${pinId}-error` : ''}`}
                        disabled={busy}
                      />
                      <FieldError id={`${pinId}-error`}>{pinErr}</FieldError>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
          <div className="pt-setup-addrow">
            <button type="button" id={`${idPrefix}-add-pin`} className="pt-btn pt-btn-secondary" onClick={addPin} disabled={busy || full} aria-describedby={`${idPrefix}-add-pin-hint`}>
              <Icon name="plus" size={18} />
              <span>Add a person</span>
            </button>
            <p className="pt-hint" id={`${idPrefix}-add-pin-hint`}>
              {full ? `You have the most keypad users we can take (${MAX_PIN_USERS}).` : `Up to ${MAX_PIN_USERS} people.`}
            </p>
          </div>

          <div className={`pt-field pt-setup-duress${errorFor('duressPin') ? ' has-error' : ''}`}>
            <LabelRow
              htmlFor={`${idPrefix}-duressPin`}
              label="Duress PIN"
              action={
                <button type="button" className="pt-btn pt-btn-ghost pt-btn-sm pt-setup-suggest" onClick={() => suggestPinFor('duress')} disabled={busy} aria-label="Suggest a duress PIN">
                  <Icon name="sparkle" size={16} />
                  <span>Suggest</span>
                </button>
              }
            />
            <SecretInput
              id={`${idPrefix}-duressPin`}
              label="duress PIN"
              numeric
              value={duressPin}
              onChange={(e) => {
                setDuressPin(e.target.value.replace(/\D/g, '').slice(0, 4));
                clearServer('duressPin');
              }}
              onBlur={() => touch('duressPin')}
              shown={Boolean(shown.duressPin)}
              onToggle={() => toggle('duressPin')}
              invalid={Boolean(errorFor('duressPin'))}
              describedById={`${errorFor('duressPin') ? `${idPrefix}-duressPin-error ` : ''}${idPrefix}-duressPin-help ${idPrefix}-pin-hint`}
              disabled={busy}
            />
            <FieldError id={`${idPrefix}-duressPin-error`}>{errorFor('duressPin')}</FieldError>
            {/* Below the box, as for the spoken words. */}
            <p className="pt-hint pt-setup-help" id={`${idPrefix}-duressPin-help`}>
              Enter it on the keypad if someone forces you to turn the alarm off. The alarm turns off as usual and quietly calls for help.
            </p>
          </div>
        </fieldset>
      ) : (
        <Notice tone="neutral" icon="info" title="No keypad PINs needed">
          We monitor your system but do not program its keypad, so we only need your spoken words.
        </Notice>
      )}

      {needsPassword && (
        <div className={`pt-field pt-setup-current${errorFor('currentPassword') ? ' has-error' : ''}`}>
          <label className="pt-label" htmlFor={`${idPrefix}-current`}>
            Your portal password
          </label>
          <p className="pt-hint" id={`${idPrefix}-current-hint`}>
            You already have codes. Enter your password to replace them.
          </p>
          <PasswordInput
            id={`${idPrefix}-current`}
            value={currentPassword}
            onChange={(e) => {
              setCurrentPassword(e.target.value);
              clearServer('currentPassword');
            }}
            invalid={Boolean(errorFor('currentPassword'))}
            describedById={describedBy(`${idPrefix}-current`, { hint: true, error: Boolean(errorFor('currentPassword')) })}
            disabled={busy}
          />
          <FieldError id={`${idPrefix}-current-error`}>{errorFor('currentPassword')}</FieldError>
        </div>
      )}

      <p className="pt-fine pt-setup-private">
        <Icon name="lock" size={16} />
        <span>Only you and the monitoring centre can see your codes. We never send them by email.</span>
      </p>

      {shownFormError && (
        <p className="pt-inline-error" role="alert" tabIndex={-1} ref={formErrorRef}>
          <Icon name="alert" size={16} />
          <span>{shownFormError}</span>
        </p>
      )}

      <div className="pt-setup-actions">
        {onCancel && (
          <button type="button" className="pt-btn pt-btn-secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
        )}
        <button type="submit" className="pt-btn pt-btn-primary" disabled={busy}>
          {busy ? <Spinner /> : <Icon name="check" size={18} />}
          <span>{busy ? busyLabel : saveLabel}</span>
        </button>
      </div>
      <span className="pt-sr-only" role="status" aria-live="polite">
        {live}
      </span>
    </form>
  );
}
