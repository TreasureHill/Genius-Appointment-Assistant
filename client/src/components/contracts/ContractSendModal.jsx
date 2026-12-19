import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { useAuth } from '../../auth.jsx';
import OfferBuilder, { cleanOffer, initialOffer, offerFromContract, offerProblems, offerRowName, offerRowPrice } from './OfferBuilder.jsx';
import { DETAIL_FIELDS, DETAIL_LIMITS, NOT_SOLICITED, contactedUsFirst, detailProblems, rememberTitle, rememberedTitle, withDetailDefaults } from './directDetails.js';
import { Choice, Dialog, FieldError, Icon, Notice, fieldErrors, pdfBlobUrl } from './detail/parts.jsx';
import { OFFICE_TZ, ROLE_LABEL, openAfter, priceLine, pricingFromAlarm, sentence, taxCentsFor, toDateInput } from './fmt.js';
import { staffErr } from './detail/errors.js';

// The send dialog (docs/clients-portal-design.md §2.2, §7.1, §7.4, §10):
// prepare a draft, then send it for signature, get it ready to sign on this
// device, or record an agreement signed on paper.
//
// New lot contract: POST /api/contracts {lotId, purchasers, property, offer,
// signingMode, signingDetails, saveToLot, send?}. A create-and-send that
// fails at DocuSign still made the draft (the error body has `created` and
// the detail): the dialog keeps editing that draft. saveToLot rewrites the
// lot's buyers and model, a Genius Appointments write, so it is offered (and
// sent) only with Genius Appointments access.
// Existing draft (lot or custom client): PATCH /api/contracts/:id with only
// the parts that changed since the last save (each part is logged on the
// contract), then POST /:id/send, or the paper upload POST /:id/manual-signed
// (file, package, signedAt, representativeSigned, copyReceivedOn,
// representativeName, representativeTitle, note). New custom clients are
// made in the New client wizard, not here.
//
// Shown before sending: the plans offered (OfferBuilder), how it is signed,
// how the signing links go out and why (detail.signing.delivery, else
// Settings signingEmailEffective / signingEmailNote), the details the law
// asks for on agreements made in person (§7.4: all required before a send or
// a paper record, the names and job title start from the signed-in user;
// directDetails.js), and a preview of the agreement PDF. A paper copy is
// recorded as signed for us by the person who completes the agreement. A
// send that cannot work (DocuSign not set up, the new agreement not
// published for a custom client) is disabled with the reason; the server's
// answers are shown in plain words if it happens anyway.
//
// Props:
//   lot       — the lot (buyers, model, address, closing, project) for a lot
//               client; null for a custom client
//   contract  — the draft being edited, or null for a new lot contract (a
//               list summary is enough: the full draft is read here)
//   detail    — optional detail payload of that draft (the contract page)
//   alarm     — optional Settings `alarm` block (read here when absent)
//   onSaved(detail, {close, sent}) — after every save; close: the dialog is
//               done; sent: it went for signature or was recorded as signed
//   onClose()
const MODES = ['remote', 'in_person', 'paper'];
const ROLES = ['buyer', 'coBuyer', 'thirdBuyer'];
const MAX_PEOPLE = 3;
const MAX_PDF_BYTES = 15 * 1024 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const POSTAL_RE = /^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/;
const EMPTY_DETAILS = Object.freeze({ place: '', solicitedBy: '', negotiatedBy: '', concludedBy: '', representativeTitle: '', negotiatedInPerson: false });
// Who completes it and their job title share a row; the others are full width.
const WIDE_DETAILS = new Set(['place', 'solicitedBy', 'negotiatedBy']);
const MODE_META = {
  remote: { title: 'Remote', line: 'Each person signs on their own phone or computer, one after the other.' },
  in_person: { title: 'In person', line: 'Each person signs on this device with you. Then you sign for the company.' },
  paper: { title: 'Paper', line: 'The agreement was printed and signed on paper. You upload the signed copy here.' },
};
const PROVINCES = [
  ['ON', 'Ontario'],
  ['AB', 'Alberta'],
  ['BC', 'British Columbia'],
  ['MB', 'Manitoba'],
  ['NB', 'New Brunswick'],
  ['NL', 'Newfoundland and Labrador'],
  ['NS', 'Nova Scotia'],
  ['NT', 'Northwest Territories'],
  ['NU', 'Nunavut'],
  ['PE', 'Prince Edward Island'],
  ['QC', 'Quebec'],
  ['SK', 'Saskatchewan'],
  ['YT', 'Yukon'],
];

const line = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
// A person counts once they have a name or an email (what the server keeps).
const counts = (p) => Boolean(p && (line(p.name) || line(p.email)));
const blank = (p) => !p || !(line(p.name) || line(p.email) || line(p.phone));

// YYYY-MM-DD for a moment in office time (Toronto).
function officeDay(d = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: OFFICE_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function peopleFrom(lot, contract) {
  const src = contract && Array.isArray(contract.purchasers) && contract.purchasers.length ? contract.purchasers : (lot && lot.buyers) || [];
  const rows = src
    .filter((b) => !blank(b))
    .slice(0, MAX_PEOPLE)
    .map((b) => ({ role: b.role || '', name: b.name || '', email: b.email || '', phone: b.phone || '', signs: b.signs !== false }));
  return rows.length ? rows : [{ role: 'buyer', name: '', email: '', phone: '', signs: true }];
}

function propertyFrom(type, lot, contract) {
  const p = (contract && contract.property) || {};
  if (type === 'custom') {
    return { address: p.address || '', city: p.city || '', province: p.province || 'ON', postalCode: p.postalCode || '' };
  }
  const proj = (lot && lot.project) || {};
  return {
    projectName: p.projectName || proj.marketingName || proj.name || '',
    model: p.model || (lot && lot.model) || '',
    lotNumber: p.lotNumber || (lot && lot.lotNumber) || '',
    address: p.address || (lot && lot.address) || '',
    closingDate: toDateInput(p.closingDate || (lot && lot.closing && lot.closing.closingDate)),
  };
}

const isDirect = (mode, details) => mode === 'in_person' || mode === 'paper' || Boolean(details && details.negotiatedInPerson);
const signsOf = (p, people) => people.filter(counts).length <= 1 || p.signs !== false;

// The request parts for a form. `rows` maps a server index
// (purchasers.<n>) back to the form row.
function partsOf(form, type) {
  const rows = [];
  const used = new Set();
  const purchasers = [];
  const people = form.people.filter(counts);
  form.people.forEach((p, i) => {
    if (!counts(p)) return;
    const role = ROLES.includes(p.role) && !used.has(p.role) ? p.role : ROLES.find((r) => !used.has(r));
    used.add(role);
    rows.push(i);
    purchasers.push({ role, name: line(p.name), email: line(p.email).toLowerCase(), phone: line(p.phone), signs: people.length <= 1 ? true : p.signs !== false });
  });
  const pr = form.property;
  const property =
    type === 'custom'
      ? { address: line(pr.address), city: line(pr.city), province: line(pr.province).toUpperCase(), postalCode: line(pr.postalCode).toUpperCase() }
      : { projectName: line(pr.projectName), model: line(pr.model), lotNumber: line(pr.lotNumber), address: line(pr.address), closingDate: pr.closingDate || null };
  const d = form.details || EMPTY_DETAILS;
  const direct = isDirect(form.mode, d);
  // An internet agreement sends blanks, so nothing stale is printed later.
  const signingDetails = { negotiatedInPerson: form.mode === 'remote' ? Boolean(d.negotiatedInPerson) : false };
  for (const k of Object.keys(DETAIL_LIMITS)) signingDetails[k] = direct ? line(d[k]).slice(0, DETAIL_LIMITS[k]) : '';
  return { parts: { purchasers, property, offer: cleanOffer(form.offer), signingMode: form.mode, signingDetails }, rows };
}

const snapshot = (parts) => Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, JSON.stringify(v)]));

// Local checks (the server repeats them) → [{field, message}], server field names.
function formProblems(form, type, rows) {
  const out = [];
  const paper = form.mode === 'paper';
  form.people.forEach((p, i) => {
    if (blank(p)) return;
    const n = rows.indexOf(i);
    const field = (f) => (n >= 0 ? `purchasers.${n}.${f}` : `people.${i}.${f}`);
    if (!line(p.name)) out.push({ field: field('name'), message: i === 0 ? 'Enter the client’s full name.' : `Enter person ${i + 1}’s full name, or remove them.` });
    const email = line(p.email);
    if (email && !EMAIL_RE.test(email)) out.push({ field: field('email'), message: 'Enter an email address like jane@example.com.' });
    else if (!email && !paper && counts(p) && signsOf(p, form.people)) {
      out.push({ field: field('email'), message: 'Add an email: each person who signs gets their signing link and their copy by email. A paper agreement needs none.' });
    }
    const phone = line(p.phone);
    if (phone) {
      const digits = phone.replace(/\D/g, '').length;
      if (digits < 10 || digits > 15) out.push({ field: field('phone'), message: 'Enter a phone number with the area code, like 416-555-0100.' });
    }
  });
  const people = form.people.filter(counts);
  if (!people.length && !out.length) out.push({ field: 'people.0.name', message: 'Enter the client’s full name.' });
  if (people.length > 1 && !people.some((p) => p.signs !== false)) out.push({ field: 'purchasers', message: 'At least one person must sign the agreement.' });
  if (type === 'custom') {
    const pr = form.property;
    if (!line(pr.address)) out.push({ field: 'property.address', message: 'Enter the street address.' });
    if (!line(pr.city)) out.push({ field: 'property.city', message: 'Enter the city.' });
    if (line(pr.postalCode) && !POSTAL_RE.test(line(pr.postalCode))) out.push({ field: 'property.postalCode', message: 'Enter a postal code like M5H 1A1, or leave it empty.' });
  }
  return out;
}

function paperProblems(paper, planUid, today) {
  const out = [];
  const f = paper.file;
  if (!f) out.push({ field: 'file', message: 'Attach the signed agreement (a PDF).' });
  else if (!/\.pdf$/i.test(f.name || '') && f.type !== 'application/pdf') out.push({ field: 'file', message: 'Choose a PDF file.' });
  else if (f.size > MAX_PDF_BYTES) out.push({ field: 'file', message: 'The PDF is larger than 15 MB. Scan it at a lower resolution and try again.' });
  if (!planUid) out.push({ field: 'package', message: 'Choose the plan the client signed for.' });
  if (!paper.signedAt) out.push({ field: 'signedAt', message: 'Enter the day it was signed.' });
  else if (paper.signedAt > today) out.push({ field: 'signedAt', message: 'The day it was signed cannot be in the future.' });
  if (!paper.repSigned) out.push({ field: 'representativeSigned', message: 'Confirm that our representative signed the agreement.' });
  if (!paper.copyOn) out.push({ field: 'copyReceivedOn', message: 'Enter the day the client got their copy.' });
  else if (paper.copyOn > today) out.push({ field: 'copyReceivedOn', message: 'This day cannot be in the future.' });
  else if (paper.signedAt && paper.copyOn < paper.signedAt) out.push({ field: 'copyReceivedOn', message: 'The copy cannot be handed over before the agreement was signed.' });
  return out;
}

// How the signing links go out for remote signers (§7.1).
function deliveryText(det, alarm) {
  const d = det && det.signing && det.signing.delivery;
  let delivery = d && d.delivery ? d.delivery : '';
  let reason = d && d.delivery ? d.reason : '';
  if (!delivery && alarm && alarm.signingEmailEffective) {
    delivery = alarm.signingEmailEffective;
    reason = alarm.signingEmailNote || (alarm.signingEmail === 'docusign' ? 'Settings: DocuSign emails the signing links' : '');
  }
  if (delivery === 'app') return 'We email each person their own signing link, one after the other.';
  if (delivery === 'docusign') return reason ? sentence(reason) : 'DocuSign emails each person their signing link, one after the other.';
  return '';
}

export default function ContractSendModal({ lot, contract, detail, alarm: alarmProp, onSaved, onClose }) {
  const uid = useId().replace(/:/g, '');
  const { user, can } = useAuth();
  const lotWritable = can('appointments');
  const manager = can('monitoring', 'manager');

  const [alarm, setAlarm] = useState(alarmProp || null);
  const [det, setDet] = useState(detail && detail.contract ? detail : null);
  const [contractId, setContractId] = useState(contract ? contract._id : null);
  const [form, setForm] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [saveToLotChecked, setSaveToLot] = useState(true);
  const [paper, setPaper] = useState(() => ({ file: null, plan: '', signedAt: officeDay(), copyOn: officeDay(), repSigned: false, note: '' }));
  const [busy, setBusy] = useState('');
  // '' | 'draft' (save or preview: the agreement details may wait) | 'final' (send or record)
  const [tried, setTried] = useState('');
  const [serverFields, setServerFields] = useState({});
  const [err, setErr] = useState(null); // {code, text, consentUrl}
  const savedRef = useRef(null);
  const bodyRef = useRef(null);

  const full = det ? det.contract : contract && contract.property ? contract : null;
  const type = det && det.client ? det.client.type : lot ? 'lot' : full && !full.lot ? 'custom' : 'lot';
  const pricing = useMemo(() => pricingFromAlarm(alarm), [alarm]);
  const catalog = pricing.packages;
  const lotId = (lot && lot._id) || (contract && (contract.lot && contract.lot._id ? contract.lot._id : contract.lot)) || null;

  // The full draft (a lot card passes a summary).
  useEffect(() => {
    if (!contract || det) return undefined;
    let live = true;
    api
      .get(`/api/contracts/${contract._id}`)
      .then((d) => live && setDet(d))
      .catch((e) => live && setLoadErr(staffErr(e)));
    return () => {
      live = false;
    };
  }, [contract && contract._id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (alarmProp) return undefined;
    let live = true;
    api
      .get('/api/settings')
      .then((s) => live && setAlarm((s && s.alarm) || {}))
      .catch(() => live && setAlarm({}));
    return () => {
      live = false;
    };
  }, [alarmProp]);

  // The form starts once the draft (if any) and Settings are known.
  const sourceReady = !contract || Boolean(det);
  useEffect(() => {
    if (form || !alarm || !sourceReady) return;
    const c = det ? det.contract : null;
    const mode = c ? c.signingMode : alarm.defaultSigningMode;
    const stored = {
      people: peopleFrom(lot, c),
      property: propertyFrom(type, lot, c),
      offer: c ? offerFromContract(c, catalog) : initialOffer(catalog, alarm.offerDefaults),
      mode: MODES.includes(mode) ? mode : 'remote',
      details: { ...EMPTY_DETAILS, ...((c && c.signingDetails) || {}) },
    };
    // What the draft holds now, so the defaults below count as a change.
    savedRef.current = c ? snapshot(partsOf(stored, type).parts) : null;
    // Agreement details the draft lacks start from the signed-in user (who
    // explained it, who completes it, the job title they last used).
    setForm({ ...stored, details: withDetailDefaults(stored.details, { staffName: user && user.name, title: rememberedTitle(user) }) });
  }, [alarm, sourceReady]); // eslint-disable-line react-hooks/exhaustive-deps

  const today = officeDay();
  const mode = form ? form.mode : 'remote';
  const isPaper = mode === 'paper';
  const direct = form ? isDirect(mode, form.details) : false;
  const { rows: bodyRows } = form ? partsOf(form, type) : { rows: [] };
  const offerRows = form ? form.offer : [];
  const planUid = paper.plan && offerRows.some((r) => r._uid === paper.plan) ? paper.plan : offerRows.length === 1 ? offerRows[0]._uid : '';
  // The job title a user gives themself starts their next agreement.
  const concludedBy = form ? form.details.concludedBy : '';
  const repTitle = form ? form.details.representativeTitle : '';
  useEffect(() => {
    if (direct) rememberTitle(user, { concludedBy, representativeTitle: repTitle });
  }, [direct, concludedBy, repTitle]); // eslint-disable-line react-hooks/exhaustive-deps

  const localProblems = form ? formProblems(form, type, bodyRows) : [];
  const offerLocal = form ? offerProblems(form.offer, catalog) : [];
  const paperLocal = isPaper ? paperProblems(paper, planUid, today) : [];
  // A direct agreement is sent or recorded only with every detail it prints.
  const detailsLocal = direct ? detailProblems(form.details) : [];
  const shown = {};
  if (tried) for (const p of [...localProblems, ...(tried === 'final' ? detailsLocal : []), ...paperLocal]) if (!shown[p.field]) shown[p.field] = p.message;
  for (const [k, v] of Object.entries(serverFields)) if (!k.startsWith('offer')) shown[k] = shown[k] || v;
  const offerServer = Object.entries(serverFields)
    .filter(([k]) => k === 'offer' || k.startsWith('offer.'))
    .map(([field, message]) => ({ field, message }));

  // Field error for a form row: server indexes are mapped back to the row.
  const personErr = (i, f) => {
    const n = bodyRows.indexOf(i);
    return (n >= 0 && shown[`purchasers.${n}.${f}`]) || shown[`people.${i}.${f}`] || '';
  };
  const fieldId = (field) => {
    const m = /^purchasers\.(\d+)\.(\w+)$/.exec(field);
    if (m) return `${uid}-p-${bodyRows[Number(m[1])] ?? m[1]}-${m[2]}`;
    const m2 = /^people\.(\d+)\.(\w+)$/.exec(field);
    if (m2) return `${uid}-p-${m2[1]}-${m2[2]}`;
    if (field === 'purchasers') return `${uid}-p-0-name`;
    if (field.startsWith('property.')) return `${uid}-prop-${field.slice(9)}`;
    if (field.startsWith('signingDetails.')) return `${uid}-sd-${field.slice(15)}`;
    if (field === 'signingMode') return `${uid}-mode`;
    if (field === 'offer' || field.startsWith('offer.')) return `${uid}-plans`;
    return `${uid}-${field}`;
  };
  function focusField(field) {
    const el = document.getElementById(fieldId(field));
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
  }

  // Why the main button cannot work right now (shown next to it).
  const config = det && det.config;
  const blockedReason = (() => {
    if (!form) return '';
    if (type === 'custom' && det && det.globals && det.globals.agreementPublished === false) return 'unpublished';
    if (!isPaper && config && config.docusign === false) return 'docusign';
    return '';
  })();

  function update(fn) {
    setForm((f) => (f ? fn(f) : f));
    setErr(null);
  }
  function setPerson(i, patch) {
    update((f) => ({ ...f, people: f.people.map((p, j) => (j === i ? { ...p, ...patch } : p)) }));
    setServerFields((s) => {
      const n = bodyRows.indexOf(i);
      const keys = Object.keys(patch).flatMap((k) => [`purchasers.${n}.${k}`, `people.${i}.${k}`]);
      if (!keys.some((k) => k in s)) return s;
      const next = { ...s };
      for (const k of keys) delete next[k];
      return next;
    });
  }
  function clearField(field) {
    setServerFields((s) => {
      if (!(field in s)) return s;
      const next = { ...s };
      delete next[field];
      return next;
    });
  }
  function addPerson() {
    update((f) => {
      if (f.people.length >= MAX_PEOPLE) return f;
      const used = new Set(f.people.map((p) => p.role));
      return { ...f, people: [...f.people, { role: ROLES.find((r) => !used.has(r)) || '', name: '', email: '', phone: '', signs: true }] };
    });
    setServerFields({});
    setTimeout(() => focusField(`people.${form.people.length}.name`), 0);
  }
  function removePerson(i) {
    update((f) => ({ ...f, people: f.people.filter((_, j) => j !== i) }));
    setServerFields({});
  }

  // Keeps the custom plans' new keys (c_xxxxxx) after a save, so the next
  // save does not make them again and a paper upload can name the plan.
  function afterSave(out, parts) {
    const stored = out && out.contract && Array.isArray(out.contract.offer) ? out.contract.offer : [];
    const local = form.offer;
    const merged =
      stored.length === local.length
        ? local.map((r, i) => (r.source === 'custom' && !r.key && stored[i] && stored[i].source === 'custom' ? { ...r, key: stored[i].key } : r))
        : local;
    setForm((f) => ({ ...f, offer: merged }));
    savedRef.current = snapshot({ ...parts, offer: cleanOffer(merged) });
    setContractId(out.contract._id);
    setDet(out);
    return merged;
  }

  // Create or update the draft → {detail, offer (rows with their keys)}.
  async function saveDraft({ send = false } = {}) {
    const { parts } = partsOf(form, type);
    if (!contractId) {
      const body = { lotId, ...parts };
      if (lot && lotWritable) body.saveToLot = saveToLotChecked;
      if (send) body.send = true;
      let out;
      try {
        out = await api.post('/api/contracts', body);
      } catch (e) {
        // A create-and-send that failed at DocuSign still made the draft.
        if (e && e.data && e.data.created && e.data.contract) {
          afterSave(e.data, parts);
          onSaved && onSaved(e.data, { close: false });
        }
        throw e;
      }
      return { detail: out, offer: afterSave(out, parts) };
    }
    const before = savedRef.current || {};
    const now = snapshot(parts);
    const changed = {};
    for (const k of Object.keys(parts)) if (now[k] !== before[k]) changed[k] = parts[k];
    if (!Object.keys(changed).length) {
      const cur = det && det.contract && det.contract._id === contractId ? det : await api.get(`/api/contracts/${contractId}`);
      return { detail: cur, offer: form.offer, unchanged: true };
    }
    const out = await api.patch(`/api/contracts/${contractId}`, changed);
    return { detail: out, offer: afterSave(out, parts) };
  }

  function showProblems(list, stage = 'draft') {
    setTried((t) => (t === 'final' ? t : stage));
    if (list.length) {
      setErr({ code: 'local', text: list.length === 1 ? sentence(list[0].message) : 'Nothing was saved yet. Check the marked fields.' });
      setTimeout(() => focusField(list[0].field), 0);
      return true;
    }
    return false;
  }

  function fail(e) {
    const code = (e && e.data && e.data.error) || (e && e.message) || '';
    const fields = fieldErrors(e);
    if (Object.keys(fields).length && code === 'validation_failed') {
      setServerFields(fields);
      setErr({ code, text: 'It was not saved. Check the marked field.' });
      setTimeout(() => focusField(Object.keys(fields)[0]), 0);
      return;
    }
    if (code === 'invalid_package') {
      setServerFields({ package: staffErr(e) });
      setErr({ code, text: 'Choose one of the plans offered on this agreement.' });
      return;
    }
    if (fields.file || fields.signedAt || fields.copyReceivedOn || fields.representativeSigned) setServerFields(fields);
    setErr({ code, text: staffErr(e), consentUrl: (e && e.data && e.data.consentUrl) || '' });
  }

  async function run(kind, fn) {
    setBusy(kind);
    setErr(null);
    setServerFields({});
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      setBusy('');
    }
  }

  const draftProblems = () => [...localProblems, ...offerLocal];

  const save = () => {
    if (showProblems(draftProblems())) return;
    run('save', async () => {
      const { detail: out } = await saveDraft();
      onSaved && onSaved(out, { close: true });
    });
  };

  // The new tab opens on the click itself (no pop-up blocker), then shows
  // the PDF once the draft is saved and the preview is made.
  const preview = () => {
    if (showProblems(draftProblems())) return;
    run('preview', () =>
      openAfter(async () => {
        const { detail: out, unchanged } = await saveDraft();
        if (!unchanged) onSaved && onSaved(out, { close: false });
        return pdfBlobUrl(`/api/contracts/${out.contract._id}/agreement-preview.pdf`);
      })
    );
  };

  const send = () => {
    if (showProblems([...draftProblems(), ...detailsLocal], 'final')) return;
    run('send', async () => {
      let out;
      if (!contractId) {
        ({ detail: out } = await saveDraft({ send: true }));
      } else {
        const saved = await saveDraft();
        try {
          out = await api.post(`/api/contracts/${saved.detail.contract._id}/send`);
        } catch (e) {
          if (!saved.unchanged) onSaved && onSaved(saved.detail, { close: false });
          throw e;
        }
      }
      onSaved && onSaved(out, { close: true, sent: true });
    });
  };

  const recordPaper = () => {
    if (showProblems([...draftProblems(), ...detailsLocal, ...paperLocal], 'final')) return;
    run('paper', async () => {
      const saved = await saveDraft();
      const idx = form.offer.findIndex((r) => r._uid === planUid);
      const row = idx >= 0 ? saved.offer[idx] : null;
      if (!row || !row.key) {
        const e = new Error('invalid_package');
        e.data = { error: 'invalid_package', message: 'Choose the plan again: the plans changed while saving.' };
        throw e;
      }
      const fd = new FormData();
      fd.append('file', paper.file);
      fd.append('package', row.key);
      fd.append('signedAt', paper.signedAt);
      fd.append('representativeSigned', 'true');
      fd.append('copyReceivedOn', paper.copyOn);
      // Signed for us by the person who completes the agreement (details above).
      fd.append('representativeName', line(form.details.concludedBy).slice(0, DETAIL_LIMITS.concludedBy));
      fd.append('representativeTitle', line(form.details.representativeTitle).slice(0, DETAIL_LIMITS.representativeTitle));
      if (paper.note.trim()) fd.append('note', paper.note.trim().slice(0, 2000));
      let out;
      try {
        out = await api.upload(`/api/contracts/${saved.detail.contract._id}/manual-signed`, fd);
      } catch (e) {
        if (!saved.unchanged) onSaved && onSaved(saved.detail, { close: false });
        throw e;
      }
      onSaved && onSaved(out, { close: true, sent: true });
    });
  };

  const number = (full && full.number) || (contract && contract.number) || '';
  const title = contractId ? (number ? `Edit draft ${number}` : 'Edit the draft') : 'Prepare the monitoring agreement';
  const where = det && det.client ? det.client.propertyLabel : lot ? [lot.lotNumber ? `Lot ${lot.lotNumber}` : '', (lot.project && (lot.project.marketingName || lot.project.name)) || ''].filter(Boolean).join(' · ') : '';
  const primaryLabel = isPaper ? 'Record the signed agreement' : mode === 'in_person' ? 'Get it ready to sign here' : 'Send for signature';
  const busyLabel = { send: mode === 'in_person' ? 'Preparing…' : 'Sending…', paper: 'Recording…' };
  const primaryBlocked = Boolean(blockedReason);
  const disabledAll = Boolean(busy) || !form;
  const deliveryLine = deliveryText(det, alarm);

  const errId = `${uid}-err`;
  const describe = (field) => (shown[field] ? `${fieldId(field)}-err` : undefined);
  const fieldProps = (field) => ({ id: fieldId(field), 'aria-invalid': shown[field] ? 'true' : undefined, 'aria-describedby': describe(field) });

  return (
    <Dialog title={title} titleId={`${uid}-title`} onClose={onClose} busy={Boolean(busy)} wide as="form" onSubmit={(e) => {
      e.preventDefault();
      if (primaryBlocked || disabledAll) return;
      if (isPaper) recordPaper();
      else send();
    }}>
      <div className="cd-dialog-body cd-send" ref={bodyRef}>
        {where && (
          <p className="cd-send-where">
            <Icon name="home" size={14} /> {where}
          </p>
        )}

        {loadErr && (
          <Notice tone="err">
            The draft could not be loaded: {sentence(loadErr)} Close this window and try again.
          </Notice>
        )}
        {!form && !loadErr && (
          <p className="muted" role="status">
            Loading the draft and the plans…
          </p>
        )}

        {form && (
          <fieldset className="cd-send-fieldset" disabled={disabledAll}>
            <section className="cd-send-sec" aria-labelledby={`${uid}-people-h`}>
              <h3 className="cd-send-h" id={`${uid}-people-h`}>
                Who signs
              </h3>
              <p className="cd-send-intro">
                {type === 'lot' ? 'Filled in from the lot’s buyers. ' : ''}The first person signs first and chooses the plan; the others sign after. Two people who share
                one inbox can both sign.
              </p>
              <div className="cd-edit-list">
                {form.people.map((p, i) => {
                  const many = form.people.filter(counts).length > 1 || form.people.length > 1;
                  return (
                    <div className="cd-edit-row" key={i}>
                      <div className="cd-edit-row-head">
                        <span className="cd-edit-row-title">
                          {i + 1}. {type === 'lot' && ROLE_LABEL[p.role] ? ROLE_LABEL[p.role] : i === 0 ? 'Main contact' : `Person ${i + 1}`}
                        </span>
                        {many && (
                          <label className="cd-send-inline-check">
                            <input type="checkbox" checked={p.signs !== false} onChange={(e) => setPerson(i, { signs: e.target.checked })} /> Signs
                          </label>
                        )}
                        {form.people.length > 1 && (
                          <button type="button" className="secondary small" onClick={() => removePerson(i)} aria-label={`Remove ${line(p.name) || `person ${i + 1}`}`}>
                            Remove
                          </button>
                        )}
                      </div>
                      <div className="cd-edit-fields">
                        <div className="is-wide">
                          <label htmlFor={`${uid}-p-${i}-name`}>Full name</label>
                          <input
                            id={`${uid}-p-${i}-name`}
                            value={p.name}
                            maxLength={120}
                            autoComplete="off"
                            aria-invalid={personErr(i, 'name') ? 'true' : undefined}
                            aria-describedby={personErr(i, 'name') ? `${uid}-p-${i}-name-err` : undefined}
                            onChange={(e) => setPerson(i, { name: e.target.value })}
                          />
                          <FieldError id={`${uid}-p-${i}-name-err`}>{personErr(i, 'name')}</FieldError>
                        </div>
                        <div>
                          <label htmlFor={`${uid}-p-${i}-email`}>Email{isPaper || p.signs === false ? ' (optional)' : ''}</label>
                          <input
                            id={`${uid}-p-${i}-email`}
                            type="email"
                            value={p.email}
                            maxLength={254}
                            autoComplete="off"
                            aria-invalid={personErr(i, 'email') ? 'true' : undefined}
                            aria-describedby={personErr(i, 'email') ? `${uid}-p-${i}-email-err` : undefined}
                            onChange={(e) => setPerson(i, { email: e.target.value })}
                          />
                          <FieldError id={`${uid}-p-${i}-email-err`}>{personErr(i, 'email')}</FieldError>
                        </div>
                        <div>
                          <label htmlFor={`${uid}-p-${i}-phone`}>Phone (optional)</label>
                          <input
                            id={`${uid}-p-${i}-phone`}
                            type="tel"
                            value={p.phone}
                            maxLength={40}
                            autoComplete="off"
                            aria-invalid={personErr(i, 'phone') ? 'true' : undefined}
                            aria-describedby={personErr(i, 'phone') ? `${uid}-p-${i}-phone-err` : undefined}
                            onChange={(e) => setPerson(i, { phone: e.target.value })}
                          />
                          <FieldError id={`${uid}-p-${i}-phone-err`}>{personErr(i, 'phone')}</FieldError>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <FieldError id={`${uid}-people-err`}>{shown.purchasers}</FieldError>
              <div className="cd-send-add">
                {form.people.length < MAX_PEOPLE ? (
                  <button type="button" className="secondary small" onClick={addPerson}>
                    Add a person
                  </button>
                ) : (
                  <span className="cd-hint">Up to {MAX_PEOPLE} people can sign.</span>
                )}
                {!contractId && lot && lotWritable && (
                  <label className="cd-send-inline-check">
                    <input type="checkbox" checked={saveToLotChecked} onChange={(e) => setSaveToLot(e.target.checked)} /> Also save these buyers and the model on the lot
                  </label>
                )}
              </div>
            </section>

            <section className="cd-send-sec" aria-labelledby={`${uid}-prop-h`}>
              <h3 className="cd-send-h" id={`${uid}-prop-h`}>
                {type === 'custom' ? 'Service address' : 'Property'}
              </h3>
              <p className="cd-send-intro">Printed on the agreement. It cannot change once the agreement is sent.</p>
              {type === 'custom' ? (
                <div className="cd-edit-fields">
                  <div className="is-wide">
                    <label htmlFor={fieldId('property.address')}>Street address</label>
                    <input {...fieldProps('property.address')} value={form.property.address} maxLength={200} onChange={(e) => (update((f) => ({ ...f, property: { ...f.property, address: e.target.value } })), clearField('property.address'))} />
                    <FieldError id={`${fieldId('property.address')}-err`}>{shown['property.address']}</FieldError>
                  </div>
                  <div>
                    <label htmlFor={fieldId('property.city')}>City</label>
                    <input {...fieldProps('property.city')} value={form.property.city} maxLength={100} onChange={(e) => (update((f) => ({ ...f, property: { ...f.property, city: e.target.value } })), clearField('property.city'))} />
                    <FieldError id={`${fieldId('property.city')}-err`}>{shown['property.city']}</FieldError>
                  </div>
                  <div>
                    <label htmlFor={fieldId('property.province')}>Province</label>
                    <select {...fieldProps('property.province')} value={form.property.province} onChange={(e) => update((f) => ({ ...f, property: { ...f.property, province: e.target.value } }))}>
                      {PROVINCES.map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor={fieldId('property.postalCode')}>Postal code (optional)</label>
                    <input {...fieldProps('property.postalCode')} value={form.property.postalCode} maxLength={10} autoComplete="off" onChange={(e) => (update((f) => ({ ...f, property: { ...f.property, postalCode: e.target.value } })), clearField('property.postalCode'))} />
                    <FieldError id={`${fieldId('property.postalCode')}-err`}>{shown['property.postalCode']}</FieldError>
                  </div>
                </div>
              ) : (
                <div className="cd-edit-fields">
                  <div className="is-wide">
                    <label htmlFor={fieldId('property.projectName')}>Project</label>
                    <input {...fieldProps('property.projectName')} value={form.property.projectName} maxLength={200} onChange={(e) => update((f) => ({ ...f, property: { ...f.property, projectName: e.target.value } }))} />
                  </div>
                  <div>
                    <label htmlFor={fieldId('property.model')}>Model</label>
                    <input {...fieldProps('property.model')} value={form.property.model} maxLength={200} onChange={(e) => update((f) => ({ ...f, property: { ...f.property, model: e.target.value } }))} />
                  </div>
                  <div>
                    <label htmlFor={fieldId('property.lotNumber')}>Lot</label>
                    <input {...fieldProps('property.lotNumber')} value={form.property.lotNumber} maxLength={200} onChange={(e) => update((f) => ({ ...f, property: { ...f.property, lotNumber: e.target.value } }))} />
                  </div>
                  <div className="is-wide">
                    <label htmlFor={fieldId('property.address')}>Address</label>
                    <input {...fieldProps('property.address')} value={form.property.address} maxLength={200} onChange={(e) => update((f) => ({ ...f, property: { ...f.property, address: e.target.value } }))} />
                  </div>
                  <div>
                    <label htmlFor={fieldId('property.closingDate')}>Closing date (optional)</label>
                    <input type="date" {...fieldProps('property.closingDate')} value={form.property.closingDate} onChange={(e) => (update((f) => ({ ...f, property: { ...f.property, closingDate: e.target.value } })), clearField('property.closingDate'))} />
                    <FieldError id={`${fieldId('property.closingDate')}-err`}>{shown['property.closingDate']}</FieldError>
                  </div>
                </div>
              )}
            </section>

            <section className="cd-send-sec" id={`${uid}-plans`} tabIndex={-1} aria-label="Plans to offer">
              <OfferBuilder
                value={form.offer}
                onChange={(rows) => {
                  update((f) => ({ ...f, offer: rows }));
                  setServerFields((s) => Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('offer'))));
                }}
                catalog={catalog}
                taxBps={pricing.taxBps}
                taxLabel={pricing.taxLabel}
                problems={offerServer}
                showErrors={Boolean(tried)}
                disabled={disabledAll}
                heading="Plans to offer"
              />
            </section>

            <section className="cd-send-sec" aria-labelledby={`${uid}-mode-h`}>
              <h3 className="cd-send-h" id={`${uid}-mode-h`}>
                How it is signed
              </h3>
              <div className="cd-choices" id={`${uid}-mode`} tabIndex={-1} role="radiogroup" aria-labelledby={`${uid}-mode-h`}>
                {MODES.map((m) => (
                  <Choice key={m} name={`${uid}-mode`} value={m} checked={mode === m} onChange={(v) => update((f) => ({ ...f, mode: v }))} title={MODE_META[m].title}>
                    {MODE_META[m].line}
                    {m === 'remote' && deliveryLine && (
                      <span className="cd-send-delivery">
                        <Icon name="mail" size={14} /> {deliveryLine}
                      </span>
                    )}
                  </Choice>
                ))}
              </div>
              {mode === 'remote' && (
                <label className="cd-check">
                  <input
                    type="checkbox"
                    checked={Boolean(form.details.negotiatedInPerson)}
                    onChange={(e) => update((f) => ({ ...f, details: { ...f.details, negotiatedInPerson: e.target.checked } }))}
                  />
                  <span className="cd-check-text">
                    We met the client in person to explain this agreement
                    <span className="cd-hint">Then it counts as an agreement made in person: someone from the company countersigns it and the details below are printed on it.</span>
                  </span>
                </label>
              )}
            </section>

            {direct && (
              <section className="cd-send-sec" aria-labelledby={`${uid}-sd-h`}>
                <h3 className="cd-send-h" id={`${uid}-sd-h`}>
                  Agreement details
                </h3>
                <p className="cd-send-intro">
                  The law asks for these on agreements made in person. They are printed on the agreement, so each one is needed before it is {isPaper ? 'recorded' : 'sent'}.
                </p>
                <div className="cd-edit-fields">
                  {DETAIL_FIELDS.map((d) => {
                    const field = `signingDetails.${d.key}`;
                    const hintId = d.hint ? `${fieldId(field)}-hint` : undefined;
                    const firstContact = d.key === 'solicitedBy' && contactedUsFirst(form.details);
                    const setDetail = (v) => {
                      update((f) => ({ ...f, details: { ...f.details, [d.key]: v } }));
                      clearField(field);
                    };
                    return (
                      <div key={d.key} className={WIDE_DETAILS.has(d.key) ? 'is-wide' : undefined}>
                        {!firstContact && (
                          <>
                            <label htmlFor={fieldId(field)}>{d.label}</label>
                            <input
                              id={fieldId(field)}
                              value={form.details[d.key] || ''}
                              maxLength={DETAIL_LIMITS[d.key]}
                              autoComplete="off"
                              aria-required="true"
                              aria-invalid={shown[field] ? 'true' : undefined}
                              aria-describedby={[hintId, shown[field] ? `${fieldId(field)}-err` : ''].filter(Boolean).join(' ') || undefined}
                              onChange={(e) => setDetail(e.target.value)}
                            />
                            {d.hint && (
                              <div className="cd-hint" id={hintId}>
                                {d.hint}
                              </div>
                            )}
                          </>
                        )}
                        {d.key === 'solicitedBy' && (
                          <label className="cd-check">
                            <input type="checkbox" checked={firstContact} onChange={(e) => setDetail(e.target.checked ? NOT_SOLICITED : '')} />
                            <span className="cd-check-text">
                              The client contacted us first
                              <span className="cd-hint">Nobody approached them about this service. The agreement then says “{NOT_SOLICITED}”.</span>
                            </span>
                          </label>
                        )}
                        <FieldError id={`${fieldId(field)}-err`}>{shown[field]}</FieldError>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {isPaper && (
              <section className="cd-send-sec cd-send-paper" aria-labelledby={`${uid}-paper-h`}>
                <h3 className="cd-send-h" id={`${uid}-paper-h`}>
                  The signed copy
                </h3>
                <p className="cd-send-intro">The client then gets the portal invite and, if a payment is due, the pay link.</p>
                <div className="cd-edit-fields">
                  <div className="is-wide">
                    <label htmlFor={fieldId('file')}>Signed agreement (PDF, up to 15 MB)</label>
                    <input
                      {...fieldProps('file')}
                      type="file"
                      accept="application/pdf,.pdf"
                      onChange={(e) => {
                        setPaper((p) => ({ ...p, file: (e.target.files && e.target.files[0]) || null }));
                        clearField('file');
                      }}
                    />
                    <FieldError id={`${fieldId('file')}-err`}>{shown.file}</FieldError>
                  </div>
                  <div className="is-wide">
                    <label htmlFor={fieldId('package')}>Plan the client signed for</label>
                    <select
                      {...fieldProps('package')}
                      value={planUid}
                      onChange={(e) => {
                        setPaper((p) => ({ ...p, plan: e.target.value }));
                        clearField('package');
                      }}
                    >
                      {offerRows.length !== 1 && <option value="">Choose…</option>}
                      {offerRows.map((r) => {
                        const price = offerRowPrice(r, catalog);
                        const tax = price == null ? null : taxCentsFor(price, pricing.taxBps);
                        return (
                          <option key={r._uid} value={r._uid}>
                            {offerRowName(r, catalog)}
                            {price == null ? '' : ` — ${priceLine(price, tax, pricing.taxLabel)} a month`}
                          </option>
                        );
                      })}
                    </select>
                    <FieldError id={`${fieldId('package')}-err`}>{shown.package}</FieldError>
                  </div>
                  <div>
                    <label htmlFor={fieldId('signedAt')}>Signed on</label>
                    <input type="date" {...fieldProps('signedAt')} value={paper.signedAt} max={today} onChange={(e) => (setPaper((p) => ({ ...p, signedAt: e.target.value })), clearField('signedAt'))} />
                    <FieldError id={`${fieldId('signedAt')}-err`}>{shown.signedAt}</FieldError>
                  </div>
                  <div>
                    <label htmlFor={fieldId('copyReceivedOn')}>Copy handed to the client on</label>
                    <input
                      type="date"
                      {...fieldProps('copyReceivedOn')}
                      value={paper.copyOn}
                      min={paper.signedAt || undefined}
                      max={today}
                      onChange={(e) => (setPaper((p) => ({ ...p, copyOn: e.target.value })), clearField('copyReceivedOn'))}
                    />
                    <FieldError id={`${fieldId('copyReceivedOn')}-err`}>{shown.copyReceivedOn}</FieldError>
                  </div>
                  <div className="is-wide">
                    <label className="cd-check" htmlFor={fieldId('representativeSigned')}>
                      <input
                        {...fieldProps('representativeSigned')}
                        type="checkbox"
                        checked={paper.repSigned}
                        onChange={(e) => (setPaper((p) => ({ ...p, repSigned: e.target.checked })), clearField('representativeSigned'))}
                      />
                      <span className="cd-check-text">
                        {line(form.details.concludedBy) ? `${line(form.details.concludedBy)} signed it for us` : 'Our representative signed the agreement'}
                        <span className="cd-hint">Required. The paper copy must carry the company’s signature too, from the person who completes the agreement for us.</span>
                      </span>
                    </label>
                    <FieldError id={`${fieldId('representativeSigned')}-err`}>{shown.representativeSigned}</FieldError>
                  </div>
                  <div className="is-wide">
                    <label htmlFor={`${uid}-note`}>Note (optional)</label>
                    <input id={`${uid}-note`} value={paper.note} maxLength={2000} placeholder="For example, the original is in the lot file" onChange={(e) => setPaper((p) => ({ ...p, note: e.target.value }))} />
                  </div>
                </div>
              </section>
            )}
          </fieldset>
        )}

        <div id={errId} aria-live="assertive">
          {err && <SendError err={err} manager={manager} type={type} />}
        </div>
        {form && !err && blockedReason && <BlockedNote id={`${uid}-blocked`} reason={blockedReason} manager={manager} />}
      </div>

      <div className="cd-dialog-foot cd-send-foot">
        <span className="cd-foot-note">
          {form && !isPaper && (
            <button type="button" className="cd-send-preview" onClick={preview} disabled={disabledAll}>
              <Icon name="file" size={14} />
              {busy === 'preview' ? 'Opening the preview…' : 'Preview the agreement'}
            </button>
          )}
        </span>
        <button type="button" className="secondary" onClick={onClose} disabled={Boolean(busy)}>
          Cancel
        </button>
        <button type="button" className="secondary" onClick={save} disabled={disabledAll}>
          {busy === 'save' ? 'Saving…' : 'Save draft'}
        </button>
        <button type="submit" disabled={disabledAll || primaryBlocked} aria-describedby={primaryBlocked ? `${uid}-blocked` : undefined}>
          {busyLabel[busy] || primaryLabel}
        </button>
      </div>
    </Dialog>
  );
}

// The server's refusals in plain words (the draft is kept in every case).
function SendError({ err, manager, type }) {
  if (err.code === 'agreement_not_published') {
    return (
      <Notice tone="warn">
        {type === 'custom' ? 'Agreements for custom clients use the new agreement, and it is not published yet.' : 'The new agreement is not published yet.'} Your changes are
        saved in the draft.{' '}
        {manager ? (
          <>
            Publish it in <Link to="/contracts/settings?tab=agreement">Settings → Agreement &amp; legal</Link>, then try again.
          </>
        ) : (
          'Ask a manager to publish it in Settings → Agreement & legal, then try again.'
        )}
      </Notice>
    );
  }
  if (err.code === 'not_configured') {
    return (
      <Notice tone="warn">
        DocuSign is not set up on this server, so nothing was sent. Your changes are saved in the draft. For an agreement signed on paper, choose Paper.{' '}
        {manager ? (
          <>
            The connection is in <Link to="/contracts/settings?tab=integrations">Settings → Stripe and DocuSign</Link>.
          </>
        ) : (
          'Ask a manager to connect DocuSign.'
        )}
      </Notice>
    );
  }
  if (err.code === 'docusign_consent_required') {
    return (
      <Notice tone="warn">
        DocuSign needs permission to send for us. Your changes are saved in the draft.{' '}
        {err.consentUrl ? (
          <>
            <a href={err.consentUrl} target="_blank" rel="noreferrer">
              Grant DocuSign consent
            </a>{' '}
            (opens in a new tab), then try again.
          </>
        ) : (
          'Ask a manager to grant DocuSign consent, then try again.'
        )}
      </Notice>
    );
  }
  return <Notice tone="err">{sentence(err.text)}</Notice>;
}

function BlockedNote({ id, reason, manager }) {
  if (reason === 'unpublished') {
    return (
      <p className="cd-send-blocked" id={id}>
        <Icon name="info" size={14} />
        <span>
          Agreements for custom clients use the new agreement, which is not published yet, so this one cannot be sent or recorded.{' '}
          {manager ? (
            <>
              Publish it in <Link to="/contracts/settings?tab=agreement">Settings → Agreement &amp; legal</Link>. You can save the draft now.
            </>
          ) : (
            'Ask a manager to publish it. You can save the draft now.'
          )}
        </span>
      </p>
    );
  }
  return (
    <p className="cd-send-blocked" id={id}>
      <Icon name="info" size={14} />
      <span>
        DocuSign is not set up on this server, so the agreement cannot be sent yet. You can save the draft, or choose Paper for an agreement signed on paper.
        {manager ? (
          <>
            {' '}
            The connection is in <Link to="/contracts/settings?tab=integrations">Settings → Stripe and DocuSign</Link>.
          </>
        ) : (
          ' Ask a manager to connect DocuSign.'
        )}
      </span>
    </p>
  );
}
