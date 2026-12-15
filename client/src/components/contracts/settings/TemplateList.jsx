import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../api';
import { errText } from '../fmt.js';
import { Help, Unavailable, fmtWhen, isUnavailable, listOf } from './shared.jsx';

// Monitoring → Settings → Email templates / Document templates: the list
// (GET /api/contracts/templates filtered by kind) that opens TemplateEditor.

const KIND_COPY = {
  email: {
    title: 'Email templates',
    intro: 'Every email the monitoring side sends: welcome, pay link, receipts, reminders, failed payments, cancellation. A template that is switched off falls back to the built-in wording. Bodies are HTML with placeholders and are wrapped in the branded layout when sent.',
  },
  pdf: {
    title: 'Document templates',
    intro: 'The agreement text, the welcome packet and the code sheet. Bodies are plain-text markup (headings, bullets, callouts, definition rows) with placeholders filled from the contract and [[block]] tags that position the generated tables (account details, user codes, call list).',
  },
};

function DocIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 3h7l5 5v13H7z" />
      <path d="M14 3v5h5M10 13h5M10 17h5" />
    </svg>
  );
}

export default function TemplateList({ kind = 'email', onOpen, tz }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState(null);
  const [q, setQ] = useState('');
  const copy = KIND_COPY[kind] || KIND_COPY.email;

  useEffect(() => {
    let live = true;
    setRows(null);
    setErr(null);
    api
      .get('/api/contracts/templates')
      .then((r) => live && setRows(listOf(r)))
      .catch((e) => live && setErr(e));
    return () => {
      live = false;
    };
  }, [kind]);

  const list = useMemo(() => {
    const all = (rows || []).filter((t) => (t.kind || (String(t.key || '').startsWith('email_') ? 'email' : 'pdf')) === kind);
    const needle = q.trim().toLowerCase();
    // Server order is the display order (agreement, packet, code sheet; the
    // emails in the order a homeowner receives them), so no re-sort here.
    return needle ? all.filter((t) => [t.name, t.key, t.description].some((s) => String(s || '').toLowerCase().includes(needle))) : all;
  }, [rows, kind, q]);

  return (
    <div className="card">
      <div className="ct-head">
        <h2>
          <DocIcon /> {copy.title}
        </h2>
        <div style={{ flex: 1 }} />
        {rows && rows.length > 6 && <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter…" aria-label="Filter templates" style={{ width: 200 }} />}
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        {copy.intro}
      </p>

      {err && isUnavailable(err) && <Unavailable err={err} what="Template editing" />}
      {err && !isUnavailable(err) && <div className="error">{errText(err)}</div>}
      {!err && rows == null && <div className="muted">Loading templates…</div>}
      {!err && rows != null && list.length === 0 && (
        <div className="muted" style={{ padding: '14px 0' }}>
          {q ? 'No templates match the filter.' : 'No templates yet. The server seeds the defaults at start-up; restart it and reload.'}
        </div>
      )}
      {!err && list.length > 0 && (
        <div className="ct-table-wrap">
          <table className="compact-table cts-tlist" style={{ minWidth: 760 }}>
            <thead>
              <tr>
                <th>Template</th>
                <th>Key</th>
                <th>Status</th>
                <th className="cts-num">Version</th>
                <th>Last change</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((t) => (
                // Clicking anywhere on the row opens the editor (pointer
                // convenience); the Edit button is the keyboard / AT control.
                <tr key={t.key} onClick={() => onOpen(t.key)}>
                  <td>
                    <strong>{t.name || t.key}</strong>
                    {t.description && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {t.description}
                      </div>
                    )}
                  </td>
                  <td className="cts-key">{t.key}</td>
                  <td>
                    {t.enabled === false ? <span className="badge completed">off · built-in used</span> : <span className="badge ok">on</span>}
                    {t.isDefault && (
                      <span className="badge pending" style={{ marginLeft: 6 }}>
                        default text
                      </span>
                    )}
                  </td>
                  <td className="cts-num">{t.version ?? 1}</td>
                  <td className="nowrap">
                    {t.updatedAt ? fmtWhen(t.updatedAt, tz) : <span className="muted">—</span>}
                    {t.updatedBy && (
                      <div className="muted" style={{ fontSize: 11 }}>
                        {t.updatedBy}
                      </div>
                    )}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <button
                      type="button"
                      className="secondary small"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpen(t.key);
                      }}
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Help style={{ marginTop: 10 }}>
        Edits apply to the next send or generation. A broken placeholder never stops a send: the built-in wording is used and a warning is logged.
      </Help>
    </div>
  );
}
