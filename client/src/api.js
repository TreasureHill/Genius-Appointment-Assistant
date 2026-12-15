import { SERVER_ERROR_TEXT } from './access.js';

// Session problems seen on any staff API call are reported to the
// AuthProvider (auth.jsx): a 401 means the session ended (signed out
// elsewhere, deactivated, password reset, access changed), a 403
// `password_change_required` means the user must set their own password
// first, and a 403 `forbidden` means the server thinks this account may not
// do something the page offered: the page may be showing someone else's
// account (every tab shares one sign-in), so the profile is read again. The
// homeowner portal (its own session) and the sign-in / profile calls
// themselves are never reported.
const authListeners = new Set();

export function onAuthProblem(fn) {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
}

const UNREPORTED = ['/api/portal', '/api/auth/login', '/api/auth/logout', '/api/auth/me'];

function reportAuthProblem(url, status, data, startedAt) {
  const path = String(url || '');
  if (!path.startsWith('/api/') || UNREPORTED.some((p) => path.startsWith(p))) return;
  let kind = null;
  if (status === 401) kind = 'expired';
  else if (status === 403 && data && data.error === 'password_change_required') kind = 'password';
  else if (status === 403 && data && data.error === 'forbidden') kind = 'forbidden';
  if (!kind) return;
  for (const fn of authListeners) {
    try {
      fn({ kind, startedAt, url: path });
    } catch {
      /* a listener's problem is not the request's */
    }
  }
}

async function request(method, url, body, opts = {}) {
  const headers = { Accept: 'application/json', ...(opts.headers || {}) };
  let payload = body;
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const startedAt = Date.now();
  const res = await fetch(url, {
    method,
    credentials: 'include',
    headers,
    body: payload,
    ...opts,
  });
  const contentType = res.headers.get('content-type') || '';
  if (opts.raw) {
    // Downloads read the response themselves; a session problem is still
    // reported (from a copy, so the caller can read the body).
    if (res.status === 401 || res.status === 403) {
      let data = null;
      if (contentType.includes('application/json')) {
        try {
          data = await res.clone().json();
        } catch {}
      }
      reportAuthProblem(url, res.status, data, startedAt);
    }
    return res;
  }
  if (!res.ok) {
    let msg = res.statusText;
    let data = null;
    if (contentType.includes('application/json')) {
      try {
        data = await res.json();
        msg = data.error || data.message || msg;
      } catch {}
    }
    reportAuthProblem(url, res.status, data, startedAt);
    // An unexpected server failure ({ error: 'server_error' }, no message):
    // err.message is the sentence, so pages that print it never show the
    // code; err.data.error still says server_error.
    if (data && data.error === 'server_error' && !data.message) msg = SERVER_ERROR_TEXT;
    const err = new Error(msg);
    err.status = res.status;
    // The full JSON error body, for extras such as a DocuSign consentUrl or
    // Stripe catalog `problems`; err.message stays the short error code
    // (except for server_error, above).
    err.data = data;
    throw err;
  }
  if (contentType.includes('application/json')) return res.json();
  return res.text();
}

export const api = {
  get: (url) => request('GET', url),
  post: (url, body) => request('POST', url, body),
  patch: (url, body) => request('PATCH', url, body),
  del: (url) => request('DELETE', url),
  upload: (url, formData) => request('POST', url, formData),
  raw: (url, opts) => request('GET', url, null, { ...opts, raw: true }),
};
