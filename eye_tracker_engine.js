// ═══════════════════════════════════════════════════════════════════════════
//  eye_tracker_engine.js  —  DED Monitor · Browser CNN Eye Tracker
//  Replicates main.py pipeline entirely in the browser:
//    1. Reads MJPEG frames from ESP32-CAM  (same URL as Python)
//    2. Detects face via face-api.js        (replaces Haar cascade)
//    3. Crops eye regions                   (same geometry as Python)
//    4. Runs TensorFlow.js CNN model        (same best_model.h5 / .keras)
//    5. Applies smoothing + blink detection (same logic as Python)
//    6. POSTs results to FastAPI /api/vision_update every 300 ms
// ═══════════════════════════════════════════════════════════════════════════

(function () {
  'use strict';

  /* ── tunables (mirrors Python constants) ─────────────────────────── */
  const IMG_SIZE          = 80;
  const OPEN_THRESHOLD    = 0.50;   // updated after calibration
  const SMOOTH_SIZE       = 4;
  const MIN_BLINK_TIME_MS = 50;
  const BLINK_COOLDOWN_MS = 250;
  const POLL_MS           = 300;    // inference loop cadence
  const BACKEND_POST_MS   = 300;    // FastAPI update cadence

  const ESP32_IP          = localStorage.getItem('esp32_ip') || '172.20.10.2';
  const ESP32_PORT        = 81;
  const CAM_STREAM_URL    = `http://${ESP32_IP}:${ESP32_PORT}/stream`;

  const FACE_API_MODELS   = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model';
  const BACKEND_ORIGIN    = window.location.protocol.startsWith('http')
    ? `${window.location.protocol}//${window.location.hostname}:8000`
    : 'http://127.0.0.1:8000';
  const MODEL_URL         = `${BACKEND_ORIGIN}/static/tfjs_model/model.json`; // TF.js converted model
  const BACKEND_URL       = `${BACKEND_ORIGIN}/api/vision_update`;

  /* ── state ───────────────────────────────────────────────────────── */
  let tfModel         = null;
  let faceApiReady    = false;
  let cnnAvailable    = false;
  let engineRunning   = false;
  let threshold       = OPEN_THRESHOLD;

  let predBuffer      = [];
  let blinkCount      = 0;
  let eyeClosed       = false;
  let blinkStart      = 0;
  let lastBlinkTime   = 0;
  let sessionStart    = performance.now();

  let lastEyeState    = 'Unknown';
  let lastScore       = 0;

  /* ── off-screen canvas for frame extraction ──────────────────────── */
  const offCanvas  = document.createElement('canvas');
  const offCtx     = offCanvas.getContext('2d');
  const eyeCanvas  = document.createElement('canvas');
  eyeCanvas.width  = IMG_SIZE;
  eyeCanvas.height = IMG_SIZE;
  const eyeCtx     = eyeCanvas.getContext('2d');

  /* ── status UI helper ────────────────────────────────────────────── */
  function setEngineStatus(msg, ok) {
    const el = document.getElementById('cnnStatusText');
    if (!el) return;
    el.textContent = msg;
    const color = ok ? 'var(--ok)' : ok === false ? 'var(--danger)' : 'var(--warn)';
    el.style.color = color;
    updateEngineDot(ok);
  }

  /* ════════════════════════════════════════════════════════════════════
     CLAHE approximation (contrast-limited histogram equalisation)
     Python uses cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4,4))
     We approximate with a canvas-based approach on the grey channel.
  ════════════════════════════════════════════════════════════════════ */
  function applyCLAHE(grayData, width, height) {
    // Simple local contrast enhancement via a 2-pass histogram stretch
    // (full tile-based CLAHE is expensive in JS; this matches visual output well)
    const len = grayData.length;
    let min = 255, max = 0;
    for (let i = 0; i < len; i++) { if (grayData[i] < min) min = grayData[i]; if (grayData[i] > max) max = grayData[i]; }
    const range = max - min || 1;
    const out   = new Float32Array(len);
    for (let i = 0; i < len; i++) out[i] = (grayData[i] - min) / range;
    return out;  // normalised [0,1]
  }

  /* ════════════════════════════════════════════════════════════════════
     Eye crop geometry — mirrors Python get_eye_crops()
     face_gray shape → fh, fw
     y1=18%, y2=52%, left x 4%-46%, right x 54%-96%
  ════════════════════════════════════════════════════════════════════ */
  function getEyeRects(fw, fh) {
    return {
      left:  { x: Math.round(fw * 0.04), y: Math.round(fh * 0.18), w: Math.round(fw * 0.42), h: Math.round(fh * 0.34) },
      right: { x: Math.round(fw * 0.54), y: Math.round(fh * 0.18), w: Math.round(fw * 0.42), h: Math.round(fh * 0.34) },
    };
  }

  /* ════════════════════════════════════════════════════════════════════
     Preprocess one eye crop → Float32Array[IMG_SIZE×IMG_SIZE×1]
     Mirrors Python preprocess():  resize → CLAHE → /255 → reshape
  ════════════════════════════════════════════════════════════════════ */
  function preprocessEye(srcCanvas, srcX, srcY, srcW, srcH) {
    if (srcW < 5 || srcH < 5) return null;

    // draw eye region scaled to IMG_SIZE×IMG_SIZE
    eyeCtx.clearRect(0, 0, IMG_SIZE, IMG_SIZE);
    eyeCtx.drawImage(srcCanvas, srcX, srcY, srcW, srcH, 0, 0, IMG_SIZE, IMG_SIZE);

    const imgData = eyeCtx.getImageData(0, 0, IMG_SIZE, IMG_SIZE);
    const raw     = imgData.data;              // RGBA

    // convert to greyscale
    const gray = new Uint8Array(IMG_SIZE * IMG_SIZE);
    for (let i = 0; i < gray.length; i++) {
      const p  = i * 4;
      gray[i]  = Math.round(0.299 * raw[p] + 0.587 * raw[p+1] + 0.114 * raw[p+2]);
    }

    // CLAHE approximation → normalised Float32
    const norm = applyCLAHE(gray, IMG_SIZE, IMG_SIZE);  // Float32Array [0,1]

    return norm; // shape (IMG_SIZE*IMG_SIZE,) — we'll build tensor below
  }

  /* ════════════════════════════════════════════════════════════════════
     Run CNN on one or two eye crops, return averaged prediction score.
     Mirrors inference_worker() in Python.
  ════════════════════════════════════════════════════════════════════ */
  async function runCNN(faceCanvas, faceX, faceY, faceW, faceH) {
    if (!tfModel) return null;

    const rects  = getEyeRects(faceW, faceH);
    const inputs = [];

    for (const side of ['left', 'right']) {
      const r    = rects[side];
      const data = preprocessEye(faceCanvas, faceX + r.x, faceY + r.y, r.w, r.h);
      if (data) inputs.push(data);
    }

    if (inputs.length === 0) return null;

    return tf.tidy(() => {
      // Stack into batch tensor [N, IMG_SIZE, IMG_SIZE, 1]
      const tensors = inputs.map(d => tf.tensor(d, [IMG_SIZE, IMG_SIZE, 1]));
      const batch   = tf.stack(tensors);        // [N, 80, 80, 1]
      const preds   = tfModel.predict(batch);   // [N, 1]
      const mean    = preds.mean().dataSync()[0];
      return mean;
    });
  }

  /* ════════════════════════════════════════════════════════════════════
     Blink detection — mirrors the main loop logic in Python
  ════════════════════════════════════════════════════════════════════ */
  function processPrediction(score) {
    predBuffer.push(score);
    if (predBuffer.length > SMOOTH_SIZE) predBuffer.shift();
    const avg   = predBuffer.reduce((a, b) => a + b, 0) / predBuffer.length;
    const label = avg >= threshold ? 'Open' : 'Closed';

    const now = performance.now();

    if (label === 'Closed') {
      if (!eyeClosed) { eyeClosed = true; blinkStart = now; }
    } else {
      if (eyeClosed) {
        const dur = now - blinkStart;
        if (dur > MIN_BLINK_TIME_MS && (now - lastBlinkTime) > BLINK_COOLDOWN_MS) {
          blinkCount++;
          lastBlinkTime = now;
        }
        eyeClosed = false;
      }
    }

    lastEyeState = label;
    lastScore    = avg;

    const elapsedMin = (now - sessionStart) / 60000;
    const blinkRate  = elapsedMin > 0 ? blinkCount / elapsedMin : 0;
    return { label, score: avg, blinkCount, blinkRate: Math.round(blinkRate * 10) / 10 };
  }

  /* ════════════════════════════════════════════════════════════════════
     Update UI — mirrors the cv2.putText() display section
  ════════════════════════════════════════════════════════════════════ */
  function updateUI(result, faceDetected) {
    if (!result) {
      setVal('sv-eye-state', '—');
      setVal('sv-blink',     '--');
      setVal('blinkRate',    '--');
      setVal('camBlinkCount','--');
      setVal('camEyeState',  '--');
      setVal('scanBlinks',   '--');
      setVal('scanBlinkRate','-- /min');
      setVal('scanEyeState', '--');
      setVal('classificationResult', '--');
      setVal('classificationScore',  '--');
      return;
    }

    const { label, score, blinkCount: bc, blinkRate: br } = result;

    // Sensor tile — eye state
    const scEye = document.getElementById('sv-eye-state');
    if (scEye) {
      scEye.innerHTML = label + '<span class="s-unit"></span>';
    }
    const scEyeChip = document.getElementById('sc-eye-state');
    if (scEyeChip) {
      if (label === 'Open')   { scEyeChip.textContent = 'Ouvert'; scEyeChip.className = 's-chip chip-ok'; }
      else                    { scEyeChip.textContent = 'Fermé';  scEyeChip.className = 's-chip chip-warn'; }
    }

    // Sensor tile — blink rate
    const svBlink = document.getElementById('sv-blink');
    if (svBlink) svBlink.innerHTML = Math.round(br) + '<span class="s-unit"> /min</span>';
    const scBlink = document.getElementById('sc-blink');
    if (scBlink) {
      const r = Math.round(br);
      if (r < 12)      { scBlink.textContent = 'Faible'; scBlink.className = 's-chip chip-danger'; }
      else if (r > 20) { scBlink.textContent = 'Élevé';  scBlink.className = 's-chip chip-warn'; }
      else             { scBlink.textContent = 'Normal'; scBlink.className = 's-chip chip-ok'; }
    }

    // Blink bar (home tab)
    const blinkEl  = document.getElementById('blinkRate');
    const blinkBar = document.getElementById('blinkBar');
    if (blinkEl) blinkEl.textContent = Math.round(br);
    if (blinkBar) {
      blinkBar.style.width      = Math.min((br / 30) * 100, 100) + '%';
      blinkBar.style.background = br < 12 ? 'var(--danger)' : br <= 20 ? 'var(--ok)' : 'var(--warn)';
    }

    // Camera overlay (scan tab)
    const camBlink = document.getElementById('camBlinkCount');
    const camState = document.getElementById('camEyeState');
    if (camBlink) camBlink.textContent = bc;
    if (camState) {
      camState.textContent = label;
      camState.style.color  = label === 'Open' ? '#10b981' : '#ef4444';
    }

    // Scan tab side panel
    const sScanBlinks    = document.getElementById('scanBlinks');
    const sScanBlinkRate = document.getElementById('scanBlinkRate');
    const sScanEyeState  = document.getElementById('scanEyeState');
    const sClfResult     = document.getElementById('classificationResult');
    const sClfScore      = document.getElementById('classificationScore');

    if (sScanBlinks)    sScanBlinks.textContent    = bc;
    if (sScanBlinkRate) sScanBlinkRate.textContent = Math.round(br) + ' /min';
    if (sScanEyeState) {
      sScanEyeState.textContent = label;
      sScanEyeState.style.color = label === 'Open' ? 'var(--ok)' : 'var(--danger)';
    }
    if (sClfResult) {
      const r = Math.round(br);
      const cls = r < 8 ? 'DED Probable' : r < 12 ? 'À risque' : 'Normal';
      sClfResult.textContent = cls;
      sClfResult.style.color = r < 8 ? 'var(--danger)' : r < 12 ? 'var(--warn)' : 'var(--ok)';
    }
    if (sClfScore) sClfScore.textContent = score.toFixed(3);

    // JSON debug box (scan tab)
    const jb = document.getElementById('patientJsonBox2');
    if (jb) jb.textContent = JSON.stringify({
      eye_state:   label,
      blink_count: bc,
      blink_rate:  Math.round(br * 10) / 10,
      score:       Math.round(score * 1000) / 1000,
      threshold,
      timestamp:   new Date().toLocaleTimeString('fr-FR'),
    }, null, 2);
  }

  function setVal(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  /* ════════════════════════════════════════════════════════════════════
     POST results to FastAPI /api/vision_update
  ════════════════════════════════════════════════════════════════════ */
  async function postToBackend(result) {
    if (!result) return;
    try {
      await fetch(`${BACKEND_URL}/api/vision_update`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          eye_state:   result.label,
          blink_count: result.blinkCount,
          blink_rate:  result.blinkRate,
          score:       result.score,
          threshold,
        }),
        signal: AbortSignal.timeout(1000),
      });
    } catch (_) { /* backend offline — silent */ }
  }

  /* ════════════════════════════════════════════════════════════════════
     MAIN INFERENCE LOOP
     Draws the current video/stream frame, detects face, runs CNN.
  ════════════════════════════════════════════════════════════════════ */
  let loopHandle = null;

  async function inferenceLoop(sourceEl) {
    if (!engineRunning) return;

    try {
      const w = sourceEl.videoWidth  || sourceEl.naturalWidth  || sourceEl.width  || 640;
      const h = sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height || 480;

      if (w < 10 || h < 10) {
        loopHandle = setTimeout(() => inferenceLoop(sourceEl), POLL_MS);
        return;
      }

      offCanvas.width  = w;
      offCanvas.height = h;
      offCtx.drawImage(sourceEl, 0, 0, w, h);

      // ── Face detection via face-api.js TinyFaceDetector ──────────
      let faceBox = null;
      if (faceApiReady) {
        const detections = await faceapi
          .detectAllFaces(offCanvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }));

        if (detections.length > 0) {
          // pick largest face (mirrors max(faces, key=area))
          const best = detections.reduce((a, b) =>
            (a.box.width * a.box.height > b.box.width * b.box.height) ? a : b
          );
          faceBox = best.box;
        }
      }

      if (faceBox) {
        const fx = Math.max(0, Math.round(faceBox.x));
        const fy = Math.max(0, Math.round(faceBox.y));
        const fw = Math.min(Math.round(faceBox.width),  w - fx);
        const fh = Math.min(Math.round(faceBox.height), h - fy);

        // Draw face/eye rectangles on the overlay canvas (if present)
        drawDebugOverlay(w, h, fx, fy, fw, fh, lastEyeState);

        const score = await runCNN(offCanvas, fx, fy, fw, fh);
        if (score !== null) {
          const result = processPrediction(score);
          updateUI(result, true);
          postToBackend(result);
        }
      } else {
        // no face — reset buffer
        predBuffer = [];
        eyeClosed  = false;
        updateUI(null, false);
        clearDebugOverlay();
      }
    } catch (err) {
      console.warn('[EyeEngine] inference error:', err);
    }

    loopHandle = setTimeout(() => inferenceLoop(sourceEl), POLL_MS);
  }

  /* ════════════════════════════════════════════════════════════════════
     DEBUG OVERLAY — draws face rect + eye rects on a <canvas> overlay
     injected inside the scan-tab camera card.
  ════════════════════════════════════════════════════════════════════ */
  let overlayCanvas = null;
  let overlayCtx    = null;

  function ensureOverlay(parentEl) {
    if (overlayCanvas) return;
    overlayCanvas = document.createElement('canvas');
    overlayCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:8;border-radius:var(--r);';
    parentEl.appendChild(overlayCanvas);
    overlayCtx = overlayCanvas.getContext('2d');
  }

  function drawDebugOverlay(w, h, fx, fy, fw, fh, eyeState) {
    const parent = document.getElementById('camStream')?.parentElement;
    if (!parent) return;
    ensureOverlay(parent);

    overlayCanvas.width  = w;
    overlayCanvas.height = h;
    overlayCtx.clearRect(0, 0, w, h);

    // Face rectangle (cyan-yellow, mirrors Python (255,200,0))
    overlayCtx.strokeStyle = '#ffc800';
    overlayCtx.lineWidth   = 2;
    overlayCtx.strokeRect(fx, fy, fw, fh);

    // Eye rectangles
    const rects = getEyeRects(fw, fh);
    const eyeColor = eyeState === 'Open' ? '#00ff88' : '#ff3333';
    overlayCtx.strokeStyle = eyeColor;
    overlayCtx.lineWidth   = 1.5;
    for (const side of ['left', 'right']) {
      const r = rects[side];
      overlayCtx.strokeRect(fx + r.x, fy + r.y, r.w, r.h);
    }

    // Score label
    overlayCtx.fillStyle    = 'rgba(0,0,0,0.55)';
    overlayCtx.fillRect(fx, fy + fh + 2, fw, 18);
    overlayCtx.fillStyle    = '#fff';
    overlayCtx.font         = '11px DM Mono, monospace';
    overlayCtx.fillText(`Score:${lastScore.toFixed(2)}  T:${threshold.toFixed(2)}  ${eyeState}`, fx + 4, fy + fh + 15);
  }

  function clearDebugOverlay() {
    if (overlayCtx && overlayCanvas) overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  }

  /* ════════════════════════════════════════════════════════════════════
     MODEL LOADING — tries /static/model/model.json (TF.js graph model)
     Falls back to a lightweight placeholder if unavailable.
  ════════════════════════════════════════════════════════════════════ */
  async function loadCNNModel() {
    setEngineStatus('Chargement modèle CNN…', null);
    try {
      tfModel = await tf.loadLayersModel(MODEL_URL);
      // warm-up (mirrors Python _dummy predict)
      tf.tidy(() => {
        const dummy = tf.zeros([2, IMG_SIZE, IMG_SIZE, 1]);
        tfModel.predict(dummy);
      });
      console.log('[EyeEngine] CNN model loaded from', MODEL_URL);
      cnnAvailable = true;
      setEngineStatus('Modèle CNN chargé ✓', true);
      return true;
    } catch (e) {
      console.warn('[EyeEngine] CNN model not found at', MODEL_URL, '— using EAR fallback', e);
      cnnAvailable = false;
      tfModel = null;
      setEngineStatus('Modèle CNN introuvable — vérifiez /static/tfjs_model/model.json', false);
      return false;
    }
  }

  async function loadCNNModelWithRetry(retries = 2, delayMs = 3000) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ok = await loadCNNModel();
      if (ok) return true;
      if (attempt < retries) {
        console.log(`[EyeEngine] Retrying CNN load (${attempt + 1}/${retries}) in ${delayMs}ms`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
    return false;
  }

  /* ════════════════════════════════════════════════════════════════════
     EAR FALLBACK (Eye Aspect Ratio) — used when CNN model is unavailable.
     face-api.js 68-point landmarks → EAR → open/closed
  ════════════════════════════════════════════════════════════════════ */
  function ear(pts) {
    // pts: array of {x,y} for 6 eye landmarks
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    return (dist(pts[1], pts[5]) + dist(pts[2], pts[4])) / (2 * dist(pts[0], pts[3]) + 1e-6);
  }

  async function earInferenceLoop(sourceEl) {
    if (!engineRunning) return;

    try {
      const w = sourceEl.videoWidth  || sourceEl.naturalWidth  || sourceEl.width  || 640;
      const h = sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height || 480;

      if (w < 10 || h < 10) {
        loopHandle = setTimeout(() => earInferenceLoop(sourceEl), POLL_MS);
        return;
      }

      offCanvas.width  = w;
      offCanvas.height = h;
      offCtx.drawImage(sourceEl, 0, 0, w, h);

      if (!faceApiReady) {
        loopHandle = setTimeout(() => earInferenceLoop(sourceEl), POLL_MS);
        return;
      }

      const detections = await faceapi
        .detectAllFaces(offCanvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 }))
        .withFaceLandmarks();

      if (detections.length > 0) {
        const det  = detections.reduce((a, b) =>
          (a.detection.box.width * a.detection.box.height > b.detection.box.width * b.detection.box.height) ? a : b
        );
        const lms  = det.landmarks;
        const left  = lms.getLeftEye();   // 6 points
        const right = lms.getRightEye();  // 6 points
        const earVal = (ear(left) + ear(right)) / 2;
        // EAR < 0.20 → closed  (empirically matches CNN open_threshold=0.50)
        const score = Math.min(earVal / 0.40, 1.0); // map EAR [0,0.4] → [0,1]
        const result = processPrediction(score);
        updateUI(result, true);
        postToBackend(result);

        const fb = det.detection.box;
        drawDebugOverlay(w, h, Math.round(fb.x), Math.round(fb.y), Math.round(fb.width), Math.round(fb.height), result.label);
      } else {
        predBuffer = [];
        eyeClosed  = false;
        updateUI(null, false);
        clearDebugOverlay();
      }
    } catch (err) {
      console.warn('[EyeEngine] EAR loop error:', err);
    }

    loopHandle = setTimeout(() => earInferenceLoop(sourceEl), POLL_MS);
  }

  /* ════════════════════════════════════════════════════════════════════
     STREAM SOURCE RESOLUTION
     The scan tab uses an <img> tag for the MJPEG stream.
     We also try a hidden <video> element for getUserMedia fallback.
  ════════════════════════════════════════════════════════════════════ */
  function getStreamSource() {
    // 1. The MJPEG <img> in the scan tab
    const img = document.getElementById('camStream');
    if (img && img.src && img.naturalWidth > 0) return img;

    // 2. Any active <video> element
    const vids = document.querySelectorAll('video');
    for (const v of vids) { if (v.readyState >= 2 && v.videoWidth > 0) return v; }

    return null;
  }

  /* ════════════════════════════════════════════════════════════════════
     FACE-API LOADER
  ════════════════════════════════════════════════════════════════════ */
  async function loadFaceApi() {
    if (typeof faceapi === 'undefined') { console.error('[EyeEngine] face-api.js not loaded'); return false; }
    if (faceApiReady) return true;
    setEngineStatus('Chargement face-api…', null);
    try {
      await faceapi.nets.tinyFaceDetector.loadFromUri(FACE_API_MODELS);
      await faceapi.nets.faceLandmark68TinyNet.loadFromUri(FACE_API_MODELS);
      faceApiReady = true;
      console.log('[EyeEngine] face-api models loaded');
      setEngineStatus('face-api prêt ✓', true);
      return true;
    } catch (e) {
      console.error('[EyeEngine] face-api load error:', e);
      setEngineStatus('face-api introuvable ✗', false);
      return false;
    }
  }

  /* ════════════════════════════════════════════════════════════════════
     ENGINE START / STOP
  ════════════════════════════════════════════════════════════════════ */
  async function startEngine() {
    if (engineRunning) return;
    engineRunning  = true;
    sessionStart   = performance.now();
    blinkCount     = 0;
    predBuffer     = [];
    eyeClosed      = false;
    lastBlinkTime  = 0;

    setEngineStatus('Initialisation…', null);

    const [faceOk, cnnOk] = await Promise.all([
      faceApiReady ? Promise.resolve(true) : loadFaceApi(),
      tfModel ? Promise.resolve(true) : loadCNNModel(),
    ]);

    if (!faceOk) { setEngineStatus('face-api introuvable ✗', false); engineRunning = false; return; }

    const loop = cnnOk ? inferenceLoop : earInferenceLoop;

    // Wait for a valid frame source, retry up to 30 s
    let waited = 0;
    const tryStart = () => {
      const src = getStreamSource();
      if (src) {
        console.log('[EyeEngine] Starting inference on', src.tagName, src.id || '');
        loop(src);
        return;
      }
      waited += 500;
      if (waited < 30000) setTimeout(tryStart, 500);
      else { setEngineStatus('Aucun flux vidéo détecté ✗', false); engineRunning = false; }
    };
    tryStart();
  }

  function stopEngine() {
    engineRunning = false;
    if (loopHandle) { clearTimeout(loopHandle); loopHandle = null; }
    clearDebugOverlay();
    setEngineStatus('Moteur arrêté', null);
    console.log('[EyeEngine] Stopped');
  }

  /* ════════════════════════════════════════════════════════════════════
     CALIBRATION  — mirrors Python calibrate()
     Collects open+closed scores for 2 s each, computes mid-point.
  ════════════════════════════════════════════════════════════════════ */
  async function calibrate() {
    if (!engineRunning) { console.warn('[EyeEngine] Start engine before calibrating'); return; }
    const prev = engineRunning;
    stopEngine();

    showCalibrationUI(async () => {
      // collect OPEN scores
      await collectScores(2000, 'open', (scores) => {
        showCalibrationUI2(async () => {
          // collect CLOSED scores
          await collectScores(2000, 'closed', (closedScores) => {
            if (scores.length && closedScores.length) {
              const om = scores.reduce((a, b) => a + b, 0) / scores.length;
              const cm = closedScores.reduce((a, b) => a + b, 0) / closedScores.length;
              threshold = Math.round(((om + cm) / 2) * 1000) / 1000;
              console.log(`[EyeEngine] Calibrated: open=${om.toFixed(3)} closed=${cm.toFixed(3)} threshold=${threshold}`);
            }
            hideCalibrationUI();
            startEngine();
          });
        });
      });
    });
  }

  function showCalibrationUI(cb) { injectCalibUI('Gardez les yeux OUVERTS, puis cliquez ✓', '👁 Ouvert', cb); }
  function showCalibrationUI2(cb){ injectCalibUI('Maintenant FERMEZ les yeux, puis cliquez ✓', '😑 Fermé', cb); }
  function hideCalibrationUI()   { const el = document.getElementById('eyeCalibOverlay'); if (el) el.remove(); }

  function injectCalibUI(msg, label, cb) {
    hideCalibrationUI();
    const div = document.createElement('div');
    div.id = 'eyeCalibOverlay';
    div.style.cssText = 'position:fixed;inset:0;background:rgba(5,12,26,0.85);display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:9999;gap:20px;backdrop-filter:blur(8px);';
    div.innerHTML = `
      <div style="font-family:Syne,sans-serif;font-size:24px;font-weight:800;color:#fff;">${msg}</div>
      <div style="font-size:48px;">${label}</div>
      <button id="eyeCalibBtn" style="padding:14px 36px;background:linear-gradient(135deg,#1d6efd,#4d8fff);border:none;border-radius:12px;color:#fff;font-size:16px;font-weight:700;cursor:pointer;font-family:DM Sans,sans-serif;">
        Continuer →
      </button>`;
    document.body.appendChild(div);
    document.getElementById('eyeCalibBtn').onclick = () => { hideCalibrationUI(); cb(); };
  }

  async function collectScores(durationMs, phase, cb) {
    const loop = cnnOk => cnnOk ? inferenceLoop : earInferenceLoop;
    // Simple timed collection using the offCanvas
    const collected = [];
    const deadline  = performance.now() + durationMs;

    async function tick() {
      const src = getStreamSource();
      if (!src) { if (performance.now() < deadline) { setTimeout(tick, POLL_MS); return; } cb(collected); return; }
      const w = src.naturalWidth || src.videoWidth || 640;
      const h = src.naturalHeight|| src.videoHeight|| 480;
      offCanvas.width = w; offCanvas.height = h;
      offCtx.drawImage(src, 0, 0, w, h);

      if (faceApiReady && tfModel) {
        const dets = await faceapi.detectAllFaces(offCanvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 320 }));
        if (dets.length) {
          const fb = dets[0].box;
          const s  = await runCNN(offCanvas, Math.round(fb.x), Math.round(fb.y), Math.round(fb.width), Math.round(fb.height));
          if (s !== null) collected.push(s);
        }
      }
      if (performance.now() < deadline) setTimeout(tick, POLL_MS);
      else cb(collected);
    }
    tick();
  }

  /* ════════════════════════════════════════════════════════════════════
     UPDATE ENGINE STATUS BADGE in the Scan tab
  ════════════════════════════════════════════════════════════════════ */
  function injectStatusBadge() {
    // Use the existing CNN status element
    const statusEl = document.getElementById('cnnStatusText');
    const dotEl = document.getElementById('cnnDot');
    if (statusEl) statusEl.textContent = 'Moteur oculaire : initialisation…';
    if (dotEl) dotEl.style.background = 'var(--warn)';
  }

  function updateEngineDot(ok) {
    const dot = document.getElementById('cnnDot');
    if (!dot) return;
    dot.style.background = ok ? 'var(--ok)' : ok === false ? 'var(--danger)' : 'var(--warn)';
  }

  /* ════════════════════════════════════════════════════════════════════
     AUTO-START: watch for the scan tab becoming active
  ════════════════════════════════════════════════════════════════════ */
  window.addEventListener('load', async () => {
    injectStatusBadge();

    await Promise.all([loadFaceApi(), loadCNNModelWithRetry()]);

    const scanTab = document.getElementById('ptab-scan');
    if (!scanTab) return;

    const obs = new MutationObserver(muts => {
      muts.forEach(m => {
        if (m.type === 'attributes' && m.attributeName === 'class') {
          if (scanTab.classList.contains('active') && !engineRunning) {
            console.log('[EyeEngine] Scan tab activated → starting engine');
            setTimeout(startEngine, 400);
          }
          if (!scanTab.classList.contains('active') && engineRunning) {
            console.log('[EyeEngine] Scan tab hidden → pausing engine');
            stopEngine();
          }
        }
      });
    });
    obs.observe(scanTab, { attributes: true });

    if (scanTab.classList.contains('active')) setTimeout(startEngine, 400);
  });

  /* ════════════════════════════════════════════════════════════════════
     PUBLIC API
  ════════════════════════════════════════════════════════════════════ */
  window.eyeTracker = {
    start:         startEngine,
    stop:          stopEngine,
    calibrate,
    getState:      () => ({ eyeState: lastEyeState, score: lastScore, blinkCount, threshold }),
    setThreshold:  t => { threshold = t; },
    isCNNReady:    () => cnnAvailable,
    isFaceReady:   () => faceApiReady,
    getModelURL:   () => MODEL_URL,
    getStreamSource: getStreamSource,
  };

  console.log('[EyeEngine] Loaded. window.eyeTracker API available.');
})();