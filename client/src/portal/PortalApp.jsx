import { Component, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, Outlet, useLocation } from 'react-router-dom';
import { PortalAuthProvider, isPayScope, loginPathFor, usePortalAuth } from './portalAuth.jsx';
import { PortalDataProvider } from './PortalData.jsx';
import PortalShell, { PortalAuthFrame, PortalLoadingScreen } from './PortalShell.jsx';
import PortalLogin from './PortalLogin.jsx';
import PortalForgot from './PortalForgot.jsx';
import PortalSetPassword from './PortalSetPassword.jsx';
import PortalPay from './PortalPay.jsx';
import PortalOverview from './PortalOverview.jsx';
import PortalBilling from './PortalBilling.jsx';
import PortalDocuments from './PortalDocuments.jsx';
import PortalHelp from './PortalHelp.jsx';
import PortalCancel from './PortalCancel.jsx';
import PortalProfile from './PortalProfile.jsx';
import PortalSetup from './PortalSetup.jsx';
import './portal.css';
import './portal-pages.css';

// The homeowner portal (/portal/*), loaded as its own chunk by App.jsx. It
// sits outside the staff layout, with its own session (PortalAuthProvider,
// /api/portal/me), its own branding (GET /api/portal/brand) and no staff
// calls at all. No TimezoneProvider: /me carries the business time zone.
//
//   /portal/login, /forgot, /set-password, /reset   public
//   /portal/pay      exchanges a pay link (#t=) or uses the session
//   /portal/sign/*   the signing pages (token links, no session needed)
//   everything else  a full (password) session; a pay-link session is sent
//                    to the pay page, a missing one to sign-in with ?next=

const SignApp = lazy(() => import('./sign/SignApp.jsx'));

// The app-wide boundary's recovery button goes to the staff dashboard, which
// a homeowner cannot open. This one keeps them in the portal.
class PortalErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[portal] page error:', error && error.message, info && info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <PortalAuthFrame label="Something went wrong">
        <h1 className="pt-auth-title">Something went wrong</h1>
        <p className="pt-auth-sub">This page could not be shown. Your account, payments and monitoring are not affected.</p>
        <button type="button" className="pt-btn pt-btn-primary pt-btn-block" onClick={() => window.location.assign('/portal')}>
          Back to my account
        </button>
      </PortalAuthFrame>
    );
  }
}

function PortalProtected() {
  const { me, loading } = usePortalAuth();
  const location = useLocation();
  if (loading) return <PortalLoadingScreen />;
  if (!me) return <Navigate to={loginPathFor(location)} replace />;
  // A pay-link session covers the pay page only (§5.4).
  if (isPayScope(me)) {
    const due = (me.contracts || []).find((c) => c.status === 'awaiting_payment');
    return <Navigate to={due ? `/portal/pay?contract=${encodeURIComponent(due.id)}` : '/portal/pay'} replace />;
  }
  return (
    <PortalDataProvider>
      <PortalShell>
        <Outlet />
      </PortalShell>
    </PortalDataProvider>
  );
}

export default function PortalApp() {
  const location = useLocation();
  return (
    // The provider sits outside the boundary so a page error keeps the
    // session; keying the boundary by path lets the next page recover.
    <PortalAuthProvider>
      <PortalErrorBoundary key={location.pathname}>
        <Routes>
          <Route path="login" element={<PortalLogin />} />
          <Route path="forgot" element={<PortalForgot />} />
          <Route path="set-password" element={<PortalSetPassword mode="set" />} />
          <Route path="reset" element={<PortalSetPassword mode="reset" />} />
          <Route path="pay" element={<PortalPay />} />
          <Route
            path="sign/*"
            element={
              <Suspense fallback={<PortalLoadingScreen label="Loading" />}>
                <SignApp />
              </Suspense>
            }
          />
          <Route element={<PortalProtected />}>
            <Route index element={<PortalOverview />} />
            <Route path="setup" element={<PortalSetup />} />
            <Route path="billing" element={<PortalBilling />} />
            <Route path="documents" element={<PortalDocuments />} />
            <Route path="help" element={<PortalHelp />} />
            <Route path="help/cancel" element={<PortalCancel />} />
            <Route path="profile" element={<PortalProfile />} />
            <Route path="*" element={<Navigate to="/portal" replace />} />
          </Route>
        </Routes>
      </PortalErrorBoundary>
    </PortalAuthProvider>
  );
}
