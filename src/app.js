/**
 * RockID Pro v2 — Offline-First Hybrid Rock & Mineral Identification PWA
 * Coordinates camera/file input, on-device CV, Bayesian field-test engine,
 * offline GPS regional geology priors, IndexedDB persistence, and optional
 * apps-backend Gemini 2.5 Flash cloud verification.
 */

import {
  clearAllData,
  deleteScan,
  encodeBasicAuth,
  getSetting,
  listQueuedScans,
  listScans,
  migrateLegacyLocalStorage,
  saveScan,
  setSetting,
} from './db.js';
import { captureOfflineGPS } from './geology.js';
import { extractVisualFeatures } from './vision.js';
import { identifyRockOffline } from './bayesian.js';

const APPS_BACKEND_AI_URL = 'https://apps-backend-659234514529.us-west1.run.app/api/ai/generate';
const MAX_IMAGE_DIM = 1200;

const state = {
  rocks: [],
  geologyData: null,
  scans: [],
  activeScanId: null,
  currentImageBase64: null,
  visualFeatures: null,
  gpsContext: null,
  fieldTests: {
    hardness: 'any',
    acid: 'any',
    magnetic: 'any',
    grain: 'any',
    luster: 'any',
    heft: 'any',
    streak: 'any',
  },
  offlineResult: null,
  aiResult: null,
  stream: null,
  cameraMode: 'environment',
  backendUser: 'distantvision85@gmail.com',
  backendPass: '',
  useGpsPrior: true,
  activeTab: 'identify', // 'identify' | 'guide'
};

const $ = (id) => document.getElementById(id);

// --- Initialization ---
window.addEventListener('DOMContentLoaded', async () => {
  await migrateLegacyLocalStorage();
  await Promise.all([loadDatabases(), loadSettings()]);
  state.scans = await listScans(100);

  bindEvents();
  renderHistory();
  renderSyncBanner();
  renderFieldGuide('');
  updateConnectivityUI();
  registerServiceWorker();
});

async function loadDatabases() {
  try {
    const [rocksResp, geoResp] = await Promise.all([
      fetch('./data/rocks-db.json'),
      fetch('./data/bc-geology.json'),
    ]);
    const rocksJson = await rocksResp.json();
    state.rocks = rocksJson.rocks || [];
    state.geologyData = await geoResp.json();
    const countEl = $('db-count-badge');
    if (countEl) countEl.textContent = `${state.rocks.length} Offline Species`;
  } catch (err) {
    console.error('Failed to load offline databases:', err);
    showToast('Could not load local geology database.', 'error');
  }
}

async function loadSettings() {
  state.backendUser = await getSetting('backendUser', 'distantvision85@gmail.com');
  state.backendPass = await getSetting('backendPass', '');
  state.useGpsPrior = await getSetting('useGpsPrior', true);
}

// --- Event Binding ---
function bindEvents() {
  $('btn-camera').addEventListener('click', startCamera);
  $('btn-upload').addEventListener('click', () => $('file-upload').click());
  $('file-upload').addEventListener('change', handleFileUpload);
  $('btn-switch-cam').addEventListener('click', switchCamera);
  $('btn-capture').addEventListener('click', takePhoto);
  $('btn-stop-cam').addEventListener('click', stopCamera);
  $('btn-clear-preview').addEventListener('click', clearPreview);

  $('btn-identify-offline').addEventListener('click', runOfflineIdentification);
  $('btn-verify-ai').addEventListener('click', verifyWithCloudAI);
  $('btn-capture-gps').addEventListener('click', handleCaptureGps);
  $('btn-reset-tests').addEventListener('click', resetFieldTests);

  $('btn-history-mobile').addEventListener('click', toggleHistory);
  $('btn-close-history').addEventListener('click', toggleHistory);
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-close-settings').addEventListener('click', closeSettings);
  $('btn-save-settings').addEventListener('click', saveSettings);
  $('btn-clear-data').addEventListener('click', handleClearAllData);
  $('btn-sync-queue').addEventListener('click', syncQueuedScans);

  $('tab-identify').addEventListener('click', () => switchTab('identify'));
  $('tab-guide').addEventListener('click', () => switchTab('guide'));
  $('guide-search').addEventListener('input', (e) => renderFieldGuide(e.target.value));
  $('guide-category').addEventListener('change', () => renderFieldGuide($('guide-search').value));

  // Field-test chip clicks (live Bayesian re-ranking!)
  document.querySelectorAll('.test-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const testKey = chip.dataset.test;
      const val = chip.dataset.value;
      const nextVal = state.fieldTests[testKey] === val ? 'any' : val;
      state.fieldTests[testKey] = nextVal;
      syncFieldTestChipsUI();
      if (state.currentImageBase64 || Object.values(state.fieldTests).some((v) => v !== 'any')) {
        runOfflineIdentification({ silentSave: false });
      }
    });
  });

  // Drag & Drop + Clipboard Paste
  const dropZone = $('drop-zone');
  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach((evt) => {
    document.body.addEventListener(evt, (e) => e.preventDefault(), false);
  });
  dropZone.addEventListener('dragover', () => dropZone.classList.add('dragover'));
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', (e) => {
    dropZone.classList.remove('dragover');
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processFile(e.dataTransfer.files[0]);
    }
  });
  dropZone.addEventListener('click', () => $('file-upload').click());

  window.addEventListener('paste', (e) => {
    const items = (e.clipboardData || e.originalEvent?.clipboardData)?.items || [];
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) processFile(file);
        break;
      }
    }
  });

  window.addEventListener('online', () => {
    updateConnectivityUI();
    renderSyncBanner();
  });
  window.addEventListener('offline', () => {
    updateConnectivityUI();
    renderSyncBanner();
  });

  // Close settings modal on backdrop click
  $('settings-modal').addEventListener('click', (e) => {
    if (e.target === $('settings-modal')) closeSettings();
  });
}

function switchTab(tab) {
  state.activeTab = tab;
  $('tab-identify').classList.toggle('active', tab === 'identify');
  $('tab-guide').classList.toggle('active', tab === 'guide');
  $('view-identify').classList.toggle('hidden', tab !== 'identify');
  $('view-guide').classList.toggle('hidden', tab !== 'guide');
}

// --- Camera Handling (Fixed Lifecycle + Auto Downscaling) ---
async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Live camera not supported in this browser. Use Upload Photo.', 'error');
    return;
  }

  stopCameraStreamOnly();

  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: state.cameraMode, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    const video = $('camera-video');
    video.srcObject = state.stream;

    $('drop-zone').classList.add('hidden');
    $('input-controls').classList.add('hidden');
    $('preview-container').classList.add('hidden');
    $('results-view').classList.add('hidden');
    $('camera-container').classList.remove('hidden');
  } catch (err) {
    console.error('Camera error:', err);
    showToast('Could not access camera. Check permissions or upload a photo.', 'error');
    stopCamera();
  }
}

function stopCameraStreamOnly() {
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
}

function stopCamera() {
  stopCameraStreamOnly();
  $('camera-container').classList.add('hidden');
  if (!state.currentImageBase64) {
    $('drop-zone').classList.remove('hidden');
    $('input-controls').classList.remove('hidden');
  }
}

function switchCamera() {
  state.cameraMode = state.cameraMode === 'environment' ? 'user' : 'environment';
  startCamera();
}

function takePhoto() {
  if (navigator.vibrate) navigator.vibrate(40);
  const video = $('camera-video');
  if (!video.videoWidth) return;

  // Downscale camera capture to MAX_IMAGE_DIM just like uploaded files
  const { width, height } = fitDimensions(video.videoWidth, video.videoHeight, MAX_IMAGE_DIM);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(video, 0, 0, width, height);

  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  stopCameraStreamOnly();
  $('camera-container').classList.add('hidden');
  loadImage(dataUrl);
}

// --- Image Processing ---
function handleFileUpload(event) {
  const file = event.target.files?.[0];
  if (file) processFile(file);
  event.target.value = '';
}

function processFile(file) {
  if (!file.type || !file.type.startsWith('image/')) {
    showToast('Please select a valid image file (JPG, PNG, WebP).', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      const { width, height } = fitDimensions(img.width, img.height, MAX_IMAGE_DIM);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      loadImage(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => showToast('Could not decode that image file.', 'error');
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function fitDimensions(w, h, maxDim) {
  if (w <= maxDim && h <= maxDim) return { width: w, height: h };
  if (w > h) return { width: maxDim, height: Math.round(h * (maxDim / w)) };
  return { width: Math.round(w * (maxDim / h)), height: maxDim };
}

async function loadImage(dataUrl) {
  switchTab('identify');
  state.activeScanId = null;
  state.currentImageBase64 = dataUrl;
  state.aiResult = null;
  state.offlineResult = null;

  $('image-preview').src = dataUrl;
  $('preview-container').classList.remove('hidden');
  $('btn-identify-offline').classList.remove('hidden');
  $('btn-verify-ai').classList.remove('hidden');
  $('drop-zone').classList.add('hidden');
  $('input-controls').classList.add('hidden');
  $('results-view').classList.add('hidden');

  // Extract visual features immediately on-device
  try {
    state.visualFeatures = await extractVisualFeatures(dataUrl);
    renderVisualTelemetry(state.visualFeatures);
  } catch (err) {
    console.warn('Visual extraction error:', err);
    state.visualFeatures = null;
  }

  // Optionally grab offline GPS in background if enabled
  if (state.useGpsPrior && !state.gpsContext) {
    captureOfflineGPS(state.geologyData, 5000).then((gps) => {
      if (gps.available) {
        state.gpsContext = gps;
        renderGpsBadge();
      }
    });
  }

  // Automatically run instant offline identification!
  await runOfflineIdentification();
  scrollMainToTop();
}

function clearPreview() {
  state.activeScanId = null;
  state.currentImageBase64 = null;
  state.visualFeatures = null;
  state.offlineResult = null;
  state.aiResult = null;
  resetFieldTests(false);

  $('preview-container').classList.add('hidden');
  $('visual-telemetry').classList.add('hidden');
  $('results-view').classList.add('hidden');
  $('drop-zone').classList.remove('hidden');
  $('input-controls').classList.remove('hidden');
  $('btn-identify-offline').classList.remove('hidden');
  $('btn-verify-ai').classList.remove('hidden');
  $('file-upload').value = '';
}

function resetFieldTests(rerun = true) {
  Object.keys(state.fieldTests).forEach((k) => {
    state.fieldTests[k] = 'any';
  });
  syncFieldTestChipsUI();
  if (rerun && state.currentImageBase64) {
    runOfflineIdentification();
  }
}

function syncFieldTestChipsUI() {
  document.querySelectorAll('.test-chip').forEach((chip) => {
    const isActive = state.fieldTests[chip.dataset.test] === chip.dataset.value;
    chip.classList.toggle('active', isActive);
    chip.setAttribute('aria-pressed', String(isActive));
  });
}

async function handleCaptureGps() {
  const btn = $('btn-capture-gps');
  btn.disabled = true;
  btn.textContent = 'Locating GPS...';
  const gps = await captureOfflineGPS(state.geologyData, 10000);
  btn.disabled = false;
  btn.textContent = 'Update Offline GPS';

  if (gps.available) {
    state.gpsContext = gps;
    renderGpsBadge();
    showToast(`GPS locked: ${gps.label}`, 'success');
    if (state.currentImageBase64 || state.offlineResult) {
      await runOfflineIdentification();
    }
  } else {
    showToast(`GPS unavailable: ${gps.error}`, 'error');
  }
}

function renderGpsBadge() {
  const el = $('gps-status-badge');
  if (!state.gpsContext || !state.gpsContext.available) {
    el.textContent = 'GPS Geology Prior: Off';
    el.classList.remove('active');
    return;
  }
  el.textContent = `Region: ${state.gpsContext.label}`;
  el.classList.add('active');
}

function renderVisualTelemetry(vf) {
  const el = $('visual-telemetry');
  if (!vf) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  $('vf-swatch').style.backgroundColor = `rgb(${vf.meanRgb.join(',')})`;
  $('vf-color').textContent = vf.colorLabel;
  $('vf-grain').textContent = `${vf.edgeLevel} edge (${vf.avgEdge})`;
  $('vf-banding').textContent = vf.bandingCue ? 'Banded / Foliated cue' : 'Non-banded cue';
  $('vf-luster').textContent = vf.specularCue ? 'Reflective / Glassy cue' : 'Matte / Dull cue';
}

// --- Core Offline Bayesian Identification ---
async function runOfflineIdentification({ silentSave = false } = {}) {
  if (state.rocks.length === 0) {
    showToast('Offline geology database is still loading.', 'error');
    return;
  }

  const result = identifyRockOffline(state.rocks, {
    visualFeatures: state.visualFeatures,
    fieldTests: state.fieldTests,
    gpsContext: state.useGpsPrior ? state.gpsContext : null,
  });

  state.offlineResult = result;

  if (!silentSave) {
    const id = state.activeScanId || Date.now();
    state.activeScanId = id;
    const existing = state.scans.find((s) => s.id === id);

    const scanRecord = {
      id,
      timestamp: existing?.timestamp || new Date().toISOString(),
      imageBase64: state.currentImageBase64 || '',
      fieldTests: { ...state.fieldTests },
      gpsContext: state.gpsContext,
      visualFeatures: state.visualFeatures,
      offlineResult: result,
      aiResult: state.aiResult || existing?.aiResult || null,
      syncStatus: existing?.syncStatus === 'ai_verified' ? 'ai_verified' : (existing?.syncStatus || 'offline_only'),
    };

    await saveScan(scanRecord);
    state.scans = await listScans(100);
    renderHistory();
    renderSyncBanner();
  }

  displayResults();
}

// --- Optional Online Cloud AI Verification (apps-backend) ---
async function verifyWithCloudAI() {
  if (!state.currentImageBase64) {
    showToast('Add or capture a rock photo first for AI verification.', 'error');
    return;
  }

  // Ensure the scan exists in IndexedDB first
  if (!state.activeScanId) {
    await runOfflineIdentification();
  }

  if (!navigator.onLine) {
    const scan = state.scans.find((s) => s.id === state.activeScanId);
    if (scan) {
      scan.syncStatus = 'queued_for_ai';
      await saveScan(scan);
      state.scans = await listScans(100);
      renderHistory();
      renderSyncBanner();
    }
    showToast('Offline: saved in IndexedDB & queued for AI verification when back online.', 'info');
    return;
  }

  if (!state.backendUser || !state.backendPass) {
    openSettings();
    showToast('Enter your apps-backend credentials in Settings to use Cloud AI.', 'info');
    return;
  }

  const scan = state.scans.find((s) => s.id === state.activeScanId);
  if (!scan) return;

  setLoading(true, 'Consulting Gemini 2.5 Flash via apps-backend...');
  try {
    const aiResult = await requestCloudAI(scan);
    scan.aiResult = aiResult;
    scan.syncStatus = 'ai_verified';
    state.aiResult = aiResult;
    await saveScan(scan);
    state.scans = await listScans(100);
    renderHistory();
    renderSyncBanner();
    displayResults();
    showToast('Cloud AI verification complete!', 'success');
  } catch (err) {
    console.error('Cloud AI error:', err);
    showToast(`Cloud AI failed: ${err.message}`, 'error');
  } finally {
    setLoading(false);
  }
}

async function requestCloudAI(scan) {
  const rawImg = scan.imageBase64 || '';
  const commaIdx = rawImg.indexOf(',');
  const header = commaIdx >= 0 ? rawImg.slice(0, commaIdx) : '';
  const base64Data = commaIdx >= 0 ? rawImg.slice(commaIdx + 1) : rawImg;
  if (!base64Data) {
    throw new Error('Missing image data for Cloud AI analysis.');
  }
  const mimeMatch = header.match(/^data:([^;]+);base64$/i);
  const imageMimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
  const fieldContext = Object.entries(scan.fieldTests || {})
    .filter(([, v]) => v && v !== 'any')
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
  const geoHint = scan.gpsContext?.label ? `Location geology context: ${scan.gpsContext.label}.` : '';
  const offlineHint = scan.offlineResult?.topMatch
    ? `Local field-test top candidates: ${scan.offlineResult.candidates.slice(0, 3).map((c) => c.rock.name).join(', ')}.`
    : '';

  const prompt = `You are a PhD-level field geologist. Analyze the rock/mineral in this image and return ONLY valid JSON matching this schema:
{
  "name": "Common name",
  "scientific_name": "Scientific or rock-type name",
  "type": "Igneous, Sedimentary, Metamorphic, or Mineral",
  "composition": ["Mineral A", "Mineral B"],
  "properties": {
    "hardness_estimate": "5.5 - 6.5",
    "grain_size": "fine / coarse / glassy",
    "luster": "dull / vitreous / metallic",
    "color_description": "dark grey",
    "streak": "white",
    "cleavage_fracture": "conchoidal",
    "special_features": "diagnostic field traits"
  },
  "confidence": 88,
  "description": "Concise geological description.",
  "similar_rocks": ["Look-alike 1", "Look-alike 2"],
  "alteration_notes": "Weathering or alteration observations.",
  "economic_uses": "Common economic or industrial uses."
}
User field tests observed: ${fieldContext || 'none provided'}.
${geoHint}
${offlineHint}`;

  const resp = await fetch(APPS_BACKEND_AI_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: encodeBasicAuth(state.backendUser, state.backendPass),
    },
    body: JSON.stringify({
      model: 'gemini-2.5-flash',
      contents: [
        {
          parts: [
            { text: prompt },
            { inline_data: { mime_type: imageMimeType, data: base64Data } },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1,
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    let msg = `Apps Backend HTTP ${resp.status}`;
    try {
      const parsed = JSON.parse(errText);
      msg = parsed.error?.message || parsed.error || msg;
    } catch (_) {}
    throw new Error(msg);
  }

  const data = await resp.json();
  const rawText = data.text || data.raw?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return parseModelJson(rawText);
}

function parseModelJson(rawText) {
  try {
    return JSON.parse(rawText);
  } catch (_) {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('Model did not return valid JSON.');
    return JSON.parse(match[0]);
  }
}

async function syncQueuedScans() {
  if (!navigator.onLine) {
    showToast('Still offline — connect to Wi-Fi or cell service to sync.', 'info');
    return;
  }
  if (!state.backendUser || !state.backendPass) {
    openSettings();
    return;
  }

  const queued = await listQueuedScans();
  if (queued.length === 0) return;

  setLoading(true, `Syncing ${queued.length} queued specimen(s) with Cloud AI...`);
  let done = 0;
  let lastError = '';
  for (const scan of queued) {
    try {
      scan.aiResult = await requestCloudAI(scan);
      scan.syncStatus = 'ai_verified';
      await saveScan(scan);
      done++;
    } catch (err) {
      lastError = err?.message || String(err);
      console.warn(`Failed to sync scan ${scan.id}:`, err);
      if (/\b(401|403)\b/.test(lastError)) {
        break;
      }
    }
  }
  state.scans = await listScans(100);
  renderHistory();
  renderSyncBanner();
  setLoading(false);
  const errSuffix = done < queued.length && lastError ? ` (${lastError.slice(0, 80)})` : '';
  showToast(`Synced ${done} of ${queued.length} queued scan(s).${errSuffix}`, done > 0 ? 'success' : 'error');
}

// --- Rendering Results (100% XSS-Safe via textContent / DOM Builders) ---
function displayResults() {
  const view = $('results-view');
  const offline = state.offlineResult;
  const ai = state.aiResult;
  if (!offline && !ai) {
    view.classList.add('hidden');
    return;
  }

  view.classList.remove('hidden');

  // Primary display prefers AI-verified if available, otherwise offline Bayesian #1
  const primaryRock = offline?.topMatch?.rock || null;
  const isAi = Boolean(ai);
  const name = (isAi ? ai.name : primaryRock?.name) || 'Unknown Specimen';
  const sciName = (isAi ? ai.scientific_name : primaryRock?.scientific_name) || '';
  const category = String((isAi ? ai.type : primaryRock?.category) || 'Unclassified');
  const confidence = isAi ? Number(ai.confidence || 0) : Number(offline?.topMatch?.confidence || 0);
  const description = (isAi ? ai.description : primaryRock?.description) || '';
  const uses = (isAi ? ai.economic_uses : primaryRock?.economic_uses) || 'No standard economic uses documented.';

  // Source badge
  const sourceBadge = $('res-source-badge');
  sourceBadge.textContent = isAi ? 'Gemini 2.5 Flash + Offline DB' : 'Offline Hybrid Engine';
  sourceBadge.className = `source-pill ${isAi ? 'ai' : 'offline'}`;

  // Category badge
  const typeBadge = $('res-type');
  const catLower = category.toLowerCase();
  let badgeClass = 'badge-mineral';
  if (catLower.includes('ign')) badgeClass = 'badge-igneous';
  else if (catLower.includes('sed')) badgeClass = 'badge-sedimentary';
  else if (catLower.includes('meta')) badgeClass = 'badge-metamorphic';
  typeBadge.className = `badge ${badgeClass}`;
  typeBadge.textContent = category;

  $('res-name').textContent = name;
  $('res-scientific').textContent = sciName;
  $('res-desc').textContent = description;
  $('res-uses').textContent = uses;

  // Confidence ring
  const circle = document.querySelector('.progress-ring__circle');
  const radius = circle.r.baseVal.value;
  const circumference = radius * 2 * Math.PI;
  circle.style.strokeDasharray = `${circumference} ${circumference}`;
  const confClamped = Math.min(Math.max(confidence, 0), 100);
  circle.style.strokeDashoffset = circumference - (confClamped / 100) * circumference;
  circle.style.stroke = confClamped >= 80 ? '#16a34a' : confClamped >= 55 ? '#ca8a04' : '#dc2626';
  $('res-confidence').textContent = `${confClamped}%`;

  // Next-best field test recommendation banner
  const nextTestBox = $('next-test-banner');
  if (offline?.nextBestTest) {
    nextTestBox.classList.remove('hidden');
    $('next-test-title').textContent = `Recommended Field Test: ${offline.nextBestTest.title}`;
    $('next-test-reason').textContent = offline.nextBestTest.reason;
  } else {
    nextTestBox.classList.add('hidden');
  }

  // Top-5 Offline Candidates comparison
  const candList = $('candidates-list');
  candList.replaceChildren();
  if (offline?.candidates?.length) {
    $('candidates-section').classList.remove('hidden');
    offline.candidates.forEach((cand, idx) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `candidate-row ${idx === 0 ? 'top' : ''}`;
      row.addEventListener('click', () => inspectCandidateRock(cand.rock));

      const left = document.createElement('div');
      left.className = 'cand-left';
      const title = document.createElement('strong');
      title.textContent = `${idx + 1}. ${cand.rock.name}`;
      const meta = document.createElement('span');
      meta.className = 'cand-meta';
      meta.textContent = `${cand.rock.category} • Mohs ${cand.rock.hardness_label}`;
      left.append(title, meta);

      const right = document.createElement('div');
      right.className = 'cand-right';
      const pct = document.createElement('span');
      pct.className = 'cand-pct';
      pct.textContent = `${cand.confidence}%`;
      const barWrap = document.createElement('div');
      barWrap.className = 'cand-bar-wrap';
      const bar = document.createElement('div');
      bar.className = 'cand-bar';
      bar.style.width = `${cand.confidence}%`;
      barWrap.appendChild(bar);
      right.append(pct, barWrap);

      row.append(left, right);
      candList.appendChild(row);
    });
  } else {
    $('candidates-section').classList.add('hidden');
  }

  // Properties (including ALL previously unrendered fields!)
  const props = isAi ? (ai.properties || {}) : {};
  $('prop-hardness').textContent = (isAi ? props.hardness_estimate : primaryRock?.hardness_label) || 'N/A';
  $('prop-grain').textContent = (isAi ? props.grain_size : primaryRock?.grain_size?.join(', ')) || 'N/A';
  $('prop-luster').textContent = (isAi ? props.luster : primaryRock?.luster?.join(', ')) || 'N/A';
  $('prop-color').textContent = (isAi ? props.color_description : primaryRock?.colors?.join(', ')) || 'N/A';
  $('prop-streak').textContent = (isAi ? props.streak : primaryRock?.streak) || 'N/A';
  $('prop-cleavage').textContent = (isAi ? props.cleavage_fracture : primaryRock?.cleavage_fracture) || 'N/A';
  $('prop-special').textContent = (isAi ? props.special_features : primaryRock?.special_features) || 'N/A';
  $('prop-alteration').textContent = (isAi ? ai.alteration_notes : (primaryRock?.bc_zones ? `BC Belts: ${primaryRock.bc_zones.join(', ')}` : 'N/A')) || 'N/A';

  // Composition list
  const compList = $('res-composition');
  compList.replaceChildren();
  const comp = isAi ? ai.composition : primaryRock?.composition;
  if (Array.isArray(comp) && comp.length > 0) {
    comp.forEach((c) => {
      const li = document.createElement('li');
      li.textContent = String(c);
      compList.appendChild(li);
    });
  } else {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'Composition data unavailable';
    compList.appendChild(li);
  }

  // Offline Verified Database Box (Replaces broken OpenMindat API)
  const dbMatch = primaryRock || state.rocks.find((r) => r.name.toLowerCase().includes(name.toLowerCase()));
  const refSection = $('verified-db-section');
  if (dbMatch) {
    refSection.classList.remove('hidden');
    $('db-crystal').textContent = dbMatch.crystal_system || 'Aggregate';
    $('db-formula').textContent = dbMatch.chemical_formula || 'Variable';
    $('db-acid').textContent = dbMatch.acid_reaction || 'none';
    $('db-magnetic').textContent = dbMatch.magnetic || 'none';
  } else {
    refSection.classList.add('hidden');
  }

  // Look-alike Disambiguation Tips
  const lookalikesWrap = $('lookalikes-list');
  lookalikesWrap.replaceChildren();
  const similarItems = dbMatch?.similar_rocks || (isAi && Array.isArray(ai.similar_rocks) ? ai.similar_rocks.map((s) => ({ name: s, diff: 'Compare hardness, streak, and acid reaction.' })) : []);
  if (similarItems.length > 0) {
    $('lookalikes-section').classList.remove('hidden');
    similarItems.forEach((item) => {
      const card = document.createElement('div');
      card.className = 'lookalike-item';
      const title = document.createElement('strong');
      title.textContent = `vs. ${item.name}: `;
      const text = document.createElement('span');
      text.textContent = item.diff;
      card.append(title, text);
      lookalikesWrap.appendChild(card);
    });
  } else {
    $('lookalikes-section').classList.add('hidden');
  }
}

function inspectCandidateRock(rock) {
  if (!state.offlineResult) return;
  // Temporarily promote clicked candidate into detail view
  const clicked = state.offlineResult.candidates.find((c) => c.rock.id === rock.id);
  if (!clicked) return;
  state.aiResult = null;
  state.offlineResult = {
    ...state.offlineResult,
    topMatch: clicked,
  };
  displayResults();
}

// --- History Sidebar (XSS-Safe DOM Construction) ---
function renderHistory() {
  const list = $('history-list');
  list.replaceChildren();

  if (state.scans.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No scans yet. Capture or upload a rock to identify it offline!';
    list.appendChild(empty);
    return;
  }

  state.scans.forEach((scan) => {
    const item = document.createElement('div');
    item.className = `history-item ${scan.id === state.activeScanId ? 'active' : ''}`;

    const img = document.createElement('img');
    img.className = 'history-img';
    img.alt = 'Specimen thumbnail';
    img.src = scan.imageBase64 || './assets/icon.svg';

    const info = document.createElement('div');
    info.className = 'history-info';

    const title = document.createElement('h4');
    const displayName = scan.aiResult?.name || scan.offlineResult?.topMatch?.rock?.name || 'Queued Specimen';
    title.textContent = displayName;

    const sub = document.createElement('p');
    sub.className = 'history-sub';
    const cat = scan.aiResult?.type || scan.offlineResult?.topMatch?.rock?.category || 'Pending';
    const conf = scan.aiResult?.confidence ?? scan.offlineResult?.topMatch?.confidence ?? '--';
    sub.textContent = `${cat} • ${conf}%`;

    const meta = document.createElement('p');
    meta.className = 'history-meta';
    const d = new Date(scan.timestamp);
    const statusLabel = scan.syncStatus === 'ai_verified' ? 'AI Verified' : scan.syncStatus === 'queued_for_ai' ? 'Queued' : 'Offline';
    meta.textContent = `${d.toLocaleDateString()} • ${statusLabel}`;

    info.append(title, sub, meta);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'history-del';
    delBtn.title = 'Delete scan';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await deleteScan(scan.id);
      if (state.activeScanId === scan.id) clearPreview();
      state.scans = await listScans(100);
      renderHistory();
      renderSyncBanner();
    });

    item.append(img, info, delBtn);
    item.addEventListener('click', () => loadHistoryScan(scan));
    list.appendChild(item);
  });
}

function loadHistoryScan(scan) {
  switchTab('identify');
  state.activeScanId = scan.id;
  state.currentImageBase64 = scan.imageBase64 || null;
  state.fieldTests = {
    hardness: 'any',
    acid: 'any',
    magnetic: 'any',
    grain: 'any',
    luster: 'any',
    heft: 'any',
    streak: 'any',
    ...(scan.fieldTests || {}),
  };
  state.gpsContext = scan.gpsContext || null;
  state.visualFeatures = scan.visualFeatures || null;
  state.offlineResult = scan.offlineResult || null;
  state.aiResult = scan.aiResult || null;

  syncFieldTestChipsUI();
  renderGpsBadge();
  renderVisualTelemetry(state.visualFeatures);

  if (state.currentImageBase64) {
    $('image-preview').src = state.currentImageBase64;
    $('preview-container').classList.remove('hidden');
    $('drop-zone').classList.add('hidden');
    $('input-controls').classList.add('hidden');
  } else {
    $('preview-container').classList.add('hidden');
    $('drop-zone').classList.remove('hidden');
    $('input-controls').classList.remove('hidden');
  }

  // Always keep action buttons accessible so user can re-run or verify!
  $('btn-identify-offline').classList.remove('hidden');
  $('btn-verify-ai').classList.remove('hidden');

  displayResults();
  renderHistory();
  if (window.innerWidth < 768) toggleHistory();
  scrollMainToTop();
}

// --- Offline Field Guide Browser ---
function renderFieldGuide(query) {
  const grid = $('guide-grid');
  grid.replaceChildren();
  const q = (query || '').trim().toLowerCase();
  const catFilter = $('guide-category').value;

  const filtered = state.rocks.filter((r) => {
    if (catFilter !== 'all' && r.category !== catFilter) return false;
    if (!q) return true;
    return (
      r.name.toLowerCase().includes(q) ||
      r.scientific_name.toLowerCase().includes(q) ||
      r.description.toLowerCase().includes(q) ||
      (r.colors || []).some((c) => c.toLowerCase().includes(q))
    );
  });

  if (filtered.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-state';
    empty.textContent = 'No matching rocks or minerals found in offline database.';
    grid.appendChild(empty);
    return;
  }

  filtered.forEach((rock) => {
    const card = document.createElement('div');
    card.className = 'guide-card';

    const header = document.createElement('div');
    header.className = 'guide-card-head';
    const swatch = document.createElement('span');
    swatch.className = 'guide-swatch';
    swatch.style.backgroundColor = `rgb(${(rock.rgb_prototypes?.[0] || [128, 128, 128]).join(',')})`;
    const title = document.createElement('h4');
    title.textContent = rock.name;
    const tag = document.createElement('span');
    tag.className = `badge badge-${rock.category.toLowerCase()}`;
    tag.textContent = rock.category;
    header.append(swatch, title, tag);

    const stats = document.createElement('div');
    stats.className = 'guide-stats';
    stats.textContent = `Mohs ${rock.hardness_label} • Acid: ${rock.acid_reaction} • Streak: ${rock.streak}`;

    const desc = document.createElement('p');
    desc.className = 'guide-desc';
    desc.textContent = rock.description;

    card.append(header, stats, desc);
    grid.appendChild(card);
  });
}

// --- Settings & UI Helpers ---
function openSettings() {
  $('backend-user-input').value = state.backendUser;
  $('backend-pass-input').value = state.backendPass;
  $('gps-toggle').checked = state.useGpsPrior;
  $('settings-modal').classList.add('open');
}

function closeSettings() {
  $('settings-modal').classList.remove('open');
}

async function saveSettings() {
  state.backendUser = $('backend-user-input').value.trim();
  state.backendPass = $('backend-pass-input').value;
  state.useGpsPrior = $('gps-toggle').checked;
  await Promise.all([
    setSetting('backendUser', state.backendUser),
    setSetting('backendPass', state.backendPass),
    setSetting('useGpsPrior', state.useGpsPrior),
  ]);
  closeSettings();
  showToast('Configuration saved locally.', 'success');
}

async function handleClearAllData() {
  if (!confirm('Delete all saved scans, offline queue, and settings from this device?')) return;
  await clearAllData();
  state.scans = [];
  state.backendPass = '';
  state.gpsContext = null;
  clearPreview();
  renderHistory();
  renderSyncBanner();
  renderGpsBadge();
  closeSettings();
  showToast('All local data cleared.', 'info');
}

function toggleHistory() {
  $('history-sidebar').classList.toggle('open');
}

function updateConnectivityUI() {
  const pill = $('offline-indicator');
  if (navigator.onLine) {
    pill.textContent = 'Online';
    pill.className = 'status-pill online';
  } else {
    pill.textContent = 'Offline Mode Ready';
    pill.className = 'status-pill offline';
  }
}

async function renderSyncBanner() {
  const queued = await listQueuedScans();
  const banner = $('sync-banner');
  if (queued.length > 0 && navigator.onLine) {
    banner.classList.remove('hidden');
    $('sync-banner-text').textContent = `${queued.length} specimen(s) queued for Cloud AI verification.`;
  } else {
    banner.classList.add('hidden');
  }
}

function setLoading(isLoading, message = 'Analyzing...') {
  $('loading-view').classList.toggle('hidden', !isLoading);
  $('loading-message').textContent = message;
  $('btn-verify-ai').disabled = isLoading;
  $('btn-identify-offline').disabled = isLoading;
}

function scrollMainToTop() {
  const main = document.querySelector('.main-content');
  if (main) main.scrollTo({ top: 0, behavior: 'smooth' });
}

function showToast(msg, type = 'info') {
  const toast = $('toast');
  toast.textContent = msg;
  toast.className = `toast show ${type}`;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.remove('show'), 3600);
}

// --- Real Same-Origin Service Worker Registration ---
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker
    .register('./sw.js', { scope: './' })
    .then(() => console.log('RockID Pro Service Worker registered'))
    .catch((err) => console.warn('Service Worker registration failed:', err));
}
