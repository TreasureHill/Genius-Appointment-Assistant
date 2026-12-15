import React from 'react';
import ReactDOM from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';
import App from './App.jsx';
import { AuthProvider } from './auth.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import './styles.css';
import 'react-quill-new/dist/quill.snow.css';

// A data router (not <BrowserRouter>) so a page can stop an in-app
// navigation while it has unsaved changes (useBlocker, e.g. Alarm Monitoring
// settings). It has a single catch-all route: App keeps its own <Routes>, and
// the ErrorBoundary sits inside the route so a render error still shows the
// app's own recovery screen rather than the router's default one.
const router = createBrowserRouter(
  [
    {
      path: '*',
      element: (
        <ErrorBoundary>
          <AuthProvider>
            <App />
          </AuthProvider>
        </ErrorBoundary>
      ),
    },
  ],
  // v7 behaviours of loaders, actions, fetchers and hydration, which this app
  // does not use: opting in changes nothing here and keeps the development
  // console free of their deprecation notices.
  { future: { v7_fetcherPersist: true, v7_normalizeFormMethod: true, v7_partialHydration: true, v7_skipActionErrorRevalidation: true } }
);

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <RouterProvider router={router} />
    </ErrorBoundary>
  </React.StrictMode>
);
