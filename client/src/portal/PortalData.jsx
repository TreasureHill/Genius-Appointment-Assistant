import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { papi } from './portalApi.js';
import { usePortalAuth } from './portalAuth.jsx';
import { RUNNING } from './format.js';

// Which agreement the portal is showing, and its data (GET
// /api/portal/contracts/:id). The choice lives in the address bar
// (?contract=<id>) so emailed links (/portal/setup?contract=…), reloads and
// the back button all keep it; the header switcher changes it. Without one
// (or with an id that is not on this account) the portal shows the agreement
// that matters most: a running one, else one waiting for a signature, else the
// newest.
//
//   const { contracts, summary, contract, loading, error, reload, select,
//           link, multi } = useContract();
//
//   contracts  me.contracts (summaries, newest first)
//   summary    the selected summary (from /me)
//   contract   the full view (null while loading), the shape of
//              routes/portal.js publicContract, or signingView for 'sent'
//   reload()   read it again (after a change); also refreshes /me
//   select(id) show another agreement (same page)
//   link(path) path + ?contract=<id> when the account has several agreements

const DataCtx = createContext(null);

/** The agreement to show by default (pure). */
export function pickContract(list, requested) {
  const all = Array.isArray(list) ? list : [];
  if (requested) {
    const hit = all.find((c) => c.id === requested);
    if (hit) return hit;
  }
  return all.find((c) => RUNNING.includes(c.status) && c.isCurrent !== false) || all.find((c) => c.needsSigning) || all[0] || null;
}

export function PortalDataProvider({ children }) {
  const { me, refresh: refreshMe } = usePortalAuth();
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const contracts = useMemo(() => (me && me.contracts) || [], [me]);
  const requested = params.get('contract') || '';
  const summary = useMemo(() => pickContract(contracts, requested), [contracts, requested]);
  const id = summary ? summary.id : '';
  const multi = contracts.length > 1;

  // id → { data, error, loading }
  const [store, setStore] = useState({});
  const seq = useRef({});

  const load = useCallback(async (cid) => {
    if (!cid) return null;
    const n = (seq.current[cid] = (seq.current[cid] || 0) + 1);
    setStore((s) => ({ ...s, [cid]: { data: (s[cid] && s[cid].data) || null, error: null, loading: true } }));
    try {
      const data = await papi.get(`/api/portal/contracts/${encodeURIComponent(cid)}`);
      if (seq.current[cid] === n) setStore((s) => ({ ...s, [cid]: { data, error: null, loading: false } }));
      return data;
    } catch (err) {
      if (seq.current[cid] === n) setStore((s) => ({ ...s, [cid]: { data: (s[cid] && s[cid].data) || null, error: err, loading: false } }));
      return null;
    }
  }, []);

  useEffect(() => {
    if (id && !store[id]) load(id);
  }, [id, store, load]);

  const entry = (id && store[id]) || { data: null, error: null, loading: Boolean(id) };

  const reload = useCallback(async () => {
    const [data] = await Promise.all([load(id), refreshMe()]);
    return data;
  }, [id, load, refreshMe]);

  // Replace the shown data after a change the server confirmed (no reload).
  const update = useCallback(
    (fn) => {
      if (!id) return;
      setStore((s) => {
        const cur = s[id];
        if (!cur || !cur.data) return s;
        return { ...s, [id]: { ...cur, data: typeof fn === 'function' ? fn(cur.data) : { ...cur.data, ...fn } } };
      });
    },
    [id]
  );

  const select = useCallback(
    (cid, { path } = {}) => {
      const next = new URLSearchParams(path ? '' : location.search);
      next.set('contract', cid);
      navigate({ pathname: path || location.pathname, search: `?${next.toString()}` });
    },
    [location.pathname, location.search, navigate]
  );

  const link = useCallback((path) => (multi && id ? `${path}${path.includes('?') ? '&' : '?'}contract=${encodeURIComponent(id)}` : path), [multi, id]);

  const value = useMemo(
    () => ({ contracts, summary, id, multi, contract: entry.data, loading: entry.loading && !entry.data, error: entry.data ? null : entry.error, reload, update, select, link }),
    [contracts, summary, id, multi, entry.data, entry.loading, entry.error, reload, update, select, link]
  );
  return <DataCtx.Provider value={value}>{children}</DataCtx.Provider>;
}

export function useContract() {
  const ctx = useContext(DataCtx);
  if (!ctx) throw new Error('useContract must be used inside PortalDataProvider');
  return ctx;
}

/**
 * GET …/contracts/:id/activity → {events:[{at, type, text}]} (at most 20).
 * @returns {{events: Array|null, error: Error|null, reload: Function}}
 */
export function useActivity(id) {
  const [state, setState] = useState({ id: '', events: null, error: null });
  const load = useCallback(async () => {
    if (!id) return;
    setState((s) => (s.id === id ? { ...s, error: null } : { id, events: null, error: null }));
    try {
      const r = await papi.get(`/api/portal/contracts/${encodeURIComponent(id)}/activity`);
      setState({ id, events: Array.isArray(r && r.events) ? r.events : [], error: null });
    } catch (err) {
      setState({ id, events: null, error: err });
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);
  return { events: state.id === id ? state.events : null, error: state.id === id ? state.error : null, reload: load };
}
