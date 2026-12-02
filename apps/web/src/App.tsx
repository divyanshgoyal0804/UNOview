import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { Shell } from './components/Shell';
import { Loading } from './components/ui';
import { AuthProvider, useAuth } from './lib/auth';
import { AlertsPage } from './pages/Alerts';
import { CameraDetailPage } from './pages/CameraDetail';
import { DeviceDetailPage, DevicesPage } from './pages/Devices';
import { DiscoveryPage } from './pages/Discovery';
import { LivePage } from './pages/Live';
import { LoginPage } from './pages/Login';
import { OverviewPage } from './pages/Overview';
import { PlaybackPage } from './pages/Playback';
import { SettingsPage } from './pages/Settings';

function Routed() {
  const { user, ready } = useAuth();
  if (!ready) return <Loading label="Starting" />;
  if (!user) return <LoginPage />;
  const admin = user.role === 'admin';
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<OverviewPage />} />
        <Route path="live" element={<LivePage />} />
        <Route path="playback" element={<PlaybackPage />} />
        <Route path="alerts" element={<AlertsPage />} />
        <Route path="cameras/:id" element={<CameraDetailPage />} />
        {admin && (
          <>
            <Route path="devices" element={<DevicesPage />} />
            <Route path="devices/:id" element={<DeviceDetailPage />} />
            <Route path="discovery" element={<DiscoveryPage />} />
            <Route path="settings" element={<SettingsPage />} />
          </>
        )}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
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
