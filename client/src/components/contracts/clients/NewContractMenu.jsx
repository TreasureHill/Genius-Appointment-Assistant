import { useEffect, useId, useRef, useState } from 'react';
import { MonIcon } from '../MonitoringNav.jsx';

// "New contract" on the Contracts page (docs/clients-portal-design.md §10):
// a menu button with two choices, Builder lot (the lot picker) and Custom
// client (the New client wizard). Menu-button pattern: a click, Enter, Space
// or Arrow Down opens it on the first item (Arrow Up on the last), arrows
// move, Home / End jump, Escape closes and gives the focus back, Tab or a
// click outside closes.

const ITEMS = [
  { key: 'lot', label: 'Builder lot', hint: 'A home in a builder project. Pick the lot.', icon: 'home' },
  { key: 'custom', label: 'Custom client', hint: 'Anyone without a builder lot.', icon: 'users' },
];

export default function NewContractMenu({ onChoose, label = 'New contract' }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const menuRef = useRef(null);
  const wrapRef = useRef(null);
  const menuId = useId();
  const btnId = useId();

  const items = () => (menuRef.current ? [...menuRef.current.querySelectorAll('[role="menuitem"]')] : []);
  function focusItem(i) {
    const list = items();
    if (!list.length) return;
    list[(i + list.length) % list.length].focus();
  }
  function openAt(i) {
    setOpen(true);
    setTimeout(() => focusItem(i), 0);
  }
  function close(returnFocus = true) {
    setOpen(false);
    if (returnFocus && btnRef.current) btnRef.current.focus();
  }

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
  }, [open]);

  function onButtonKey(e) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      openAt(0);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      openAt(ITEMS.length - 1);
    }
  }
  function onMenuKey(e) {
    const list = items();
    const i = list.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusItem(i + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusItem(i - 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusItem(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusItem(list.length - 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  }
  function choose(key) {
    setOpen(false);
    onChoose(key);
  }

  return (
    <div className="ct-newmenu" ref={wrapRef}>
      <button
        type="button"
        id={btnId}
        ref={btnRef}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => (open ? close(false) : openAt(0))}
        onKeyDown={onButtonKey}
      >
        <MonIcon name="plus" size={14} /> {label}
        <svg className="ct-newmenu-caret" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div className="ct-newmenu-pop" role="menu" id={menuId} aria-labelledby={btnId} ref={menuRef} onKeyDown={onMenuKey}>
          {ITEMS.map((it) => (
            <button key={it.key} type="button" role="menuitem" tabIndex={-1} className="ct-newmenu-item" onClick={() => choose(it.key)}>
              <MonIcon name={it.icon} size={16} />
              <span>
                <span className="ct-newmenu-label">{it.label}</span>
                <span className="ct-newmenu-hint">{it.hint}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
