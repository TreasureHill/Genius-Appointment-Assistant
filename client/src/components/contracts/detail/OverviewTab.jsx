import { Link } from 'react-router-dom';
import { ENVELOPE_META, SignerChip, StatusChip } from '../bits.jsx';
import { ROLE_LABEL, dayText, dollars, fmtDay, priceLine, whenText } from '../fmt.js';
import { CardHead, Empty, Icon, KV } from './parts.jsx';
import { signingState } from './nextAction.js';

// Overview tab: who signs and where each signer is, the plan (the signed
// price, or the plans on offer while unsigned), the client and property, and
// the internal notes. Money comes from the server (pricing / offerQuotes).

const MODE_TEXT = {
  remote: 'Remote: each client signs from a link',
  in_person: 'In person, on this device',
  paper: 'On paper',
};
const DONE = new Set(['signed', 'completed', 'declined']);

export const DOCUSIGN_CHECK_TEXT =
  'DocuSign is checked every 5 minutes, each agreement at most every 15 minutes, and a failed completion is retried after 20 minutes.';

function deliveryText(d) {
  const c = d.contract;
  if (c.signingMode !== 'remote') return '';
  const env = (c.envelope && c.envelope.delivery) || '';
  const planned = (d.signing && d.signing.delivery) || {};
  const mode = c.status === 'draft' ? planned.delivery : env || 'docusign';
  if (mode === 'app') return 'Signing links are emailed by us, from the Alarm Monitoring email address.';
  if (mode === 'docusign') return 'DocuSign emails the signing links.';
  return '';
}

function SignersCard({ d, tz, busy, onAction }) {
  const c = d.contract;
  const a = d.actions || {};
  const e = c.envelope || {};
  const inPerson = c.signingMode === 'in_person';
  const delivery = e.delivery || '';
  const s = signingState(c);
  const cs = c.companySigner || {};
  const showCompany = Boolean(cs.name);
  const final = ['completed', 'declined', 'voided'].includes(e.status);
  // A declined or voided agreement can no longer be signed: a signer who had
  // not signed shows that, not a link that no longer works.
  const ended = ['declined', 'voided'].includes(c.status);
  const stamps = [
    ['Sent', e.sentAt],
    ['Opened', e.deliveredAt],
    ['Completed', e.completedAt],
    ['Declined', e.declinedAt],
    ['Voided', e.voidedAt],
  ].filter(([, at]) => at);
  const lastCheck = (d.signing && d.signing.lastCheckedAt) || e.lastSyncedAt || null;
  const delivery_ = deliveryText(d);
  // A paper agreement only has the day it was signed (stored at noon UTC):
  // no time of day is shown for it.
  const at = (when) => (c.signingMode === 'paper' ? dayText(when, tz) : whenText(when, tz));
  // Why it ended. The client's own words already show under the signer who
  // declined, so they are not repeated here.
  const same = (x, y) => String(x || '').trim() === String(y || '').trim();
  const shownUnderSigner = (c.purchasers || []).some((p) => p.declinedReason && same(p.declinedReason, e.declinedReason));
  const reasons = ['declined', 'voided'].includes(c.status)
    ? [
        { label: 'Reason the client gave', value: e.declinedReason, hide: !e.declinedReason || shownUnderSigner, wide: true },
        { label: 'What DocuSign shows', value: e.voidedReason, hide: !e.voidedReason || c.status !== 'voided', wide: true },
        { label: 'Internal reason (staff only)', value: c.cancelReason, hide: !c.cancelReason, wide: true },
      ].filter((r) => !r.hide)
    : [];

  return (
    <section className="card" aria-labelledby="cd-signing-title">
      <CardHead icon="pen" title="Signing" id="cd-signing-title" sub={MODE_TEXT[c.signingMode] || ''}>
        {e.status && (
          <StatusChip tone={e.status === 'completed' ? 'ok' : e.status === 'declined' ? 'err' : e.status === 'voided' ? 'muted' : 'info'}>
            {e.status === 'voided' ? 'Voided' : (ENVELOPE_META[e.status] || {}).label || e.status}
          </StatusChip>
        )}
      </CardHead>
      {c.signingMode === 'paper' && c.status !== 'draft' ? (
        <p className="cd-quiet" style={{ marginTop: 0 }}>
          Signed on paper. The signed copy is under Documents.
        </p>
      ) : null}
      <ol className="cd-signers">
        {(c.purchasers || []).map((pu, i) => {
          const signs = pu.signs !== false;
          const canSign = c.status === 'sent' && a.signing_view && pu.clientUserId && !DONE.has(pu.signStatus);
          const isTurn = s.turn.includes(pu);
          return (
            <li key={`${pu.role}-${i}`} className="cd-signer">
              <span className="cd-signer-num" aria-hidden="true">
                {i + 1}
              </span>
              <div style={{ minWidth: 0 }}>
                <div className="cd-signer-name">
                  {pu.name || 'No name'} <span className="cd-signer-role">· {ROLE_LABEL[pu.role] || pu.role}</span>
                </div>
                <div className="cd-signer-meta">
                  {pu.email || pu.phone ? (
                    <>
                      {pu.email && <span className="cd-contact-part">{pu.email}</span>}
                      {pu.email && pu.phone ? ' · ' : ''}
                      {pu.phone && <span className="cd-contact-part is-phone">{pu.phone}</span>}
                    </>
                  ) : (
                    'No email or phone yet'
                  )}
                </div>
              </div>
              <div className="cd-signer-side">
                {signs && ended && !DONE.has(pu.signStatus) ? (
                  <StatusChip tone="muted">Did not sign</StatusChip>
                ) : signs ? (
                  <SignerChip status={pu.signStatus} inPerson={inPerson} delivery={delivery} />
                ) : (
                  <StatusChip tone="muted">Does not sign</StatusChip>
                )}
                {(canSign || a.update_contact) && (
                  <div className="cd-signer-actions">
                    {canSign && (
                      <button type="button" className={`small${isTurn ? '' : ' secondary'}`} onClick={() => onAction('sign_now', pu.recipientId)} disabled={Boolean(busy)}>
                        {busy === 'sign_now' ? 'Opening…' : 'Sign now'}
                      </button>
                    )}
                    {a.update_contact && (
                      <button type="button" className="secondary small" onClick={() => onAction('contact', i)} disabled={Boolean(busy)}>
                        {pu.email ? 'Update contact' : 'Add email'}
                      </button>
                    )}
                  </div>
                )}
              </div>
              {pu.signedAt && <div className="cd-signer-note">Signed {at(pu.signedAt)}</div>}
              {!pu.signedAt && signs && pu.signRequestSentAt && c.status === 'sent' && !inPerson && (
                <div className="cd-signer-note">Signing request sent {whenText(pu.signRequestSentAt, tz)}</div>
              )}
              {pu.declinedReason && <div className="cd-signer-note is-err">Reason given: {pu.declinedReason}</div>}
            </li>
          );
        })}
        {showCompany && (
          <li className="cd-signer">
            <span className="cd-signer-num is-company" aria-hidden="true">
              <Icon name="shield" size={13} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="cd-signer-name">
                {cs.name} <span className="cd-signer-role">· {cs.title || 'Company representative'}, countersigns</span>
              </div>
              <div className="cd-signer-meta">
                {cs.email || (DONE.has(cs.signStatus) ? '' : inPerson ? 'Signs on this device after the clients' : 'Signs on this page once every client has signed')}
              </div>
            </div>
            <div className="cd-signer-side">
              {DONE.has(cs.signStatus) ? (
                <SignerChip status={cs.signStatus} />
              ) : s.companyTurn && c.status === 'sent' ? (
                <StatusChip tone="warn">Needs to countersign</StatusChip>
              ) : (
                <StatusChip tone="neutral">Signs last</StatusChip>
              )}
            </div>
            {cs.signedAt && <div className="cd-signer-note">Signed {at(cs.signedAt)}</div>}
          </li>
        )}
      </ol>

      {(stamps.length > 0 || (c.status === 'sent' && lastCheck)) && (
        <div className="cd-section-gap">
          <KV
            className="is-tight"
            items={[
              ...stamps.map(([label, when]) => ({ label, value: at(when) })),
              { label: 'Last DocuSign check', value: whenText(lastCheck, tz), hide: !lastCheck || final },
            ]}
          />
        </div>
      )}
      {reasons.length > 0 && (
        <div className="cd-section-gap">
          <KV items={reasons} />
        </div>
      )}
      {(delivery_ || c.status === 'sent') && (
        <p className="cd-quiet" style={{ margin: '16px 0 0' }}>
          {delivery_}
          {c.status === 'sent' && c.signingMode !== 'paper' && (
            <>
              {delivery_ ? ' ' : ''}
              {DOCUSIGN_CHECK_TEXT}
              {(d.config || {}).docusignConnect ? ' Instant updates from DocuSign are on as well.' : ''}
            </>
          )}
        </p>
      )}
      {(c.previousEnvelopes || []).length > 0 && (
        <details className="cd-section-gap">
          <summary className="cd-quiet" style={{ cursor: 'pointer' }}>
            Earlier envelopes ({c.previousEnvelopes.length})
          </summary>
          <ul className="cd-lines">
            {c.previousEnvelopes.map((pe) => (
              <li key={pe.id}>
                <span className="cd-mono">{pe.id}</span> · {pe.status}
                {pe.reason ? ` · ${pe.reason}` : ''}
                {pe.at ? ` · ${whenText(pe.at, tz)}` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function PlanCard({ d, tz, busy, onAction }) {
  const c = d.contract;
  const a = d.actions || {};
  const signed = ['awaiting_payment', 'active', 'past_due', 'unpaid', 'canceled'].includes(c.status);
  const p = c.pricing || {};
  const quotes = d.offerQuotes || [];
  const tl = p.taxLabel || d.taxLabel || 'HST';
  return (
    <section className="card" aria-labelledby="cd-plan-title">
      <CardHead icon="list" title={signed ? 'Plan' : quotes.length > 1 ? 'Plans offered' : 'Plan offered'} id="cd-plan-title">
        {a.edit && (
          <button type="button" className="secondary small" onClick={() => onAction('edit')} disabled={Boolean(busy)}>
            Edit plans
          </button>
        )}
      </CardHead>
      {signed && c.package ? (
        <ul className="cd-plans">
          <li className="cd-plan">
            <div>
              <div className="cd-plan-name">
                {d.packageLabel || p.label || c.package}
                {d.isCustom && <span className="cd-mini-tag is-neutral">Custom</span>}
              </div>
              <div className="cd-plan-desc">Signed {c.signedAt ? dayText(c.signedAt, tz) : ''}</div>
            </div>
            <div className="cd-plan-price">
              <div className="cd-plan-total">{dollars(p.totalCents)}</div>
              <div className="cd-plan-break">
                {dollars(p.unitCents)} + {tl} {dollars(p.taxCents)} a month
              </div>
            </div>
          </li>
        </ul>
      ) : signed ? (
        <Empty icon="alert" title="No plan chosen">
          The agreement was signed without a plan. Set it from the banner above.
        </Empty>
      ) : quotes.length ? (
        <>
          <ul className="cd-plans">
            {quotes.map((q, i) => (
              <li key={`${q.package}-${i}`} className="cd-plan">
                <div style={{ minWidth: 0 }}>
                  <div className="cd-plan-name">
                    {q.label}
                    {(q.source === 'custom' || q.customPrice) && <span className="cd-mini-tag is-neutral">{q.source === 'custom' ? 'Custom plan' : 'Client price'}</span>}
                  </div>
                  {q.desc && <div className="cd-plan-desc">{q.desc}</div>}
                </div>
                <div className="cd-plan-price">
                  <div className="cd-plan-total">{dollars(q.totalCents)}</div>
                  <div className="cd-plan-break">{priceLine(q.unitCents, q.taxCents, q.taxLabel || tl).replace(/ = .*$/, '')} a month</div>
                </div>
              </li>
            ))}
          </ul>
          <p className="cd-quiet" style={{ margin: '12px 0 0' }}>
            {quotes.length > 1 ? 'The client chooses one of these plans when signing.' : 'The client signs for this plan.'} Prices include {tl} as shown.
          </p>
        </>
      ) : (
        <Empty icon="list" title="No plans chosen yet" action={a.edit ? <button type="button" className="secondary small" onClick={() => onAction('edit')}>Choose plans</button> : null}>
          Choose the plans to offer before sending.
        </Empty>
      )}
      {c.monitoringStartedAt && (
        <div className="cd-section-gap">
          <KV
            className="is-tight"
            items={[
              { label: 'Monitoring live since', value: dayText(c.monitoringStartedAt, tz) },
              { label: 'Marked by', value: c.monitoringStartedBy, hide: !c.monitoringStartedBy },
            ]}
          />
        </div>
      )}
    </section>
  );
}

function ClientCard({ d, tz }) {
  const c = d.contract;
  const client = d.client || {};
  const p = c.property || {};
  const sd = c.signingDetails || {};
  const isCustom = (client.type || c.clientType) === 'custom';
  const lot = c.lot && typeof c.lot === 'object' ? c.lot : null;
  const project = c.project && typeof c.project === 'object' ? c.project : null;
  const direct = c.signingMode === 'in_person' || c.signingMode === 'paper' || sd.negotiatedInPerson;
  const prev = c.regeneratedFrom ? (d.history || []).find((h) => String(h._id) === String(c.regeneratedFrom)) : null;
  // A draft shows the version it will go out with (the published agreement
  // once Settings publish it), not the one it was created under.
  const atSend = c.status === 'draft' ? (d.signing && d.signing.termsVersionAtSend) || '' : '';
  const version = atSend ? `Will be sent as ${atSend}` : c.termsVersion;
  return (
    <section className="card" aria-labelledby="cd-client-title">
      <CardHead icon="home" title={isCustom ? 'Client and address' : 'Client and lot'} id="cd-client-title" />
      <KV
        items={[
          { label: 'Household', value: client.householdName, wide: true },
          {
            label: 'Address',
            value: (client.addressLines || []).length ? (
              <>
                {client.addressLines.map((l) => (
                  <div key={l}>{l}</div>
                ))}
              </>
            ) : (
              p.address
            ),
            wide: true,
          },
          { label: 'Project', value: p.projectName || (project && project.name), hide: isCustom },
          { label: 'Lot', value: lot ? <Link to={`/lots/${lot._id}`}>Lot {lot.lotNumber}</Link> : p.lotNumber ? `Lot ${p.lotNumber}` : '', hide: isCustom },
          { label: 'Model', value: p.model, hide: isCustom || !p.model },
          { label: 'Closing', value: fmtDay(p.closingDate), hide: !p.closingDate },
          { label: 'Created', value: `${dayText(c.createdAt, tz)}${c.createdBy ? ` by ${c.createdBy}` : ''}` },
          { label: 'Agreement version', value: version, hide: !version },
          {
            label: 'Replaces',
            value: prev ? <Link to={`/contracts/${prev._id}`}>{prev.number}</Link> : 'An earlier agreement',
            hide: !c.regeneratedFrom,
          },
        ]}
      />
      {direct && (
        <div className="cd-section-gap">
          <div className="cd-quiet" style={{ marginBottom: 8 }}>
            Direct agreement (signed in person, on paper, or negotiated in person)
          </div>
          <KV
            className="is-tight"
            items={[
              { label: 'Place', value: sd.place },
              {
                label: 'Made in person',
                value: c.signingMode === 'in_person' ? 'Signed in person' : c.signingMode === 'paper' ? 'Signed on paper' : sd.negotiatedInPerson ? 'Explained in person, signed remotely' : 'No',
              },
              { label: 'Solicited by', value: sd.solicitedBy, hide: !sd.solicitedBy },
              { label: 'Negotiated by', value: sd.negotiatedBy, hide: !sd.negotiatedBy },
              { label: 'Concluded by', value: sd.concludedBy, hide: !sd.concludedBy },
              { label: 'Representative title', value: sd.representativeTitle, hide: !sd.representativeTitle },
            ]}
          />
        </div>
      )}
    </section>
  );
}

function NotesCard({ notes, dirty, busy, onChange, onSave }) {
  return (
    <section className="card cd-notes" aria-labelledby="cd-notes-title">
      <CardHead icon="message" title="Internal notes" id="cd-notes-title" sub="Staff only, never shown to the client" />
      <label htmlFor="cd-notes" className="sr-only">
        Internal notes
      </label>
      <textarea id="cd-notes" value={notes} rows={4} maxLength={5000} onChange={(e) => onChange(e.target.value)} placeholder="Anything the team should know about this agreement" />
      <div className="cd-actions">
        <button type="button" className="secondary" onClick={onSave} disabled={Boolean(busy) || !dirty}>
          {busy === 'notes' ? 'Saving…' : 'Save notes'}
        </button>
        {dirty && <span className="cd-quiet">Not saved yet</span>}
      </div>
    </section>
  );
}

export default function OverviewTab({ d, tz, busy, onAction, notes }) {
  return (
    <div className="cd-grid">
      <div className="cd-col">
        <SignersCard d={d} tz={tz} busy={busy} onAction={onAction} />
        <ClientCard d={d} tz={tz} />
      </div>
      <div className="cd-col">
        <PlanCard d={d} tz={tz} busy={busy} onAction={onAction} />
        <NotesCard {...notes} busy={busy} />
      </div>
    </div>
  );
}
