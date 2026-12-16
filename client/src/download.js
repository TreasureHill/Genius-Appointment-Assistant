import { api } from './api';
import { SERVER_ERROR_TEXT } from './access.js';

// Fetch a file through the API (cookie auth) and trigger a browser download.
// Shared by the Reviews exports, contract documents (admin) and the portal's
// signed-agreement downloads. Throws an Error with the server's error code on
// failure so callers can show it (an unexpected server failure, a bare
// { error: 'server_error' }, as the sentence instead, like api.js).
export async function downloadFile(url, fallbackName) {
  const res = await api.raw(url);
  if (!res.ok) {
    let msg = res.statusText;
    let data = null;
    try {
      data = await res.json();
      msg = data.error === 'server_error' && !data.message ? SERVER_ERROR_TEXT : data.error || data.message || msg;
    } catch {
      /* not json */
    }
    const err = new Error(msg || 'Download failed');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  const disposition = res.headers.get('content-disposition') || '';
  const m = /filename="?([^";]+)"?/i.exec(disposition);
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = (m && m[1]) || fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
