import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api, onAuthProblem } from './api';
import { accessibleModules, canAccess, homeLabelFor, homePathFor, normalizeProfile, sameAccess, sameAccount, sameProfile, sessionKeyOf } from './access.js';

// The signed-in staff user. GET /api/auth/me returns the profile
// ({ id, username, name, email, role, admin, modules, mustChangePassword,
// active, lastLoginAt }) and drives everything: `can(module, level)` for the
// menus and route guards, `isAdmin` for Users and system actions,
// `user.mustChangePassword` for the forced "Set your password" screen.
// The server enforces the same rules on every endpoint.
//
// One browser, one sign-in: every tab shares the session cookie, so signing
// in, signing out or changing the password in one tab changes who the other
// tabs act as. The tab that does it says so through localStorage (SYNC_KEY:
// the others get a `storage` event and read /me at once), and every tab reads
// /me again when it is shown or focused (at most every CHECK_EVERY_MS) and
// after a call the server refused with 403 forbidden. A tab that finds
// someone else signed in takes that account (App.jsx mounts every page again
// for it, see sessionKey) and says so with `switchNotice`; a tab that finds
// nobody signed in goes to the sign-in page with a `notice`.

const AuthCtx = createContext(null);

const SYNC_KEY = 'auth:sync';
const CHECK_EVERY_MS = 5000;

const SIGNED_OUT = 'You were signed out because your session ended or your access changed. Sign in again to continue.';
const SIGNED_OUT_ELSEWHERE = 'This browser was signed out in another tab or window. Sign in again to continue.';
// /me failed with a server error (or no answer) while nobody is signed in
// here: the sign-in page says so instead of showing a bare form.
const SERVER_DOWN = 'The server could not be reached to check your sign-in. Try again in a moment.';

// Tell the other tabs what changed: only the kind and a time, nothing about
// the person.
function announce(kind) {
  try {
    localStorage.setItem(SYNC_KEY, JSON.stringify({ kind, at: Date.now(), n: Math.random().toString(36).slice(2, 10) }));
  } catch {
    /* storage blocked: the other tabs still check when they are shown */
  }
}

export function AuthProvider({ children }) {
  const [user, setUserState] = useState(null);
  const [loading, setLoading] = useState(true);
  // Why the user was sent back to the sign-in page (shown there once).
  const [notice, setNotice] = useState('');
  // Shown inside the app after this tab followed a sign-in made elsewhere:
  // { kind: 'switched' } (another account) or { kind: 'access' } (same
  // account, different access).
  const [switchNotice, setSwitchNotice] = useState(null);
  // Homeowner portal pages have their own session (psid cookie); asking the
  // admin /api/auth/me there would only 401. Check again if the app later
  // navigates out of /portal.
  const onPortal = useLocation().pathname.startsWith('/portal');
  const onPortalRef = useRef(onPortal);
  onPortalRef.current = onPortal;
  const userRef = useRef(null);
  // The account this tab last showed. Kept when the tab is signed out by
  // something it did not do (so a sign-in elsewhere as someone else is
  // noticed); cleared when the user signs out here.
  const shownRef = useRef(null);
  // When the current session was last confirmed (sign-in, profile read,
  // password change): a 401 from a request that started before then belongs
  // to the previous session and must not sign the new one out.
  const confirmedAt = useRef(0);
  // Profile reads are numbered. An answer older than one already applied, or
  // than a sign-in / sign-out / password change here, is dropped: a slow /me
  // must never put back an account that has changed since it was asked.
  const readSeq = useRef(0);
  const appliedSeq = useRef(0);
  // Session checks (see checkSession).
  const signingIn = useRef(false);
  const checking = useRef(false);
  const queued = useRef(null);
  const lastCheck = useRef(0);
  const checkRef = useRef(null);

  const setUser = useCallback((u) => {
    userRef.current = u;
    setUserState(u);
  }, []);

  const supersede = useCallback(() => {
    readSeq.current += 1;
    appliedSeq.current = readSeq.current;
  }, []);

  // Take a profile the server returned. `via` is 'self' when this tab signed
  // in or changed the password, 'sync' for everything else (page load, focus,
  // another tab, a refused call).
  const adopt = useCallback(
    (me, via) => {
      const shown = shownRef.current;
      if (via === 'self') setSwitchNotice(null);
      else if (shown && !sameAccount(shown, me)) setSwitchNotice({ kind: 'switched' });
      else if (shown && !sameAccess(shown, me)) setSwitchNotice({ kind: 'access' });
      shownRef.current = me;
      // Signed in again (here or elsewhere): the sign-in page's notice is moot.
      if (!userRef.current) setNotice('');
      // Same profile: keep the object, so nothing re-renders for nothing.
      if (!sameProfile(userRef.current, me)) setUser(me);
    },
    [setUser]
  );

  // GET /api/auth/me and take the answer. 401 / 403: nobody is signed in, so
  // back to the sign-in page, with a notice when someone was signed in here.
  // A network blip while signed in keeps the user; the next call will tell.
  // Without a user (first load), a server error or no answer leaves the
  // sign-in page with SERVER_DOWN.
  const refresh = useCallback(
    async ({ reason = '' } = {}) => {
      readSeq.current += 1;
      const seq = readSeq.current;
      const startedAt = Date.now();
      try {
        const me = normalizeProfile(await api.get('/api/auth/me'));
        if (seq < appliedSeq.current) return userRef.current;
        appliedSeq.current = seq;
        if (!me) {
          setUser(null);
          return null;
        }
        confirmedAt.current = Math.max(confirmedAt.current, startedAt);
        adopt(me, 'sync');
        return me;
      } catch (e) {
        if (seq < appliedSeq.current) return userRef.current;
        appliedSeq.current = seq;
        const status = Number(e && e.status) || 0;
        if (status === 401 || status === 403) {
          if (userRef.current) {
            confirmedAt.current = Date.now();
            setNotice(reason === 'logout' ? SIGNED_OUT_ELSEWHERE : SIGNED_OUT);
          } else {
            setNotice((n) => (n === SERVER_DOWN ? '' : n));
          }
          setUser(null);
        } else if (!userRef.current && (status === 0 || status >= 500)) {
          setNotice(SERVER_DOWN);
        }
        return null;
      } finally {
        setLoading(false);
      }
    },
    [adopt, setUser]
  );

  // Who is signed in now? `force` runs it whatever the time and whether or
  // not anyone is signed in here (page load, another tab's change); otherwise
  // only for a signed-in tab and at most every CHECK_EVERY_MS. A forced check
  // asked for while one is running (or while this tab signs in) runs right
  // after it, so a change made meanwhile is never missed.
  const checkSession = useCallback(
    async ({ force = false, reason = '' } = {}) => {
      if (onPortalRef.current) return;
      if (!force && (!userRef.current || Date.now() - lastCheck.current < CHECK_EVERY_MS)) return;
      if (checking.current || signingIn.current) {
        if (force) queued.current = { reason };
        return;
      }
      checking.current = true;
      lastCheck.current = Date.now();
      try {
        await refresh({ reason });
      } finally {
        checking.current = false;
        const next = queued.current;
        queued.current = null;
        if (next) checkRef.current({ force: true, reason: next.reason });
      }
    },
    [refresh]
  );
  checkRef.current = checkSession;

  useEffect(() => {
    if (onPortal) {
      setLoading(false);
      return;
    }
    checkRef.current({ force: true });
  }, [onPortal]);

  // Another tab's sign-in, sign-out or password change; this tab shown or
  // focused again (also when restored from the back/forward cache).
  useEffect(() => {
    if (onPortal) return undefined;
    const onShown = () => {
      if (document.visibilityState === 'visible') checkRef.current();
    };
    const onPageShow = (e) => {
      if (e.persisted && userRef.current) checkRef.current({ force: true });
    };
    const onStorage = (e) => {
      if (e.key !== SYNC_KEY || !e.newValue) return;
      let kind = '';
      try {
        kind = String(JSON.parse(e.newValue).kind || '');
      } catch {
        /* not ours */
      }
      if (kind === 'logout' && !userRef.current) return; // nothing to end here
      checkRef.current({ force: true, reason: kind });
    };
    window.addEventListener('focus', onShown);
    document.addEventListener('visibilitychange', onShown);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('focus', onShown);
      document.removeEventListener('visibilitychange', onShown);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('storage', onStorage);
    };
  }, [onPortal]);

  // Session problems reported by api.js on any call.
  useEffect(
    () =>
      onAuthProblem(({ kind, startedAt }) => {
        if (startedAt < confirmedAt.current || !userRef.current) return;
        if (kind === 'expired') {
          supersede();
          confirmedAt.current = Date.now();
          setNotice(SIGNED_OUT);
          setUser(null);
        } else if (kind === 'password') {
          checkRef.current({ force: true });
        } else if (kind === 'forbidden') {
          // The page offered something this account may not do: maybe it is
          // no longer this account (another tab signed in as someone else).
          checkRef.current();
        }
      }),
    [supersede, setUser]
  );

  const login = useCallback(
    async (username, password) => {
      signingIn.current = true;
      try {
        const startedAt = Date.now();
        const signedIn = normalizeProfile(await api.post('/api/auth/login', { username, password }));
        confirmedAt.current = startedAt;
        // Read the profile back through the cookie the server just set: the
        // full profile even from a server that answers sign-in with less,
        // and proof that this browser kept the session (otherwise every page
        // would fail).
        let me = null;
        try {
          me = normalizeProfile(await api.get('/api/auth/me'));
        } catch (e) {
          if (Number(e && e.status) === 401) {
            const err = new Error('session_not_kept');
            err.data = {
              error: 'session_not_kept',
              message: 'Signed in, but this browser did not keep the session cookie. Allow cookies for this site (and open it over https when COOKIE_SECURE is on), then try again.',
            };
            throw err;
          }
        }
        const profile = me || signedIn;
        if (!profile) throw new Error('Sign-in failed. Try again.');
        supersede();
        setNotice('');
        adopt(profile, 'self');
        setLoading(false);
        announce('login');
        return profile;
      } finally {
        signingIn.current = false;
        const next = queued.current;
        queued.current = null;
        if (next) checkRef.current({ force: true, reason: next.reason });
      }
    },
    [adopt, supersede]
  );

  const logout = useCallback(async () => {
    try {
      await api.post('/api/auth/logout');
    } catch {}
    supersede();
    confirmedAt.current = Date.now();
    shownRef.current = null;
    setNotice('');
    setSwitchNotice(null);
    setUser(null);
    announce('logout');
  }, [supersede, setUser]);

  // POST /api/auth/change-password re-issues the session cookie (other
  // devices are signed out) and clears mustChangePassword.
  const changePassword = useCallback(
    async (currentPassword, newPassword) => {
      const startedAt = Date.now();
      const me = normalizeProfile(await api.post('/api/auth/change-password', { currentPassword, newPassword }));
      confirmedAt.current = startedAt;
      supersede();
      if (me) adopt(me, 'self');
      announce('password');
      return (await refresh()) || me;
    },
    [adopt, refresh, supersede]
  );

  const can = useCallback((module, level = 'staff') => canAccess(user, module, level), [user]);
  const clearNotice = useCallback(() => setNotice(''), []);
  const clearSwitchNotice = useCallback(() => setSwitchNotice(null), []);

  const value = useMemo(
    () => ({
      user,
      loading,
      login,
      logout,
      refresh,
      changePassword,
      can,
      isAdmin: Boolean(user && user.admin),
      modules: accessibleModules(user),
      homePath: homePathFor(user),
      homeLabel: homeLabelFor(user),
      sessionKey: sessionKeyOf(user),
      notice,
      clearNotice,
      switchNotice: user ? switchNotice : null,
      clearSwitchNotice,
    }),
    [user, loading, login, logout, refresh, changePassword, can, notice, clearNotice, switchNotice, clearSwitchNotice]
  );

  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export function useAuth() {
  return useContext(AuthCtx);
}
