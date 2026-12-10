import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BarcodeDetector as ZXingBarcodeDetector, prepareZXingModule, type BarcodeFormat, type DetectedBarcode } from 'barcode-detector/ponyfill';
import zxingWasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';

// Serve the ZXing WebAssembly decoder from this app instead of a public CDN so
// camera scanning works on the internal network without internet access.
prepareZXingModule({
  overrides: {
    locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? zxingWasmUrl : prefix + path)
  }
});

// Student ID cards use linear barcodes; QR is kept for printed QR badges.
// Rarely used 2D/GS1 formats are left out because each extra format adds
// decode time and chances of a false read.
const NATIVE_FORMATS = ['code_128', 'code_39', 'code_93', 'codabar', 'itf', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'qr_code'];
// For ZXing, "code_39" also enables the Code 32 and PZN pharmacy variants,
// which decode some 6-character numeric IDs (e.g. 100234) as a different
// value. Plain Code 39 only.
const ZXING_FORMATS: BarcodeFormat[] = ['code_128', 'code_39_standard', 'code_93', 'codabar', 'itf', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'qr_code'];

// Part of the frame that is decoded, matching the on-screen guide box.
const SCAN_REGION = { width: 0.9, height: 0.6 };
// A value must be read this many times in a row before it is accepted, which
// filters out the occasional misread of a partly visible or blurry barcode.
const REQUIRED_MATCHES = 2;
const MATCH_WINDOW_MS = 1500;
const DETECT_INTERVAL_MS = 80;

type Detector = { detect(source: CanvasImageSource): Promise<DetectedBarcode[]> };
type Engine = 'native' | 'zxing-wasm';

type ScannerStatus =
  | 'not-started'
  | 'insecure-context'
  | 'api-unavailable'
  | 'requesting-permission'
  | 'permission-denied'
  | 'no-camera'
  | 'scanner-ready'
  | 'scan-success'
  | 'scan-error';

type Props = {
  onResult: (text: string) => void;
  onError: (msg: string) => void;
  cooldownMs?: number;
  diagnosticsEnabled?: boolean;
  selectedScannerMode?: 'camera' | 'usb';
  lastScannerError?: string;
};

type TorchCapabilities = MediaTrackCapabilities & { torch?: boolean; zoom?: { min: number; max: number; step: number } };

const REAR_CAMERA_LABEL_PATTERN = /rear|back|environment/i;

// Prefer the browser's built-in detector (fast and accurate on Android/Chrome)
// when it supports the formats we need; otherwise use ZXing compiled to WASM.
async function createDetector(): Promise<{ detector: Detector; engine: Engine }> {
  const NativeDetector = (globalThis as { BarcodeDetector?: { new (options: { formats: string[] }): Detector; getSupportedFormats(): Promise<string[]> } }).BarcodeDetector;
  if (NativeDetector) {
    try {
      const supported = new Set(await NativeDetector.getSupportedFormats());
      const formats = NATIVE_FORMATS.filter((format) => supported.has(format));
      if (formats.includes('code_128') && formats.includes('code_39')) {
        return { detector: new NativeDetector({ formats }), engine: 'native' };
      }
    } catch {
      // Fall through to the WASM decoder.
    }
  }
  return { detector: new ZXingBarcodeDetector({ formats: ZXING_FORMATS }), engine: 'zxing-wasm' };
}

function normalizeValue(barcode: DetectedBarcode) {
  let value = barcode.rawValue.trim();
  // Codabar start/stop characters (A-D) are framing, not part of the ID.
  if (barcode.format === 'codabar') value = value.replace(/^[A-D]/i, '').replace(/[A-D]$/i, '');
  return value;
}

export default function QrScanner({ onResult, onError, cooldownMs = 1000, diagnosticsEnabled = false, selectedScannerMode = 'camera', lastScannerError }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const runIdRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const candidateRef = useRef<{ value: string; count: number; firstSeen: number } | null>(null);
  const lastAcceptedRef = useRef<{ value: string; timestamp: number } | null>(null);
  // Keep the latest callbacks and cooldown so the running detection loop never
  // uses values captured when the camera was started.
  const onResultRef = useRef(onResult);
  const onErrorRef = useRef(onError);
  const cooldownRef = useRef(cooldownMs);
  onResultRef.current = onResult;
  onErrorRef.current = onError;
  cooldownRef.current = cooldownMs;

  const [status, setStatus] = useState<ScannerStatus>('not-started');
  const [startupError, setStartupError] = useState('');
  const [engine, setEngine] = useState<Engine | null>(null);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number; step: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [resolution, setResolution] = useState('');

  const diagnostics = useMemo(() => {
    const hasMediaDevices = typeof navigator !== 'undefined' && 'mediaDevices' in navigator;
    return {
      isSecureContext: window.isSecureContext,
      hasMediaDevices,
      hasGetUserMedia: hasMediaDevices && typeof navigator.mediaDevices?.getUserMedia === 'function',
      hasNativeDetector: 'BarcodeDetector' in globalThis
    };
  }, []);

  const stopScanner = useCallback(() => {
    runIdRef.current += 1;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    candidateRef.current = null;
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }
    setTorchAvailable(false);
    setTorchOn(false);
    setZoomRange(null);
  }, []);

  const handleDetections = useCallback((barcodes: DetectedBarcode[]) => {
    const now = Date.now();
    const values = barcodes.map(normalizeValue).filter(Boolean);
    if (!values.length) return;
    const value = values[0];

    // A card that stays in view is not submitted again. Each sighting pushes
    // the cooldown forward, so the same card is accepted again only after it
    // has been out of view for the scan cooldown.
    const last = lastAcceptedRef.current;
    if (last && last.value === value && now - last.timestamp < cooldownRef.current) {
      last.timestamp = now;
      return;
    }

    const candidate = candidateRef.current;
    if (candidate && candidate.value === value && now - candidate.firstSeen < MATCH_WINDOW_MS) candidate.count += 1;
    else candidateRef.current = { value, count: 1, firstSeen: now };
    if (candidateRef.current!.count < REQUIRED_MATCHES) return;
    candidateRef.current = null;

    lastAcceptedRef.current = { value, timestamp: now };
    navigator.vibrate?.(60);
    setStatus('scan-success');
    onResultRef.current(value);
  }, []);

  const runDetectionLoop = useCallback((detector: Detector, runId: number) => {
    const canvas = canvasRef.current ?? (canvasRef.current = document.createElement('canvas'));
    const context = canvas.getContext('2d', { willReadFrequently: true });

    const tick = async () => {
      if (runId !== runIdRef.current) return;
      const video = videoRef.current;
      if (video && context && video.readyState >= video.HAVE_CURRENT_DATA && video.videoWidth > 0) {
        const sourceWidth = Math.round(video.videoWidth * SCAN_REGION.width);
        const sourceHeight = Math.round(video.videoHeight * SCAN_REGION.height);
        const sourceX = Math.round((video.videoWidth - sourceWidth) / 2);
        const sourceY = Math.round((video.videoHeight - sourceHeight) / 2);
        if (canvas.width !== sourceWidth) canvas.width = sourceWidth;
        if (canvas.height !== sourceHeight) canvas.height = sourceHeight;
        context.drawImage(video, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, sourceWidth, sourceHeight);
        try {
          const barcodes = await detector.detect(canvas);
          if (runId === runIdRef.current) handleDetections(barcodes);
        } catch {
          // A frame that fails to decode is normal while the card is moving.
        }
      }
      if (runId === runIdRef.current) timerRef.current = window.setTimeout(() => void tick(), DETECT_INTERVAL_MS);
    };
    void tick();
  }, [handleDetections]);

  const startScanner = useCallback(async () => {
    setStartupError('');
    const video = videoRef.current;
    if (!video) {
      setStatus('scan-error');
      onErrorRef.current('Camera preview is unavailable. Use USB scanner / manual entry mode.');
      return;
    }
    if (!window.isSecureContext) {
      stopScanner();
      setStatus('insecure-context');
      onErrorRef.current('Camera scanning requires HTTPS (or localhost). This page is not in a secure context, so camera permission cannot be requested here.');
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      stopScanner();
      setStatus('api-unavailable');
      onErrorRef.current('Camera API is unavailable in this browser context. Use USB scanner / manual entry mode.');
      return;
    }

    stopScanner();
    const runId = runIdRef.current;
    setStatus('requesting-permission');

    try {
      const baseVideo: MediaTrackConstraints = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
      let stream = await navigator.mediaDevices.getUserMedia({ video: { ...baseVideo, facingMode: { ideal: 'environment' } }, audio: false });

      // Labels are only available after permission is granted. If the browser
      // picked a front camera, switch to a labelled rear camera when there is one.
      const activeLabel = stream.getVideoTracks()[0]?.label || '';
      if (!REAR_CAMERA_LABEL_PATTERN.test(activeLabel)) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const rear = devices.find((device) => device.kind === 'videoinput' && REAR_CAMERA_LABEL_PATTERN.test(device.label));
        if (rear) {
          stream.getTracks().forEach((track) => track.stop());
          stream = await navigator.mediaDevices.getUserMedia({ video: { ...baseVideo, deviceId: { exact: rear.deviceId } }, audio: false });
        }
      }

      if (runId !== runIdRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      video.srcObject = stream;
      await video.play();

      const track = stream.getVideoTracks()[0];
      if (track) {
        try {
          await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] } as unknown as MediaTrackConstraints);
        } catch {
          // Continuous focus is optional and is not exposed by every browser/camera.
        }
        const capabilities = (track.getCapabilities?.() ?? {}) as TorchCapabilities;
        setTorchAvailable(Boolean(capabilities.torch));
        if (capabilities.zoom && capabilities.zoom.max > capabilities.zoom.min) {
          setZoomRange(capabilities.zoom);
          setZoom((track.getSettings() as MediaTrackSettings & { zoom?: number }).zoom ?? capabilities.zoom.min);
        }
        const settings = track.getSettings();
        setResolution(settings.width && settings.height ? `${settings.width}×${settings.height}` : '');
      }

      const { detector, engine: selectedEngine } = await createDetector();
      if (runId !== runIdRef.current) return;
      setEngine(selectedEngine);
      setStatus('scanner-ready');
      runDetectionLoop(detector, runId);
    } catch (error) {
      if (runId !== runIdRef.current) return;
      stopScanner();
      const domError = error instanceof DOMException ? error.name : '';
      const originalMessage = error instanceof Error ? error.message : String(error);
      const message = originalMessage.toLowerCase();
      setStartupError(originalMessage);

      if (domError === 'NotAllowedError' || domError === 'SecurityError' || message.includes('permission') || message.includes('denied')) {
        setStatus('permission-denied');
        onErrorRef.current('Camera permission was denied. Allow camera access and tap Start Camera Scanner again, or use USB/manual mode.');
        return;
      }
      if (domError === 'NotFoundError' || domError === 'OverconstrainedError' || message.includes('no camera')) {
        setStatus('no-camera');
        onErrorRef.current('No usable camera was found. Use USB scanner / manual entry mode.');
        return;
      }
      setStatus('scan-error');
      onErrorRef.current(`Scanner failed to start. ${originalMessage || 'Unknown error.'}`);
    }
  }, [runDetectionLoop, stopScanner]);

  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn }] } as unknown as MediaTrackConstraints);
      setTorchOn(!torchOn);
    } catch {
      setTorchAvailable(false);
    }
  }, [torchOn]);

  const changeZoom = useCallback(async (next: number) => {
    setZoom(next);
    const track = streamRef.current?.getVideoTracks()[0];
    try {
      await track?.applyConstraints({ advanced: [{ zoom: next }] } as unknown as MediaTrackConstraints);
    } catch {
      // Zoom is optional; ignore cameras that reject it.
    }
  }, []);

  useEffect(() => () => stopScanner(), [stopScanner]);

  const running = status === 'scanner-ready' || status === 'scan-success';

  return (
    <div className="scanner-card">
      <div className="button-row">
        <button type="button" className="primary" onClick={() => void startScanner()}>Start Camera Scanner</button>
        <button type="button" className="secondary" onClick={() => { stopScanner(); setStatus('not-started'); }}>Stop Camera Scanner</button>
        {running && torchAvailable && <button type="button" className="secondary" onClick={() => void toggleTorch()}>{torchOn ? 'Light off' : 'Light on'}</button>}
      </div>
      <div className="scanner-viewport">
        <video ref={videoRef} className="scanner-video" muted autoPlay playsInline controls={false} />
        {running && <div className="scanner-guide" style={{ width: `${SCAN_REGION.width * 100}%`, height: `${SCAN_REGION.height * 100}%` }} aria-hidden="true" />}
      </div>
      {running && zoomRange && <label className="scanner-zoom">Zoom
        <input type="range" min={zoomRange.min} max={zoomRange.max} step={zoomRange.step || 0.1} value={zoom} onChange={(event) => void changeZoom(Number(event.target.value))} />
      </label>}
      <p className="scanner-status">
        {status === 'not-started' && 'Camera not started. Tap Start Camera Scanner to request permission and use the rear camera when available.'}
        {status === 'insecure-context' && 'Camera scan is unavailable on this page right now. Use USB scanner / manual entry mode.'}
        {status === 'api-unavailable' && 'Camera scan is unavailable in this browser right now. Use USB scanner / manual entry mode.'}
        {status === 'requesting-permission' && 'Requesting camera permission… Please allow access in your browser prompt.'}
        {status === 'permission-denied' && 'Camera permission denied. You can allow permission in browser settings and retry, or use USB scanner / manual entry mode.'}
        {status === 'no-camera' && 'No camera found for this device/browser. Use USB scanner / manual entry mode.'}
        {status === 'scanner-ready' && 'Scanner ready. Hold the ID card inside the box with the barcode level, about 15–25 cm (6–10 in) from the camera. If it will not focus, move it back a little and use zoom.'}
        {status === 'scan-success' && 'Barcode read. Ready for the next card.'}
        {status === 'scan-error' && 'Scan error. Try again or switch to USB scanner / manual entry mode.'}
      </p>
      {diagnosticsEnabled && <div className="scanner-diagnostics">
        <p><strong>Scanner diagnostics:</strong></p>
        <ul>
          <li>Selected scanner mode: <strong>{selectedScannerMode}</strong></li>
          <li>Decoder: <strong>{engine === 'native' ? 'Browser BarcodeDetector' : engine === 'zxing-wasm' ? 'ZXing (WebAssembly)' : 'not started'}</strong></li>
          <li>Camera resolution: <strong>{resolution || 'unknown'}</strong></li>
          <li><code>window.isSecureContext</code>: <strong>{String(diagnostics.isSecureContext)}</strong></li>
          <li><code>navigator.mediaDevices.getUserMedia</code> available: <strong>{String(diagnostics.hasGetUserMedia)}</strong></li>
          <li>Native <code>BarcodeDetector</code> available: <strong>{String(diagnostics.hasNativeDetector)}</strong></li>
          {(lastScannerError || startupError) && <li>Last scanner error: <strong>{lastScannerError || startupError}</strong></li>}
        </ul>
      </div>}
      <p className="muted">If camera mode is unavailable, switch to USB Scanner / Manual ID Entry below to keep check-in moving.</p>
    </div>
  );
}
