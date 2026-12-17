import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../api';
import { StatusChip } from '../bits.jsx';
import { errText } from '../fmt.js';
import { Help, Unavailable, fmtWhen, isUnavailable, listOf } from './shared.jsx';

// Monitoring → Settings → Emails and documents: every template
// (GET /api/contracts/templates) in three groups — the agreement, the other
// documents (welcome packet, code sheet, proof of monitoring) and the emails —
// each row opening TemplateEditor. Chips say whether the text is the default
// or edited, whether a newer default is waiting, and whether it is off.

const GROUPS = [
  {
    key: 'agreement',
    title: 'Agreement',
    intro: 'The monitoring agreement clients sign. Its required sections are locked; the rest of the wording is yours.',
  },
  {
    key: 'documents',
    title: 'Documents',
    intro: 'PDFs the app makes for clients: the welcome packet, the code sheet and the proof of monitoring.',
  },
  {
    key: 'emails',
    title: 'Emails',
    intro: 'Every email clients get about their monitoring, in the order they usually get them. Each is wrapped in your branded header and footer.',
  },
];

function groupOf(t) {
  const kind = t.kind || (String(t.key || '').startsWith('email_') ? 'email' : 'pdf');
  if (kind === 'email') return 'emails';
  return t.key === 'agreement' ? 'agreement' : 'documents';
}

function DocIcon({ email }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {email ? (
        <>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="M3 7l9 6 9-6" />
        </>
      ) : (
        <>
          <path d="M7 3h7l5 5v13H7z" />
          <path d="M14 3v5h5M10 13h5M10 17h5" />
        </>
      )}
    </svg>
  );
}

export default function TemplateList({ onOpen, tz }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState(null);
  const [q, setQ] = useState('');

  useEffect(() => {
    let live = true;
    api
      .get('/api/contracts/templates')
      .then((r) => live && setRows(listOf(r)))
      .catch((e) => live && setErr(e));
    return () => {
      live = false;
    };
  }, []);

  const needle = q.trim().toLowerCase();
  const grouped = useMemo(() => {
    const out = { agreement: [], documents: [], emails: [] };
    // Server order is the display order (agreement, packet, code sheet; the
    // emails in the order a homeowner receives them), so no re-sort here.
    for (const t of rows || []) {
      if (needle && ![t.name, t.key, t.description].some((s) => String(s || '').toLowerCase().includes(needle))) continue;
      out[groupOf(t)].push(t);
    }
    return out;
  }, [rows, needle]);
  const shown = GROUPS.reduce((n, g) => n + grouped[g.key].length, 0);
  const updates = (rows || []).filter((t) => t.upgradeAvailable).length;

  return (
    <div className="card">
      <div className="ct-head">
        <h2>
          <DocIcon /> Emails and documents
        </h2>
      </div>
      <p className="muted" style={{ margin: '0 0 8px', fontSize: 13 }}>
        The wording of everything the app sends or prints for clients. Changes apply to the next email or document. If a template ever fails, the built-in
        wording is used instead.
      </p>
      {updates > 0 && (
        <div className="cts-note warn" role="note">
          {updates === 1 ? 'One template has' : `${updates} templates have`} a newer default wording. Open {updates === 1 ? 'it' : 'them'} to compare and
          choose.
        </div>
      )}
      {rows && rows.length > 6 && (
        <div className="cts-tlist-filter">
          <label htmlFor="tl-filter" className="sr-only">
            Find a template
          </label>
          <input id="tl-filter" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a template, for example receipt" />
        </div>
      )}

      {err && isUnavailable(err) && <Unavailable err={err} what="Template editing" />}
      {err && !isUnavailable(err) && <div className="error">{errText(err)}</div>}
      {!err && rows == null && (
        <div className="muted" role="status" style={{ padding: '12px 0' }}>
          Loading templates…
        </div>
      )}
      {!err && rows != null && shown === 0 && (
        <div className="muted" role="status" style={{ padding: '12px 0' }}>
          {needle ? 'No template matches. Try another word.' : 'No templates yet. The server adds the defaults when it starts; restart it and reload this page.'}
        </div>
      )}

      {!err &&
        GROUPS.map((g) => {
          const list = grouped[g.key];
          if (!list.length) return null;
          return (
            <section key={g.key} className="cts-tgroup" aria-labelledby={`tl-${g.key}`}>
              <h3 id={`tl-${g.key}`}>
                {g.title} <span className="muted cts-tgroup-count">{list.length}</span>
              </h3>
              <Help>{g.intro}</Help>
              <ul className="cts-tlist2">
                {list.map((t) => {
                  const off = t.enabled === false;
                  return (
                    <li key={t.key}>
                      <button type="button" className="cts-trow" onClick={() => onOpen(t.key)}>
                        <span className="cts-trow-icon">
                          <DocIcon email={g.key === 'emails'} />
                        </span>
                        <span className="cts-trow-main">
                          <span className="cts-trow-name">{t.name || t.key}</span>
                          {t.description && <span className="cts-trow-desc">{String(t.description).replace(/\s*\(§[\d.]+\)/g, '')}</span>}
                        </span>
                        <span className="cts-trow-meta">
                          <span className="cts-trow-chips">
                            {t.upgradeAvailable && <StatusChip tone="warn">Update available</StatusChip>}
                            {off ? (
                              <StatusChip tone="muted" title="Switched off: the built-in wording is used">
                                Off
                              </StatusChip>
                            ) : t.isDefault ? (
                              <StatusChip tone="neutral">Default</StatusChip>
                            ) : (
                              <StatusChip tone="info">Edited</StatusChip>
                            )}
                          </span>
                          <span className="cts-trow-when">{t.updatedAt && !t.isDefault ? `Changed ${fmtWhen(t.updatedAt, tz)}` : `Version ${t.version ?? 1}`}</span>
                        </span>
                        <span className="cts-trow-go" aria-hidden="true">
                          ›
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
    </div>
  );
}
