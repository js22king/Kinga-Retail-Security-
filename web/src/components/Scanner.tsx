import { useEffect, useRef, useState } from 'react';
import { IconScan, IconX } from './icons';

// BarcodeDetector is in Chromium/Android and Safari 17+; elsewhere we fall back
// to typing or a USB/Bluetooth scanner (which types into the field + Enter).
declare global {
  interface Window { BarcodeDetector?: new (o?: { formats: string[] }) => { detect: (s: CanvasImageSource) => Promise<{ rawValue: string }[]> } }
}

/** Camera scan (QR on modules, UPC/EAN on products) with a manual entry fallback. */
export default function Scanner({ label, placeholder, onScan, formats = ['qr_code', 'ean_13', 'upc_a', 'code_128'], autoFocus }: {
  label: string; placeholder?: string; onScan: (value: string) => void; formats?: string[]; autoFocus?: boolean;
}) {
  const [value, setValue] = useState('');
  const [camera, setCamera] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const supported = typeof window !== 'undefined' && 'BarcodeDetector' in window && !!navigator.mediaDevices;

  useEffect(() => {
    if (!camera) return;
    let stream: MediaStream | null = null;
    let raf = 0;
    let stopped = false;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (!video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        const det = new window.BarcodeDetector!({ formats });
        const tick = async () => {
          if (stopped || !video.current) return;
          try {
            const codes = await det.detect(video.current);
            if (codes[0]) { onScan(codes[0].rawValue); setCamera(false); return; }
          } catch { /* frame not ready */ }
          raf = requestAnimationFrame(tick);
        };
        tick();
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'Camera unavailable');
        setCamera(false);
      }
    })();
    return () => { stopped = true; cancelAnimationFrame(raf); stream?.getTracks().forEach((t) => t.stop()); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera]);

  return (
    <div className="stack" style={{ gap: 8 }}>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (value.trim()) { onScan(value.trim()); setValue(''); } }}>
        <label className="grow">
          <span className="sr-only">{label}</span>
          <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={placeholder ?? label} autoFocus={autoFocus} inputMode="text" autoComplete="off" />
        </label>
        <button className="btn" type="submit">Enter</button>
        {supported && (
          <button className="btn btn-primary" type="button" onClick={() => setCamera((c) => !c)} aria-pressed={camera}>
            {camera ? <IconX width={18} /> : <IconScan width={18} />}{camera ? 'Stop' : 'Scan'}
          </button>
        )}
      </form>
      {camera && <video ref={video} className="scan-video" muted playsInline aria-label="Camera preview" />}
      {err && <div className="small" style={{ color: 'var(--critical)' }}>{err}</div>}
    </div>
  );
}
