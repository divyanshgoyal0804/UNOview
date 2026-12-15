import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { Shell } from './components/Shell';
import { Loading } from './components/ui';
import { AlertsProvider } from './lib/alerts';
import { AuthProvider, useAuth } from './lib/auth';
import { AlertDetailPage, AlertsPage } from './pages/Alerts';
import { CameraDetailPage } from './pages/CameraDetail';
import { DeviceDetailPage, DevicesPage } from './pages/Devices';
import { DiscoveryPage } from './pages/Discovery';
import { LivePage } from './pages/Live';
import { LogsPage } from './pages/Logs';
import { LoginPage } from './pages/Login';
import { NotificationsPage } from './pages/Notifications';
import { OverviewPage } from './pages/Overview';
import { PlaybackPage } from './pages/Playback';
import { RuleEditorPage, RulesPage } from './pages/Rules';
import { SettingsPage } from './pages/Settings';

/** Loaded on first visit: most people only watch cameras. */
const WorkforceLayout = lazy(() => import('./pages/workforce/Layout').then((m) => ({ default: m.WorkforceLayout })));

function Routed() {
  const { user, ready } = useAuth();
  if (!ready) return <Loading label="Starting" />;
  if (!user) return <LoginPage />;
  const admin = user.role === 'admin';
  return (
    <AlertsProvider>
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<OverviewPage />} />
        <Route path="live" element={<LivePage />} />
        <Route path="playback" element={<PlaybackPage />} />
        <Route path="alerts" element={<AlertsPage />} />
        <Route path="alerts/:id" element={<AlertDetailPage />} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="cameras/:id" element={<CameraDetailPage />} />
        <Route path="workforce/*" element={<Suspense fallback={<Loading />}><WorkforceLayout /></Suspense>} />
        {admin && (
          <>
            <Route path="devices" element={<DevicesPage />} />
            <Route path="devices/:id" element={<DeviceDetailPage />} />
            <Route path="discovery" element={<DiscoveryPage />} />
            <Route path="rules" element={<RulesPage />} />
            <Route path="rules/:siteId/:ruleId" element={<RuleEditorPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="logs" element={<LogsPage />} />
            <Route path="logs/:siteId" element={<LogsPage />} />
          </>
        )}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
    </AlertsProvider>
  );
}

export function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routed />
      </BrowserRouter>
    </AuthProvider>
  );
}
