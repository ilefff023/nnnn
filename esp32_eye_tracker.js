(function() {
  'use strict';

  // ── CONFIG ────────────────────────────────────────────────────────────────
  function getESP32BaseUrl() {
    return 'http://' + (localStorage.getItem('esp32_ip') || '172.20.10.2') + ':81';
  }
  const DEFAULT_BACKEND = 'http://127.0.0.1:8000';
  const BACKEND_ORIGIN = window.location.protocol.startsWith('http')
    ? `${window.location.protocol}//${window.location.hostname}:8000`
    : DEFAULT_BACKEND;
  const BACKEND_URL = `${BACKEND_ORIGIN}/api/vision_update`;
  const STREAM_PATH = '/stream';
  const SNAPSHOT_PATH = '/snapshot';

  // ── STATE ─────────────────────────────────────────────────────────────────
  let streamConnected = false;
  let retryTimeout = null;
  let snapshotTimer = null;
  let snapshotMode = false;

  // ── DOM ELEMENTS ──────────────────────────────────────────────────────────
  const camStream = document.getElementById('camStream');
  const camOverlay = document.getElementById('camOverlay');
  const camBlinkCount = document.getElementById('camBlinkCount');
  const camEyeState = document.getElementById('camEyeState');
  const camDot = document.getElementById('camDot');
  const camStatus = document.getElementById('camStatus');
  const camOffline = document.getElementById('camOffline');

  // ── UI HELPERS (aligned with eye_tracker_engine.js) ──────────────────────
  function updateText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  function updateHTML(id, html) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  }

  function updateStyle(id, property, value) {
    const el = document.getElementById(id);
    if (el) {
      el.style[property] = value;
    }
  }

  function updateChip(id, text, className) {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = text;
      el.className = className;
    }
  }

  // ── ESP32 STREAM MANAGEMENT ──────────────────────────────────────────────
  function getESP32Url(path = STREAM_PATH) {
    return `${getESP32BaseUrl()}${path}`;
  }

  function setCamStatus({ label, online, showOverlay, showOffline }) {
    updateStyle('camDot', 'background', online ? 'var(--ok)' : 'var(--danger)');
    updateStyle('camDot', 'animationPlayState', online ? 'paused' : 'paused');
    updateText('camStatus', label);
    updateStyle('camOffline', 'display', showOffline ? 'flex' : 'none');
    updateStyle('camStream', 'display', online ? 'block' : 'none');
    if (camOverlay) camOverlay.style.display = showOverlay ? 'flex' : 'none';
  }

  function clearSnapshotPolling() {
    if (snapshotTimer) {
      clearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
    snapshotMode = false;
  }

  function scheduleSnapshotPoll() {
    if (snapshotTimer) clearTimeout(snapshotTimer);
    snapshotTimer = setTimeout(() => {
      if (!snapshotMode || !camStream) return;
      camStream.src = getESP32Url(SNAPSHOT_PATH) + '?t=' + Date.now();
    }, 700);
  }

  function startSnapshotPolling() {
    if (!camStream) return;
    snapshotMode = true;
    console.warn('🔁 Falling back to ESP32 snapshot polling');
    setCamStatus({ label: 'Snapshot…', online: false, showOverlay: false, showOffline: true });
    camStream.removeAttribute('crossorigin');

    camStream.onload = function() {
      console.log('✅ ESP32 snapshot loaded');
      streamConnected = true;
      setCamStatus({ label: 'En ligne (snapshot)', online: true, showOverlay: true, showOffline: false });
      if (window.eyeTracker && typeof window.eyeTracker.start === 'function') {
        window.eyeTracker.start();
      }
      scheduleSnapshotPoll();
    };

    camStream.onerror = function() {
      console.error('❌ ESP32 snapshot failed to load from:', getESP32Url(SNAPSHOT_PATH));
      streamConnected = false;
      setCamStatus({ label: 'Hors ligne', online: false, showOverlay: false, showOffline: true });
      if (window.eyeTracker && typeof window.eyeTracker.stop === 'function') {
        window.eyeTracker.stop();
      }
      scheduleSnapshotPoll();
    };

    camStream.src = getESP32Url(SNAPSHOT_PATH) + '?t=' + Date.now();
  }

  function connectStream() {
    if (!camStream) return;

    clearSnapshotPolling();
    snapshotMode = false;
    streamConnected = false;

    const streamUrl = getESP32Url(STREAM_PATH);
    console.log('🔌 Connecting to ESP32 stream:', streamUrl);
    setCamStatus({ label: 'Connexion…', online: false, showOverlay: false, showOffline: true });

    camStream.removeAttribute('crossorigin');
    camStream.onload = function() {
      console.log('✅ ESP32 stream loaded successfully');
      streamConnected = true;
      setCamStatus({ label: 'En ligne', online: true, showOverlay: true, showOffline: false });
      if (window.eyeTracker && typeof window.eyeTracker.start === 'function') {
        window.eyeTracker.start();
      }
    };

    camStream.onerror = function() {
      console.error('❌ ESP32 stream failed to load from:', streamUrl);
      console.error('   Ensure ESP32 is powered on, connected to WiFi and has the stream endpoint available');
      streamConnected = false;
      setCamStatus({ label: 'Hors ligne', online: false, showOverlay: false, showOffline: true });
      if (window.eyeTracker && typeof window.eyeTracker.stop === 'function') {
        window.eyeTracker.stop();
      }
      startSnapshotPolling();
    };

    camStream.src = streamUrl + '?t=' + Date.now();

    // Timeout after 10 seconds
    setTimeout(() => {
      if (!streamConnected && !snapshotMode) {
        console.warn('⏱️  ESP32 stream timeout - switching to snapshot fallback');
        startSnapshotPolling();
      }
    }, 10000);
  }

  function disconnectStream() {
    streamConnected = false;
    clearSnapshotPolling();
    if (camStream) {
      camStream.src = '';
    }
    if (window.eyeTracker && typeof window.eyeTracker.stop === 'function') {
      window.eyeTracker.stop();
    }
    setCamStatus({ label: 'Déconnecté', online: false, showOverlay: false, showOffline: true });
  }

  // ── INTEGRATION WITH EYE TRACKER ENGINE ────────────────────────────────
  // Override pShowTab to handle scan tab activation
  const originalPShowTab = window.pShowTab;

  window.pShowTab = function(tab, el) {
    if (originalPShowTab) originalPShowTab(tab, el);

    if (tab === 'scan') {
      console.log('📱 Scan tab activated - connecting ESP32 stream...');
      connectStream();
    } else {
      // Stop stream and engine when leaving scan tab
      disconnectStream();
    }
  };

  // Retry function for manual reconnection
  window.dedCamRetry = function() {
    disconnectStream();
    connectStream();
  };

  document.addEventListener('DOMContentLoaded', () => {
    const scanButton = document.getElementById('pnav-scan');
    if (scanButton) {
      scanButton.addEventListener('click', () => {
        console.log('📱 scan tab button clicked → connectStream');
        connectStream();
      });
    }

    const scanTab = document.getElementById('ptab-scan');
    if (scanTab && scanTab.classList.contains('active')) {
      console.log('📱 scan tab already active on load → connectStream');
      connectStream();
    }
  });

  // Add calibration button to scan card
  const scanCard = document.querySelector('#ptab-scan .card');
  if (scanCard && !document.getElementById('esp32CalibBtn')) {
    const calBtn = document.createElement('button');
    calBtn.id = 'esp32CalibBtn';
    calBtn.textContent = '⚙ Calibrer le seuil';
    calBtn.style.cssText = 'margin-top:14px;padding:8px 16px;background:var(--accent);color:#fff;border:none;border-radius:var(--r2);font-size:12px;font-family:"DM Sans",sans-serif;cursor:pointer;font-weight:500;';
    calBtn.onclick = function() {
      if (window.eyeTracker && typeof window.eyeTracker.calibrate === 'function') {
        window.eyeTracker.calibrate();
      } else {
        alert('Eye tracker engine not available for calibration');
      }
    };
    scanCard.appendChild(calBtn);
  }

  console.log('👁 ESP32 Stream Manager loaded');
  console.log('═══════════════════════════════════════════════════════════');
  console.log('📋 Configuration:');
  console.log('   ESP32 Base URL:', getESP32BaseUrl());
  console.log('   Backend Origin:', BACKEND_ORIGIN);
  console.log('═══════════════════════════════════════════════════════════');
  console.log('ℹ️  Instructions:');
  console.log('   1. Ensure ESP32 is powered on and connected to WiFi');
  console.log('   2. Click on "Scan Oculaire" tab to start');

  // ── EXPOSE API ─────────────────────────────────────────────────────────────
  window.esp32Tracker = {
    updateIP: function(newIP) {
      localStorage.setItem('esp32_ip', newIP);
      console.log('📹 ESP32 IP updated to:', newIP);
      if (streamConnected) {
        disconnectStream();
        connectStream();
      }
    },
    connect: connectStream,
    disconnect: disconnectStream,
  };
  console.log('   3. Check Network tab in DevTools if issues occur');
  console.log('═══════════════════════════════════════════════════════════');
})();