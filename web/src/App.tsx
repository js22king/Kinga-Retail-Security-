import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { SessionProvider } from './session';
import { KingaProvider } from './app/store';
import Shell from './app/Shell';
import { Alerts, Home, IncidentDetail, Live } from './app/screens-main';
import { About, Access, Admin, CaseView, Reports, Security, Settings, Shipments, Terms, WatchMode } from './app/screens-more';
// Older detail pages, now reached from the Admin console.
import Modules from './pages/Modules';
import StoreMap from './pages/StoreMap';
import Evidence from './pages/Evidence';
import CameraMap from './pages/CameraMap';
import TrackPage from './pages/TrackPage';
import AlertCenter from './components/AlertCenter';
import './app/app.css';

// HashRouter so deep links work on static hosting (Amplify, artifact preview) without rewrite rules.
export default function App() {
  return (
    <SessionProvider>
      <KingaProvider>
        <HashRouter>
          <Routes>
            <Route element={<Shell />}>
              <Route index element={<Home />} />
              <Route path="live" element={<Live />} />
              <Route path="alerts" element={<Alerts />} />
              <Route path="alerts/:id" element={<IncidentDetail />} />
              <Route path="shipments" element={<Shipments />} />
              <Route path="access" element={<Access />} />
              <Route path="watch/:id" element={<WatchMode />} />
              <Route path="admin" element={<Admin />} />
              <Route path="admin/devices" element={<Modules />} />
              <Route path="admin/map" element={<StoreMap />} />
              <Route path="admin/evidence" element={<Evidence />} />
              <Route path="admin/cameras" element={<CameraMap />} />
              <Route path="track/:id" element={<TrackPage />} />
              <Route path="reports" element={<Reports />} />
              <Route path="settings" element={<Settings />} />
              <Route path="security" element={<Security />} />
              <Route path="about" element={<About />} />
              <Route path="terms" element={<Terms />} />
              <Route path="case" element={<CaseView />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Route>
          </Routes>
          {/* Alarm pop-ups for the admin watching the console (camera, zone, Watch live link). */}
          <AlertCenter />
        </HashRouter>
      </KingaProvider>
    </SessionProvider>
  );
}
