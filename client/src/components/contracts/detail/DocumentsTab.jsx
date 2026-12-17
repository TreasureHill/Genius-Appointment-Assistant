import { useRef, useState } from 'react';
import AlarmAccountCard from '../AlarmAccountCard.jsx';
import { DOCUMENT_KIND_LABEL } from '../bits.jsx';
import { fmtBytes, whenText } from '../fmt.js';
import { CardHead, Empty, Icon } from './parts.jsx';

// Documents tab: the agreement preview (before signing), every stored
// document with a download, an upload for anything else (PDF, PNG or JPEG up
// to 15 MB), and the documents made for the client (welcome packet, code
// sheet on demand) from the Alarm account card.

const KIND_LABEL = { ...DOCUMENT_KIND_LABEL, code_sheet: 'Code sheet (old stored copy)', welcome_packet: 'Welcome packet' };

function sourceText(doc) {
  if (doc.source === 'docusign') return 'From DocuSign';
  if (doc.source === 'upload') return `Uploaded${doc.uploadedBy ? ` by ${doc.uploadedBy}` : ''}`;
  return 'Made by the system';
}

export default function DocumentsTab({ d, tz, busy, onAction, onUpdated }) {
  const c = d.contract;
  const a = d.actions || {};
  const docs = d.documents || [];
  const [file, setFile] = useState(null);
  const [note, setNote] = useState('');
  const fileRef = useRef(null);
  const signedLike = ['awaiting_payment', 'active', 'past_due', 'unpaid', 'canceled'].includes(c.status);
  const canPreview = c.status === 'draft' || c.status === 'sent';

  function upload(e) {
    e.preventDefault();
    if (!file) return;
    onAction('upload', {
      file,
      note: note.trim(),
      done: () => {
        setFile(null);
        setNote('');
        if (fileRef.current) fileRef.current.value = '';
      },
    });
  }

  return (
    <div className="cd-stack">
      <section className="card" aria-labelledby="cd-docs-title">
        <CardHead icon="file" title="Stored documents" id="cd-docs-title" sub={docs.length ? `${docs.length} stored` : ''}>
          {canPreview && (
            <button type="button" className="secondary small" onClick={() => onAction('preview')} disabled={Boolean(busy)}>
              <Icon name="external" size={14} /> Preview the agreement
            </button>
          )}
        </CardHead>
        {docs.length === 0 ? (
          <Empty icon="file" title="Nothing stored yet">
            The agreement is stored when it is sent, and the signed copy and the certificate when signing is complete.
          </Empty>
        ) : (
          <ul className="cd-docs">
            {docs.map((doc) => {
              const stale = doc.kind === 'code_sheet' && d.codeSheetStale === true;
              return (
                <li key={doc._id} className="cd-doc">
                  <span className="cd-doc-icon" aria-hidden="true">
                    <Icon name={doc.kind === 'code_sheet' ? 'key' : 'file'} size={16} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-doc-name">
                      {KIND_LABEL[doc.kind] || doc.kind}
                      {stale && <span className="cd-mini-tag is-warn">Out of date</span>}
                    </div>
                    <div className="cd-doc-meta">
                      {[doc.filename, fmtBytes(doc.size), sourceText(doc), whenText(doc.createdAt, tz)].filter(Boolean).join(' · ')}
                      {doc.note ? ` · ${doc.note}` : ''}
                    </div>
                    {doc.kind === 'code_sheet' && (
                      <div className="cd-doc-meta">
                        {stale ? 'It was made before the current codes and cannot be downloaded. Open a fresh code sheet from the Monitoring setup tab.' : 'Contains the codes. Downloading it is recorded in the history.'}
                      </div>
                    )}
                  </div>
                  <div className="cd-signer-actions">
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() => onAction('download', doc)}
                      disabled={Boolean(busy) || stale}
                      aria-label={`Download ${KIND_LABEL[doc.kind] || doc.kind}`}
                    >
                      <Icon name="download" size={14} /> {busy === `download-${doc._id}` ? 'Downloading…' : 'Download'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <form className="cd-section-gap" onSubmit={upload}>
          <div className="cd-upload">
            <div>
              <label htmlFor="cd-upload-file">Add a document (PDF, PNG or JPEG, up to 15 MB)</label>
              <input id="cd-upload-file" ref={fileRef} type="file" accept="application/pdf,image/png,image/jpeg" onChange={(e) => setFile(e.target.files[0] || null)} disabled={Boolean(busy)} />
            </div>
            <div>
              <label htmlFor="cd-upload-note">Note (optional)</label>
              <input id="cd-upload-note" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Amendment signed Nov 10" disabled={Boolean(busy)} />
            </div>
            <div>
              <button type="submit" className="secondary" disabled={Boolean(busy) || !file} title={file ? '' : 'Choose a file first'}>
                <Icon name="upload" size={15} /> {busy === 'upload' ? 'Uploading…' : 'Upload'}
              </button>
            </div>
          </div>
        </form>
      </section>
      {signedLike || a.send_welcome_packet ? (
        <AlarmAccountCard detail={d} tz={tz} onUpdated={onUpdated} sections={['docs']} />
      ) : (
        <section className="card">
          <Empty icon="file" title="Client documents come after signing">
            The welcome packet and the code sheet are made once the agreement is signed.
          </Empty>
        </section>
      )}
    </div>
  );
}
