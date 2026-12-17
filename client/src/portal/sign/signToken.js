import { readHashToken, stripHash } from '../portalAuth.jsx';

// The signing link's token (§7.2): it arrives in the address bar's fragment
// (/portal/sign#t=<token>, never sent to a server by the browser), is moved to
// sessionStorage at once (this tab only, gone when the tab closes) and taken
// out of the address bar (history, bookmarks, screen sharing). It is sent
// only in the JSON body of the /api/portal/sign calls, and never logged or
// put back into a URL.
//
// The token's payload (not its signature: the server checks that) says which
// agreement (cid) and signer (rid) it is for, so the page DocuSign returns to
// (/portal/sign/done?c=<cid>&r=<rid>) can tell that the token it holds is the
// right one.

const KEY = 'pt-sign';

function claimsOf(token) {
  try {
    const part = String(token).split('.')[1] || '';
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
    const claims = JSON.parse(json);
    return claims && typeof claims === 'object' ? claims : {};
  } catch {
    return {};
  }
}

function read() {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    return o && typeof o.t === 'string' && o.t ? { token: o.t, cid: String(o.cid || ''), rid: String(o.rid || '') } : null;
  } catch {
    return null;
  }
}

/**
 * The signing token: a fresh one from the address bar (stored, then removed
 * from the address bar) or the one this tab already holds.
 * @returns {{token: string, cid: string, rid: string, fresh: boolean}}
 */
export function takeSignToken() {
  const fromHash = readHashToken();
  if (fromHash) {
    const claims = claimsOf(fromHash);
    const link = { token: fromHash, cid: String(claims.cid || ''), rid: String(claims.rid || '') };
    try {
      window.sessionStorage.setItem(KEY, JSON.stringify({ t: link.token, cid: link.cid, rid: link.rid }));
    } catch {
      /* private mode without storage: the token lives in memory for this page */
    }
    stripHash();
    return { ...link, fresh: true };
  }
  const held = read();
  return held ? { ...held, fresh: false } : { token: '', cid: '', rid: '', fresh: false };
}

/** Forget the token (signed, declined, or a link that can do nothing more). */
export function forgetSignToken() {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    /* nothing stored */
  }
}
