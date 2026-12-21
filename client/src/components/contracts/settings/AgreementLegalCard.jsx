import { useEffect, useRef, useState } from 'react';
import { api } from '../../../api';
import { StatusChip } from '../bits.jsx';
import { OFFICE_TZ, dayText, errText, sentence } from '../fmt.js';
import { Choice, ConfirmPanel, Counter, FieldError, Help, Msg, fmtWhen, problemsByField, useReportDirty, useSeededForm } from './shared.jsx';

// Monitoring → Settings → Agreement & legal (docs/clients-portal-design.md
// §8.1, §3.3, §10). Three parts, each with its own action:
//   1. the company details the agreement prints (Branding + the privacy
//      contact) and the "These details are correct" tick
//      (POST /api/settings/alarm/legal/confirm {confirmed});
//   2. the agreement wording kept in Settings: false-alarm fee text, refund
//      rule, privacy contact, contract number prefix (PATCH /api/settings/alarm);
//   3. publishing the new agreement with the lawyer review record
//      (POST /api/settings/alarm/agreement/publish {lawyerReviewed, reviewedOn,
//      note}); once published the same call only updates the record.

const PRINTED = [
  { key: 'legalName', label: 'Legal name', from: 'brand' },
  { key: 'address', label: 'Business address', from: 'brand' },
  { key: 'phone', label: 'Phone', from: 'brand' },
  { key: 'email', label: 'Email', from: 'brand' },
  { key: 'monitoringCentreName', label: 'Monitoring centre name', from: 'brand' },
  { key: 'monitoringCentrePhone', label: 'Monitoring centre phone', from: 'brand' },
  // Optional (R6-08): printed only when set, so blank is never "missing".
  { key: 'monitoringCentreCertification', label: 'Monitoring centre certification', from: 'brand', optional: true },
  { key: 'privacyContact', label: 'Privacy contact', from: 'alarm' },
];
const LIMITS = { falseAlarmFeeText: 600, privacyContact: 200, note: 1000 };
const PREFIX_RE = /^[A-Z][A-Z0-9]{0,7}$/;

const REFUND_OPTIONS = [
  {
    value: 'end_of_month',
    label: 'Monitoring continues to the end of the paid month',
    help: 'The client is not charged again. The rest of the month they already paid for is not refunded.',
  },
  {
    value: 'unused_days',
    label: 'Refund the unused days',
    help: 'The cancellation takes effect on the date the client chooses, and the unused days of the paid month are refunded.',
  },
];

function wordingOf(alarm) {
  return {
    falseAlarmFeeText: alarm.falseAlarmFeeText || '',
    cancelRefundPolicy: alarm.cancelRefundPolicy === 'unused_days' ? 'unused_days' : 'end_of_month',
    privacyContact: alarm.privacyContact || '',
    numberPrefix: alarm.numberPrefix || '',
  };
}

// The stored review date is noon UTC on the day, so the ISO day is the day.
function isoDay(d) {
  if (!d) return '';
  const date = new Date(d);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}
function todayIn(tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || OFFICE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}
function reviewOf(alarm) {
  const a = (alarm && alarm.agreementApproval) || {};
  return { lawyerReviewed: Boolean(a.lawyerReviewed), reviewedOn: isoDay(a.reviewedOn), note: a.note || '' };
}

// "NW-2026-00018" with the typed prefix in front (the rest is the server's).
function nextNumberWith(prefix, serverNext) {
  const next = String(serverNext || '');
  const i = next.indexOf('-');
  if (!PREFIX_RE.test(prefix) || i < 0) return next;
  return `${prefix}${next.slice(i)}`;
}

function wordingProblems(form) {
  const out = {};
  if (!form.falseAlarmFeeText.trim()) out.falseAlarmFeeText = 'Enter the false-alarm fee text. The agreement prints it.';
  else if (form.falseAlarmFeeText.trim().length > LIMITS.falseAlarmFeeText) out.falseAlarmFeeText = `Keep it to ${LIMITS.falseAlarmFeeText} characters.`;
  if (form.privacyContact.trim().length > LIMITS.privacyContact) out.privacyContact = `Keep it to ${LIMITS.privacyContact} characters.`;
  if (!PREFIX_RE.test(form.numberPrefix.trim())) out.numberPrefix = 'Use a letter, then up to 7 letters or digits, for example GA.';
  return out;
}

export default function AgreementLegalCard({ alarm = {}, onSaved, onDirty, onNavigate, tz }) {
  const wording = useSeededForm(alarm, wordingOf);
  const review = useSeededForm(alarm, reviewOf);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState({ wording: '', confirm: '', publish: '', preview: '' });
  const [serverErr, setServerErr] = useState({});
  const [touched, setTouched] = useState({});
  const [confirming, setConfirming] = useState(false);
  const previewUrl = useRef('');

  useReportDirty(onDirty, wording.dirty || review.dirty);
  useEffect(
    () => () => {
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
    },
    []
  );

  const brand = alarm.brand || {};
  const defaults = alarm.brandDefaults || {};
  const legal = alarm.legal || { missing: [], labels: [], confirmed: false, canPublish: false };
  const missing = Array.isArray(legal.missing) ? legal.missing : [];
  const approval = alarm.agreementApproval || {};
  const published = Boolean(approval.published);
  const version = approval.termsVersion || alarm.agreementTermsVersion || '';
  const say = (part, text) => setMsg((m) => ({ ...m, [part]: text }));

  const localProblems = wordingProblems(wording.form);
  const showProblem = (k) => (touched[k] || touched._all ? localProblems[k] : '') || serverErr[k] || '';
  const today = todayIn(tz);
  const reviewProblem = review.form.reviewedOn && review.form.reviewedOn > today ? 'The review date cannot be in the future.' : review.form.note.trim().length > LIMITS.note ? `Keep the note to ${LIMITS.note} characters.` : '';

  async function saveWording() {
    setTouched({ _all: true });
    if (Object.keys(localProblems).length) {
      say('wording', 'Error: Fix the highlighted fields first.');
      return;
    }
    const before = wordingOf(alarm);
    const patch = {};
    for (const k of Object.keys(before)) {
      const v = k === 'numberPrefix' ? wording.form[k].trim().toUpperCase() : typeof wording.form[k] === 'string' ? wording.form[k].trim() : wording.form[k];
      if (v !== before[k]) patch[k] = v;
    }
    if (!Object.keys(patch).length) return;
    setBusy('wording');
    say('wording', '');
    setServerErr({});
    try {
      await api.patch('/api/settings/alarm', patch);
      wording.markSaved();
      const privacyChanged = patch.privacyContact !== undefined && legal.confirmed;
      say('wording', privacyChanged ? 'Saved. The privacy contact changed, so tick “These details are correct” again.' : 'Saved. Contracts sent from now on use this wording.');
      setTouched({});
      onSaved && (await onSaved());
    } catch (e) {
      setServerErr(problemsByField(e));
      say('wording', `Error: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  async function setConfirmed(confirmed) {
    setBusy('confirm');
    say('confirm', '');
    try {
      await api.post('/api/settings/alarm/legal/confirm', { confirmed });
      say('confirm', confirmed ? 'Thanks. The details are marked as correct.' : 'The tick was removed. Publishing waits until the details are confirmed again.');
      onSaved && (await onSaved());
    } catch (e) {
      say('confirm', `Error: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  async function publish() {
    if (reviewProblem) {
      say('publish', `Error: ${reviewProblem}`);
      return;
    }
    setBusy('publish');
    say('publish', '');
    try {
      await api.post('/api/settings/alarm/agreement/publish', {
        lawyerReviewed: Boolean(review.form.lawyerReviewed),
        reviewedOn: review.form.reviewedOn || null,
        note: review.form.note.trim(),
      });
      review.markSaved();
      setConfirming(false);
      // The section turns into "Published agreement": drop the old preview note.
      if (!published) say('preview', '');
      say('publish', published ? 'Saved. The review record is updated.' : 'Published. Contracts you send from now on use the new agreement.');
      onSaved && (await onSaved());
    } catch (e) {
      setConfirming(false);
      say('publish', `Error: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  // Opens the agreement as a PDF in a new tab: the stored text once
  // published, the new default text before that. The tab is opened right
  // away (so no pop-up blocker stops it) and pointed at the PDF when ready.
  async function preview() {
    const w = typeof window !== 'undefined' ? window.open('', '_blank') : null;
    setBusy('preview');
    say('preview', '');
    try {
      let body = {};
      if (!published) {
        const t = await api.get('/api/contracts/templates/agreement');
        const d = t && t.default && typeof t.default === 'object' ? t.default : null;
        if (d) body = { body: d.body, title: d.title, subtitle: d.subtitle, headerNote: d.headerNote, cover: d.cover };
      }
      const res = await api.raw('/api/contracts/templates/agreement/preview?pdf=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/pdf' },
        body: JSON.stringify(body),
      });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || !ct.includes('application/pdf')) {
        const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
        const err = new Error((data && data.error) || res.statusText || 'preview_failed');
        err.status = res.status;
        err.data = data;
        throw err;
      }
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
      previewUrl.current = URL.createObjectURL(await res.blob());
      if (w && !w.closed) {
        w.location.href = previewUrl.current;
        say('preview', 'The preview opened in a new tab. It uses a sample household.');
      } else {
        say('preview', 'The preview is ready.');
      }
    } catch (e) {
      if (w && !w.closed) w.close();
      say('preview', `Error: The preview could not be made. ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  const prefix = wording.form.numberPrefix.trim().toUpperCase();
  const nextNumber = nextNumberWith(prefix, alarm.nextContractNumber);
  const fieldProps = (k) => ({
    'aria-invalid': showProblem(k) ? 'true' : undefined,
    'aria-describedby': `ag-${k}-help${showProblem(k) ? ` ag-${k}-err` : ''}`,
    onBlur: () => setTouched((t) => ({ ...t, [k]: true })),
  });

  return (
    <div className="card">
      <div className="ct-head">
        <h2>Agreement &amp; legal</h2>
        <div style={{ flex: 1 }} />
        {published ? <StatusChip tone="ok">Published · version {version}</StatusChip> : <StatusChip tone="warn">Not published</StatusChip>}
      </div>
      <p className="muted" style={{ margin: '0 0 8px', fontSize: 13 }}>
        What the agreement says about your company, how refunds work when a client cancels, and which agreement new contracts use.
      </p>

      <div className="cts-status-grid">
        <div className="cts-status-tile">
          <div className="cts-status-label">Agreement for new contracts</div>
          <div className="cts-status-value">{published ? `Version ${version}` : 'The older agreement'}</div>
          <div className="cts-status-sub">
            {published
              ? `Published ${dayText(approval.publishedAt, tz)}${approval.publishedBy ? ` by ${approval.publishedBy}` : ''}`
              : 'Publish the new agreement below.'}
          </div>
        </div>
        <div className="cts-status-tile">
          <div className="cts-status-label">Lawyer review</div>
          <div className="cts-status-value">{approval.lawyerReviewed ? 'Reviewed' : 'Not recorded'}</div>
          {/* Once published, the review record is still kept below (R4-14). */}
          <div className="cts-status-sub">
            {approval.lawyerReviewed && approval.reviewedOn ? `On ${dayText(approval.reviewedOn, 'UTC')}` : published ? 'Record it below.' : 'Add it when you publish.'}
          </div>
        </div>
        <div className="cts-status-tile">
          <div className="cts-status-label">Company details</div>
          <div className="cts-status-value">{missing.length ? `${missing.length} missing` : legal.confirmed ? 'Confirmed' : 'Not confirmed yet'}</div>
          <div className="cts-status-sub">{legal.confirmed && legal.confirmedAt ? `${dayText(legal.confirmedAt, tz)}${legal.confirmedBy ? ` by ${legal.confirmedBy}` : ''}` : 'Check them below.'}</div>
        </div>
        <div className="cts-status-tile">
          <div className="cts-status-label">Next contract number</div>
          <div className="cts-status-value cts-number-preview">{alarm.nextContractNumber || '—'}</div>
        </div>
      </div>

      {/* 1. Printed company details + confirmation */}
      <section className="cts-section" aria-labelledby="ag-details-title">
        <h3 id="ag-details-title">Company details on the agreement</h3>
        <Help>These are printed on every new agreement. Most come from Branding; the privacy contact is set below.</Help>
        <dl className="cts-facts">
          {PRINTED.map((row) => {
            const value = row.from === 'brand' ? String(brand[row.key] || '') : String(alarm.privacyContact || '');
            const isBlank = !value.trim();
            const isMissing = missing.includes(row.key) || (isBlank && !row.optional);
            const isExample = !isMissing && !isBlank && row.from === 'brand' && defaults[row.key] && value === String(defaults[row.key]);
            return (
              <div key={row.key}>
                <dt>{row.label}</dt>
                <dd>
                  {isMissing ? (
                    <StatusChip tone="err">Missing</StatusChip>
                  ) : isBlank ? (
                    <span className="muted">None. The agreement says nothing about certification.</span>
                  ) : (
                    <span style={{ whiteSpace: 'pre-line' }}>{value}</span>
                  )}
                  {isExample && (
                    <StatusChip tone="warn" title="This is the value the app ships with. Replace it with your own in Branding.">
                      Built-in example
                    </StatusChip>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
        <div className="ct-actions" style={{ marginTop: 8 }}>
          <button type="button" className="secondary small" onClick={() => onNavigate && onNavigate('branding')}>
            Edit in Branding
          </button>
        </div>

        <label className={`cts-check${missing.length || busy === 'confirm' ? ' is-disabled' : ''}`} htmlFor="ag-confirm">
          <input
            id="ag-confirm"
            type="checkbox"
            checked={Boolean(legal.confirmed)}
            disabled={Boolean(missing.length) || busy === 'confirm'}
            onChange={(e) => setConfirmed(e.target.checked)}
            aria-describedby="ag-confirm-help"
          />
          <span>
            <span className="cts-check-label">These details are correct</span>
            <span className="cts-help" id="ag-confirm-help" style={{ display: 'block', marginTop: 2 }}>
              {missing.length
                ? `Fill in the missing details first: ${(legal.labels && legal.labels.length ? legal.labels : missing).join(', ')}.`
                : legal.confirmed
                  ? `${sentence(`Confirmed${legal.confirmedBy ? ` by ${legal.confirmedBy}` : ''}${legal.confirmedAt ? ` on ${fmtWhen(legal.confirmedAt, tz)}` : ''}`)} Changing a printed detail removes this tick.`
                  : 'Tick this once you have checked every detail above. It is needed to publish the agreement.'}
            </span>
          </span>
        </label>
        <div aria-live="polite">
          <Msg msg={msg.confirm} style={{ marginTop: 8 }} />
        </div>
      </section>

      {/* 2. Wording kept in Settings */}
      <section className="cts-section" aria-labelledby="ag-wording-title">
        <h3 id="ag-wording-title">Agreement wording</h3>
        <Help>Applies to contracts sent from now on. A contract already sent keeps the wording it was sent with.</Help>

        <label htmlFor="ag-falseAlarmFeeText">False-alarm fee</label>
        <textarea id="ag-falseAlarmFeeText" className="cts-autogrow" rows={4} value={wording.form.falseAlarmFeeText} onChange={(e) => wording.set('falseAlarmFeeText', e.target.value)} maxLength={LIMITS.falseAlarmFeeText + 50} {...fieldProps('falseAlarmFeeText')} />
        <div className="cts-field-foot">
          <div className="cts-help" id="ag-falseAlarmFeeText-help">
            Printed in the fees section. Say who charges the fee and about how much.
          </div>
          <Counter value={wording.form.falseAlarmFeeText.trim()} max={LIMITS.falseAlarmFeeText} />
        </div>
        <FieldError id="ag-falseAlarmFeeText-err">{showProblem('falseAlarmFeeText')}</FieldError>

        <Choice
          name="ag-refund"
          legend="When a client cancels"
          help="Your choice is printed in the agreement. The law can require more, for example during a cooling-off period, and the cancel screen shows that."
          value={wording.form.cancelRefundPolicy}
          onChange={(v) => wording.set('cancelRefundPolicy', v)}
          options={REFUND_OPTIONS}
        />
        <FieldError id="ag-cancelRefundPolicy-err">{serverErr.cancelRefundPolicy}</FieldError>

        <div className="cts-grid" style={{ marginTop: 8 }}>
          <div className="cts-field cts-wide">
            <label htmlFor="ag-privacyContact">Privacy contact</label>
            <input id="ag-privacyContact" value={wording.form.privacyContact} onChange={(e) => wording.set('privacyContact', e.target.value)} placeholder="Privacy Officer, Example Home Security, privacy@example.com, 416-555-0100" {...fieldProps('privacyContact')} />
            <div className="cts-field-foot">
              <div className="cts-help" id="ag-privacyContact-help">
                Who answers privacy questions. Changing it removes the “details are correct” tick.
              </div>
              <Counter value={wording.form.privacyContact.trim()} max={LIMITS.privacyContact} />
            </div>
            <FieldError id="ag-privacyContact-err">{showProblem('privacyContact')}</FieldError>
          </div>
          <div className="cts-field">
            <label htmlFor="ag-numberPrefix">Contract number prefix</label>
            <input
              id="ag-numberPrefix"
              value={wording.form.numberPrefix}
              onChange={(e) => wording.set('numberPrefix', e.target.value.toUpperCase().replace(/\s+/g, ''))}
              maxLength={8}
              autoCapitalize="characters"
              spellCheck={false}
              className="cts-small-input ct-mono"
              {...fieldProps('numberPrefix')}
            />
            <div className="cts-help" id="ag-numberPrefix-help">
              Next number: <span className="cts-number-preview">{nextNumber || '—'}</span>. Existing numbers never change.
            </div>
            <FieldError id="ag-numberPrefix-err">{showProblem('numberPrefix')}</FieldError>
          </div>
        </div>

        <div className="cts-savebar">
          <button type="button" onClick={saveWording} disabled={busy === 'wording' || !wording.dirty} title={!wording.dirty && busy !== 'wording' ? 'No changes to save yet.' : undefined}>
            {busy === 'wording' ? 'Saving…' : 'Save wording'}
          </button>
          {wording.dirty && (
            <button type="button" className="secondary" onClick={() => { wording.reset(); setTouched({}); setServerErr({}); say('wording', ''); }} disabled={busy === 'wording'}>
              Discard changes
            </button>
          )}
          {wording.dirty && busy !== 'wording' && <span className="cts-dirty">Unsaved changes</span>}
          <div aria-live="polite" style={{ flexBasis: '100%' }}>
            <Msg msg={msg.wording} />
          </div>
        </div>
      </section>

      {/* 3. Publish / review record */}
      <section className="cts-section" aria-labelledby="ag-publish-title">
        <h3 id="ag-publish-title">{published ? 'Published agreement' : 'Publish the new agreement'}</h3>
        {published ? (
          <Help>
            New contracts use version {version}. Contracts sent before it keep the agreement they were sent with. To change the text, edit the agreement
            template.
          </Help>
        ) : (
          <Help>
            Publishing switches new contracts to the new agreement (version {version || '2026-12'}). Contracts already sent keep their agreement. Custom
            clients can only be sent the new agreement.
          </Help>
        )}

        {!published && (
          <ul className="cts-steps" style={{ listStyle: 'none', paddingLeft: 0 }}>
            <li>
              {missing.length ? <StatusChip tone="err">To do</StatusChip> : <StatusChip tone="ok">Done</StatusChip>} Company details complete
            </li>
            <li>
              {legal.confirmed ? <StatusChip tone="ok">Done</StatusChip> : <StatusChip tone="err">To do</StatusChip>} Details confirmed as correct
            </li>
          </ul>
        )}

        <div className="ct-actions" style={{ marginTop: 8 }}>
          <button type="button" className="secondary small" onClick={preview} disabled={busy === 'preview'}>
            {busy === 'preview' ? 'Preparing preview…' : published ? 'Preview the agreement (PDF)' : 'Preview the new agreement (PDF)'}
          </button>
          <button type="button" className="secondary small" onClick={() => onNavigate && onNavigate('templates', { template: 'agreement' })}>
            Edit the agreement template
          </button>
        </div>
        <div aria-live="polite">
          <Msg msg={msg.preview} style={{ marginTop: 8 }} />
        </div>

        <div className="cts-subhead">Lawyer review record</div>
        <label className="cts-check" htmlFor="ag-lawyer" style={{ marginTop: 4 }}>
          <input id="ag-lawyer" type="checkbox" checked={review.form.lawyerReviewed} onChange={(e) => review.set('lawyerReviewed', e.target.checked)} />
          <span>
            <span className="cts-check-label">A lawyer reviewed this agreement</span>
            <span className="cts-help" style={{ display: 'block', marginTop: 2 }}>
              A record for your files. It does not change the agreement.
            </span>
          </span>
        </label>
        <div className="cts-grid">
          <div className="cts-field">
            <label htmlFor="ag-reviewedOn">Review date</label>
            <input id="ag-reviewedOn" type="date" value={review.form.reviewedOn} max={today} onChange={(e) => review.set('reviewedOn', e.target.value)} aria-invalid={review.form.reviewedOn > today ? 'true' : undefined} className="cts-small-input" />
          </div>
          <div className="cts-field cts-wide">
            <label htmlFor="ag-note">Note</label>
            <textarea id="ag-note" rows={2} value={review.form.note} onChange={(e) => review.set('note', e.target.value)} placeholder="For example: reviewed by the company lawyer, no changes needed" aria-describedby="ag-note-count" />
            <div className="cts-field-foot">
              <span />
              <Counter value={review.form.note.trim()} max={LIMITS.note} id="ag-note-count" />
            </div>
          </div>
        </div>
        <FieldError id="ag-review-err">{reviewProblem}</FieldError>

        {confirming && !published ? (
          <ConfirmPanel
            text={`Publish the new agreement? Contracts you send from now on use version ${version || '2026-12'}. This cannot be undone.`}
            confirmLabel="Publish"
            busy={busy === 'publish'}
            onConfirm={publish}
            onCancel={() => setConfirming(false)}
          />
        ) : (
          <div className="cts-savebar">
            {published ? (
              <button
                type="button"
                onClick={publish}
                disabled={busy === 'publish' || !review.dirty || Boolean(reviewProblem)}
                title={busy === 'publish' ? undefined : reviewProblem || (!review.dirty ? 'No changes to save yet.' : undefined)}
              >
                {busy === 'publish' ? 'Saving…' : 'Save review record'}
              </button>
            ) : (
              <button type="button" onClick={() => setConfirming(true)} disabled={!legal.canPublish || Boolean(reviewProblem) || busy === 'publish'} aria-describedby="ag-publish-why">
                Publish new agreement
              </button>
            )}
            {!published && !legal.canPublish && (
              <span className="muted" id="ag-publish-why" style={{ fontSize: 12.5 }}>
                Publishing needs complete company details and the “details are correct” tick.
              </span>
            )}
            {published && review.dirty && busy !== 'publish' && <span className="cts-dirty">Unsaved changes</span>}
            <div aria-live="polite" style={{ flexBasis: '100%' }}>
              <Msg msg={msg.publish} />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
