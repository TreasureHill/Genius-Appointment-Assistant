import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { papi } from '../portalApi.js';
import { maskEmail, maskPhone } from '../../lib/setupRules.js';

// The setup page's data (§4.3): GET …/setup, the saves, the password
// reveals and the submit. Every answer that carries the view replaces it, so
// the page always shows what the server stored. Code values never pass
// through here except as the save's request body and the reveal's answer,
// which goes straight to the caller (never into this state).

const base = (id) => `/api/portal/contracts/${encodeURIComponent(id)}/setup`;

/** The contacts as they look masked (the same masks as the server's). */
export function maskContacts(list) {
  return (Array.isArray(list) ? list : []).map((c) => ({ ...c, phone: maskPhone(c.phone), email: maskEmail(c.email) }));
}

/**
 * @param {string} id contract id
 * @returns {{view: object|null, error: Error|null, loading: boolean, reload: Function, api: object}}
 */
export function useSetup(id) {
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const ctl = useRef(null);

  const load = useCallback(
    async ({ quiet = false } = {}) => {
      if (!id) return;
      if (ctl.current) ctl.current.abort();
      const ac = new AbortController();
      ctl.current = ac;
      if (!quiet) setLoading(true);
      try {
        const v = await papi.get(base(id), { signal: ac.signal });
        if (ac.signal.aborted) return;
        setView(v);
        setError(null);
      } catch (err) {
        if (ac.signal.aborted || (err && err.name === 'AbortError')) return;
        setError(err);
      }
      if (ctl.current === ac) setLoading(false);
    },
    [id]
  );

  useEffect(() => {
    setView(null);
    setError(null);
    load();
    return () => {
      if (ctl.current) ctl.current.abort();
    };
  }, [load]);

  const take = useCallback((r) => {
    if (r && r.contractId) setView(r);
    return r;
  }, []);

  const api = useMemo(
    () => ({
      saveContacts: (contacts) => papi.put(`${base(id)}/contacts`, { contacts, consent: true }).then(take),
      saveCodes: ({ codes, currentPassword }) => papi.put(`${base(id)}/codes`, currentPassword ? { codes, currentPassword } : { codes }).then(take),
      saveNotes: (notes) => papi.put(`${base(id)}/notes`, { notes }).then(take),
      submit: ({ consent } = {}) => papi.post(`${base(id)}/submit`, consent ? { consent: true } : {}).then(take),
      // Opens the 10-minute window: full contacts and notes, editable.
      revealContacts: (password) =>
        papi.post(`${base(id)}/contacts/reveal`, { password }).then((r) => {
          setView((v) => (v ? { ...v, contacts: r.contacts || [], notes: r.notes == null ? '' : r.notes, masked: false, editableUntil: r.editableUntil || null } : v));
          return r;
        }),
      // The code values, for the caller only (never stored here).
      revealCodes: (password) => papi.post(`${base(id)}/reveal`, { password }),
      // Hide the full contacts again on this screen (the next Show asks for
      // the password again).
      hideContacts: () => setView((v) => (v ? { ...v, contacts: maskContacts(v.contacts), notes: null, masked: true, editableUntil: null } : v)),
    }),
    [id, take]
  );

  return { view, error, loading, reload: load, api };
}
