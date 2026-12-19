import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../../api';
import { EMAIL_RE, ConfirmPanel, Field, Help, Msg, Switch, Unavailable, fmtWhen, isUnavailable, listOf, putJson, useBeforeUnload, useReportDirty } from './shared.jsx';
import { errText } from '../fmt.js';
import { emailNotSetUpText } from '../emailProblem.js';
import { StatusChip } from '../bits.jsx';

// Editor for one DocumentTemplate (email or PDF): fields, body with a
// placeholder palette that inserts at the cursor, snippet buttons (emails),
// debounced live preview (email → sandboxed iframe at desktop or phone width,
// PDF → embedded object) with a choice of sample household or a real
// contract, Save (PUT), Reset to default, Send test of the unsaved draft
// (email kinds), the upgrade banner (use the new default / keep my version),
// Compare with default, the agreement's locked blocks, server validation
// errors at the field, and version history with Restore. Routes:
// /api/contracts/templates/:key (+ /preview, /reset, /use-default,
// /dismiss-upgrade, /test, /placeholders). docs/clients-portal-design.md §6.5.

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

// A note under a placeholder group of an email when the server sends none. The personal
// links carry the client's own key: the copy kept in Activity has it removed
// (services/contracts/emails.js redactTokens), so a link there no longer opens.
const GROUP_HINTS = {
  links: 'The sign, pay and password links are personal: each one opens that client’s own page. The copy of the email kept in Activity has them removed, so no one else can use them.',
};

// Snippet buttons above an email body (server helper usage when listed).
const SNIPPETS = [
  { name: 'button', label: 'Button', fallback: '{{{button links.portal "Open your portal"}}}' },
  { name: 'callout', label: 'Callout', fallback: '{{#callout title="Good to know"}}Text{{/callout}}' },
  { name: 'facts / fact', label: 'Facts table', fallback: '{{#facts}}{{{fact "Plan" package.label}}}{{/facts}}' },
  { name: 'divider', label: 'Divider', fallback: '{{{divider}}}' },
];
// Sample households for the preview (POST /preview signingMode, clientType).
const SIGNING_SAMPLES = [
  { value: 'remote', label: 'Signs by email' },
  { value: 'in_person', label: 'Signs in person' },
  { value: 'paper', label: 'Signs on paper' },
];
const CLIENT_SAMPLES = [
  { value: 'lot', label: 'Builder lot client' },
  { value: 'custom', label: 'Custom client' },
];
const ISSUE_CODES = ['missing_required_block', 'not_allowed_in_email', 'template_invalid', 'statement_overflow'];

// A template validation answer as { code, field, message, missing, repeated,
// nested } (shown at the field), or null for any other error.
function issueOf(e) {
  const d = (e && e.data) || {};
  const code = d.error || (e && e.message) || '';
  if (!ISSUE_CODES.includes(code)) return null;
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  return {
    code,
    field: d.field || 'body',
    message: d.message || errText(e),
    missing: list(d.missing),
    repeated: list(d.repeated),
    nested: list(d.nested),
  };
}

// Server template errors in plain words. The server sends Handlebars' first
// line ("Body: Parse error on line 3:", "each doesn't match if - 1:6",
// "Missing helper: \"foo\"", "The partial x could not be found").
const FIELD_WORDS = { body: 'the body', subject: 'the subject', title: 'the title', subtitle: 'the subtitle', headerNote: 'the header note' };

// What the server warns about, before saving (the preview) and after (the
// save answer); saving is still allowed. Placeholders it does not know print
// blank: [{ path, field }] (JSON "warnings"; the PDF preview sends them in
// the X-Template-Warnings header as encoded paths). An email body's {{{x}}}
// or {{& x}} prints the value without HTML protection: [{ path, field,
// type: 'raw', text, message }] (emails only, so never in the header).
function warningsOf(list) {
  return (Array.isArray(list) ? list : [])
    .map((w) =>
      w && typeof w === 'object'
        ? { path: String(w.path || ''), field: String(w.field || ''), type: w.type === 'raw' ? 'raw' : 'unknown', text: String(w.text || ''), message: String(w.message || '') }
        : { path: String(w || ''), field: '', type: 'unknown', text: '', message: '' }
    )
    .filter((w) => w.path);
}
function warningsFromHeader(value) {
  return warningsOf(
    String(value || '')
      .split(',')
      .map((part) => {
        try {
          return decodeURIComponent(part.trim());
        } catch {
          return '';
        }
      })
  );
}
const isRaw = (w) => w.type === 'raw';
const placeholderText = (w) => `{{${w.path}}}`;
const rawText = (w) => w.text || `{{{${w.path}}}}`;
// "{{{x}}}" → "{{x}}", "{{& x}}" → "{{x}}" (the ~ marks stay), as the server's message says.
function escapedForm(text) {
  const t = String(text || '');
  const m = /^\{\{(~?)\{([\s\S]*)\}(~?)\}\}$/.exec(t) || /^\{\{(~?)&([\s\S]*?)(~?)\}\}$/.exec(t);
  return m ? `{{${m[1]}${m[2].trim()}${m[3]}}}` : t;
}
const someOf = (names) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', '));
function warningSentence(list) {
  const unknownList = list.filter((w) => !isRaw(w));
  const raw = list.filter(isRaw);
  const parts = [];
  if (unknownList.length === 1) parts.push(`${placeholderText(unknownList[0])} is not a known placeholder, so it prints blank.`);
  else if (unknownList.length > 1) parts.push(`${someOf(unknownList.map(placeholderText))} are not known placeholders, so they print blank.`);
  if (raw.length === 1) parts.push(raw[0].message || `${rawText(raw[0])} prints the text without HTML protection: use ${escapedForm(rawText(raw[0]))}.`);
  else if (raw.length > 1) parts.push(`${someOf(raw.map(rawText))} print the text without HTML protection: use two braces, {{...}}.`);
  return parts.join(' ');
}

function TemplateWarnings({ list }) {
  const unknownList = list.filter((w) => !isRaw(w));
  const raw = list.filter(isRaw);
  if (!unknownList.length && !raw.length) return null;
  const where = (w) => (w.field && w.field !== 'body' && FIELD_WORDS[w.field] ? ` (in ${FIELD_WORDS[w.field]})` : '');
  return (
    <>
      {unknownList.length > 0 && (
        <div className="cts-note warn cts-unknown" role="status">
          {unknownList.length === 1 ? (
            <>
              <strong>
                Unknown placeholder <code>{placeholderText(unknownList[0])}</code>
                {where(unknownList[0])}: it prints blank.
              </strong>{' '}
              Check the spelling, or pick it from the placeholder list.
            </>
          ) : (
            <>
              <strong>These placeholders are not known, so they print blank:</strong>
              <ul>
                {unknownList.map((w) => (
                  <li key={`${w.field}:${w.path}`}>
                    <code>{placeholderText(w)}</code>
                    {where(w)}
                  </li>
                ))}
              </ul>
              Check the spelling, or pick them from the placeholder list.
            </>
          )}
        </div>
      )}
      {raw.length > 0 && (
        <div className="cts-note warn cts-unknown" role="status">
          {raw.length === 1 ? (
            <strong>
              <code>{rawText(raw[0])}</code> prints the text without HTML protection: use <code>{escapedForm(rawText(raw[0]))}</code>.
            </strong>
          ) : (
            <>
              <strong>These print the text without HTML protection:</strong>
              <ul>
                {raw.map((w) => (
                  <li key={`raw:${rawText(w)}`}>
                    <code>{rawText(w)}</code>: use <code>{escapedForm(rawText(w))}</code>
                  </li>
                ))}
              </ul>
            </>
          )}{' '}
          Two braces print the value as text. Three braces are only for the button, fact and divider helpers.
        </div>
      )}
    </>
  );
}
function plainTemplateError(message, field) {
  let text = String(message || '').replace(/^Template error:\s*/i, '');
  let where = FIELD_WORDS[field] || '';
  const label = text.match(/^(Body|Subject|Title|Subtitle|Header note):\s*/i);
  if (label) {
    where = `the ${label[1].toLowerCase()}`;
    text = text.slice(label[0].length);
  }
  const onLine = (n) => `Line ${n}${where ? ` of ${where}` : ''}`;
  let m = text.match(/Parse error on line (\d+)/i);
  if (m) return `${onLine(m[1])}: a placeholder is not written correctly. Check that every {{ has a matching }} and that each {{#if}} or {{#each}} ends with {{/if}} or {{/each}}.`;
  m = text.match(/^(\S+) doesn't match (\S+) - (\d+):\d+/);
  if (m) return `${onLine(m[3])}: {{#${m[1]}}} is closed with {{/${m[2]}}}. Close it with {{/${m[1]}}}.`;
  m = text.match(/^Missing helper: "?([^"]+)"?/);
  if (m) return `“${m[1]}” is not a placeholder or helper the templates know. Pick one from the Placeholders list.`;
  m = text.match(/^The partial (\S+) could not be found/);
  if (m) return `{{> ${m[1]}}} is not a section the templates know. Use the names in the Required sections list.`;
  const t = text.trim();
  return t ? (/[.!?]$/.test(t) ? t : `${t}.`) : 'The template could not be read.';
}

// The message for a template issue (labelOf names an agreement block).
function issueMessage(it, labelOf = (n) => n) {
  if (!it) return '';
  if (it.code === 'template_invalid') return plainTemplateError(it.message, it.field);
  if (it.code === 'not_allowed_in_email') {
    const m = String(it.message || '').match(/\("([^"]+)"\)/);
    return `${m ? `{{${m[1]}}} cannot be used in an email. ` : ''}Codes, emergency contacts and setup details are only shown in the homeowner portal and on the code sheet.`;
  }
  if (it.code === 'missing_required_block') {
    const parts = [];
    if (it.missing.length) parts.push(`Put back the required ${it.missing.length === 1 ? 'section' : 'sections'}: ${it.missing.map(labelOf).join(', ')}.`);
    if (it.repeated.length) parts.push(`Keep only one copy of: ${it.repeated.map(labelOf).join(', ')}.`);
    if (it.nested.length) parts.push(`Move out of the surrounding block: ${it.nested.map(labelOf).join(', ')}.`);
    if (parts.length) return parts.join(' ');
  }
  return String(it.message || '');
}

// A preview error carries no field: name the field whose braces do not
// balance when the body's do (else the body).
function braceTrouble(text) {
  const t = String(text || '');
  const count = (re) => (t.match(re) || []).length;
  return count(/\{\{/g) !== count(/\}\}/g) || count(/\{\{#/g) !== count(/\{\{\//g);
}
function placeIssue(it, input) {
  if (!it || it.field !== 'body' || it.code !== 'template_invalid' || !input || braceTrouble(input.body)) return it;
  const other = ['subject', 'title', 'subtitle', 'headerNote'].find((k) => braceTrouble(input[k]));
  return other ? { ...it, field: other } : it;
}

// Values an email may never name (mirrors the server's EMAIL_FORBIDDEN_PATHS;
// the server still decides on save). Returns the first such path or ''.
const EMAIL_FORBIDDEN = ['callList', 'codes', 'setup', 'alarm.users'];
function forbiddenInEmail(text) {
  for (const expr of String(text || '').match(/\{\{[^{}]*\}\}/g) || []) {
    const inner = expr
      .slice(2, -2)
      .replace(/"[^"]*"|'[^']*'/g, ' ')
      .replace(/^[~#/^>&\s]+|[~\s]+$/g, '');
    for (const tok of inner.split(/[\s()=]+/)) {
      if (!tok) continue;
      if (EMAIL_FORBIDDEN.some((f) => tok === f || tok.startsWith(`${f}.`))) return tok;
    }
  }
  return '';
}

// Server descriptions may end with a design-doc reference such as "(§3.4)".
function cleanDescription(text) {
  return String(text || '').replace(/\s*\(§[\d.]+\)/g, '').trim();
}

// Line diff (longest common subsequence) of two texts:
// [{ t: ' ' | '-' (only in a) | '+' (only in b), s }]; null when too large.
function lineDiff(a, b) {
  const A = String(a || '').split('\n');
  const B = String(b || '').split('\n');
  const n = A.length;
  const m = B.length;
  if (n * m > 1500000) return null;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      out.push({ t: ' ', s: A[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ t: '-', s: A[i] });
      i += 1;
    } else {
      out.push({ t: '+', s: B[j] });
      j += 1;
    }
  }
  while (i < n) out.push({ t: '-', s: A[(i += 1) - 1] });
  while (j < m) out.push({ t: '+', s: B[(j += 1) - 1] });
  return out;
}

// Unchanged runs longer than 2×context fold into one "n unchanged lines" row.
function foldDiff(rows, context = 2) {
  const out = [];
  let run = [];
  const flush = (last) => {
    if (run.length > context * 2 + 1) {
      const head = out.length ? run.slice(0, context) : [];
      const tail = last ? [] : run.slice(-context);
      out.push(...head, { t: '…', s: `${run.length - head.length - tail.length} unchanged lines` }, ...tail);
    } else out.push(...run);
    run = [];
  };
  for (const r of rows) {
    if (r.t === ' ') run.push(r);
    else {
      flush(false);
      out.push(r);
    }
  }
  flush(true);
  return out;
}

function CompareView({ mine, theirs }) {
  const rows = useMemo(() => lineDiff(mine, theirs), [mine, theirs]);
  if (mine === theirs) return <div className="muted" style={{ fontSize: 13, padding: '8px 0' }}>Your text is the same as the default.</div>;
  if (!rows) {
    return (
      <div className="cts-compare-cols">
        <div>
          <div className="cts-subhead">Your text</div>
          <pre className="cts-default-pre">{mine}</pre>
        </div>
        <div>
          <div className="cts-subhead">Default</div>
          <pre className="cts-default-pre">{theirs}</pre>
        </div>
      </div>
    );
  }
  const removed = rows.filter((r) => r.t === '-').length;
  const added = rows.filter((r) => r.t === '+').length;
  return (
    <>
      <div className="cts-compare-legend">
        <span className="cts-diff-key is-del">− {removed} {removed === 1 ? 'line' : 'lines'} only in your text</span>
        <span className="cts-diff-key is-add">+ {added} {added === 1 ? 'line' : 'lines'} only in the default</span>
      </div>
      <div className="cts-diff" role="table" aria-label="Your text compared with the default">
        {foldDiff(rows).map((r, i) => (
          <div key={i} role="row" className={`cts-diff-row${r.t === '-' ? ' is-del' : r.t === '+' ? ' is-add' : r.t === '…' ? ' is-fold' : ''}`}>
            <span role="cell" className="cts-diff-mark" aria-label={r.t === '-' ? 'Only in your text' : r.t === '+' ? 'Only in the default' : undefined}>
              {r.t === '-' ? '−' : r.t === '+' ? '+' : ''}
            </span>
            <span role="cell" className="cts-diff-text">
              {r.s || ' '}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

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
  const [sample, setSample] = useState({ signingMode: 'remote', clientType: 'lot' });
  const [width, setWidth] = useState('desktop');
  const [issue, setIssue] = useState(null);
  const [showCompare, setShowCompare] = useState(false);
  // Unknown placeholders in the last preview, with the input they belong to.
  const [unknown, setUnknown] = useState({ input: '', list: [] });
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
    setUnknown({ input: '', list: [] });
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
  const previewInput = form
    ? JSON.stringify({
        body: form.body,
        subject: form.subject,
        title: form.title,
        subtitle: form.subtitle,
        headerNote: form.headerNote,
        cover: form.cover,
        contractId: contract ? contract._id : undefined,
        signingMode: contract ? undefined : sample.signingMode,
        clientType: contract ? undefined : sample.clientType,
      })
    : '';
  useEffect(() => {
    if (!previewInput || !tpl) return undefined;
    const my = ++previewSeq.current;
    const forInput = previewInput;
    setPreview((p) => ({ ...p, loading: true }));
    const t = setTimeout(async () => {
      const input = JSON.parse(previewInput);
      try {
        if (isEmail) {
          const r = await api.post(`${url}/preview`, input);
          if (my !== previewSeq.current) return;
          setPreview({ state: 'email', subject: r && r.subject, html: (r && r.html) || '', loading: false });
          setUnknown({ input: forInput, list: warningsOf(r && r.warnings) });
          setIssue(null);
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
          setUnknown({ input: forInput, list: warningsFromHeader(res.headers.get('x-template-warnings')) });
          setIssue(null);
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
            if (Array.isArray(data.warnings)) setUnknown({ input: forInput, list: warningsOf(data.warnings) });
            const found = placeIssue(issueOf({ status: res.status, data }), input);
            setIssue(found);
            if (found) reason = issueMessage(found, (n) => ((tpl && tpl.lockedBlocks) || []).find((b) => b.name === n)?.label || n);
          }
        } else if (!res.ok) reason = res.statusText;
        let text = textFromPdfCall;
        if (!text) {
          const r = await api.post(`${url}/preview`, input).catch((e) => ({ error: errText(e) }));
          if (my !== previewSeq.current) return;
          text = (r && (r.text || r.html)) || '';
          if (!reason && r && r.error) reason = r.error;
          if (r && Array.isArray(r.warnings)) setUnknown({ input: forInput, list: warningsOf(r.warnings) });
        }
        setPdfUrl('');
        setPreview({ state: 'text', text, error: res.ok ? '' : reason || 'The PDF could not be rendered.', loading: false });
      } catch (e) {
        if (my !== previewSeq.current) return;
        setPreview({ state: 'error', error: e, loading: false });
        setIssue(placeIssue(issueOf(e), input));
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

  // Save asks first when the preview of the current text found unknown
  // placeholders ("Save anyway" passes force). The save answer lists them too.
  async function save({ force = false } = {}) {
    if (!form) return;
    if (form.body.length > MAX_BODY_CHARS) return setMsg(`Error: The body is longer than ${MAX_BODY_CHARS.toLocaleString()} characters.`);
    if (force !== true && unknown.input === previewInput && unknown.list.length) {
      setMsg('');
      setConfirm('unknown');
      return;
    }
    setConfirm((c) => (c === 'unknown' ? '' : c));
    setBusy('save');
    setMsg('');
    try {
      // The loaded version travels with the save: the server answers 409 when
      // someone else saved in between, so nobody silently overwrites an edit.
      const saved = await putJson(url, { ...form, version: tpl && tpl.version ? tpl.version : undefined });
      await reload();
      setIssue(null);
      const left = warningsOf(saved && saved.warnings);
      const done = isEmail ? 'Saved. The next email of this kind uses this version.' : 'Saved. The next document of this kind uses this version.';
      setMsg(left.length ? `${done} ${warningSentence(left)}` : done);
    } catch (e) {
      const found = issueOf(e);
      if (found) {
        setIssue(found);
        setMsg(`Error: Not saved. ${found.field && FIELD_WORDS[found.field] ? `Fix the problem shown under ${FIELD_WORDS[found.field]}, then save again.` : issueMessage(found)}`);
      } else if (e && e.status === 409) {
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

  // The upgrade banner: "Use the new default" saves the new default wording
  // as a new version; "Keep my version" only hides the notice.
  async function upgradeAction(kind) {
    setBusy(kind);
    setMsg('');
    try {
      await api.post(`${url}/${kind}`, { version: tpl && tpl.version ? tpl.version : undefined });
      await reload();
      setConfirm('');
      setIssue(null);
      setMsg(kind === 'use-default' ? 'The new default wording is in use. Your previous text is in the version history.' : 'Kept your version. The update notice is hidden.');
    } catch (e) {
      if (e && e.status === 409) await reload().catch(() => null);
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  // Sends the current draft (saved or not) to the address as a test.
  async function sendTest() {
    const to = testTo.trim();
    if (!EMAIL_RE.test(to)) return setTestMsg('Test failed: Enter a valid email address first.');
    setBusy('test');
    setTestMsg('');
    try {
      const r = await api.post(`${url}/test`, {
        to,
        contractId: contract ? contract._id : undefined,
        signingMode: contract ? undefined : sample.signingMode,
        clientType: contract ? undefined : sample.clientType,
        subject: form.subject,
        body: form.body,
      });
      if (r && r.ok === false) setTestMsg(`Test failed: ${r.message || 'The email could not be sent.'}`);
      else setTestMsg(`Test sent to ${to}.${dirty ? ' It uses your unsaved changes.' : ''}${contract ? '' : ' It uses the sample household.'}`);
    } catch (e) {
      const found = issueOf(e);
      if (found) setIssue(found);
      // Email sending is set up on the server; the Email (Resend) card has the
      // steps (the same words as the contract screens, emailProblem.js).
      const notSetUp = e && (e.message === 'not_configured' || (e.data && e.data.error === 'not_configured'));
      setTestMsg(`Test failed: ${found ? issueMessage(found) : notSetUp ? emailNotSetUpText({ canManage: true }) : errText(e)}`);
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

  // The "Placeholder…" snippet: jump to the placeholder search (the palette
  // sits under the editor on narrow screens). The cursor stays where it was.
  function findPlaceholder() {
    const el = document.getElementById('te-ph-search');
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.focus({ preventScroll: true });
  }

  function back() {
    if (dirty) return setConfirm('back');
    onBack();
  }

  // ---- palette data ----------------------------------------------------------
  const groups = useMemo(() => {
    if (!catalog) return [];
    const needle = phQuery.trim().toLowerCase();
    const hidden = Array.isArray(catalog.emailHiddenGroups) ? catalog.emailHiddenGroups : [];
    return (catalog.groups || [])
      .filter((g) => !isEmail || (g.emailAllowed !== false && !hidden.includes(g.key)))
      .map((g) => ({
        ...g,
        description: g.description || (isEmail && GROUP_HINTS[g.key]) || '',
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
  const snippets = useMemo(
    () =>
      SNIPPETS.map((sn) => {
        const h = catalog && Array.isArray(catalog.helpers) ? catalog.helpers.find((x) => x && x.name === sn.name) : null;
        return { ...sn, ins: (h && h.usage) || sn.fallback, desc: (h && h.description) || '' };
      }),
    [catalog]
  );

  // ---- render ------------------------------------------------------------------
  const kindLabel = isEmail ? 'Email' : 'Document';
  if (loadErr) {
    return (
      <div>
        <button type="button" className="secondary small" onClick={onBack} style={{ marginBottom: 10 }}>
          ← All emails and documents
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
          ← All emails and documents
        </button>
        <div className="muted" style={{ marginTop: 10 }}>
          Loading template…
        </div>
      </div>
    );
  }

  const history = [...(tpl.history || [])].sort((a, b) => (b.version || 0) - (a.version || 0));
  const def = tpl.default == null ? null : typeof tpl.default === 'string' ? { body: tpl.default } : tpl.default;
  // The agreement before Publish new agreement (H-1): its new default text
  // comes in with the publish, so Reset and "Use the new default" are not
  // offered (the server answers 409 agreement_not_published anyway). An
  // unknown state (null, an older server) leaves the buttons.
  const agreementWaits = tpl.key === 'agreement' && tpl.agreementPublished === false;
  const focus = (name) => () => {
    activeField.current = name;
  };
  // The agreement's required {{> block}} chips (§8.2) and where each stands.
  const locked = tpl.key === 'agreement' ? (Array.isArray(tpl.lockedBlocks) ? tpl.lockedBlocks : catalog && Array.isArray(catalog.lockedBlocks) ? catalog.lockedBlocks : []) : [];
  const labelOfBlock = (name) => {
    const b = locked.find((x) => x.name === name);
    return (b && b.label) || name;
  };
  const lockState = (b) => {
    const re = new RegExp(`\\{\\{>\\s*${String(b.name).replace(/[^A-Za-z0-9_]/g, '')}\\s*\\}\\}`, 'g');
    const count = (form.body.match(re) || []).length;
    if (count === 0 || (issue && issue.missing.includes(b.name))) return { tone: 'err', text: 'Missing', missing: true };
    if (count > 1 || (issue && issue.repeated.includes(b.name))) return { tone: 'err', text: 'Appears more than once' };
    if (issue && issue.nested.includes(b.name)) return { tone: 'err', text: 'Inside another block' };
    return { tone: 'ok', text: 'In place' };
  };
  const issueText = (it) => issueMessage(it, labelOfBlock);
  // Shown before the server is asked: an email naming codes, contacts or setup.
  const localIssue = (() => {
    if (!isEmail || issue) return null;
    for (const field of ['body', 'subject']) {
      const bad = forbiddenInEmail(form[field]);
      if (bad) return { code: 'not_allowed_in_email', field, message: `("${bad}")`, missing: [], repeated: [], nested: [] };
    }
    return null;
  })();
  const shownIssue = issue || localIssue;
  const bodyIssue = shownIssue && (shownIssue.field === 'body' || !['subject', 'title', 'subtitle', 'headerNote'].includes(shownIssue.field)) ? issueText(shownIssue) : '';
  const fieldIssue = (name) => (shownIssue && shownIssue.field === name ? issueText(shownIssue) : '');
  const openCompare = () => {
    setShowCompare(true);
    requestAnimationFrame(() => {
      const el = document.getElementById('te-compare');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  return (
    <div>
      <div className="card">
        <div className="cts-editor-head">
          <button type="button" className="secondary small" onClick={back}>
            ← All emails and documents
          </button>
          <h2 className="cts-editor-title">
            {tpl.name || tpl.key}
            <StatusChip tone="neutral">{isEmail ? 'Email' : 'PDF document'}</StatusChip>
            {!form.enabled && <StatusChip tone="muted">Off</StatusChip>}
            {tpl.isDefault ? <StatusChip tone="neutral">Default text</StatusChip> : <StatusChip tone="info">Edited</StatusChip>}
            {tpl.upgradeAvailable && <StatusChip tone="warn">Update available</StatusChip>}
          </h2>
          <div style={{ flex: 1 }} />
          <span className="muted" style={{ fontSize: 12 }}>
            <span className="cts-key">{tpl.key}</span> · v{tpl.version ?? 1}
            {tpl.updatedAt ? ` · ${fmtWhen(tpl.updatedAt, tz)}` : ''}
            {tpl.updatedBy ? ` by ${tpl.updatedBy}` : ''}
          </span>
        </div>
        {cleanDescription(tpl.description) && (
          <p className="muted" style={{ margin: '6px 0 0', fontSize: 13 }}>
            {cleanDescription(tpl.description)}
          </p>
        )}
        <div className="ct-actions">
          <button type="button" onClick={save} disabled={!!busy || !dirty} title={dirty ? 'Save (Ctrl/Cmd+S)' : 'Nothing to save yet: edit the template first'}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </button>
          {dirty && (
            <button type="button" className="secondary" onClick={() => setForm(fromTpl(tpl))} disabled={!!busy}>
              Discard changes
            </button>
          )}
          {def && (
            <button type="button" className="secondary" onClick={openCompare} disabled={!!busy}>
              Compare with default
            </button>
          )}
          {!agreementWaits && (
            <button type="button" className="secondary" onClick={() => setConfirm(confirm === 'reset' ? '' : 'reset')} disabled={!!busy}>
              Reset to default
            </button>
          )}
          {isEmail && (
            <div className="cts-test-send">
              <label htmlFor="te-test-to">Send a test to</label>
              <input id="te-test-to" type="email" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="you@example.com" autoComplete="email" />
              <button type="button" className="secondary" onClick={sendTest} disabled={!!busy || !testTo.trim()} title={testTo.trim() ? 'Sends this email as it is now, unsaved changes included, to the address' : 'Enter an email address first'}>
                {busy === 'test' ? 'Sending…' : 'Send test'}
              </button>
            </div>
          )}
          {dirty && !busy && <span className="cts-dirty">Unsaved changes</span>}
        </div>
        <div aria-live="polite">
          <Msg msg={msg} style={{ marginTop: 8 }} />
          <Msg msg={testMsg} style={{ marginTop: 6 }} />
        </div>
        {agreementWaits && (
          <div className="cts-note" role="note" style={{ marginTop: 10 }}>
            The new default text comes in when you publish the new agreement. Until then, new contracts use the older agreement and this text cannot be reset here.{' '}
            <Link to="/contracts/settings?tab=agreement">Publish new agreement (Settings, Agreement &amp; legal)</Link>
          </div>
        )}
        {tpl.upgradeAvailable && (
          <div className="cts-note warn" role="note" style={{ marginTop: 10 }}>
            <strong>A newer default wording is available.</strong>{' '}
            {tpl.key === 'agreement'
              ? agreementWaits
                ? 'The agreement is never changed for you. It changes when you publish the new agreement in Agreement & legal.'
                : 'The agreement is never changed for you. To switch new contracts to the new agreement, publish it in Agreement & legal.'
              : 'Your text was kept because you edited it. Compare the two, then choose.'}
            <div className="ct-actions" style={{ marginTop: 8 }}>
              {def && (
                <button type="button" className="secondary small" onClick={openCompare}>
                  Compare with the new default
                </button>
              )}
              {!agreementWaits && (
                <button type="button" className="small" onClick={() => setConfirm('use-default')} disabled={!!busy}>
                  Use the new default
                </button>
              )}
              <button type="button" className="secondary small" onClick={() => upgradeAction('dismiss-upgrade')} disabled={!!busy}>
                {busy === 'dismiss-upgrade' ? 'Saving…' : 'Keep my version'}
              </button>
            </div>
          </div>
        )}
        {confirm === 'use-default' && (
          <ConfirmPanel
            text="Replace your text with the new default wording? It is saved right away as a new version. Your current text stays in the version history."
            confirmLabel="Use the new default"
            busy={busy === 'use-default'}
            onConfirm={() => upgradeAction('use-default')}
            onCancel={() => setConfirm('')}
          />
        )}
        {confirm === 'unknown' && unknown.list.length > 0 && (
          <ConfirmPanel
            text={`${warningSentence(unknown.list)} Save anyway?`}
            confirmLabel="Save anyway"
            cancelLabel="Keep editing"
            busy={busy === 'save'}
            onConfirm={() => save({ force: true })}
            onCancel={() => setConfirm('')}
          />
        )}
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
                  <input id="te-subject" ref={refs.subject} value={form.subject} onChange={(e) => set('subject', e.target.value)} onFocus={focus('subject')} spellCheck aria-invalid={fieldIssue('subject') ? 'true' : undefined} aria-describedby={fieldIssue('subject') ? 'te-subject-err' : undefined} />
                  {fieldIssue('subject') && (
                    <div className="cts-field-error" id="te-subject-err" role="alert">
                      {fieldIssue('subject')}
                    </div>
                  )}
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
                {['title', 'subtitle', 'headerNote'].some((k) => fieldIssue(k)) && (
                  <div className="cts-field-error" role="alert">
                    {fieldIssue('title') || fieldIssue('subtitle') || fieldIssue('headerNote')}
                  </div>
                )}
                <Switch id="te-cover" checked={form.cover} onChange={(v) => set('cover', v)} label="Cover page" help="Starts with a full-width dark band carrying the logo, title and subtitle (the welcome packet style)." />
                <Switch id="te-enabled" checked={form.enabled} onChange={(v) => set('enabled', v)} label="Use this template" help="Off = the document is generated from the built-in default text." />
              </>
            )}
            {locked.length > 0 && (
              <div className="cts-locked" role="group" aria-labelledby="te-locked-title">
                <div className="cts-subhead" id="te-locked-title" style={{ marginTop: 12 }}>
                  Required sections
                </div>
                <Help>
                  The app fills these in, so their wording cannot be changed here. Each must stay in the text once, on its own line, and not inside another
                  block. You can move them.
                </Help>
                <ul className="cts-locked-list">
                  {locked.map((b) => {
                    const st = lockState(b);
                    return (
                      <li key={b.name} className={`cts-locked-item is-${st.tone}`}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="5" y="11" width="14" height="10" rx="2" />
                          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                        </svg>
                        <span className="cts-locked-text">
                          <span className="cts-locked-name" title={b.description || ''}>
                            {b.label || b.name}
                          </span>
                          <code>{b.chip || `{{> ${b.name}}}`}</code>
                        </span>
                        <StatusChip tone={st.tone}>{st.text}</StatusChip>
                        {st.missing && (
                          <button type="button" className="ct-link-btn" onClick={() => insertText(b.chip || `{{> ${b.name}}}`, { ownLine: true, field: 'body' })}>
                            Insert at cursor
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            <label htmlFor="te-body" style={{ marginTop: 12 }}>
              Body
            </label>
            {isEmail && (
              <div className="cts-snippets" role="group" aria-label="Insert into the body">
                <span className="muted">Insert</span>
                {snippets.map((sn) => (
                  <button key={sn.name} type="button" className="secondary small" onClick={() => insertText(sn.ins, { ownLine: true, field: 'body' })} title={sn.desc || sn.ins}>
                    {sn.label}
                  </button>
                ))}
                <button type="button" className="secondary small" onClick={findPlaceholder} title="Search the placeholder list; a click on one inserts it at the cursor">
                  Placeholder…
                </button>
              </div>
            )}
            <textarea
              id="te-body"
              ref={refs.body}
              className={`cts-body${isEmail ? ' is-email' : ''}`}
              rows={24}
              value={form.body}
              onChange={(e) => set('body', e.target.value)}
              onFocus={focus('body')}
              spellCheck={!isEmail}
              aria-invalid={bodyIssue ? 'true' : undefined}
              aria-describedby={bodyIssue ? 'te-body-err' : undefined}
              placeholder={isEmail ? '<p>Hi {{homeowner.firstName}},</p>' : '# Heading\n\nParagraph with {{placeholders}}.\n\n[[account]]'}
            />
            {bodyIssue && (
              <div className="cts-field-error" id="te-body-err" role="alert">
                {bodyIssue}
              </div>
            )}
            <Help>
              {isEmail
                ? 'HTML with Handlebars placeholders. Values are escaped; three braces are only for the helpers that return HTML (button, fact, divider). The body is wrapped in the branded header and footer when sent.'
                : 'Plain-text markup (see the cheat-sheet on the right) with Handlebars placeholders and [[block]] tags on their own line. Rendered to a Letter-size PDF with the brand header and footer.'}{' '}
              <span className={form.body.length > MAX_BODY_CHARS ? 'error' : 'muted'} style={{ margin: 0 }}>
                {form.body.length.toLocaleString()} / {MAX_BODY_CHARS.toLocaleString()} characters
              </span>
            </Help>
            <TemplateWarnings list={unknown.input === previewInput ? unknown.list : []} />
          </div>

          <div className="card">
            <div className="cts-preview-head">
              <h3 style={{ margin: 0 }}>Preview</h3>
              <span className="muted" style={{ fontSize: 12 }}>
                Updates as you type
              </span>
              <div style={{ flex: 1 }} />
              {isEmail && (
                <div className="cts-seg" role="group" aria-label="Preview width">
                  <button type="button" aria-pressed={width === 'desktop'} onClick={() => setWidth('desktop')}>
                    Desktop
                  </button>
                  <button type="button" aria-pressed={width === 'phone'} onClick={() => setWidth('phone')}>
                    Phone
                  </button>
                </div>
              )}
            </div>
            <div className="cts-sample-bar">
              <span className="cts-sample-label">Show with</span>
              {!contract && (
                <>
                  <label className="sr-only" htmlFor="te-sample-client">
                    Sample client
                  </label>
                  <select id="te-sample-client" value={sample.clientType} onChange={(e) => setSample((x) => ({ ...x, clientType: e.target.value }))}>
                    {CLIENT_SAMPLES.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <label className="sr-only" htmlFor="te-sample-signing">
                    How the sample client signs
                  </label>
                  <select id="te-sample-signing" value={sample.signingMode} onChange={(e) => setSample((x) => ({ ...x, signingMode: e.target.value }))}>
                    {SIGNING_SAMPLES.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <span className="muted">or</span>
                </>
              )}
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
                  {isUnavailable(preview.error) ? <Unavailable err={preview.error} what="Preview" /> : <div className="error">Preview failed. {issue ? issueText(issue) : errText(preview.error)}</div>}
                </div>
              )}
              {preview.state === 'email' && (
                <div className={`cts-email-frame${width === 'phone' ? ' is-phone' : ''}`}>
                  <iframe title={`Email preview, ${width === 'phone' ? 'phone' : 'desktop'} width`} sandbox="" srcDoc={preview.html || '<p style="font-family:sans-serif;color:#64748b;padding:16px">The email body is empty.</p>'} />
                </div>
              )}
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
                      PDF preview failed. {preview.error}
                      {preview.text ? ' Showing the text version instead.' : ''}
                    </div>
                  )}
                  {preview.text ? <pre className="cts-preview-text">{preview.text}</pre> : !preview.error ? <div className="cts-preview-empty">The server returned no PDF for this template.</div> : null}
                </>
              )}
            </div>
          </div>

          {def && (
            <div className="card" id="te-compare">
              <details open={showCompare} onToggle={(e) => setShowCompare(e.currentTarget.open)}>
                <summary className="cts-compare-summary">Compare with default</summary>
                <Help style={{ margin: '6px 0 8px' }}>Your current text (unsaved changes included) next to the built-in default.</Help>
                {def.subject != null && def.subject !== '' && def.subject !== form.subject && (
                  <div className="cts-compare-subject">
                    <div>
                      <span className="ct-label">Your subject</span> {form.subject || <span className="muted">(empty)</span>}
                    </div>
                    <div>
                      <span className="ct-label">Default subject</span> {def.subject}
                    </div>
                  </div>
                )}
                {showCompare && <CompareView mine={form.body} theirs={def.body || ''} />}
                <div className="ct-actions">
                  <button type="button" className="secondary small" onClick={() => restore({ version: 'default', ...def })} disabled={!!busy}>
                    Load the default into the editor
                  </button>
                  <Help style={{ margin: 0 }}>Nothing is saved until you Save.</Help>
                </div>
              </details>
            </div>
          )}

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
          </div>
        </div>

        <aside className="cts-palette" aria-label="Placeholders">
          <h3>Placeholders</h3>
          <Help style={{ marginBottom: 8 }}>Click one to insert it at the cursor of the field you last edited (body by default).</Help>
          <input id="te-ph-search" type="search" value={phQuery} onChange={(e) => setPhQuery(e.target.value)} placeholder="Search placeholders…" aria-label="Search placeholders" style={{ marginBottom: 6 }} />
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
