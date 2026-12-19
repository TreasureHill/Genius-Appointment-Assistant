import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBlocker, useLocation, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useTimezone } from '../timezone.jsx';
import { GuardedLink } from '../components/Access.jsx';
import MonitoringNav from '../components/contracts/MonitoringNav.jsx';
import { DocuSignCard, StripeCard } from '../components/contracts/SettingsCards.jsx';
import { errText } from '../components/contracts/fmt.js';
import BrandingForm from '../components/contracts/settings/BrandingForm.jsx';
import PackagesForm from '../components/contracts/settings/PackagesForm.jsx';
import RemindersForm from '../components/contracts/settings/RemindersForm.jsx';
import InstallDefaultsForm from '../components/contracts/settings/InstallDefaultsForm.jsx';
import EmailProviderCard from '../components/contracts/settings/EmailProviderCard.jsx';
import TemplateList from '../components/contracts/settings/TemplateList.jsx';
import TemplateEditor from '../components/contracts/settings/TemplateEditor.jsx';
import WebhookLog from '../components/contracts/settings/WebhookLog.jsx';
import AgreementLegalCard from '../components/contracts/settings/AgreementLegalCard.jsx';
import MonitoringSetupCard from '../components/contracts/settings/MonitoringSetupCard.jsx';
import SigningCard from '../components/contracts/settings/SigningCard.jsx';
import { useBeforeUnload } from '../components/contracts/settings/shared.jsx';
import '../components/contracts/ct-admin.css';
import '../components/contracts/settings/ct-settings.css';

// Alarm Monitoring settings (/contracts/settings, monitoring managers):
// everything configurable about the alarm monitoring product, in tabs synced
// to ?tab=. GET /api/settings feeds every form; each form PATCHes its own
// slice and calls `reload`. Email is Resend only (no provider choice): the
// Genius Appointments settings (schedule, SMTP, Aria) are a separate page.
// Forms report unsaved changes; while there are any, a tab switch and leaving
// the page inside the app (a link, the menu, Back) ask before discarding them
// (useBlocker, which needs the data router in main.jsx), and the browser
// warns before the page is closed or reloaded.

const TAB_GROUPS = [
  {
    group: 'Company and plans',
    items: [
      { key: 'branding', label: 'Branding', icon: 'brand' },
      { key: 'packages', label: 'Plans and pricing', icon: 'tag' },
      { key: 'agreement', label: 'Agreement & legal', icon: 'scale' },
    ],
  },
  {
    group: 'Client journey',
    items: [
      { key: 'signing', label: 'Signing', icon: 'pen' },
      { key: 'setup', label: 'Monitoring setup', icon: 'shield' },
      { key: 'reminders', label: 'Reminders & email hours', icon: 'bell' },
      { key: 'install', label: 'Installation defaults', icon: 'panel' },
    ],
  },
  {
    group: 'Content',
    items: [{ key: 'templates', label: 'Emails and documents', icon: 'doc' }],
  },
  {
    group: 'Connections',
    items: [
      { key: 'email', label: 'Email (Resend)', icon: 'send' },
      { key: 'integrations', label: 'Stripe and DocuSign', icon: 'plug' },
      { key: 'webhooks', label: 'Webhook log', icon: 'activity' },
    ],
  },
];
const TABS = TAB_GROUPS.flatMap((g) => g.items);
const TAB_KEYS = TABS.map((t) => t.key);
const DEFAULT_TAB = 'branding';
// Older links (and bookmarks) to the two template tabs open the merged one.
const TAB_ALIASES = { 'email-templates': 'templates', 'document-templates': 'templates' };
const resolveTab = (t) => {
  const key = TAB_ALIASES[t] || t;
  return TAB_KEYS.includes(key) ? key : DEFAULT_TAB;
};
const tabOf = (search) => resolveTab(new URLSearchParams(search || '').get('tab') || '');
const templateOf = (search) => new URLSearchParams(search || '').get('template') || '';

// "Unsaved changes" before a blocked navigation (useBlocker): to another tab,
// out of a template (Back), or off the page. Escape keeps editing, Tab stays
// on the two buttons, and the focus goes back where it was when the dialog
// closes and nothing else took it.
function DiscardDialog({ labels, question, confirmLabel, onDiscard, onKeep }) {
  const [returnTo] = useState(() => (typeof document !== 'undefined' ? document.activeElement : null));
  const cardRef = useRef(null);
  useEffect(() => {
    const h = (e) => {
      if (e.key === 'Escape') onKeep();
      else if (e.key === 'Tab' && cardRef.current) {
        const els = [...cardRef.current.querySelectorAll('button:not(:disabled)')];
        if (!els.length) return;
        const first = els[0];
        const last = els[els.length - 1];
        const a = document.activeElement;
        const wrapTo = !cardRef.current.contains(a) ? (e.shiftKey ? last : first) : e.shiftKey && a === first ? last : !e.shiftKey && a === last ? first : null;
        if (wrapTo) {
          e.preventDefault();
          wrapTo.focus();
        }
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onKeep]);
  useEffect(
    () => () => {
      const a = document.activeElement;
      if (returnTo && returnTo.isConnected && typeof returnTo.focus === 'function' && (!a || a === document.body)) returnTo.focus();
    },
    [returnTo]
  );
  return (
    <div className="modal-overlay" onClick={onKeep}>
      <div ref={cardRef} className="card cts-modal" role="dialog" aria-modal="true" aria-labelledby="cts-discard-title" aria-describedby="cts-discard-text" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 480 }}>
        <div className="ct-head">
          <h2 id="cts-discard-title">Unsaved changes</h2>
        </div>
        <p id="cts-discard-text" style={{ margin: '4px 0 0', fontSize: 13.5 }}>
          You have unsaved changes in <strong>{labels.join(', ') || 'this tab'}</strong>. {question}
        </p>
        <div className="ct-actions">
          <button type="button" className="danger" onClick={onDiscard} autoFocus>
            {confirmLabel}
          </button>
          <button type="button" className="secondary" onClick={onKeep}>
            Keep editing
          </button>
        </div>
      </div>
    </div>
  );
}

function TabIcon({ name }) {
  const paths = {
    brand: (
      <>
        <path d="M12 3a9 9 0 1 0 0 18c1.2 0 2-.9 2-2 0-.6-.2-1-.5-1.4-.3-.4-.5-.8-.5-1.3 0-1 .9-1.8 2-1.8H16a5 5 0 0 0 5-5c0-3.6-4-6.5-9-6.5z" />
        <circle cx="7.5" cy="11" r="1.1" />
        <circle cx="10.5" cy="7.5" r="1.1" />
        <circle cx="15" cy="7.5" r="1.1" />
      </>
    ),
    tag: (
      <>
        <path d="M20.6 13.4L13.4 20.6a2 2 0 0 1-2.8 0L3 13V4a1 1 0 0 1 1-1h9l7.6 7.6a2 2 0 0 1 0 2.8z" />
        <circle cx="7.5" cy="7.5" r="1.3" />
      </>
    ),
    bell: (
      <>
        <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" />
        <path d="M10 20a2 2 0 0 0 4 0" />
      </>
    ),
    panel: (
      <>
        <rect x="4" y="3" width="16" height="18" rx="2" />
        <path d="M8 8h8M8 12h8M8 16h4" />
      </>
    ),
    mail: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="M3 7l9 6 9-6" />
      </>
    ),
    doc: (
      <>
        <path d="M7 3h7l5 5v13H7z" />
        <path d="M14 3v5h5M10 13h5M10 17h5" />
      </>
    ),
    send: (
      <>
        <path d="M22 2L11 13" />
        <path d="M22 2l-7 20-4-9-9-4z" />
      </>
    ),
    plug: (
      <>
        <path d="M9 2v5M15 2v5M7 7h10v4a5 5 0 0 1-10 0z" />
        <path d="M12 16v6" />
      </>
    ),
    activity: <path d="M3 12h4l3 8 4-16 3 8h4" />,
    scale: (
      <>
        <path d="M12 3v18M7 21h10M5 7h14" />
        <path d="M5 7l-3 6a3 3 0 0 0 6 0zM19 7l-3 6a3 3 0 0 0 6 0z" />
      </>
    ),
    pen: (
      <>
        <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z" />
        <path d="M13.5 6.5l4 4" />
      </>
    ),
    shield: (
      <>
        <path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6z" />
        <path d="M9 12l2 2 4-4" />
      </>
    ),
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name] || null}
    </svg>
  );
}

// True while `query` matches (the tab rail turns horizontal at ≤ 900 px, see
// ct-settings.css); false where matchMedia is missing (server render, tests).
function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(query);
    const onChange = (e) => setMatches(e.matches);
    setMatches(mq.matches);
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else mq.addListener(onChange);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', onChange);
      else mq.removeListener(onChange);
    };
  }, [query]);
  return matches;
}

export default function MonitoringSettings() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { pathname } = useLocation();
  const { timezone: tz } = useTimezone();
  const narrow = useMediaQuery('(max-width: 900px)');
  const [settings, setSettings] = useState(null);
  const [err, setErr] = useState('');
  const [dirty, setDirty] = useState({});
  const tabRefs = useRef({});

  const tab = resolveTab(searchParams.get('tab') || '');
  const templateKey = searchParams.get('template') || '';
  // An open template editor takes the full width (no section rail).
  const focusEditor = tab === 'templates' && Boolean(templateKey);
  const asRegion = narrow || focusEditor;

  // Resolves true once the settings are read, false when that failed.
  const load = useCallback(
    () =>
      api
        .get('/api/settings')
        .then((s) => {
          setSettings(s || {});
          setErr('');
          return true;
        })
        .catch((e) => {
          setErr(errText(e));
          return false;
        }),
    []
  );
  useEffect(() => {
    load();
  }, [load]);

  const anyDirty = Object.values(dirty).some(Boolean);
  useBeforeUnload(anyDirty);
  // In-app navigation while anything is unsaved: another page (a link, the
  // menu, the module switcher, Back), another tab (also a link to
  // /contracts/settings, which opens the first tab), or Back / Forward into or
  // out of a template editor (the editor's own ← button asks itself).
  const shouldBlock = useCallback(
    ({ currentLocation: from, nextLocation: to, historyAction }) => {
      if (!anyDirty) return false;
      if (from.pathname !== to.pathname) return true;
      if (tabOf(from.search) !== tabOf(to.search)) return true;
      return historyAction === 'POP' && templateOf(from.search) !== templateOf(to.search);
    },
    [anyDirty]
  );
  const blocker = useBlocker(shouldBlock);
  const blocked = blocker.state === 'blocked' ? blocker.location : null;
  // What the blocked navigation would do: 'page' (leave), 'tab' or 'template'.
  const blockedKind = !blocked ? '' : blocked.pathname !== pathname ? 'page' : tabOf(blocked.search) !== tab ? 'tab' : 'template';

  const markDirty = useCallback((key, v) => {
    setDirty((d) => (Boolean(d[key]) === Boolean(v) ? d : { ...d, [key]: Boolean(v) }));
  }, []);
  // One stable callback per tab so the forms' effects do not re-run.
  const dirtyFor = useMemo(() => Object.fromEntries(TAB_KEYS.map((k) => [k, (v) => markDirty(k, v)])), [markDirty]);

  // Tab switches replace the history entry (like the other monitoring
  // filters) so Back does not replay every click.
  function go(next, extra = {}) {
    const p = new URLSearchParams(searchParams);
    p.set('tab', next);
    p.delete('template');
    p.delete('status');
    for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
    setSearchParams(p, { replace: true });
  }
  // Cards link to other sections ("Edit in Branding", "Edit the agreement
  // template"); with unsaved changes the blocker asks first.
  const navigate = (next, extra) => {
    go(next, extra);
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') window.scrollTo({ top: 0 });
  };
  // With unsaved changes the blocker stops the switch and asks first.
  function selectTab(next) {
    if (next === tab) return;
    go(next);
  }
  const keepEditing = useCallback(() => blocker.reset && blocker.reset(), [blocker]);
  function discardAndGo() {
    const to = blocked;
    const kind = blockedKind;
    setDirty({});
    if (blocker.proceed) blocker.proceed();
    // A tab switch: focus the tab now shown (the dialog had the focus).
    if (to && kind === 'tab') {
      const el = tabRefs.current[tabOf(to.search)];
      if (el) el.focus();
    }
  }
  // Opening an editor is a step into a sub-view (Back returns to the list);
  // closing it replaces, so the list is not stacked twice.
  function openTemplate(key) {
    const p = new URLSearchParams(searchParams);
    if (key) p.set('template', key);
    else p.delete('template');
    setSearchParams(p, { replace: !key });
  }

  // Arrow keys move between tabs (roving focus).
  function onTabKey(e) {
    const i = TAB_KEYS.indexOf(tab);
    let j = null;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') j = (i + 1) % TAB_KEYS.length;
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') j = (i - 1 + TAB_KEYS.length) % TAB_KEYS.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = TAB_KEYS.length - 1;
    if (j == null) return;
    e.preventDefault();
    const key = TAB_KEYS[j];
    selectTab(key);
    // With unsaved changes the dialog takes the focus (and gives it to the
    // new tab if the switch goes ahead).
    const el = tabRefs.current[key];
    if (el && !anyDirty) el.focus();
  }

  const alarm = (settings && settings.alarm) || {};
  const current = TABS.find((t) => t.key === tab) || TABS[0];
  const dirtyLabels = TABS.filter((t) => dirty[t.key]).map((t) => t.label);
  const v2Missing = settings && !alarm.brand;

  let panel = null;
  if (!settings && !err) panel = <div className="muted">Loading settings…</div>;
  else if (!settings && err) panel = <div className="error">{err}</div>;
  else if (tab === 'branding') panel = <BrandingForm alarm={alarm} onSaved={load} onDirty={dirtyFor.branding} />;
  else if (tab === 'packages') panel = <PackagesForm alarm={alarm} stripe={settings.stripe || {}} onSaved={load} onDirty={dirtyFor.packages} tz={tz} />;
  else if (tab === 'reminders') {
    // The email hours are in the shared business timezone (read-only here).
    const zone = settings.timezone || (settings.schedule && settings.schedule.timezone) || tz;
    panel = <RemindersForm alarm={alarm} onSaved={load} onReload={load} onDirty={dirtyFor.reminders} timezone={zone} timezoneSource={settings.schedule && settings.schedule.timezoneSource} />;
  } else if (tab === 'install') panel = <InstallDefaultsForm alarm={alarm} onSaved={load} onDirty={dirtyFor.install} />;
  else if (tab === 'agreement') panel = <AgreementLegalCard alarm={alarm} onSaved={load} onDirty={dirtyFor.agreement} onNavigate={navigate} tz={tz} />;
  else if (tab === 'setup') panel = <MonitoringSetupCard alarm={alarm} onSaved={load} onDirty={dirtyFor.setup} />;
  else if (tab === 'signing') panel = <SigningCard alarm={alarm} onSaved={load} onDirty={dirtyFor.signing} onNavigate={navigate} />;
  else if (tab === 'email') panel = <EmailProviderCard email={settings.email || {}} resend={settings.resend || {}} onSaved={load} tz={tz} />;
  else if (tab === 'templates') {
    panel = templateKey ? (
      <TemplateEditor key={templateKey} templateKey={templateKey} onBack={() => openTemplate('')} onDirty={dirtyFor.templates} tz={tz} />
    ) : (
      <TemplateList onOpen={openTemplate} tz={tz} />
    );
  } else if (tab === 'webhooks') panel = <WebhookLog tz={tz} />;
  else if (tab === 'integrations') {
    panel = (
      <>
        <StripeCard stripe={settings.stripe || {}} onSaved={load} />
        <DocuSignCard docusign={settings.docusign || {}} poll={alarm.docusignPoll} onSaved={load} />
      </>
    );
  }

  return (
    <div>
      <MonitoringNav />
      <div className="page-head">
        <div>
          <h1 style={{ margin: 0 }}>Alarm Monitoring settings</h1>
          <div className="muted" style={{ fontSize: 13 }}>
            How the monitoring side looks, what it offers and how it talks to clients. The{' '}
            <GuardedLink module="appointments" level="manager" to="/settings">
              Genius Appointments settings
            </GuardedLink>{' '}
            are separate.
          </div>
        </div>
        {anyDirty && (
          <span className="cts-dirty" role="status">
            Unsaved changes in {dirtyLabels.join(', ')}
          </span>
        )}
      </div>

      {err && settings && (
        <div className="card alert alert-err" style={{ padding: '10px 14px' }}>
          Could not refresh settings: {err}
        </div>
      )}
      {v2Missing && (
        <div className="card alert alert-warn" style={{ padding: '10px 14px', fontSize: 13 }}>
          <strong>Older server.</strong> /api/settings does not report the monitoring branding and packages yet, so these forms start blank and saving may
          fail until the server is updated and restarted.
        </div>
      )}

      <div className={`cts-layout${focusEditor ? ' is-focus' : ''}`}>
        {narrow && !focusEditor && (
          <div className="cts-section-picker">
            <label htmlFor="cts-section-select">Section</label>
            <select id="cts-section-select" value={tab} onChange={(e) => selectTab(e.target.value)}>
              {TAB_GROUPS.map((g) => (
                <optgroup key={g.group} label={g.group}>
                  {g.items.map((t) => (
                    <option key={t.key} value={t.key}>
                      {t.label}
                      {dirty[t.key] ? ' (unsaved)' : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
        )}
        <nav className="cts-tabs" role="tablist" aria-label="Alarm Monitoring settings sections" aria-orientation="vertical" onKeyDown={onTabKey} hidden={asRegion}>
          {TAB_GROUPS.map((g) => (
            <div key={g.group} style={{ display: 'contents' }}>
              <div className="cts-tab-group" aria-hidden="true">
                {g.group}
              </div>
              {g.items.map((t) => (
                <button
                  key={t.key}
                  ref={(el) => {
                    tabRefs.current[t.key] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`cts-tab-${t.key}`}
                  aria-selected={tab === t.key}
                  aria-controls="cts-panel"
                  tabIndex={tab === t.key ? 0 : -1}
                  className={`cts-tab${tab === t.key ? ' active' : ''}`}
                  onClick={() => selectTab(t.key)}
                >
                  <TabIcon name={t.icon} />
                  <span style={{ flex: 1, minWidth: 0 }}>{t.label}</span>
                  {dirty[t.key] && <span className="cts-tab-dot" title="Unsaved changes" />}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <section className="cts-panel" id="cts-panel" role={asRegion ? 'region' : 'tabpanel'} aria-labelledby={asRegion ? undefined : `cts-tab-${current.key}`} aria-label={asRegion ? current.label : undefined}>
          {panel}
        </section>
      </div>

      {blocked && (
        <DiscardDialog
          labels={dirtyLabels}
          question={
            blockedKind === 'page'
              ? 'Leave this page anyway and discard them?'
              : blockedKind === 'tab'
                ? `Switch to ${(TABS.find((t) => t.key === tabOf(blocked.search)) || {}).label} anyway and discard them?`
                : 'Close the template anyway and discard them?'
          }
          confirmLabel={blockedKind === 'page' ? 'Discard and leave' : blockedKind === 'tab' ? 'Discard and switch' : 'Discard and close'}
          onDiscard={discardAndGo}
          onKeep={keepEditing}
        />
      )}
    </div>
  );
}
