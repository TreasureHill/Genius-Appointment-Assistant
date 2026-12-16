import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api';
import { EMAIL_RE, ConfirmPanel, Field, Help, Msg, Switch, Unavailable, fmtWhen, isUnavailable, listOf, putJson, useBeforeUnload, useReportDirty } from './shared.jsx';
import { errText } from '../fmt.js';

// Editor for one DocumentTemplate (email or PDF): fields, body with a
// placeholder palette that inserts at the cursor, debounced live preview
// (email → sandboxed iframe, PDF → embedded object), Save (PUT), Reset to
// default, Send test (email kinds), version history with Restore. Routes:
// /api/contracts/templates/:key (+ /preview, /reset, /test, /placeholders).

const PREVIEW_DEBOUNCE = 600;
const TEXT_FIELDS = ['body', 'subject', 'title', 'subtitle', 'headerNote'];
// Mirrors templates.MAX_BODY_CHARS on the server.
const MAX_BODY_CHARS = 60000;

function fromTpl(t) {
  return {
    subject: t.subject || '',
    title: t.title || '',
    subtitle: t.subtitle || '',
    headerNote: t.headerNote || '',
    cover: Boolean(t.cover),
    body: t.body || '',
    enabled: t.enabled !== false,
  };
}

// One catalog fetch per page life (every editor shares it).
let catalogPromise = null;
function loadCatalog() {
  if (!catalogPromise) {
    catalogPromise = api.get('/api/contracts/templates/placeholders').catch((e) => {
      catalogPromise = null;
      throw e;
    });
  }
  return catalogPromise;
}

// Fallbacks when GET /placeholders does not carry `markup` / `helpers`.
const PDF_CHEATS = [
  ['# Heading', 'Section heading with a short brand-colour rule'],
  ['## Subheading', 'Smaller heading'],
  ['text', 'Paragraph; adjacent lines join, a blank line starts a new one'],
  ['- item', 'Bullet (brand-colour square)'],
  ['1. item', 'Numbered step (brand-colour circle)'],
  ['> text', 'Callout box tinted with the brand colour'],
  ['Term :: text', 'Definition row; consecutive rows form one table'],
  ['---', 'Page break'],
  ['[[block]]', 'A generated block, see Blocks above'],
];

const HELPERS = [
  { ins: '{{money pricing.unitCents}}', desc: 'cents as money: 2499 → $24.99' },
  { ins: '{{date contract.signedAt}}', desc: 'a date as “Nov 3, 2026”' },
  { ins: '{{upper brand.companyName}}', desc: 'UPPER CASE' },
  { ins: '{{#if billing.cardLast4}}…{{/if}}', desc: 'only when the value is set' },
  { ins: '{{#each purchasers}}{{name}} {{/each}}', desc: 'repeat for each item of a list' },
];
const EMAIL_HELPERS = [{ ins: '{{{button links.pay "Set up your payment"}}}', desc: 'a branded button (triple braces, email only)' }];

function sampleOf(item) {
  const s = item.sample == null ? '' : typeof item.sample === 'object' ? JSON.stringify(item.sample) : String(item.sample);
  return s.length > 60 ? `${s.slice(0, 57)}…` : s;
}

// Pick a real contract to feed the preview (GET /api/contracts?q=).
function ContractPicker({ value, onChange }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState(null);
  const [open, setOpen] = useState(false);
  const wrap = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    const t = setTimeout(() => {
      api
        .get(`/api/contracts?q=${encodeURIComponent(q.trim())}&limit=8`)
        .then((r) => live && setRows(listOf(r)))
        .catch(() => live && setRows([]));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, open]);

  useEffect(() => {
    if (!open) return undefined;
    const h = (e) => {
      if (wrap.current && !wrap.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);

  if (value) {
    return (
      <span className="cts-chip" title="The preview uses this contract's data">
        {value.number}
        {value.who ? ` · ${value.who}` : ''}
        <button type="button" onClick={() => onChange(null)} aria-label="Back to sample data">
          ×
        </button>
      </span>
    );
  }
  return (
    <div className="cts-picker" ref={wrap}>
      <input value={q} onChange={(e) => setQ(e.target.value)} onFocus={() => setOpen(true)} placeholder="Preview with a real contract (search #, name, lot)…" aria-label="Preview with a real contract" style={{ fontSize: 12.5, padding: '6px 9px' }} />
      {open && (
        <div className="cts-picker-list" role="listbox" aria-label="Contracts">
          {rows == null && <div className="muted" style={{ padding: 8, fontSize: 12 }}>Searching…</div>}
          {rows && rows.length === 0 && <div className="muted" style={{ padding: 8, fontSize: 12 }}>No contracts match.</div>}
          {(rows || []).map((r) => {
            const who = (r.purchasers || []).map((p) => p.name || p.email).filter(Boolean).join(', ');
            return (
              <button
                key={r._id}
                type="button"
                role="option"
                aria-selected={false}
                onClick={() => {
                  onChange({ _id: r._id, number: r.number, who });
                  setOpen(false);
                  setQ('');
                }}
              >
                <strong>{r.number}</strong> <span className="muted">· {who || 'no purchasers'}{r.lot && r.lot.lotNumber ? ` · Lot ${r.lot.lotNumber}` : ''}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function TemplateEditor({ templateKey, kind: kindHint, onBack, onDirty, tz }) {
  const [tpl, setTpl] = useState(null);
  const [form, setForm] = useState(null);
  const [loadErr, setLoadErr] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [catalogErr, setCatalogErr] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [confirm, setConfirm] = useState(''); // 'reset' | 'back'
  const [testTo, setTestTo] = useState('');
  const [testMsg, setTestMsg] = useState('');
  const [contract, setContract] = useState(null);
  const [phQuery, setPhQuery] = useState('');
  const [preview, setPreview] = useState({ state: 'idle' });
  const refs = { body: useRef(null), subject: useRef(null), title: useRef(null), subtitle: useRef(null), headerNote: useRef(null) };
  const activeField = useRef('body');
  const previewSeq = useRef(0);
  const pdfUrl = useRef('');

  const url = `/api/contracts/templates/${encodeURIComponent(templateKey)}`;
  const kind = (tpl && tpl.kind) || kindHint || (String(templateKey).startsWith('email_') ? 'email' : 'pdf');
  const isEmail = kind === 'email';

  const baseline = useMemo(() => (tpl ? JSON.stringify(fromTpl(tpl)) : ''), [tpl]);
  const dirty = Boolean(form && tpl) && JSON.stringify(form) !== baseline;
  useReportDirty(onDirty, dirty);
  useBeforeUnload(dirty);

  async function reload() {
    const t = await api.get(url);
    setTpl(t);
    setForm(fromTpl(t));
    return t;
  }

  useEffect(() => {
    let live = true;
    setTpl(null);
    setForm(null);
    setLoadErr(null);
    setMsg('');
    api
      .get(url)
      .then((t) => {
        if (!live) return;
        setTpl(t);
        setForm(fromTpl(t));
      })
      .catch((e) => live && setLoadErr(e));
    return () => {
      live = false;
    };
  }, [url]);

  useEffect(() => {
    let live = true;
    loadCatalog()
      .then((c) => live && setCatalog(c || {}))
      .catch((e) => live && setCatalogErr(e));
    return () => {
      live = false;
    };
  }, []);

  // Blob URLs for PDF previews are released when replaced and on unmount.
  function setPdfUrl(next) {
    if (pdfUrl.current) URL.revokeObjectURL(pdfUrl.current);
    pdfUrl.current = next || '';
  }
  // On unmount, invalidate in-flight previews first (a late PDF answer would
  // otherwise create a blob URL nobody revokes), then release the current one.
  useEffect(
    () => () => {
      previewSeq.current += 1;
      setPdfUrl('');
    },
    []
  );

  // Debounced live preview of the current (unsaved) fields.
  const previewInput = form ? JSON.stringify({ body: form.body, subject: form.subject, title: form.title, subtitle: form.subtitle, headerNote: form.headerNote, cover: form.cover, contractId: contract ? contract._id : undefined }) : '';
  useEffect(() => {
    if (!previewInput || !tpl) return undefined;
    const my = ++previewSeq.current;
    setPreview((p) => ({ ...p, loading: true }));
    const t = setTimeout(async () => {
      const input = JSON.parse(previewInput);
      try {
        if (isEmail) {
          const r = await api.post(`${url}/preview`, input);
          if (my !== previewSeq.current) return;
          setPreview({ state: 'email', subject: r && r.subject, html: (r && r.html) || '', loading: false });
          return;
        }
        const res = await api.raw(`${url}/preview?pdf=1`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/pdf' }, body: JSON.stringify(input) });
        if (my !== previewSeq.current) return;
        const ct = res.headers.get('content-type') || '';
        if (res.ok && ct.includes('application/pdf')) {
          const blob = await res.blob();
          if (my !== previewSeq.current) return;
          const objectUrl = URL.createObjectURL(blob);
          setPdfUrl(objectUrl);
          setPreview({ state: 'pdf', pdfUrl: objectUrl, loading: false });
          return;
        }
        // No PDF: show the server's reason and the plain-text rendering.
        let reason = '';
        let textFromPdfCall = '';
        if (ct.includes('application/json')) {
          const data = await res.json().catch(() => null);
          if (data) {
            // A code (server_error included) as its sentence, like errText.
            reason = data.message || (data.error ? errText({ message: data.error, data }) : '');
            textFromPdfCall = data.text || data.html || '';
          }
        } else if (!res.ok) reason = res.statusText;
        let text = textFromPdfCall;
        if (!text) {
          const r = await api.post(`${url}/preview`, input).catch((e) => ({ error: errText(e) }));
          if (my !== previewSeq.current) return;
          text = (r && (r.text || r.html)) || '';
          if (!reason && r && r.error) reason = r.error;
        }
        setPdfUrl('');
        setPreview({ state: 'text', text, error: res.ok ? '' : reason || 'The PDF could not be rendered.', loading: false });
      } catch (e) {
        if (my !== previewSeq.current) return;
        setPreview({ state: 'error', error: e, loading: false });
      }
    }, PREVIEW_DEBOUNCE);
    return () => clearTimeout(t);
  }, [previewInput, tpl && tpl.key]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ctrl/Cmd+S saves.
  useEffect(() => {
    const h = (e) => {
      if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 's') {
        e.preventDefault();
        if (dirty && !busy) save();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  function set(k, v) {
    setForm((f) => ({ ...f, [k]: v }));
  }

  // Insert at the cursor of the last focused text field (body by default).
  function insertText(text, { ownLine = false, field } = {}) {
    if (!form) return;
    const name = field || (TEXT_FIELDS.includes(activeField.current) ? activeField.current : 'body');
    const el = refs[name] && refs[name].current;
    const value = String(form[name] || '');
    const start = el && el.selectionStart != null ? el.selectionStart : value.length;
    const end = el && el.selectionEnd != null ? el.selectionEnd : start;
    let ins = text;
    if (ownLine) {
      const before = value.slice(0, start);
      const after = value.slice(end);
      ins = `${before && !before.endsWith('\n') ? '\n' : ''}${text}${after && !after.startsWith('\n') ? '\n' : ''}`;
    }
    const next = value.slice(0, start) + ins + value.slice(end);
    set(name, next);
    const pos = start + ins.length;
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      try {
        el.setSelectionRange(pos, pos);
      } catch {
        /* inputs of some types refuse */
      }
    });
  }

  async function save() {
    if (!form) return;
    if (form.body.length > MAX_BODY_CHARS) return setMsg(`Error: The body is longer than ${MAX_BODY_CHARS.toLocaleString()} characters.`);
    setBusy('save');
    setMsg('');
    try {
      // The loaded version travels with the save: the server answers 409 when
      // someone else saved in between, so nobody silently overwrites an edit.
      await putJson(url, { ...form, version: tpl && tpl.version ? tpl.version : undefined });
      await reload();
      setMsg('Saved. The next send or generation uses this version.');
    } catch (e) {
      if (e && e.status === 409) {
        const latest = await reload().catch(() => null);
        setMsg(`Error: ${errText(e)}${latest ? ' The latest version has been loaded; your edits were not saved.' : ''}`);
      } else {
        setMsg(`Error: ${errText(e)}`);
      }
    } finally {
      setBusy('');
    }
  }

  async function resetToDefault() {
    setBusy('reset');
    setMsg('');
    try {
      await api.post(`${url}/reset`, { version: tpl && tpl.version ? tpl.version : undefined });
      await reload();
      setConfirm('');
      setMsg('Default text restored (saved as a new version; the previous one is in the history).');
    } catch (e) {
      if (e && e.status === 409) await reload().catch(() => null);
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  async function sendTest() {
    const to = testTo.trim();
    if (!EMAIL_RE.test(to)) return setTestMsg('Error: Enter a valid email address first.');
    setBusy('test');
    setTestMsg('');
    try {
      const r = await api.post(`${url}/test`, { to, contractId: contract ? contract._id : undefined });
      setTestMsg(r && r.ok === false ? `Test failed: ${r.message || 'unknown error'}` : `Test sent to ${to}${r && r.messageId ? ` (message ${r.messageId})` : ''}.${dirty ? ' Note: the test uses the saved version, not your unsaved edits.' : ''}`);
    } catch (e) {
      setTestMsg(`Test failed: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  function restore(h) {
    setForm((f) => ({
      ...f,
      subject: h.subject != null ? h.subject : f.subject,
      title: h.title != null ? h.title : f.title,
      subtitle: h.subtitle != null ? h.subtitle : f.subtitle,
      headerNote: h.headerNote != null ? h.headerNote : f.headerNote,
      cover: h.cover != null ? Boolean(h.cover) : f.cover,
      body: h.body != null ? h.body : f.body,
    }));
    setMsg(`Version ${h.version} loaded into the editor. Save to keep it.`);
    if (refs.body.current) refs.body.current.scrollIntoView({ block: 'nearest' });
  }

  function back() {
    if (dirty) return setConfirm('back');
    onBack();
  }

  // ---- palette data ----------------------------------------------------------
  const groups = useMemo(() => {
    if (!catalog) return [];
    const needle = phQuery.trim().toLowerCase();
    return (catalog.groups || [])
      .map((g) => ({
        ...g,
        items: (g.items || []).filter((it) => {
          const path = String(it.path || '');
          if (isEmail && path.startsWith('codes.')) return false; // never in emails
          if (!needle) return true;
          return path.toLowerCase().includes(needle) || String(it.description || '').toLowerCase().includes(needle);
        }),
      }))
      .filter((g) => g.items.length > 0);
  }, [catalog, phQuery, isEmail]);
  const blocks = useMemo(() => {
    if (!catalog || isEmail) return [];
    return (catalog.blocks || []).filter((b) => !Array.isArray(b.documents) || b.documents.length === 0 || b.documents.includes(templateKey));
  }, [catalog, isEmail, templateKey]);

  // Server-provided helper / markup lists when present, else the local copies.
  const helpers = useMemo(() => {
    const fromServer = catalog && Array.isArray(catalog.helpers) ? catalog.helpers.filter((h) => h && h.usage).map((h) => ({ ins: h.usage, desc: h.description || h.name || '' })) : null;
    const list = fromServer && fromServer.length ? fromServer : [...HELPERS, ...EMAIL_HELPERS];
    return list.filter((h) => isEmail || !/button/.test(h.ins));
  }, [catalog, isEmail]);
  const markup = useMemo(() => {
    const fromServer = catalog && Array.isArray(catalog.markup) ? catalog.markup.filter((m) => m && m.syntax).map((m) => [m.syntax, m.description || '']) : null;
    return fromServer && fromServer.length ? fromServer : PDF_CHEATS;
  }, [catalog]);

  // ---- render ------------------------------------------------------------------
  const kindLabel = isEmail ? 'Email' : 'Document';
  if (loadErr) {
    return (
      <div>
        <button type="button" className="secondary small" onClick={onBack} style={{ marginBottom: 10 }}>
          ← {kindLabel} templates
        </button>
        {isUnavailable(loadErr, { resource: true }) ? (
          <Unavailable err={loadErr} what="Template editing" />
        ) : (
          <div className="error">
            {Number(loadErr.status) === 404
              ? `There is no template with the key “${templateKey}” (${errText(loadErr)}). Check the address, or open a template from the list.`
              : errText(loadErr)}
          </div>
        )}
      </div>
    );
  }
  if (!tpl || !form) {
    return (
      <div className="card">
        <button type="button" className="secondary small" onClick={onBack}>
          ← {kindLabel} templates
        </button>
        <div className="muted" style={{ marginTop: 10 }}>
          Loading template…
        </div>
      </div>
    );
  }

  const history = [...(tpl.history || [])].sort((a, b) => (b.version || 0) - (a.version || 0));
  const def = tpl.default == null ? null : typeof tpl.default === 'string' ? { body: tpl.default } : tpl.default;
  const focus = (name) => () => {
    activeField.current = name;
  };

  return (
    <div>
      <div className="card">
        <div className="cts-editor-head">
          <button type="button" className="secondary small" onClick={back}>
            ← {kindLabel} templates
          </button>
          <h2 className="cts-editor-title">
            {tpl.name || tpl.key}
            <span className={`badge ${isEmail ? 'type-email' : 'scheduled'}`}>{isEmail ? 'email' : 'pdf'}</span>
            {form.enabled ? <span className="badge ok">on</span> : <span className="badge completed">off</span>}
            {tpl.isDefault && <span className="badge pending">default text</span>}
          </h2>
          <div style={{ flex: 1 }} />
          <span className="muted" style={{ fontSize: 12 }}>
            <span className="cts-key">{tpl.key}</span> · v{tpl.version ?? 1}
            {tpl.updatedAt ? ` · ${fmtWhen(tpl.updatedAt, tz)}` : ''}
            {tpl.updatedBy ? ` by ${tpl.updatedBy}` : ''}
          </span>
        </div>
        {tpl.description && (
          <p className="muted" style={{ margin: '6px 0 0', fontSize: 13 }}>
            {tpl.description}
          </p>
        )}
        <div className="ct-actions">
          <button type="button" onClick={save} disabled={!!busy || !dirty} title="Ctrl/Cmd+S">
            {busy === 'save' ? 'Saving…' : 'Save'}
          </button>
          {dirty && (
            <button type="button" className="secondary" onClick={() => setForm(fromTpl(tpl))} disabled={!!busy}>
              Discard changes
            </button>
          )}
          <button type="button" className="secondary" onClick={() => setConfirm(confirm === 'reset' ? '' : 'reset')} disabled={!!busy}>
            Reset to default
          </button>
          {isEmail && (
            <div className="cts-inline" style={{ marginLeft: 'auto' }}>
              <input type="email" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="you@example.com" aria-label="Send a test email to" style={{ maxWidth: 240, padding: '7px 10px' }} />
              <button type="button" className="secondary" onClick={sendTest} disabled={!!busy || !testTo.trim()} title="Sends the saved version of this email with sample data (or the chosen contract) to the address">
                {busy === 'test' ? 'Sending…' : 'Send test'}
              </button>
            </div>
          )}
          {dirty && !busy && <span className="cts-dirty">Unsaved changes</span>}
        </div>
        <Msg msg={msg} style={{ marginTop: 8 }} />
        <Msg msg={testMsg} style={{ marginTop: 6 }} />
        {confirm === 'reset' && <ConfirmPanel text="Replace the current text with the built-in default? This is saved immediately as a new version; your current text stays in the history." confirmLabel="Reset to default" danger busy={busy === 'reset'} onConfirm={resetToDefault} onCancel={() => setConfirm('')} />}
        {confirm === 'back' && (
          <ConfirmPanel
            text="You have unsaved changes. Leave the editor and discard them?"
            confirmLabel="Discard and leave"
            cancelLabel="Keep editing"
            danger
            onConfirm={() => {
              setConfirm('');
              onBack();
            }}
            onCancel={() => setConfirm('')}
          />
        )}
      </div>

      <div className="cts-editor">
        <div style={{ minWidth: 0 }}>
          <div className="card">
            {isEmail ? (
              <>
                <Field label="Subject" htmlFor="te-subject" help="Placeholders work here too, e.g. “Your {{brand.companyName}} monitoring is active”.">
                  <input id="te-subject" ref={refs.subject} value={form.subject} onChange={(e) => set('subject', e.target.value)} onFocus={focus('subject')} spellCheck />
                </Field>
                <Switch id="te-enabled" checked={form.enabled} onChange={(v) => set('enabled', v)} label="Use this template" help="Off = this email is sent with the built-in wording (the template is kept)." />
              </>
            ) : (
              <>
                <div className="cts-grid">
                  <Field label="Title" htmlFor="te-title" help="Large title on the first page (or on the cover band).">
                    <input id="te-title" ref={refs.title} value={form.title} onChange={(e) => set('title', e.target.value)} onFocus={focus('title')} />
                  </Field>
                  <Field label="Subtitle" htmlFor="te-subtitle">
                    <input id="te-subtitle" ref={refs.subtitle} value={form.subtitle} onChange={(e) => set('subtitle', e.target.value)} onFocus={focus('subtitle')} />
                  </Field>
                  <Field label="Header note" htmlFor="te-headerNote" help="Small text top-right on every page, e.g. “Account {{account.number}}”.">
                    <input id="te-headerNote" ref={refs.headerNote} value={form.headerNote} onChange={(e) => set('headerNote', e.target.value)} onFocus={focus('headerNote')} />
                  </Field>
                </div>
                <Switch id="te-cover" checked={form.cover} onChange={(v) => set('cover', v)} label="Cover page" help="Starts with a full-width dark band carrying the logo, title and subtitle (the welcome packet style)." />
                <Switch id="te-enabled" checked={form.enabled} onChange={(v) => set('enabled', v)} label="Use this template" help="Off = the document is generated from the built-in default text." />
              </>
            )}
            <label htmlFor="te-body" style={{ marginTop: 12 }}>
              Body
            </label>
            <textarea id="te-body" ref={refs.body} className={`cts-body${isEmail ? ' is-email' : ''}`} rows={24} value={form.body} onChange={(e) => set('body', e.target.value)} onFocus={focus('body')} spellCheck={!isEmail} placeholder={isEmail ? '<p>Hi {{homeowner.firstName}},</p>' : '# Heading\n\nParagraph with {{placeholders}}.\n\n[[account]]'} />
            <Help>
              {isEmail
                ? 'HTML with Handlebars placeholders. Values are escaped; use triple braces for helpers that return HTML (the button). The body is wrapped in the branded header and footer when sent.'
                : 'Plain-text markup (see the cheat-sheet on the right) with Handlebars placeholders and [[block]] tags on their own line. Rendered to a Letter-size PDF with the brand header and footer.'}{' '}
              <span className={form.body.length > MAX_BODY_CHARS ? 'error' : 'muted'} style={{ margin: 0 }}>
                {form.body.length.toLocaleString()} / {MAX_BODY_CHARS.toLocaleString()} characters
              </span>
            </Help>
          </div>

          <div className="card">
            <div className="cts-preview-head">
              <h3 style={{ margin: 0 }}>Live preview</h3>
              <span className="muted" style={{ fontSize: 12 }}>
                {contract ? 'real contract data' : 'sample data'} · updates as you type
              </span>
              <div style={{ flex: 1 }} />
              <ContractPicker value={contract} onChange={setContract} />
            </div>
            {preview.state === 'email' && preview.subject != null && (
              <div className="cts-preview-subject">
                <span className="ct-label" style={{ display: 'inline', marginRight: 8 }}>
                  Subject
                </span>
                {preview.subject || <span className="muted">(empty)</span>}
              </div>
            )}
            <div className={`cts-preview-pane${preview.loading ? ' is-loading' : ''}`} aria-live="polite" aria-busy={preview.loading || undefined}>
              {preview.state === 'idle' && <div className="cts-preview-empty">Rendering the first preview…</div>}
              {preview.state === 'error' && (
                <div style={{ padding: 14 }}>
                  {isUnavailable(preview.error) ? <Unavailable err={preview.error} what="Preview" /> : <div className="error">Preview failed: {errText(preview.error)}</div>}
                </div>
              )}
              {preview.state === 'email' && <iframe title="Email preview" sandbox="" srcDoc={preview.html || '<p style="font-family:sans-serif;color:#64748b;padding:16px">The email body is empty.</p>'} />}
              {preview.state === 'pdf' && (
                <>
                  <object data={preview.pdfUrl} type="application/pdf" aria-label="PDF preview">
                    <div className="cts-preview-empty">
                      This browser cannot show PDFs inline.{' '}
                      <a href={preview.pdfUrl} target="_blank" rel="noreferrer">
                        Open the PDF in a new tab
                      </a>
                      .
                    </div>
                  </object>
                  <div style={{ padding: '6px 10px', fontSize: 12 }}>
                    <a href={preview.pdfUrl} target="_blank" rel="noreferrer">
                      Open in a new tab
                    </a>{' '}
                    ·{' '}
                    <a href={preview.pdfUrl} download={`${tpl.key}-preview.pdf`}>
                      Download
                    </a>
                  </div>
                </>
              )}
              {preview.state === 'text' && (
                <>
                  {preview.error && (
                    <div className="error" style={{ padding: preview.text ? '10px 14px 0' : '10px 14px' }}>
                      PDF preview failed: {preview.error}
                      {preview.text ? ' — showing the text rendering instead.' : ''}
                    </div>
                  )}
                  {preview.text ? <pre className="cts-preview-text">{preview.text}</pre> : !preview.error ? <div className="cts-preview-empty">The server returned no PDF for this template.</div> : null}
                </>
              )}
            </div>
          </div>

          <div className="card">
            <h3 style={{ margin: '0 0 6px' }}>Versions</h3>
            <Help>
              Every save keeps the previous text (the last 10). Restore puts a version back into the editor; nothing changes until you Save.
            </Help>
            <ul className="cts-history" style={{ marginTop: 8 }}>
              <li>
                <span className="cts-ver">v{tpl.version ?? 1}</span>
                <span className="badge ok">current</span>
                <span className="muted" style={{ fontSize: 12 }}>
                  {tpl.updatedAt ? fmtWhen(tpl.updatedAt, tz) : ''}
                  {tpl.updatedBy ? ` · ${tpl.updatedBy}` : ''}
                </span>
              </li>
              {history.map((h) => (
                <li key={`${h.version}-${h.updatedAt}`}>
                  <span className="cts-ver">v{h.version}</span>
                  <span className="muted" style={{ fontSize: 12, flex: 1 }}>
                    {h.updatedAt ? fmtWhen(h.updatedAt, tz) : ''}
                    {h.updatedBy ? ` · ${h.updatedBy}` : ' · system'}
                    {h.body != null ? ` · ${String(h.body).length.toLocaleString()} chars` : ''}
                  </span>
                  <button type="button" className="secondary small" onClick={() => restore(h)} disabled={h.body == null || !!busy} title={h.body == null ? 'This version has no stored text' : 'Load into the editor (not saved)'}>
                    Restore
                  </button>
                </li>
              ))}
              {history.length === 0 && (
                <li className="muted" style={{ fontSize: 13 }}>
                  No earlier versions yet.
                </li>
              )}
            </ul>
            {def && (
              <details style={{ marginTop: 10 }}>
                <summary style={{ cursor: 'pointer', fontSize: 13 }}>Built-in default text</summary>
                {def.subject != null && def.subject !== '' && (
                  <div style={{ fontSize: 13, marginTop: 6 }}>
                    <span className="ct-label" style={{ display: 'inline', marginRight: 6 }}>
                      Subject
                    </span>
                    {def.subject}
                  </div>
                )}
                <pre className="cts-default-pre">{def.body || ''}</pre>
                <div className="ct-actions">
                  <button type="button" className="secondary small" onClick={() => restore({ version: 'default', ...def })} disabled={!!busy}>
                    Load default into the editor
                  </button>
                  <Help style={{ margin: 0 }}>Unlike “Reset to default”, nothing is saved until you Save.</Help>
                </div>
              </details>
            )}
          </div>
        </div>

        <aside className="cts-palette" aria-label="Placeholders">
          <h3>Placeholders</h3>
          <Help style={{ marginBottom: 8 }}>Click one to insert it at the cursor of the field you last edited (body by default).</Help>
          <input value={phQuery} onChange={(e) => setPhQuery(e.target.value)} placeholder="Search placeholders…" aria-label="Search placeholders" style={{ marginBottom: 6 }} />
          {catalogErr && (isUnavailable(catalogErr) ? <Help style={{ color: 'var(--warn)' }}>The placeholder list is not available (server endpoint missing). You can still type {'{{path}}'} by hand.</Help> : <div className="error">{errText(catalogErr)}</div>)}
          {!catalog && !catalogErr && <div className="muted" style={{ fontSize: 12 }}>Loading…</div>}
          {catalog && groups.length === 0 && <div className="muted" style={{ fontSize: 12 }}>No placeholder matches.</div>}
          {groups.map((g, gi) => (
            <details key={g.name || gi} open={Boolean(phQuery) || gi < 2}>
              <summary>
                {g.name || 'Other'}
                <span className="muted">{g.items.length}</span>
              </summary>
              {g.description && <div className="cts-ph-desc">{g.description}</div>}
              <div>
                {g.items.map((it) => (
                  <button
                    key={it.path}
                    type="button"
                    className={`cts-ph${it.list ? ' block' : ''}`}
                    title={`${it.description || it.path}${sampleOf(it) ? ` — e.g. ${sampleOf(it)}` : ''}${it.list ? ' — inserts a {{#each}} loop' : ''}`}
                    onClick={() => (it.list ? insertText(`{{#each ${it.path}}}\n\n{{/each}}`, { ownLine: true, field: 'body' }) : insertText(`{{${it.path}}}`))}
                  >
                    {it.list ? `#each ${it.path}` : it.path}
                  </button>
                ))}
              </div>
            </details>
          ))}

          {!isEmail && (
            <details open>
              <summary>
                Blocks
                <span className="muted">{blocks.length}</span>
              </summary>
              <div className="cts-ph-desc">Generated content positioned by a tag on its own line. Unknown tags print “[block not available]”; blocks marked “fixed position” are drawn where the agreement layout puts them.</div>
              <div>
                {blocks.map((b) => (
                  <button key={b.tag} type="button" className="cts-ph block" title={b.description || b.tag} onClick={() => insertText(`[[${b.tag}]]`, { ownLine: true, field: 'body' })}>
                    [[{b.tag}]]
                  </button>
                ))}
                {catalog && blocks.length === 0 && <div className="muted" style={{ fontSize: 12 }}>No blocks listed for this document.</div>}
              </div>
            </details>
          )}

          <details>
            <summary>Helpers</summary>
            <div>
              {helpers.map((h) => (
                <div key={h.ins} style={{ marginBottom: 4 }}>
                  <button type="button" className="cts-ph" onClick={() => insertText(h.ins)} title={h.desc}>
                    {h.ins}
                  </button>
                  <div className="cts-ph-desc" style={{ margin: '0 0 4px' }}>
                    {h.desc}
                  </div>
                </div>
              ))}
            </div>
          </details>

          {!isEmail && (
            <details>
              <summary>Markup cheat-sheet</summary>
              <div className="cts-cheat">
                {markup.map(([code, desc]) => (
                  <div key={code} style={{ display: 'contents' }}>
                    <code>{code}</code>
                    <span>{desc}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </aside>
      </div>
    </div>
  );
}
