import { useEffect, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { PublicShell } from '../PortalShell.jsx';
import { readHashToken } from '../portalAuth.jsx';
import { takeSignToken } from './signToken.js';
import { HeaderCall } from './SignParts.jsx';
import SignReview from './SignReview.jsx';
import SignDone from './SignDone.jsx';
import './sign.css';

// /portal/sign/* — the signing pages of an agreement delivered by the app
// (§7.2). They need no portal session: the token of the emailed link is the
// credential. It is read from the address bar once, kept in this tab's
// sessionStorage and removed from the address bar before anything renders.
//
//   /portal/sign#t=<token>   review, download, Review and sign, Something is
//                            wrong, Decline
//   /portal/sign/done?c&r    after DocuSign: signed, waiting, processing
export default function SignApp() {
  // Read before the first paint (a function initializer).
  const [link, setLink] = useState(takeSignToken);
  const [round, setRound] = useState(0);
  // A newer link opened in this same tab while a signing page is open: only
  // the fragment changes, so the page does not reload. Take the new token
  // and start the pages again with it.
  useEffect(() => {
    function onHash() {
      if (!readHashToken()) return;
      setLink(takeSignToken());
      setRound((n) => n + 1);
    }
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return (
    <PublicShell aside={<HeaderCall />}>
      <Routes key={round}>
        <Route index element={<SignReview link={link} />} />
        <Route path="done" element={<SignDone link={link} />} />
        <Route path="*" element={<Navigate to="/portal/sign" replace />} />
      </Routes>
    </PublicShell>
  );
}
