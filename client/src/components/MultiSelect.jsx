import { useEffect, useMemo, useRef, useState } from 'react';

// Multi-select dropdown with a search box and checkboxes.
// Props:
//   value       — array of selected values
//   onChange    — called with the next array of values
//   options     — [{ value, label }]
//   placeholder — shown when nothing is selected
//   allLabel    — label for the "select all" affordance
//   label       — optional: what the list picks ("Projects"); names the
//                 button and the search box for screen readers
//   showSingle  — optional: with exactly one value selected, show that
//                 option's label instead of "1 selected"
// Escape closes the open list and puts focus back on the button.
export default function MultiSelect({
  value = [],
  onChange,
  options = [],
  placeholder = 'Select…',
  allLabel = 'All',
  label = '',
  showSingle = false,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef(null);
  const controlRef = useRef(null);
  const selectedSet = useMemo(() => new Set(value.map(String)), [value]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => String(o.label).toLowerCase().includes(q));
  }, [options, query]);

  useEffect(() => {
    if (!open) return undefined;
    function onDocClick(e) {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
        setQuery('');
      }
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  function toggle(v) {
    const key = String(v);
    const next = selectedSet.has(key)
      ? value.filter((x) => String(x) !== key)
      : [...value, v];
    onChange(next);
  }

  function selectAllFiltered() {
    const merged = new Set(value.map(String));
    for (const o of filtered) merged.add(String(o.value));
    onChange(options.filter((o) => merged.has(String(o.value))).map((o) => o.value));
  }

  function clearAll() {
    onChange([]);
  }

  function onKeyDown(e) {
    if (e.key !== 'Escape' || !open) return;
    e.stopPropagation();
    setOpen(false);
    setQuery('');
    if (controlRef.current) controlRef.current.focus();
  }

  const single = showSingle && value.length === 1 ? options.find((o) => String(o.value) === String(value[0])) : null;
  const summary =
    value.length === 0
      ? placeholder
      : value.length === options.length
        ? `${allLabel} (${options.length})`
        : single
          ? String(single.label)
          : `${value.length} selected`;
  // A long single label is cut with an ellipsis (full text on hover) so the
  // toolbar does not jump when one item is picked.
  const summaryStyle = showSingle ? { minWidth: 0, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } : undefined;

  return (
    <div ref={wrapRef} className={`multiselect${open ? ' is-open' : ''}`} onKeyDown={onKeyDown}>
      <button
        type="button"
        ref={controlRef}
        className="multiselect-control"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={label ? `${label}: ${summary}` : undefined}
        title={single ? summary : undefined}
      >
        <span className={value.length === 0 ? 'muted' : ''} style={summaryStyle}>
          {summary}
        </span>
        <span className="multiselect-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="multiselect-panel">
          <input
            className="multiselect-search"
            type="text"
            value={query}
            placeholder="Search…"
            aria-label={label ? `Search ${label.toLowerCase()}` : undefined}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="multiselect-actions">
            <button type="button" onClick={selectAllFiltered}>
              Select {query ? 'matching' : 'all'}
            </button>
            <button type="button" onClick={clearAll}>
              Clear
            </button>
          </div>
          <div className="multiselect-list">
            {filtered.length === 0 ? (
              <div className="multiselect-empty muted">No matches</div>
            ) : (
              filtered.map((o) => (
                <label key={o.value} className="multiselect-option">
                  <input
                    type="checkbox"
                    checked={selectedSet.has(String(o.value))}
                    onChange={() => toggle(o.value)}
                  />
                  <span>{o.label}</span>
                </label>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
