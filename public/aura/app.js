// ── AuraScannerApp ──────────────────────────────────────────────────────────

const THRESHOLD_HIGH = 12;   // µT above baseline → POSITIVE
const THRESHOLD_LOW  = -12;  // µT below baseline → NEGATIVE
const BASELINE_SECS  = 3;    // seconds to calibrate baseline
const SCAN_DURATION  = 10;   // seconds per scan
const HISTORY_MAX    = 10;

const state = {
  scanning: false,
  baseline: null,
  baselineSamples: [],
  currentDelta: 0,
  result: 'neutral',
  history: JSON.parse(localStorage.getItem('aura_history') || '[]'),
  sensorX: 0, sensorY: 0, sensorZ: 0,
  magnitude: 0,
  sensorAvailable: false,
  permissionGranted: false,
  scanTimer: null,
  scanStartTime: null,
  deferredInstall: null,
};

// ── DOM refs ────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const rodContainer    = $('rod-container');
const resultLabel     = $('result-label');
const resultSubtitle  = $('result-subtitle');
const emfBar          = $('emf-bar');
const emfValue        = $('emf-value');
const btnScan         = $('btn-scan');
const statusDot       = $('status-dot');
const permOverlay     = $('permission-overlay');
const historyList     = $('history-list');
const noHistory       = $('no-history');
const sX              = $('s-x');
const sY              = $('s-y');
const sZ              = $('s-z');
const sMag            = $('s-mag');
const sResult         = $('s-result');
const installBanner   = $('install-banner');
const btnInstall      = $('btn-install');
const btnDismiss      = $('btn-dismiss');

// ── Service Worker ───────────────────────────────────────────────────────────
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// ── PWA Install ──────────────────────────────────────────────────────────────
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  state.deferredInstall = e;
  installBanner.classList.remove('hidden');
});

btnInstall.addEventListener('click', async () => {
  if (!state.deferredInstall) return;
  state.deferredInstall.prompt();
  const { outcome } = await state.deferredInstall.userChoice;
  if (outcome === 'accepted') installBanner.classList.add('hidden');
  state.deferredInstall = null;
});

btnDismiss.addEventListener('click', () => installBanner.classList.add('hidden'));

// ── Sensor Permission (iOS 13+) ───────────────────────────────────────────────
async function requestPermission() {
  if (typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const perm = await DeviceOrientationEvent.requestPermission();
      if (perm === 'granted') {
        state.permissionGranted = true;
        permOverlay.classList.add('hidden');
        initSensor();
      } else {
        resultSubtitle.textContent = 'Permission denied — sensor unavailable.';
      }
    } catch {
      permOverlay.classList.add('hidden');
      initSensor();
    }
  } else {
    state.permissionGranted = true;
    permOverlay.classList.add('hidden');
    initSensor();
  }
}

document.getElementById('btn-grant').addEventListener('click', requestPermission);

// ── Magnetometer / DeviceOrientationEvent ───────────────────────────────────
function initSensor() {
  // Try Generic Sensor API first (Android Chrome)
  if ('Magnetometer' in window) {
    try {
      const mag = new Magnetometer({ frequency: 10 });
      mag.addEventListener('reading', () => {
        state.sensorX = mag.x;
        state.sensorY = mag.y;
        state.sensorZ = mag.z;
        state.magnitude = Math.sqrt(mag.x**2 + mag.y**2 + mag.z**2);
        state.sensorAvailable = true;
        onSensorReading();
      });
      mag.addEventListener('error', () => fallbackToOrientation());
      mag.start();
      return;
    } catch { /* fall through */ }
  }
  fallbackToOrientation();
}

// Fallback: use DeviceOrientationEvent (less precise but available everywhere)
function fallbackToOrientation() {
  if ('DeviceOrientationEvent' in window) {
    window.addEventListener('deviceorientationabsolute', handleOrientation, true);
    window.addEventListener('deviceorientation', handleOrientation, true);
    state.sensorAvailable = true;
  } else {
    // Desktop fallback — simulate for testing
    simulateSensor();
  }
}

let _lastAlpha = 0;
function handleOrientation(e) {
  const alpha = e.alpha || 0;
  const beta  = e.beta  || 0;
  const gamma = e.gamma || 0;

  // Convert orientation angles to a proxy "field magnitude" using heading change
  const headingDelta = alpha - _lastAlpha;
  _lastAlpha = alpha;

  state.sensorX = gamma;
  state.sensorY = beta;
  state.sensorZ = alpha;
  // Use composite as magnitude proxy
  state.magnitude = Math.sqrt(beta**2 + gamma**2 + (alpha % 180)**2) / 10;
  state.sensorAvailable = true;
  onSensorReading();
}

// Desktop simulator for testing
function simulateSensor() {
  state.sensorAvailable = true;
  let t = 0;
  setInterval(() => {
    t += 0.05;
    state.sensorX = 20 * Math.sin(t);
    state.sensorY = 15 * Math.cos(t * 0.7);
    state.sensorZ = 30 + 10 * Math.sin(t * 0.3);
    state.magnitude = Math.sqrt(state.sensorX**2 + state.sensorY**2 + state.sensorZ**2);
    onSensorReading();
  }, 100);
}

// ── Sensor Reading Handler ────────────────────────────────────────────────────
function onSensorReading() {
  updateSensorDisplay();

  if (!state.scanning) return;

  const elapsed = (Date.now() - state.scanStartTime) / 1000;

  // Phase 1: collect baseline
  if (elapsed < BASELINE_SECS) {
    state.baselineSamples.push(state.magnitude);
    resultSubtitle.textContent = `Calibrating baseline… ${Math.ceil(BASELINE_SECS - elapsed)}s`;
    return;
  }

  // Set baseline once
  if (state.baseline === null && state.baselineSamples.length > 0) {
    state.baseline = state.baselineSamples.reduce((a, b) => a + b) / state.baselineSamples.length;
  }

  // Phase 2: scan
  if (state.baseline !== null) {
    state.currentDelta = state.magnitude - state.baseline;
    updateResult();
  }
}

// ── Result Logic ──────────────────────────────────────────────────────────────
function updateResult() {
  const delta = state.currentDelta;
  let result, label, subtitle;

  if (delta > THRESHOLD_HIGH) {
    result = 'positive';
    label  = '✦ POSITIVE';
    subtitle = 'Strong positive aura detected — elevated energy field';
  } else if (delta < THRESHOLD_LOW) {
    result = 'negative';
    label  = '✧ NEGATIVE';
    subtitle = 'Negative aura detected — depleted energy field';
  } else {
    result = 'neutral';
    label  = '◈ NEUTRAL';
    subtitle = `Scanning… Δ ${delta.toFixed(1)} µT from baseline`;
  }

  if (result !== state.result) {
    state.result = result;
    triggerHaptic(result);
  }

  // Update UI
  rodContainer.className = `rod-container ${result}`;
  resultLabel.className  = `result-label ${result}`;
  resultLabel.textContent = label;
  resultSubtitle.textContent = subtitle;
  statusDot.className    = `status-dot ${result === 'neutral' ? 'scanning' : result}`;

  // EMF bar — map delta to 0-100%
  const pct = Math.min(100, Math.max(0, ((delta + 30) / 60) * 100));
  emfBar.style.width = `${pct}%`;
  emfBar.style.background = result === 'positive' ? 'var(--positive)' :
                            result === 'negative' ? 'var(--negative)' : 'var(--neutral)';
  emfValue.textContent = `Δ ${delta > 0 ? '+' : ''}${delta.toFixed(1)} µT from baseline (${state.magnitude.toFixed(1)} µT current)`;

  sResult.textContent = result.toUpperCase();
  sResult.style.color = result === 'positive' ? 'var(--positive)' :
                        result === 'negative' ? 'var(--negative)' : 'var(--neutral)';
}

// ── Haptic Feedback ───────────────────────────────────────────────────────────
function triggerHaptic(result) {
  if (!navigator.vibrate) return;
  if (result === 'positive') navigator.vibrate([100, 50, 100]);
  else if (result === 'negative') navigator.vibrate([300]);
}

// ── Sensor Display ────────────────────────────────────────────────────────────
function updateSensorDisplay() {
  sX.textContent   = state.sensorX.toFixed(1);
  sY.textContent   = state.sensorY.toFixed(1);
  sZ.textContent   = state.sensorZ.toFixed(1);
  sMag.textContent = state.magnitude.toFixed(1);
}

// ── Scan Control ──────────────────────────────────────────────────────────────
btnScan.addEventListener('click', () => {
  if (state.scanning) {
    stopScan();
  } else {
    startScan();
  }
});

function startScan() {
  state.scanning      = true;
  state.baseline      = null;
  state.baselineSamples = [];
  state.currentDelta  = 0;
  state.result        = 'neutral';
  state.scanStartTime = Date.now();

  btnScan.textContent = '⏹ Stop Scanning';
  btnScan.classList.add('scanning');
  statusDot.className = 'status-dot scanning';
  rodContainer.className = 'rod-container scanning';
  resultLabel.className  = 'result-label neutral';
  resultLabel.textContent = '◈ CALIBRATING';
  resultSubtitle.textContent = 'Hold phone steady for baseline…';
  emfBar.style.width = '50%';

  if (!state.sensorAvailable) {
    simulateSensor();
  }

  // Auto-stop after scan duration
  state.scanTimer = setTimeout(() => stopScan(true), SCAN_DURATION * 1000);
}

function stopScan(auto = false) {
  state.scanning = false;
  clearTimeout(state.scanTimer);

  btnScan.textContent = '🔮 Start Aura Scan';
  btnScan.classList.remove('scanning');
  statusDot.className = `status-dot ${state.result !== 'neutral' ? state.result : ''}`;

  if (auto && state.result !== 'neutral') {
    // Save to history
    const entry = {
      result: state.result,
      delta: state.currentDelta.toFixed(1),
      magnitude: state.magnitude.toFixed(1),
      ts: Date.now(),
    };
    state.history.unshift(entry);
    if (state.history.length > HISTORY_MAX) state.history.pop();
    localStorage.setItem('aura_history', JSON.stringify(state.history));
    renderHistory();
    triggerHaptic(state.result);
  }

  if (state.result === 'neutral') {
    resultSubtitle.textContent = auto
      ? 'Scan complete — no significant aura detected'
      : 'Scan stopped';
  }
}

// ── History Render ────────────────────────────────────────────────────────────
function renderHistory() {
  if (state.history.length === 0) {
    noHistory.style.display = 'block';
    return;
  }
  noHistory.style.display = 'none';
  historyList.innerHTML = state.history.map(h => {
    const d = new Date(h.ts);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const date = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    const icon = h.result === 'positive' ? '✦' : '✧';
    return `<div class="history-item">
      <span class="hi-label ${h.result}">${icon} ${h.result.toUpperCase()}</span>
      <span class="hi-meta">Δ ${h.delta > 0 ? '+' : ''}${h.delta} µT &nbsp;·&nbsp; ${date} ${time}</span>
    </div>`;
  }).join('');
}

// ── Init ──────────────────────────────────────────────────────────────────────
(function init() {
  renderHistory();

  // iOS needs explicit permission request on user gesture
  if (typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function') {
    permOverlay.classList.remove('hidden');
  } else {
    permOverlay.classList.add('hidden');
    initSensor();
  }
})();
