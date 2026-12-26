import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import Shell from './components/Shell';
import Dashboard from './pages/Dashboard';
import StoreMap from './pages/StoreMap';
import CameraMap from './pages/CameraMap';
import Modules from './pages/Modules';
import Evidence from './pages/Evidence';
import Settings from './pages/Settings';
import Incidents from './pages/Incidents';
import IncidentDetail from './pages/IncidentDetail';
import { SessionProvider } from './session';

// HashRouter so deep links work on static hosting (Amplify) without rewrite rules.
export default function App() {
  return (
    <SessionProvider>
      <HashRouter>
        <Routes>
          <Route element={<Shell />}>
            <Route index element={<Dashboard />} />
            <Route path="map" element={<StoreMap />} />
            <Route path="cameras" element={<CameraMap />} />
            <Route path="modules" element={<Modules />} />
            <Route path="evidence" element={<Evidence />} />
            <Route path="settings" element={<Settings />} />
            <Route path="incidents" element={<Incidents />} />
            <Route path="incidents/:id" element={<IncidentDetail />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </HashRouter>
    </SessionProvider>
  );
}
