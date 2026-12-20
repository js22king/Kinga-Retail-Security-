import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { GeoFix } from '../api/types';

/** Live GPS breadcrumb map for Premium modules (1 Hz fixes). */
export default function LiveMap({ track, height = 340 }: { track: GeoFix[]; height?: number }) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    if (!el.current || map.current) return;
    map.current = L.map(el.current, { zoomControl: true, attributionControl: true });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map.current);
    layer.current = L.layerGroup().addTo(map.current);
    return () => { map.current?.remove(); map.current = null; };
  }, []);

  useEffect(() => {
    if (!map.current || !layer.current || !track.length) return;
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#3b82f6';
    layer.current.clearLayers();
    const pts = track.map((f) => [f.lat, f.lng] as [number, number]);
    L.polyline(pts, { color: accent, weight: 4, opacity: 0.9 }).addTo(layer.current);
    L.circleMarker(pts[0], { radius: 6, color: accent, fillColor: '#0b1120', fillOpacity: 1, weight: 2 }).bindTooltip('Left store').addTo(layer.current);
    const lastFix = track[track.length - 1];
    L.circleMarker(pts[pts.length - 1], { radius: 9, color: '#fff', fillColor: '#dc3c3d', fillOpacity: 1, weight: 3 })
      .bindTooltip(`Latest fix · ${new Date(lastFix.ts).toLocaleTimeString()}${lastFix.speedKph ? ` · ${lastFix.speedKph} km/h` : ''}`, { permanent: true, direction: 'top', offset: [0, -8] })
      .addTo(layer.current);
    map.current.fitBounds(L.latLngBounds(pts).pad(0.25));
  }, [track]);

  return <div ref={el} className="map" style={{ height }} role="region" aria-label="Live GPS tracking map" />;
}
