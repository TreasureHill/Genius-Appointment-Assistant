import { Fragment, Suspense, lazy } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './auth.jsx';
import Layout from './components/Layout.jsx';
import { NoModules, RequireAccess } from './components/Access.jsx';
import { DOCUSIGN_CONSENT_LANDING, LOT_PAGE_MODULES, isDocusignConsentReturn } from './access.js';
import Login from './pages/Login.jsx';
import SetPassword from './pages/SetPassword.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Projects from './pages/Projects.jsx';
import ProjectDetail from './pages/ProjectDetail.jsx';
import ProjectBoard from './pages/ProjectBoard.jsx';
import LotDetail from './pages/LotDetail.jsx';
import Templates from './pages/Templates.jsx';
import TemplateEditor from './pages/TemplateEditor.jsx';
import SheetImport from './pages/SheetImport.jsx';
import Queue from './pages/Queue.jsx';
import Activity from './pages/Activity.jsx';
import Settings from './pages/Settings.jsx';
import CalendlyEvents from './pages/CalendlyEvents.jsx';
import Reports from './pages/Reports.jsx';
import Reviews from './pages/Reviews.jsx';
import Contracts from './pages/Contracts.jsx';
import Clients from './pages/Clients.jsx';
import Revenue from './pages/Revenue.jsx';
import MonitoringSettings from './pages/MonitoringSettings.jsx';
import ContractDetail from './pages/ContractDetail.jsx';
import ContractSigningReturn from './pages/ContractSigningReturn.jsx';
import Users from './pages/Users.jsx';
import Account from './pages/Account.jsx';
import NotFound from './pages/NotFound.jsx';

// The homeowner portal is its own chunk (§5.1), so staff never download it.
const PortalApp = lazy(() => import('./portal/PortalApp.jsx'));

// What shows while the portal chunk loads (its stylesheet comes with it).
function PortalFallback() {
  return (
    <div role="status" aria-live="polite" style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#f4f6f9', color: '#5b6475', fontSize: 15 }}>
      Loading…
    </div>
  );
}

// Signed in, and with a password of their own: until then every staff
// route shows "Set your password" (the server refuses the rest with 403
// password_change_required).
function Protected({ children }) {
  const { user, loading, sessionKey } = useAuth();
  const location = useLocation();
  if (loading) return <div className="center">Loading…</div>;
  // Remember where the user was headed so Login can return them there.
  if (!user) return <Navigate to="/login" replace state={{ from: location }} />;
  if (user.mustChangePassword) return <SetPassword />;
  // Keyed by the account and its access: when this tab follows a sign-in made
  // in another tab (one browser, one sign-in), every page mounts again and
  // loads its data as that account, so nothing loaded for the previous one
  // stays on screen or is saved under the new one.
  return <Fragment key={sessionKey}>{children}</Fragment>;
}

// "/": the Genius Appointments dashboard, Contracts for monitoring-only
// users, or "no access yet" for an account without any module.
function Home() {
  const { can } = useAuth();
  if (can('appointments')) return <Dashboard />;
  if (can('monitoring')) return <Navigate to="/contracts" replace />;
  return <NoModules />;
}

// Route guards (design §2 / §5): module + level, or admin. The server
// answers 403 for the same calls; these show a friendly page instead.
const appointments = (page, level = 'staff') => (
  <RequireAccess module="appointments" level={level}>
    {page}
  </RequireAccess>
);
const monitoring = (page, level = 'staff') => (
  <RequireAccess module="monitoring" level={level}>
    {page}
  </RequireAccess>
);
// The Board and the lot page: Genius Appointments pages that Alarm Monitoring
// staff open too, read-only but for Mark closed in the lot's Alarm Monitoring
// card (access.js LOT_PAGE_MODULES).
const lotPages = (page) => <RequireAccess anyOf={LOT_PAGE_MODULES}>{page}</RequireAccess>;

// /settings is also DocuSign's consent redirect (DOCUSIGN_REDIRECT_URI
// defaults to APP_URL/settings, the address registered in DocuSign): after
// "Grant consent" DocuSign sends the browser back with ?code=… (or ?error=…
// when refused). The DocuSign card is in Alarm Monitoring settings, so that
// return goes there instead of Genius Appointments settings (Login does the
// same when the session ended meanwhile: access.js isDocusignConsentReturn).
function SettingsRoute() {
  const { pathname, search } = useLocation();
  if (isDocusignConsentReturn(pathname, search)) {
    return <Navigate to={DOCUSIGN_CONSENT_LANDING} replace />;
  }
  return appointments(<Settings />, 'manager');
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      {/* Homeowner portal: its own login and session, so it sits outside the
          admin Protected layout (whose catch-all would bounce it to /login). */}
      <Route
        path="/portal/*"
        element={
          <Suspense fallback={<PortalFallback />}>
            <PortalApp />
          </Suspense>
        }
      />
      {/* In-person signing return: the PURCHASER is holding the device here,
          so it gets a bare page (no admin navigation) even though the staff
          session is what lets it talk to the API. */}
      <Route
        path="/contracts/:id/signing-return"
        element={
          <Protected>
            <main className="main kiosk">{monitoring(<ContractSigningReturn />)}</main>
          </Protected>
        }
      />
      <Route
        element={
          <Protected>
            <Layout />
          </Protected>
        }
      >
        <Route path="/" element={<Home />} />
        {/* Genius Appointments */}
        <Route path="/board" element={lotPages(<ProjectBoard />)} />
        <Route path="/projects" element={appointments(<Projects />)} />
        <Route path="/projects/:id" element={appointments(<ProjectDetail />)} />
        <Route path="/lots/:id" element={lotPages(<LotDetail />)} />
        <Route path="/templates" element={appointments(<Templates />)} />
        <Route path="/templates/new" element={appointments(<TemplateEditor />)} />
        <Route path="/templates/:id" element={appointments(<TemplateEditor />)} />
        <Route path="/import" element={appointments(<SheetImport />)} />
        <Route path="/queue" element={appointments(<Queue />)} />
        <Route path="/activity" element={appointments(<Activity />)} />
        {/* The old History page is folded into Activity (same data, more filters). */}
        <Route path="/history" element={<Navigate to="/activity" replace />} />
        <Route path="/calendly" element={appointments(<CalendlyEvents />)} />
        <Route path="/reports" element={appointments(<Reports />)} />
        <Route path="/reviews" element={appointments(<Reviews />)} />
        <Route path="/settings" element={<SettingsRoute />} />
        {/* Alarm Monitoring. Sub-pages are static segments, declared before
            the dynamic contract page so the intent is explicit. */}
        <Route path="/contracts" element={monitoring(<Contracts />)} />
        <Route path="/contracts/clients" element={monitoring(<Clients />)} />
        <Route path="/contracts/clients/new" element={monitoring(<Clients wizard />)} />
        <Route path="/contracts/revenue" element={monitoring(<Revenue />, 'manager')} />
        <Route path="/contracts/settings" element={monitoring(<MonitoringSettings />, 'manager')} />
        <Route path="/contracts/:id" element={monitoring(<ContractDetail />)} />
        {/* Everyone: their account. Admins: the users. */}
        <Route path="/account" element={<Account />} />
        <Route
          path="/users"
          element={
            <RequireAccess admin>
              <Users />
            </RequireAccess>
          }
        />
        {/* Unknown paths get a real 404 inside the app shell instead of a
            silent redirect to the dashboard. */}
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
