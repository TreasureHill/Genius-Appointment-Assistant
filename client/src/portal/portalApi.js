// The portal's request helper: JSON to and from /api/portal with the psid
// cookie. Same error shape as api.js (err.message = the short code, err.status,
// err.data = the server's JSON body {error, message, field?, retryAfter?, …}),
// plus PUT, PDF downloads (GET or POST) and session-expiry handling:
//
//   A 401 from a session route means the session is over (expired, signed out
//   elsewhere, password changed on another device, revoked). Every listener
//   registered with onSessionExpired is told, once per answer; the portal's
//   provider then forgets the session and the pages send the homeowner to the
//   sign-in page with a return path. Sign-in, password links, the public brand
//   and the signing pages (/api/portal/sign, token based) never count: their
//   401 is an answer about the form, not about a session.
//
// Nothing here logs: URLs, bodies and answers can carry passwords, codes or
// one-time tokens.

const expiryListeners = new Set();

/** Register fn(info) for "the session ended"; returns the unsubscribe. */
export function onSessionExpired(fn) {
  expiryListeners.add(fn);
  return () => expiryListeners.delete(fn);
}

const NOT_SESSION = ['/api/portal/auth/login', '/api/portal/auth/token-info', '/api/portal/auth/paylink', '/api/portal/auth/set-password', '/api/portal/auth/reset', '/api/portal/auth/forgot', '/api/portal/auth/logout', '/api/portal/brand', '/api/portal/sign', '/api/portal/me'];

/** Does a 401 from this URL mean the session ended? (pure) */
export function isSessionRoute(url) {
  const path = String(url || '').split('?')[0];
  if (!path.startsWith('/api/portal/')) return false;
  // GET /me answers 401 to "nobody is signed in" too; the provider reads it itself.
  if (path === '/api/portal/me') return false;
  return !NOT_SESSION.some((p) => path === p || path.startsWith(`${p}/`));
}

function notifyExpired(url, data) {
  for (const fn of expiryListeners) {
    try {
      fn({ url: String(url).split('?')[0], error: (data && data.error) || '' });
    } catch {
      /* a listener's problem is not the request's */
    }
  }
}

async function readError(res) {
  let data = null;
  if ((res.headers.get('content-type') || '').includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  }
  const err = new Error((data && data.error) || (res.status === 0 ? 'network_error' : `http_${res.status}`));
  err.status = res.status;
  err.data = data;
  return err;
}

/**
 * @param {string} method
 * @param {string} url
 * @param {object} [body] sent as JSON
 * @param {{raw?: boolean, signal?: AbortSignal}} [opts] raw → the Response itself (ok only)
 */
export async function portalRequest(method, url, body, { raw = false, signal } = {}) {
  const headers = { Accept: raw ? 'application/pdf, application/json' : 'application/json' };
  const init = { method, credentials: 'include', headers, signal };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    const err = new Error('network_error');
    err.status = 0;
    err.data = null;
    throw err;
  }
  if (!res.ok) {
    const err = await readError(res);
    if (res.status === 401 && isSessionRoute(url)) notifyExpired(url, err.data);
    throw err;
  }
  if (raw) return res;
  if ((res.headers.get('content-type') || '').includes('application/json')) return res.json();
  return res.text();
}

export const papi = {
  get: (url, opts) => portalRequest('GET', url, undefined, opts),
  post: (url, body, opts) => portalRequest('POST', url, body === undefined ? {} : body, opts),
  put: (url, body, opts) => portalRequest('PUT', url, body === undefined ? {} : body, opts),
  patch: (url, body, opts) => portalRequest('PATCH', url, body === undefined ? {} : body, opts),
  del: (url, opts) => portalRequest('DELETE', url, undefined, opts),
};

/**
 * Fetch a PDF (GET, or POST with a JSON body such as {password}) and hand it
 * to the browser as a download. The file is never kept: the object URL is
 * released right after the click.
 * @returns {Promise<string>} the file name used
 */
export async function savePdf(url, { method = 'GET', body, fallbackName = 'document.pdf' } = {}) {
  const res = await portalRequest(method, url, method === 'GET' ? undefined : body || {}, { raw: true });
  const disposition = res.headers.get('content-disposition') || '';
  const m = /filename="?([^";]+)"?/i.exec(disposition);
  const name = (m && m[1]) || fallbackName;
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
  return name;
}
