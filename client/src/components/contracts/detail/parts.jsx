import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../../../api';
import { useDialogFocus } from '../dialog.jsx';
import { openAfter } from '../fmt.js';
import './cd.css';

// Small building blocks for the contract page (docs/clients-portal-design.md
// §10): icons, card headings, label/value lists, banners, the More menu, the
// tab bar, empty states, radio "choice" cards and the dialog shell. Plain
// function components; every interactive piece works with the keyboard.

const PATHS = {
  back: <path d="M15 18l-6-6 6-6" />,
  chevron: <path d="M6 9l6 6 6-6" />,
  more: (
    <>
      <circle cx="5" cy="12" r="1.4" />
      <circle cx="12" cy="12" r="1.4" />
      <circle cx="19" cy="12" r="1.4" />
    </>
  ),
  check: <path d="M20 6L9 17l-5-5" />,
  x: <path d="M18 6L6 18M6 6l12 12" />,
  alert: (
    <>
      <path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 7l9 6 9-6" />
    </>
  ),
  pen: <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />,
  send: (
    <>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4z" />
    </>
  ),
  key: (
    <>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="M10.7 12.3L21 2M16 7l3 3M13 10l3 3" />
    </>
  ),
  phone: (
    <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8.1 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.8 2z" />
  ),
  users: (
    <>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
    </>
  ),
  file: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </>
  ),
  download: (
    <>
      <path d="M12 3v12" />
      <path d="M7 10l5 5 5-5" />
      <path d="M4 21h16" />
    </>
  ),
  upload: (
    <>
      <path d="M12 21V9" />
      <path d="M7 14l5-5 5 5" />
      <path d="M4 3h16" />
    </>
  ),
  external: (
    <>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <path d="M15 3h6v6M10 14L21 3" />
    </>
  ),
  home: (
    <>
      <path d="M3 10.5L12 3l9 7.5" />
      <path d="M5 9.5V21h14V9.5" />
    </>
  ),
  card: (
    <>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M2 10h20" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  eye: (
    <>
      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  up: <path d="M12 19V5M5 12l7-7 7 7" />,
  down: <path d="M12 5v14M19 12l-7 7-7-7" />,
  link: (
    <>
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </>
  ),
  shield: <path d="M12 2l8 3v6c0 5-3.4 9.4-8 11-4.6-1.6-8-6-8-11V5z" />,
  list: <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />,
  message: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
  sync: (
    <>
      <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" />
      <path d="M3 12A9 9 0 0 1 18.5 5.8L21 8" />
      <path d="M21 3v5h-5M3 21v-5h5" />
    </>
  ),
  stop: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M5.6 5.6l12.8 12.8" />
    </>
  ),
  restart: (
    <>
      <path d="M3 12a9 9 0 1 0 2.6-6.4" />
      <path d="M3 3v6h6" />
    </>
  ),
  trash: (
    <>
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2M19 6l-1 14H6L5 6" />
    </>
  ),
  activity: <path d="M22 12h-4l-3 9L9 3l-3 9H2" />,
  pulse: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8" />
    </>
  ),
};

export function Icon({ name, size = 16, className = '' }) {
  return (
    <svg
      className={`cd-icon${className ? ` ${className}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name] || PATHS.info}
    </svg>
  );
}

// Card title row: icon, title, optional quiet text, actions on the right.
export function CardHead({ icon, title, id, sub, children }) {
  return (
    <div className="cd-card-head">
      <h2 id={id} className="cd-card-title">
        {icon && <Icon name={icon} size={18} />}
        <span>{title}</span>
      </h2>
      {sub && <span className="cd-card-sub">{sub}</span>}
      {children && <div className="cd-card-actions">{children}</div>}
    </div>
  );
}

// Label / value pairs. Items with an empty value show a dash so the grid
// never jumps; `hide: true` leaves an item out.
export function KV({ items, className = '' }) {
  const list = (items || []).filter((it) => it && !it.hide);
  if (!list.length) return null;
  return (
    <dl className={`cd-kv${className ? ` ${className}` : ''}`}>
      {list.map((it) => (
        <div key={it.label} className={`cd-kv-item${it.wide ? ' is-wide' : ''}`}>
          <dt>{it.label}</dt>
          <dd>{it.value === '' || it.value == null || it.value === false ? <span className="muted">—</span> : it.value}</dd>
        </div>
      ))}
    </dl>
  );
}

// A result sentence next to the control that produced it. Errors are
// announced at once (alert), everything else politely (status).
export function Notice({ tone = 'ok', children, onDismiss, className = '' }) {
  if (!children) return null;
  const icon = tone === 'err' ? 'alert' : tone === 'warn' ? 'alert' : tone === 'info' ? 'info' : 'check';
  return (
    <div className={`cd-notice is-${tone}${className ? ` ${className}` : ''}`} role={tone === 'err' ? 'alert' : 'status'}>
      <Icon name={icon} size={16} />
      <div className="cd-notice-body">{children}</div>
      {onDismiss && (
        <button type="button" className="cd-icon-btn" onClick={onDismiss} aria-label="Dismiss this message">
          <Icon name="x" size={14} />
        </button>
      )}
    </div>
  );
}

// A page-level banner: something needs attention on this agreement.
export function Banner({ tone = 'warn', icon, title, children, actions }) {
  return (
    <section className={`cd-banner is-${tone}`} aria-label={typeof title === 'string' ? title : undefined}>
      <span className="cd-banner-icon">
        <Icon name={icon || (tone === 'info' ? 'info' : 'alert')} size={18} />
      </span>
      <div className="cd-banner-body">
        <div className="cd-banner-title">{title}</div>
        {children && <div className="cd-banner-text">{children}</div>}
      </div>
      {actions && <div className="cd-banner-actions">{actions}</div>}
    </section>
  );
}

// Empty / not-yet states inside a card.
export function Empty({ icon = 'info', title, children, action }) {
  return (
    <div className="cd-empty">
      <span className="cd-empty-icon">
        <Icon name={icon} size={20} />
      </span>
      <div>
        <div className="cd-empty-title">{title}</div>
        {children && <div className="cd-empty-text">{children}</div>}
        {action && <div className="cd-empty-action">{action}</div>}
      </div>
    </div>
  );
}

// "More" menu: a button that opens a list of actions (role menu). Items:
// {key, label, hint?, disabledReason?, danger?, onSelect, divider?}. A
// disabled item stays in the list with the reason under its label, so
// nobody has to guess why it cannot be used. Arrow keys move, Home/End jump,
// Escape closes and returns the focus to the button.
// The menu button pattern (R4-06): opening moves the focus to the first
// item (ArrowUp on the button: the last), the arrow keys, Home and End move
// within the menu, Escape closes it and gives the focus back to the button,
// Tab or a click elsewhere closes it. Choosing an item puts the focus back
// on the button first, so a dialog the item opens returns it there.
export function MoreMenu({ items, label = 'More', buttonClass = 'secondary', disabled = false }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const menuRef = useRef(null);
  // Which item takes the focus once the menu is on screen: 'first' | 'last'.
  const focusTo = useRef('');
  const menuId = useId();
  const list = (items || []).filter(Boolean);

  const place = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const width = Math.min(320, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8));
    setPos({ top: r.bottom + 6, left, width });
  }, []);

  useLayoutEffect(() => {
    if (!open) return undefined;
    place();
    const onMove = () => place();
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [open, place]);

  // The menu is drawn once its position is known (the first open waits one
  // render for it), so the focus moves when both are there.
  useEffect(() => {
    if (!open || !pos || !focusTo.current || !menuRef.current) return;
    const nodes = menuRef.current.querySelectorAll('[role="menuitem"]');
    const target = focusTo.current === 'last' ? nodes[nodes.length - 1] : nodes[0];
    focusTo.current = '';
    if (target) target.focus();
  }, [open, pos]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target) && btnRef.current && !btnRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const openAt = (where) => {
    focusTo.current = where;
    setOpen(true);
  };
  const close = (focusButton = true) => {
    focusTo.current = '';
    setOpen(false);
    if (focusButton && btnRef.current) btnRef.current.focus();
  };
  // The focus left the menu (Tab, Shift+Tab, a click on the page): close it.
  const onMenuBlur = (e) => {
    const next = e.relatedTarget;
    if (next && ((menuRef.current && menuRef.current.contains(next)) || (btnRef.current && btnRef.current.contains(next)))) return;
    if (next) setOpen(false);
  };

  function onMenuKey(e) {
    const nodes = Array.from(menuRef.current ? menuRef.current.querySelectorAll('[role="menuitem"]') : []);
    const i = nodes.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      nodes[(i + 1) % nodes.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      nodes[(i - 1 + nodes.length) % nodes.length]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      nodes[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      nodes[nodes.length - 1]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  }

  if (!list.length) return null;
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`${buttonClass} cd-more-btn`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => (open ? close(false) : openAt('first'))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const where = e.key === 'ArrowUp' ? 'last' : 'first';
            if (!open) return openAt(where);
            const nodes = menuRef.current ? menuRef.current.querySelectorAll('[role="menuitem"]') : [];
            const target = where === 'last' ? nodes[nodes.length - 1] : nodes[0];
            if (target) target.focus();
          } else if (e.key === 'Escape' && open) {
            e.preventDefault();
            close(true);
          } else if (e.key === 'Tab' && open) {
            close(false);
          }
        }}
        disabled={disabled}
      >
        <span>{label}</span>
        <Icon name="chevron" size={14} />
      </button>
      {open && pos && (
        <div
          ref={menuRef}
          id={menuId}
          className="cd-menu"
          role="menu"
          aria-label={`${label} actions`}
          style={{ top: pos.top, left: pos.left, width: pos.width }}
          onKeyDown={onMenuKey}
          onBlur={onMenuBlur}
        >
          {list.map((it) =>
            it.divider ? (
              <div key={it.key} className="cd-menu-sep" role="separator" />
            ) : (
              <button
                key={it.key}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={`cd-menu-item${it.danger ? ' is-danger' : ''}${it.disabledReason ? ' is-disabled' : ''}`}
                aria-disabled={it.disabledReason ? 'true' : undefined}
                onClick={() => {
                  if (it.disabledReason) return;
                  // Back on the button before the item runs: a dialog it
                  // opens remembers the button and returns the focus there.
                  close(true);
                  it.onSelect && it.onSelect();
                }}
              >
                {it.icon && <Icon name={it.icon} size={16} />}
                <span className="cd-menu-text">
                  <span className="cd-menu-label">{it.label}</span>
                  {(it.disabledReason || it.hint) && <span className="cd-menu-hint">{it.disabledReason || it.hint}</span>}
                </span>
              </button>
            )
          )}
        </div>
      )}
    </>
  );
}

// Tabs (ARIA tabs pattern, manual activation is not needed: the panels are
// cheap). Arrow keys move between tabs, Home/End jump. `tabs`: [{key, label,
// flag?: {tone, text}}] where flag adds a dot plus a screen-reader sentence.
export function TabBar({ tabs, current, onChange, idBase, label = 'Contract sections' }) {
  const listRef = useRef(null);
  // On phones the strip scrolls sideways: a fade on the side that has more.
  const [edges, setEdges] = useState({ left: false, right: false });
  useEffect(() => {
    const el = listRef.current;
    if (!el) return undefined;
    const measure = () => {
      const left = el.scrollLeft > 2;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setEdges((p) => (p.left === left && p.right === right ? p : { left, right }));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      el.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [tabs.length]);
  useEffect(() => {
    // Keep the current tab in view on phones (the strip scrolls sideways),
    // without moving the page itself.
    const list = listRef.current;
    const el = list && list.querySelector('[aria-selected="true"]');
    if (!list || !el) return;
    const l = el.offsetLeft;
    const r = l + el.offsetWidth;
    if (l < list.scrollLeft) list.scrollLeft = Math.max(0, l - 16);
    else if (r > list.scrollLeft + list.clientWidth) list.scrollLeft = r - list.clientWidth + 16;
  }, [current]);
  function onKey(e) {
    const i = tabs.findIndex((t) => t.key === current);
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    onChange(tabs[next].key);
    const btn = listRef.current && listRef.current.querySelector(`#${CSS.escape(`${idBase}-tab-${tabs[next].key}`)}`);
    if (btn) btn.focus();
  }
  return (
    <div className={`cd-tabs-wrap${edges.left ? ' has-left' : ''}${edges.right ? ' has-right' : ''}`}>
      <div className="cd-tabs" role="tablist" aria-label={label} ref={listRef} onKeyDown={onKey}>
        {tabs.map((t) => {
          const selected = t.key === current;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              id={`${idBase}-tab-${t.key}`}
              aria-selected={selected}
              aria-controls={`${idBase}-panel-${t.key}`}
              tabIndex={selected ? 0 : -1}
              className={`cd-tab${selected ? ' is-current' : ''}`}
              onClick={() => onChange(t.key)}
            >
              <span>{t.label}</span>
              {t.flag && (
                <>
                  <span className={`cd-tab-flag is-${t.flag.tone || 'warn'}`} aria-hidden="true" title={t.flag.text}>
                    {t.flag.count != null ? t.flag.count : ''}
                  </span>
                  <span className="sr-only">({t.flag.text})</span>
                </>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// A radio choice drawn as a card (Cancel / Start again dialogs).
export function Choice({ name, value, checked, onChange, title, children, disabled = false, tag, tagTone = 'info' }) {
  return (
    <label className={`cd-choice${checked ? ' is-checked' : ''}${disabled ? ' is-disabled' : ''}`}>
      <input type="radio" name={name} value={value} checked={checked} onChange={() => onChange(value)} disabled={disabled} />
      <span className="cd-choice-body">
        <span className="cd-choice-title">
          {title}
          {tag && <span className={`cd-mini-tag is-${tagTone}`}>{tag}</span>}
        </span>
        {children && <span className="cd-choice-text">{children}</span>}
      </span>
    </label>
  );
}

// The dialog shell every contract dialog uses: overlay, focused card, Tab
// trap, Escape (not while busy), focus back to the opener on close.
export function Dialog({ title, titleId, describedBy, onClose, busy = false, wide = false, children, as = 'div', onSubmit, className = '' }) {
  const cardRef = useRef(null);
  useDialogFocus(cardRef, onClose, { closeDisabled: busy });
  const Tag = as;
  return (
    <div className="modal-overlay cd-overlay" onClick={() => !busy && onClose()}>
      <Tag
        className={`card ct-dialog cd-dialog${wide ? ' is-wide' : ''}${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        tabIndex={-1}
        ref={cardRef}
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
        noValidate={as === 'form' ? true : undefined}
      >
        <div className="cd-dialog-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="cd-icon-btn" onClick={onClose} disabled={busy} aria-label="Close">
            <Icon name="x" size={18} />
          </button>
        </div>
        {children}
      </Tag>
    </div>
  );
}

// The company's short name (Settings → Branding), for sentences such as
// "Northwind Home Security withdrew this agreement". One read per page load.
let companyCache = null;
let companyPromise = null;
export function useCompanyName() {
  const [name, setName] = useState(companyCache || '');
  useEffect(() => {
    if (companyCache) return undefined;
    let live = true;
    if (!companyPromise) {
      companyPromise = api
        .get('/api/settings')
        .then((s) => {
          const n = String((s && s.alarm && s.alarm.brand && s.alarm.brand.companyName) || '').trim();
          companyCache = n;
          return n;
        })
        .catch(() => '')
        .finally(() => {
          companyPromise = null;
        });
    }
    companyPromise.then((n) => live && n && setName(n));
    return () => {
      live = false;
    };
  }, []);
  return name;
}

// api.js has no PUT (the setup routes use it). Same error shape as api.js:
// err.message the short code, err.status, err.data the JSON body.
export async function putJson(url, body) {
  const res = await api.raw(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    const err = new Error((data && (data.error || data.message)) || res.statusText);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// Open a PDF from the API in a new tab. It is fetched first, so a refusal
// shows its sentence on the page instead of JSON in the new tab (the tab is
// opened by the click itself, so pop-up blockers allow it). Same error shape
// as api.js.
export function pdfOpener(url) {
  return openAfter(() => pdfBlobUrl(url));
}

// A PDF route → a blob: URL for it (revoked after two minutes); a refusal
// throws with the api.js error shape (message = code, status, data).
export async function pdfBlobUrl(url) {
  const res = await api.raw(url);
  if (!res.ok) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* not json */
    }
    const err = new Error((data && (data.error || data.message)) || res.statusText);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  const href = URL.createObjectURL(await res.blob());
  setTimeout(() => URL.revokeObjectURL(href), 120000);
  return href;
}

// Field errors from a 400 validation_failed body: {field, message,
// problems?: [{field, message}]} → {field: message}. `prefix` renames the
// server's list key (callList.0.phone → contacts.0.phone).
export function fieldErrors(e, rename = null) {
  const data = (e && e.data) || {};
  const out = {};
  const add = (field, message) => {
    if (!field || !message) return;
    const key = rename ? rename(field) : field;
    if (!out[key]) out[key] = message;
  };
  if (Array.isArray(data.problems)) for (const p of data.problems) add(p && p.field, p && p.message);
  add(data.field, data.message);
  return out;
}

// A field's error under it, linked with aria-describedby by the caller.
export function FieldError({ id, children }) {
  if (!children) return null;
  return (
    <div id={id} className="cd-field-error">
      {children}
    </div>
  );
}

// A small form dialog on the shell above (confirmations and short prompts:
// withdraw, delete, update contact, monitoring live, copy given, pay link,
// set the plan). Fields: [{key, label, type ('text' | 'textarea' | 'email' |
// 'tel' | 'date' | 'select' | 'checkbox'), options?: [{value, label}],
// initial, required, hint, maxLength, max, placeholder}]. A missing required
// field is named under it when the button is pressed (the button never
// silently does nothing); `fieldErrors` from the server land on their field.
// The dialog does not close itself: the parent unmounts it on success.
export function FormDialog({
  title,
  intro,
  children,
  fields = [],
  confirmLabel = 'Confirm',
  busyLabel = 'Working…',
  cancelLabel = 'Cancel',
  danger = false,
  busy = false,
  error = '',
  fieldErrors: serverErrors = {},
  onConfirm,
  onClose,
}) {
  const titleId = useId();
  const base = useId();
  const [values, setValues] = useState(() => Object.fromEntries(fields.map((f) => [f.key, f.type === 'checkbox' ? Boolean(f.initial) : f.initial == null ? '' : String(f.initial)])));
  const [tried, setTried] = useState(false);
  const missing = Object.fromEntries(
    fields
      .filter((f) => f.required && (f.type === 'checkbox' ? !values[f.key] : !String(values[f.key] || '').trim()))
      .map((f) => [f.key, f.requiredText || (f.type === 'checkbox' ? 'Tick this box to go ahead.' : `Enter ${f.label.replace(/\s*\(.*\)$/, '').toLowerCase()}.`)])
  );
  const shown = { ...(tried ? missing : {}), ...serverErrors };
  const firstRef = useRef(null);
  useEffect(() => {
    if (firstRef.current) firstRef.current.focus({ preventScroll: true });
  }, []);
  function submit(e) {
    e.preventDefault();
    setTried(true);
    if (busy) return;
    const keys = Object.keys(missing);
    if (keys.length) {
      const el = document.getElementById(`${base}-${keys[0]}`);
      if (el) el.focus();
      return;
    }
    onConfirm(Object.fromEntries(fields.map((f) => [f.key, f.type === 'checkbox' ? Boolean(values[f.key]) : String(values[f.key] || '').trim()])));
  }
  return (
    <Dialog title={title} titleId={titleId} describedBy={intro ? `${base}-intro` : undefined} onClose={onClose} busy={busy} as="form" onSubmit={submit}>
      <div className="cd-dialog-body">
        {intro && (
          <p id={`${base}-intro`} className="cd-dialog-intro">
            {intro}
          </p>
        )}
        {children}
        {fields.map((f, i) => {
          const id = `${base}-${f.key}`;
          const err = shown[f.key];
          const describedBy = [f.hint ? `${id}-hint` : '', err ? `${id}-err` : ''].filter(Boolean).join(' ') || undefined;
          const common = {
            id,
            disabled: busy,
            ref: i === 0 ? firstRef : undefined,
            'aria-invalid': err ? 'true' : undefined,
            'aria-describedby': describedBy,
          };
          if (f.type === 'checkbox') {
            return (
              <div key={f.key} style={{ marginTop: 12 }}>
                <label className="cd-check" htmlFor={id}>
                  <input type="checkbox" checked={Boolean(values[f.key])} onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.checked }))} {...common} />
                  <span className="cd-check-text">
                    {f.label}
                    {f.hint && (
                      <span id={`${id}-hint`} className="cd-hint">
                        {f.hint}
                      </span>
                    )}
                  </span>
                </label>
                <FieldError id={`${id}-err`}>{err}</FieldError>
              </div>
            );
          }
          return (
            <div key={f.key}>
              <label htmlFor={id}>
                {f.label}
                {f.required ? '' : <span style={{ fontWeight: 400 }}> (optional)</span>}
              </label>
              {f.type === 'textarea' ? (
                <textarea rows={3} maxLength={f.maxLength || 500} placeholder={f.placeholder} value={values[f.key]} onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))} {...common} />
              ) : f.type === 'select' ? (
                <select value={values[f.key]} onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))} {...common}>
                  {(f.options || []).map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type={f.type || 'text'}
                  maxLength={f.type === 'date' ? undefined : f.maxLength || 200}
                  max={f.max}
                  min={f.min}
                  placeholder={f.placeholder}
                  autoComplete="off"
                  value={values[f.key]}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  {...common}
                />
              )}
              {f.hint && (
                <div id={`${id}-hint`} className="cd-hint">
                  {f.hint}
                </div>
              )}
              <FieldError id={`${id}-err`}>{err}</FieldError>
            </div>
          );
        })}
        {error && (
          <div style={{ marginTop: 16 }}>
            <Notice tone="err">{error}</Notice>
          </div>
        )}
      </div>
      <div className="cd-dialog-foot">
        <button type="button" className="secondary" onClick={onClose} disabled={busy}>
          {cancelLabel}
        </button>
        <button type="submit" className={danger ? 'danger' : ''} disabled={busy}>
          {busy ? busyLabel : confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}
