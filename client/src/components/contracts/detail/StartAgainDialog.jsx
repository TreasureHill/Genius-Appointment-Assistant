import { useId, useState } from 'react';
import { api } from '../../../api';
import { CONTRACT_STATUS_META } from '../bits.jsx';
import { sentence } from '../fmt.js';
import { staffErr } from './errors.js';
import { Choice, Dialog, FieldError, Notice, useCompanyName } from './parts.jsx';
import { withdrawNotice } from '../withdrawn.js';

// Start again (docs/clients-portal-design.md §3.6): a new draft for the same
// household or a new one, keeping the account number and, for the same
// people only, the emergency contacts and codes. Two ways in:
//   mode 'regenerate' — declined / withdrawn / cancelled: POST /:id/regenerate
//   mode 'withdraw'   — out for signature: POST /:id/cancel {restart} voids
//                       the envelope ("Replaced by a new agreement") first;
//                       how the clients hear of it depends on the delivery
//                       (withdrawn.js)
// Then the page opens the new draft.
//
// Props: d, mode, onClose(), onDone(newContractId, response)

export default function StartAgainDialog({ d, mode = 'regenerate', onClose, onDone }) {
  const c = d.contract;
  const alarm = c.alarm || {};
  const setup = alarm.setup || {};
  const titleId = useId();
  const base = useId();
  const [same, setSame] = useState(true);
  const account = alarm.accountNumber || '';
  const [keepAccount, setKeepAccount] = useState(Boolean(account));
  const purged = Boolean(setup.purgedAt);
  const hasSetup = (alarm.callList || []).length > 0 || Number(alarm.codesVersion) > 0;
  const [keepSetup, setKeepSetup] = useState(!purged && hasSetup);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tried, setTried] = useState(false);
  const withdraw = mode === 'withdraw';
  const company = useCompanyName();
  const statusWord = ((CONTRACT_STATUS_META[c.status] || {}).label || c.status).toLowerCase();
  const reasonProblem = withdraw && !reason.trim() ? 'Enter the reason. Staff only, never sent to the client.' : '';

  async function submit(e) {
    e.preventDefault();
    setTried(true);
    if (reasonProblem) {
      const el = document.getElementById(`${base}-reason`);
      if (el) el.focus();
      return;
    }
    setBusy(true);
    setError('');
    const options = { keepAccountNumber: Boolean(account) && keepAccount, keepSetup: same && keepSetup && !purged, sameHousehold: same };
    try {
      if (withdraw) {
        const r = await api.post(`/api/contracts/${c._id}/cancel`, { confirm: 'CANCEL', reason: reason.trim(), restart: options });
        if (r.restart && r.restart.ok && r.restart.contractId) onDone(r.restart.contractId, r);
        else {
          // Withdrawn, but no draft: the page closes this dialog and says so.
          const why = sentence((r.restart && r.restart.message) || (r.warnings || [])[0] || 'The new draft could not be prepared');
          onDone(null, r, `The agreement was withdrawn, but the new draft was not prepared. ${why} Use Start again on this page.`);
        }
      } else {
        const r = await api.post(`/api/contracts/${c._id}/regenerate`, options);
        const newId = (r.restart && r.restart.contractId) || (r.contract && r.contract._id);
        onDone(newId, r);
      }
    } catch (err) {
      setError(sentence(staffErr(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={withdraw ? 'Withdraw and start again' : 'Start again'} titleId={titleId} describedBy={`${base}-intro`} onClose={onClose} busy={busy} as="form" onSubmit={submit}>
      <div className="cd-dialog-body">
        <p id={`${base}-intro`} className="cd-dialog-intro">
          {withdraw
            ? `Withdraws ${c.number} so nobody can sign it, then prepares a new draft. Use it to fix a wrong email, name or plan.`
            : `Prepares a new draft agreement from ${c.number}. You can change anything in the draft before sending it.`}
        </p>
        <fieldset className="cd-fieldset">
          <legend>Who is the new agreement for?</legend>
          <div className="cd-choices">
            <Choice name={`${base}-house`} value="same" checked={same} onChange={() => setSame(true)} title="The same household" disabled={busy}>
              The same people, for example with a different plan or corrected details. Their PIN holders and saved card carry over.
            </Choice>
            <Choice name={`${base}-house`} value="new" checked={!same} onChange={() => setSame(false)} title="A new household" disabled={busy}>
              New owners at the same address. Enter their names and emails in the draft. Nothing of the previous household is copied: no contacts, codes, PIN holders or saved card.
            </Choice>
          </div>
        </fieldset>
        {account && (
          <label className="cd-check">
            <input type="checkbox" checked={keepAccount} onChange={(ev) => setKeepAccount(ev.target.checked)} disabled={busy} />
            <span className="cd-check-text">
              Keep account number {account}
              <span className="cd-hint">The monitoring centre keeps the same account. {c.number} gives the number up.</span>
            </span>
          </label>
        )}
        <label className="cd-check">
          <input type="checkbox" checked={same && keepSetup && !purged} onChange={(ev) => setKeepSetup(ev.target.checked)} disabled={busy || !same || purged || !hasSetup} />
          <span className="cd-check-text">
            Keep the emergency contacts and codes
            <span className="cd-hint">
              {purged
                ? 'They were deleted after this agreement ended, so there is nothing to copy.'
                : !hasSetup
                  ? 'There are no contacts or codes to copy.'
                  : !same
                    ? 'Only for the same household: new owners choose their own contacts and codes.'
                    : 'The client only has to confirm them after signing. If you change the signers’ emails in the draft, everything copied from this household is removed, the saved card included.'}
            </span>
          </span>
        </label>
        {withdraw && (
          <>
            <label htmlFor={`${base}-reason`} style={{ marginTop: 16 }}>
              Reason for withdrawing (staff only)
            </label>
            <textarea
              id={`${base}-reason`}
              rows={2}
              maxLength={500}
              value={reason}
              onChange={(ev) => setReason(ev.target.value)}
              placeholder="e.g. Wrong email for the second client"
              aria-invalid={tried && reasonProblem ? 'true' : undefined}
              aria-describedby={tried && reasonProblem ? `${base}-reason-err` : undefined}
              disabled={busy}
            />
            <FieldError id={`${base}-reason-err`}>{tried ? reasonProblem : ''}</FieldError>
          </>
        )}
        <div className="cd-summary" style={{ marginTop: 16 }}>
          <div className="cd-summary-title">What happens to {c.number}</div>
          <ul>
            {withdraw ? (
              <li>It is withdrawn now. {withdrawNotice(c, company, { restart: true, emailReady: !(d.config && d.config.monitoringEmail === false) })}</li>
            ) : (
              <li>It stays {statusWord} and is marked as replaced. Its documents and history stay.</li>
            )}
            <li>The new draft opens next. Nothing is sent until you send it.</li>
          </ul>
        </div>
        {error && <Notice tone="err">{error}</Notice>}
      </div>
      <div className="cd-dialog-foot">
        <button type="button" className="secondary" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className={withdraw ? 'danger' : ''} disabled={busy}>
          {busy ? 'Preparing…' : withdraw ? 'Withdraw and start again' : 'Prepare the new draft'}
        </button>
      </div>
    </Dialog>
  );
}
