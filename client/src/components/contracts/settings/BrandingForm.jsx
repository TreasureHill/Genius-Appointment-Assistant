import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api';
import { ShieldIcon } from '../LotContractCard.jsx';
import { ConfirmPanel, EMAIL_RE, Field, HEX_RE, Help, Msg, Problems, SaveBar, Section, errDetail as errText, useReportDirty } from './shared.jsx';

// Monitoring → Settings → Branding. Company identity used by every PDF
// (header, footer, cover band), every contract email (header line, footer,
// button colour) and the homeowner portal. PATCH /api/settings/alarm/brand;
// the logo goes through POST / DELETE /api/settings/alarm/brand/logo.
// The agreement prints the legal name, address, phone, email and the
// monitoring centre (name, phone and, when set, its certification): changing
// one of them clears the "These details are correct" confirmation in
// Agreement & legal (server).
//
// Every PDF and email header puts the logo on the dark colour. A
// see-through logo with dark lettering gets a white plate there (server:
// templateDefaults.logoNeedsPlate); the preview applies the same rule.

const FIELDS = [
  'companyName',
  'legalName',
  'tagline',
  'monitoringCentreName',
  'monitoringCentrePhone',
  'monitoringCentrePhoneDigits',
  'monitoringCentreCertification',
  'officeHours',
  'phone',
  'phoneDigits',
  'email',
  'website',
  'address',
  'emergencyNumber',
  'primaryColor',
  'darkColor',
  'emailFromName',
  'portalTitle',
];
// What the agreement prints (routes/settings.js LEGAL_BRAND_FIELDS + the certification).
const LEGAL_FIELDS = ['legalName', 'address', 'phone', 'email', 'monitoringCentreName', 'monitoringCentrePhone', 'monitoringCentreCertification'];
const MAX_LOGO = 2 * 1024 * 1024;

function fromAlarm(alarm) {
  const b = (alarm && alarm.brand) || {};
  return Object.fromEntries(FIELDS.map((k) => [k, b[k] == null ? '' : String(b[k])]));
}

// Keypad digits for a vanity number: "1-844-555-HOME (4663)" → 18445554663.
// Anything in parentheses is a repeat of the letters, so it is dropped first.
const KEYPAD = { a: 2, b: 2, c: 2, d: 3, e: 3, f: 3, g: 4, h: 4, i: 4, j: 5, k: 5, l: 5, m: 6, n: 6, o: 6, p: 7, q: 7, r: 7, s: 7, t: 8, u: 8, v: 8, w: 9, x: 9, y: 9, z: 9 };
export function phoneToDigits(phone) {
  const noParens = String(phone || '').replace(/\([^)]*\)/g, '');
  const mapped = noParens
    .toLowerCase()
    .split('')
    .map((ch) => (/[0-9]/.test(ch) ? ch : KEYPAD[ch] != null ? String(KEYPAD[ch]) : ''))
    .join('');
  if (mapped.length >= 10) return mapped;
  return String(phone || '').replace(/\D/g, '');
}

// ---- The logo on the dark colour (same rule as the server) ----------------

const INK_BUCKETS = 64;
const channel = (v) => {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
function hexLuminance(hex) {
  const h = String(hex || '').replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) || 0);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
// Black or white text on a colour (server templateDefaults.textOn).
const textOn = (hex) => (hexLuminance(hex) > 0.4 ? '#111111' : '#FFFFFF');
const contrast = (a, b) => {
  const [x, y] = [hexLuminance(a), hexLuminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
function mixHex(a, b, t) {
  const rgb = (hex) => [0, 2, 4].map((i) => parseInt(String(hex).replace('#', '').slice(i, i + 2), 16) || 0);
  const [x, y] = [rgb(a), rgb(b)];
  return `#${x.map((v, i) => Math.round(v * (1 - t) + y[i] * t).toString(16).padStart(2, '0')).join('')}`;
}
// The primary as PDFs print it on the dark colour (server templateDefaults.accentOn).
function accentOn(color, bg) {
  if (contrast(color, bg) >= 4.5) return color;
  const toward = textOn(bg) === '#FFFFFF' ? '#FFFFFF' : '#000000';
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const m = mixHex(color, toward, t);
    if (contrast(m, bg) >= 4.5) return m;
  }
  return toward;
}

// { clear, ink } of the logo: the share of see-through pixels and the
// luminance histogram of the visible ones (null until loaded, or when the
// image cannot be read).
function useLogoInk(src) {
  const [profile, setProfile] = useState(null);
  useEffect(() => {
    let live = true;
    setProfile(null);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, 200 / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const cx = canvas.getContext('2d', { willReadFrequently: true });
        cx.drawImage(img, 0, 0, w, h);
        const px = cx.getImageData(0, 0, w, h).data;
        const ink = new Array(INK_BUCKETS).fill(0);
        let visible = 0;
        for (let i = 0; i < px.length; i += 4) {
          if (px[i + 3] < 128) continue;
          visible += 1;
          const l = 0.2126 * channel(px[i]) + 0.7152 * channel(px[i + 1]) + 0.0722 * channel(px[i + 2]);
          ink[Math.min(INK_BUCKETS - 1, Math.floor(l * INK_BUCKETS))] += 1;
        }
        const seen = px.length / 4;
        if (live) setProfile(visible ? { clear: (seen - visible) / seen, ink: ink.map((n) => n / visible) } : null);
      } catch {
        if (live) setProfile(null);
      }
    };
    img.onerror = () => live && setProfile(null);
    img.src = src;
    return () => {
      live = false;
    };
  }, [src]);
  return profile;
}

function faintShare(profile, hex) {
  const bg = hexLuminance(hex);
  return profile.ink.reduce((sum, n, i) => {
    const l = (i + 0.5) / INK_BUCKETS;
    return (Math.max(l, bg) + 0.05) / (Math.min(l, bg) + 0.05) < 2 ? sum + n : sum;
  }, 0);
}

function needsPlate(profile, dark) {
  if (!profile || !(profile.clear > 0.02)) return false;
  const onBand = faintShare(profile, dark);
  return onBand >= 0.25 && faintShare(profile, '#FFFFFF') < onBand;
}

function ColorField({ id, label, value, onChange, help }) {
  const valid = HEX_RE.test(value);
  return (
    <Field label={label} htmlFor={id} help={help}>
      <div className="cts-color">
        <input type="color" value={valid ? value : '#000000'} onChange={(e) => onChange(e.target.value.toUpperCase())} aria-label={`${label} picker`} />
        <input id={id} type="text" value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder="#F5A800" maxLength={7} style={{ borderColor: value && !valid ? 'var(--danger)' : undefined }} aria-invalid={value && !valid ? true : undefined} />
      </div>
    </Field>
  );
}

export default function BrandingForm({ alarm = {}, onSaved, onDirty }) {
  const [form, setForm] = useState(() => fromAlarm(alarm));
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [logoMsg, setLogoMsg] = useState('');
  const [logoV, setLogoV] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const justSaved = useRef(false);
  const fileRef = useRef(null);

  const baseline = useMemo(() => JSON.stringify(fromAlarm(alarm)), [alarm]);
  const dirty = JSON.stringify(form) !== baseline;
  useReportDirty(onDirty, dirty);

  // After our own save the page reloads /api/settings; take the server's
  // normalised copy (trimmed, lower-cased email…) as the new form state.
  useEffect(() => {
    if (justSaved.current) {
      justSaved.current = false;
      setForm(fromAlarm(alarm));
    }
  }, [alarm]);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: typeof e === 'string' ? e : e.target.value }));

  const problems = useMemo(() => {
    const out = [];
    if (!form.companyName.trim()) out.push('Company name is required.');
    if (form.email && !EMAIL_RE.test(form.email.trim())) out.push('The contact email is not a valid address.');
    if (form.phoneDigits && !/^\d{7,15}$/.test(form.phoneDigits.trim())) out.push('Phone digits must be 7 to 15 digits (no spaces or dashes).');
    if (form.monitoringCentrePhoneDigits && !/^\d{7,15}$/.test(form.monitoringCentrePhoneDigits.trim())) out.push('Monitoring centre phone digits must be 7 to 15 digits (no spaces or dashes).');
    for (const k of ['primaryColor', 'darkColor']) if (form[k] && !HEX_RE.test(form[k])) out.push(`${k === 'primaryColor' ? 'Primary' : 'Dark'} colour must be a hex value like #F5A800.`);
    if (form.emergencyNumber && !/^[\d\s+()-]{3,20}$/.test(form.emergencyNumber)) out.push('Emergency number should be digits (911, 1-800-…).');
    if (/\s/.test(form.website.trim())) out.push('Website must not contain spaces.');
    return out;
  }, [form]);

  async function save() {
    if (problems.length) return setMsg(`Error: ${problems[0]}`);
    setBusy('save');
    setMsg('');
    try {
      const body = Object.fromEntries(FIELDS.map((k) => [k, String(form[k] || '').trim()]));
      if (!body.phoneDigits && body.phone) body.phoneDigits = phoneToDigits(body.phone);
      if (!body.monitoringCentrePhoneDigits && body.monitoringCentrePhone) body.monitoringCentrePhoneDigits = phoneToDigits(body.monitoringCentrePhone);
      await api.patch('/api/settings/alarm/brand', body);
      justSaved.current = true;
      setMsg(legalChanged ? 'Saved. The agreement details changed, so confirm them again in Agreement & legal.' : 'Saved. New documents and emails use this branding from now on.');
      onSaved && onSaved();
    } catch (e) {
      setMsg(`Error: ${errText(e)}`);
    } finally {
      setBusy('');
    }
  }

  async function upload(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!/^image\/(png|jpeg|svg\+xml)$/.test(file.type)) return setLogoMsg('Error: Use a PNG, JPEG or SVG file.');
    if (file.size > MAX_LOGO) return setLogoMsg('Error: The logo must be 2 MB or smaller.');
    setBusy('logo');
    setLogoMsg('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      await api.upload('/api/settings/alarm/brand/logo', fd);
      setLogoV((v) => v + 1);
      setLogoMsg('Logo uploaded.');
      onSaved && onSaved();
    } catch (err) {
      setLogoMsg(`Error: ${errText(err)}`);
    } finally {
      setBusy('');
    }
  }

  async function removeLogo() {
    setBusy('logo');
    setLogoMsg('');
    try {
      await api.del('/api/settings/alarm/brand/logo');
      setLogoV((v) => v + 1);
      setConfirmRemove(false);
      setLogoMsg('Back to the built-in logo.');
      onSaved && onSaved();
    } catch (err) {
      setLogoMsg(`Error: ${errText(err)}`);
    } finally {
      setBusy('');
    }
  }

  // A sample account number in the owner's format (prefix and digits from
  // Settings), like the template previews: number 42 of the sequence.
  const accountDigits = Number.isInteger(Number(alarm.accountDigits)) && Number(alarm.accountDigits) >= 1 ? Math.min(Number(alarm.accountDigits), 12) : 5;
  const sampleAccount = `${String(alarm.accountPrefix || 'AK').trim().toUpperCase() || 'AK'}${String(42).padStart(accountDigits, '0')}`;
  const logoBase = alarm.logoUrl || '/api/brand/logo';
  const logoSrc = `${logoBase}${logoBase.includes('?') ? '&' : '?'}v=${logoV}`;
  const logoInk = useLogoInk(logoSrc);
  const customLogo = alarm.logoCustom != null ? Boolean(alarm.logoCustom) : Boolean(alarm.brand && alarm.brand.logoAsset);
  const defaults = alarm.brandDefaults || null;
  const saved = fromAlarm(alarm);
  const legalChanged = LEGAL_FIELDS.some((k) => String(form[k] || '').trim() !== String(saved[k] || '').trim());
  // Blank fields fall back to the built-in defaults, so a company name of
  // your own with the default legal name (or the other way round) would print
  // another company's name on the agreement.
  const same = (k) => defaults && String(form[k] || '').trim() === String(defaults[k] || '').trim();
  const halfNamed = !defaults ? '' : !same('companyName') && same('legalName') ? 'company' : same('companyName') && !same('legalName') ? 'legal' : '';
  const primary = HEX_RE.test(form.primaryColor) ? form.primaryColor : '#F5A800';
  const dark = HEX_RE.test(form.darkColor) ? form.darkColor : '#0B0B0B';
  const previewVars = { '--cts-primary': primary, '--cts-dark': dark, '--cts-on-dark': textOn(dark), '--cts-primary-on-dark': accentOn(primary, dark) };
  const plate = needsPlate(logoInk, dark);
  const bandLogo = (
    <span className={`cts-band-logo${plate ? ' is-plated' : ''}`}>
      <img src={logoSrc} alt="" />
    </span>
  );
  const footerLine = [form.companyName, form.phone, form.email, form.website].map((s) => String(s || '').trim()).filter(Boolean).join(' · ');

  return (
    <div className="card">
      <div className="ct-head">
        <h2>
          <ShieldIcon /> Branding
        </h2>
        <div style={{ flex: 1 }} />
        {customLogo ? <span className="badge ok">custom logo</span> : <span className="badge pending">built-in logo</span>}
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        Who the monitoring documents and emails come from. Every PDF, every contract email and the homeowner portal use these details. Genius
        Appointments is not affected.
      </p>
      {halfNamed && (
        <div className="cts-note warn" role="status">
          {halfNamed === 'company' ? (
            <>
              <strong>Only the company name is your own.</strong> The agreement still prints the legal name “{defaults.legalName}”. Enter your company’s
              legal name below.
            </>
          ) : (
            <>
              <strong>Only the legal name is your own.</strong> Documents, emails and the portal still show the company name “{defaults.companyName}”.
              Enter the name your clients know you by.
            </>
          )}
        </div>
      )}

      <div className="cts-brand-grid">
        <div>
          <Section title="Company">
            <div className="cts-grid">
              <Field label="Company name" htmlFor="br-companyName" help="The name clients know you by. Shown on PDFs, emails and the portal.">
                <input id="br-companyName" value={form.companyName} onChange={set('companyName')} placeholder="Example Home Security" maxLength={120} />
              </Field>
              <Field label="Legal name" htmlFor="br-legalName" help="The registered business name. The agreement is made with this name.">
                <input id="br-legalName" value={form.legalName} onChange={set('legalName')} placeholder="Example Home Security Inc." maxLength={120} />
              </Field>
              <Field label="Tagline" htmlFor="br-tagline" help="A short slogan. The standard documents do not print it; add {{brand.tagline}} to a template to use it.">
                <input id="br-tagline" value={form.tagline} onChange={set('tagline')} placeholder="Professional alarm monitoring" maxLength={120} />
              </Field>
            </div>
          </Section>

          <Section title="Monitoring centre" hint="Who answers the alarms. The agreement names the centre, and the code sheet and welcome packet print its number.">
            <div className="cts-grid">
              <Field label="Monitoring centre name" htmlFor="br-monitoringCentreName">
                <input id="br-monitoringCentreName" value={form.monitoringCentreName} onChange={set('monitoringCentreName')} placeholder="Example Monitoring Centre" maxLength={120} />
              </Field>
              <Field label="24/7 phone (as printed)" htmlFor="br-monitoringCentrePhone" help="Blank uses the company phone wherever a number must be printed.">
                <input id="br-monitoringCentrePhone" value={form.monitoringCentrePhone} onChange={set('monitoringCentrePhone')} placeholder="416-555-0100" maxLength={120} />
              </Field>
              <Field label="24/7 phone digits (tap to call)" htmlFor="br-monitoringCentrePhoneDigits" help="Digits only. Blank is worked out from the phone when you save.">
                <div className="cts-inline" style={{ flexWrap: 'nowrap' }}>
                  <input id="br-monitoringCentrePhoneDigits" value={form.monitoringCentrePhoneDigits} onChange={set('monitoringCentrePhoneDigits')} placeholder="14165550100" inputMode="numeric" />
                  <button type="button" className="secondary small" onClick={() => setForm((f) => ({ ...f, monitoringCentrePhoneDigits: phoneToDigits(f.monitoringCentrePhone) }))} disabled={!form.monitoringCentrePhone} title="Turn the printed number into digits">
                    Fill in
                  </button>
                </div>
              </Field>
              <Field label="Office hours" htmlFor="br-officeHours" help="For questions about the account (not alarms). Shown on the portal contact card and in email footers.">
                <input id="br-officeHours" value={form.officeHours} onChange={set('officeHours')} placeholder="Monday to Friday, 9 a.m. to 5 p.m." maxLength={120} />
              </Field>
              <Field
                label="Certification (only if true)"
                htmlFor="br-monitoringCentreCertification"
                wide
                help="Completes “The monitoring centre is …” in the agreement, with a note that a listing is not a government or police approval. Leave it blank unless the centre holds this listing: the agreement then says nothing about certification."
              >
                <input
                  id="br-monitoringCentreCertification"
                  value={form.monitoringCentreCertification}
                  onChange={set('monitoringCentreCertification')}
                  placeholder="listed by ULC for residential intrusion alarm monitoring under CAN/ULC-S301"
                  maxLength={200}
                />
              </Field>
            </div>
          </Section>

          <Section title="Contact">
            <div className="cts-grid">
              <Field label="Phone (as printed)" htmlFor="br-phone" help="A number with letters is fine, like 1-800-555-SAFE.">
                <input id="br-phone" value={form.phone} onChange={set('phone')} placeholder="416-555-0100" />
              </Field>
              <Field label="Phone digits (tap to call)" htmlFor="br-phoneDigits" help="Digits only, used for tap-to-call links. Blank is worked out from the phone when you save.">
                <div className="cts-inline" style={{ flexWrap: 'nowrap' }}>
                  <input id="br-phoneDigits" value={form.phoneDigits} onChange={set('phoneDigits')} placeholder="14165550100" inputMode="numeric" />
                  <button type="button" className="secondary small" onClick={() => setForm((f) => ({ ...f, phoneDigits: phoneToDigits(f.phone) }))} disabled={!form.phone} title="Turn the printed number (letters too) into digits">
                    Fill in
                  </button>
                </div>
              </Field>
              <Field label="Email" htmlFor="br-email" help="Support address printed on documents and in email footers.">
                <input id="br-email" type="email" value={form.email} onChange={set('email')} placeholder="info@example.com" />
              </Field>
              <Field label="Website" htmlFor="br-website">
                <input id="br-website" value={form.website} onChange={set('website')} placeholder="example.com" maxLength={120} />
              </Field>
              <Field label="Emergency number" htmlFor="br-emergencyNumber" help="The emergency bar on the code sheet (“In an emergency call 911”).">
                <input id="br-emergencyNumber" value={form.emergencyNumber} onChange={set('emergencyNumber')} placeholder="911" style={{ maxWidth: 200 }} />
              </Field>
              <Field label="Business address" htmlFor="br-address" wide help="One line, up to 200 characters. The agreement needs it; it is also printed in the PDF footer.">
                <input id="br-address" value={form.address} onChange={set('address')} placeholder="1 Example Lane, Suite 4, Toronto ON M5V 0A1" maxLength={200} />
              </Field>
            </div>
          </Section>

          <Section title="Colours and names">
            <div className="cts-grid">
              <ColorField id="br-primaryColor" label="Primary colour" value={form.primaryColor} onChange={(v) => setForm((f) => ({ ...f, primaryColor: v }))} help="Rules, bullets, callouts and the email button." />
              <ColorField id="br-darkColor" label="Dark colour" value={form.darkColor} onChange={(v) => setForm((f) => ({ ...f, darkColor: v }))} help="Cover band, headings and the portal bar." />
              <Field label="Email sender name" htmlFor="br-emailFromName" help="The From name homeowners see on Alarm Monitoring emails (sent through Resend). Blank = the name in RESEND_FROM, else the company name.">
                <input id="br-emailFromName" value={form.emailFromName} onChange={set('emailFromName')} placeholder="Example Home Security" />
              </Field>
              <Field label="Portal title" htmlFor="br-portalTitle" help="Heading of the homeowner portal and its login page.">
                <input id="br-portalTitle" value={form.portalTitle} onChange={set('portalTitle')} placeholder="Homeowner portal" />
              </Field>
            </div>
          </Section>

          <Section
            title="Logo"
            hint="A wide PNG or JPEG up to 2 MB, ideally on a transparent background. PDFs and emails show it on your dark colour (up to about 2 inches wide in page headers, 4½ inches on a cover page). A dark logo gets a white plate there automatically: check the preview. An SVG shows in the portal only, so PDFs and emails need a PNG or JPEG."
          >
            <div className="cts-logo">
              <div className="cts-logo-box">
                <img src={logoSrc} alt={`${form.companyName || 'Company'} logo`} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
                <label className="cts-file-btn" style={{ margin: 0 }}>
                  <input ref={fileRef} className="cts-file" type="file" accept="image/png,image/jpeg,image/svg+xml" onChange={upload} disabled={busy === 'logo'} />
                  <span className="btn-link" style={{ cursor: busy === 'logo' ? 'wait' : 'pointer' }}>
                    {busy === 'logo' ? 'Uploading…' : customLogo ? 'Replace logo' : 'Upload logo'}
                  </span>
                </label>
                {customLogo && !confirmRemove && (
                  <button type="button" className="secondary small" onClick={() => setConfirmRemove(true)} disabled={busy === 'logo'}>
                    Remove logo
                  </button>
                )}
                <Help>{customLogo ? 'Your logo is stored with the settings.' : 'Using the built-in logo.'}</Help>
                <Msg msg={logoMsg} />
              </div>
            </div>
            {confirmRemove && <ConfirmPanel text="Remove your logo? Documents and emails go back to the built-in logo." confirmLabel="Remove logo" danger busy={busy === 'logo'} onConfirm={removeLogo} onCancel={() => setConfirmRemove(false)} />}
          </Section>
        </div>

        <aside aria-label="Branding preview" style={previewVars}>
          <h3 style={{ margin: '6px 0 6px' }}>Live preview</h3>
          <div className="cts-preview">
            <div className="cts-preview-cap">PDF header and footer</div>
            <div className="cts-doc-head">
              {bandLogo}
              <div className="cts-doc-note">
                <div className="cts-doc-title">Code sheet</div>
                <div className="cts-doc-sub">Account {sampleAccount}</div>
              </div>
            </div>
            <div style={{ padding: '10px 18px', fontFamily: 'Helvetica, Arial, sans-serif', fontSize: 12, color: '#374151' }}>
              <div style={{ fontWeight: 700, color: dark, borderBottom: `2px solid ${primary}`, display: 'inline-block', paddingBottom: 2, marginBottom: 6 }}>Your monitoring account</div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <span style={{ width: 7, height: 7, background: primary, display: 'inline-block' }} />
                Monitored by {form.monitoringCentreName || 'the monitoring centre'}
              </div>
            </div>
            <div className="cts-doc-foot">
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{footerLine || 'Company · phone · email · website'}</span>
              <span>Page 1 of 3</span>
            </div>
          </div>

          <div className="cts-preview">
            <div className="cts-preview-cap">Email</div>
            <div className="cts-email-band">{bandLogo}</div>
            <div className="cts-email-mock">
              <p>Hi Jane,</p>
              <p>Your monitoring agreement is signed. The next step is to set up your monthly payment.</p>
              <p>
                <span className="cts-email-btn">Set up your monthly payment</span>
              </p>
              <div className="cts-email-foot">
                {footerLine || 'Company · phone · email · website'}
                {form.emailFromName ? (
                  <div style={{ marginTop: 4 }}>
                    From: <strong>{form.emailFromName}</strong>
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          <div className="cts-preview">
            <div className="cts-preview-cap">Homeowner portal</div>
            <div className="cts-portal-bar">
              <img src={logoSrc} alt="" />
              <i aria-hidden="true" />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{form.portalTitle || 'Homeowner portal'}</span>
            </div>
            <div style={{ padding: '10px 16px', fontSize: 12.5, color: 'var(--text-soft)' }}>
              Need help? {form.phone || 'phone'} · {form.email || 'email'}
              {form.officeHours ? <div style={{ marginTop: 2 }}>{form.officeHours}</div> : null}
              <div style={{ marginTop: 2 }}>Alarm emergency line: {form.monitoringCentrePhone || form.phone || 'phone'}</div>
            </div>
          </div>
        </aside>
      </div>

      {dirty && legalChanged && alarm.legal && alarm.legal.confirmed && (
        <Help style={{ marginTop: 16 }}>Saving changes details the agreement prints, so you will need to confirm them again in Agreement & legal.</Help>
      )}
      <Problems list={problems} dirty={dirty} />
      <SaveBar busy={busy === 'save'} dirty={dirty} msg={msg} onSave={save} saveLabel="Save branding" disabled={problems.length > 0}>
        {dirty && (
          <button type="button" className="secondary" onClick={() => setForm(fromAlarm(alarm))} disabled={!!busy}>
            Discard changes
          </button>
        )}
        {defaults && (
          <button type="button" className="secondary" onClick={() => setForm(fromAlarm({ brand: defaults }))} disabled={!!busy} title="Fill the form with the built-in defaults. Nothing is saved until you click Save.">
            Fill in the defaults
          </button>
        )}
      </SaveBar>
    </div>
  );
}
