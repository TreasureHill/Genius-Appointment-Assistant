import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { authErrorText } from '../access.js';

export default function Templates() {
  const [list, setList] = useState([]);
  const [err, setErr] = useState('');
  useEffect(() => {
    api
      .get('/api/templates')
      .then((r) => setList(Array.isArray(r) ? r : []))
      .catch((e) => setErr(authErrorText(e, 'The templates could not be loaded.')));
  }, []);

  return (
    <div>
      <h1>
        Templates{' '}
        <Link to="/templates/new" style={{ fontSize: 13 }}>
          + new
        </Link>
      </h1>
      {err && <div className="card alert alert-err">{err}</div>}

      <div className="card" style={{ padding: 0 }}>
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Type</th>
              <th>Subject</th>
              <th>Default reminder</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {list.map((t) => (
              <tr key={t._id}>
                <td>
                  <Link to={`/templates/${t._id}`}>{t.name}</Link>
                </td>
                <td>{t.type}</td>
                <td>{t.subject}</td>
                <td>{t.isDefaultReminder ? '★' : ''}</td>
                <td className="muted nowrap">{new Date(t.updatedAt).toLocaleString()}</td>
              </tr>
            ))}
            {list.length === 0 && (
              <tr>
                <td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 20 }}>
                  No templates yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
