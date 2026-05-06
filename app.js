// ════════════════════════════════════════════════════════════════
//  app.js — DED Monitor · Plateforme Clinique
//  Frontend connected to FastAPI backend at http://localhost:8000/sensors
// ════════════════════════════════════════════════════════════════

// ════════════════════════════════════════════
//  STATE
// ════════════════════════════════════════════
let currentRole = null;
let currentUser = null;
let patients     = JSON.parse(localStorage.getItem('ded_patients')    || '[]');
let logins       = JSON.parse(localStorage.getItem('ded_logins')      || '[]');
let messages     = JSON.parse(localStorage.getItem('ded_messages')    || '[]');
let dataHistory  = JSON.parse(localStorage.getItem('ded_dataHistory') || '[]');
let userProfiles = JSON.parse(localStorage.getItem('ded_profiles')    || '{}');
let currentSessionId = null;
let currentSessionStart = null;
let sessionInterval = null;
let sessionSec      = 0;
let histChartInstance = null;
let docChartInstance  = null;

// ════════════════════════════════════════════
//  BACKEND CONFIG
// ════════════════════════════════════════════
const DEFAULT_BACKEND = 'http://localhost:8000';
const BACKEND_API_BASE = window.location.protocol.startsWith('http')
  ? `${window.location.protocol}//${window.location.hostname}:8000`
  : DEFAULT_BACKEND;
let pollingInterval    = null;
let backendConnected   = false;
let reconnectAttempts  = 0;
const MAX_RECONNECT_DELAY = 30000;

function backendUrl(path) {
  return `${BACKEND_API_BASE}/${path.replace(/^\/+/, '')}`;
}

// ════════════════════════════════════════════
//  THEME
// ════════════════════════════════════════════
function applyTheme(theme) {
  if (theme === 'dark') document.documentElement.classList.add('dark');
  else document.documentElement.classList.remove('dark');
  localStorage.setItem('dedTheme', theme);
}

function toggleTheme() {
  const cur  = localStorage.getItem('dedTheme') || 'light';
  const next = cur === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  showToast(next === 'dark' ? '🌙 Mode nuit activé' : '☀️ Mode jour activé');
}

// ════════════════════════════════════════════
//  CLOCK
// ════════════════════════════════════════════
function updateClocks() {
  const t = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', hour12: false });
  ['pTime', 'dTime'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = t;
  });
}

// ════════════════════════════════════════════
//  SCREEN NAV
// ════════════════════════════════════════════
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
}

function goToSplash() { showScreen('splash'); currentRole = null; }

function selectRole(role) {
  currentRole = role;
  if (role === 'patient') {
    document.getElementById('loginTitle').textContent      = 'Connexion Patient';
    document.getElementById('loginSubtitle').textContent  = 'Accédez à votre tableau de bord de santé oculaire';
    document.getElementById('loginIdLabel').textContent   = 'Code Patient / Email';
    document.getElementById('loginId').placeholder        = 'P001 ou email@gmail.com';
    document.getElementById('loginSpecialtyGroup').style.display = 'none';
    document.getElementById('loginPasswordGroup').style.display  = 'flex';
  } else {
    document.getElementById('loginTitle').textContent      = 'Connexion Médecin';
    document.getElementById('loginSubtitle').textContent  = 'Accédez à la plateforme de gestion des patients';
    document.getElementById('loginIdLabel').textContent   = 'Email professionnel';
    document.getElementById('loginId').placeholder        = 'docteur@gmail.com';
    document.getElementById('loginSpecialtyGroup').style.display = 'flex';
    document.getElementById('loginPasswordGroup').style.display  = 'flex';
  }
  showScreen('login-screen');
}

// ════════════════════════════════════════════
//  VALIDATION
// ════════════════════════════════════════════
function validateEmail(email) {
  return /^[^\s@]+@(gmail\.com|email\.com|yahoo\.fr|yahoo\.com|hotmail\.com|outlook\.com|icloud\.com|live\.fr|sfaxnet\.net\.tn|topnet\.tn)$/i.test(email.trim());
}
function validatePatientId(id) { return /^P\d{3,}$/i.test(id.trim()); }

// ════════════════════════════════════════════
//  LOGIN / LOGOUT
// ════════════════════════════════════════════
function doLogin() {
  const name  = document.getElementById('loginName').value.trim();
  const idVal = document.getElementById('loginId').value.trim();
  const pass  = document.getElementById('loginPass').value.trim();
  const errEl = document.getElementById('loginError');
  errEl.style.display = 'none';

  function showErr(msg) { errEl.textContent = msg; errEl.style.display = 'block'; }

  if (!name)  { showErr('Veuillez entrer votre nom complet.'); return; }
  if (!idVal) { showErr('Veuillez entrer votre code patient ou email.'); return; }
  if (!pass)  { showErr('Veuillez entrer votre mot de passe.'); return; }

  if (currentRole === 'patient') {
    const isEmail = idVal.includes('@');
    if (isEmail  && !validateEmail(idVal))    { showErr('Email invalide. Utilisez un domaine valide (gmail.com, yahoo.fr, etc.)'); return; }
    if (!isEmail && !validatePatientId(idVal)) { showErr('Code patient invalide. Format attendu: P001, P002, etc.'); return; }
  } else {
    if (!validateEmail(idVal)) { showErr('Email médecin invalide. Utilisez un domaine valide.'); return; }
  }

  const loginEntry = { role: currentRole, name, id: idVal, time: new Date().toLocaleString('fr-FR'), timestamp: Date.now() };
  logins.push(loginEntry);
  localStorage.setItem('ded_logins', JSON.stringify(logins));

  currentUser = { role: currentRole, name, id: idVal, specialty: document.getElementById('loginSpecialty').value };

  if (!userProfiles[idVal]) {
    userProfiles[idVal] = { name, id: idVal, role: currentRole, age: '', gender: '', phone: '', doctor: '', specialty: currentUser.specialty, hospital: '' };
    localStorage.setItem('ded_profiles', JSON.stringify(userProfiles));
  }

  currentSessionId = `session-${Date.now()}`;
  currentSessionStart = new Date().toISOString();

  if (currentRole === 'patient') loadPatientApp();
  else loadDoctorApp();
}

function doLogout() {
  currentRole = null; currentUser = null;
  if (pollingInterval) { clearInterval(pollingInterval); pollingInterval = null; }
  backendConnected   = false;
  reconnectAttempts  = 0;
  ['loginName', 'loginId', 'loginPass'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  document.getElementById('loginError').style.display = 'none';
  showScreen('splash');
  showToast('Déconnexion réussie');
}

// ════════════════════════════════════════════
//  PATIENT APP
// ════════════════════════════════════════════
function loadPatientApp() {
  showScreen('patient-app');
  const initials = currentUser.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
  document.getElementById('patientGreetName').textContent = currentUser.name;
  document.getElementById('patientName').textContent      = currentUser.name;
  document.getElementById('patientAvatar').textContent    = initials;
  document.getElementById('pSideAvatar').textContent      = initials;
  document.getElementById('pProfileAvatar').textContent   = initials;
  document.getElementById('pProfileName').textContent     = currentUser.name;

  const profile = userProfiles[currentUser.id] || {};
  document.getElementById('pEditName').value    = profile.name   || currentUser.name;
  document.getElementById('pEditId').value      = profile.id     || currentUser.id;
  document.getElementById('pEditAge').value     = profile.age    || '';
  document.getElementById('pEditGender').value  = profile.gender || '—';
  document.getElementById('pEditPhone').value   = profile.phone  || '';
  document.getElementById('pEditDoctor').value  = profile.doctor || '';

  loadPatientMessages();
  renderPatientAlerts();
  clearPatientHistoryView();
  pShowTab('home', document.getElementById('pnav-home'));
  startPolling();

  // Initialize ESP32 tracker if available
  if (window.esp32Tracker && typeof window.esp32Tracker.connect === 'function') {
    // Connect when scan tab is activated (handled in esp32_eye_tracker.js)
  }
}

function pShowTab(tab, btn) {
  // Store original function for ESP32 integration
  if (!pShowTab._original) {
    pShowTab._original = function(tab, btn) {
      document.querySelectorAll('#patient-app .tab-panel').forEach(p => p.classList.remove('active'));
      document.querySelectorAll('#patient-app .nav-item').forEach(b => b.classList.remove('active'));
      const panel  = document.getElementById('ptab-' + tab);
      if (panel) panel.classList.add('active');
      const navBtn = btn || document.getElementById('pnav-' + tab);
      if (navBtn) navBtn.classList.add('active');
    };
  }

  // Call original function
  pShowTab._original(tab, btn);

  // ESP32 eye tracker integration is handled by esp32_eye_tracker.js
}

function savePatientProfile() {
  if (!currentUser) return;
  const profile     = userProfiles[currentUser.id] || {};
  profile.name      = document.getElementById('pEditName').value;
  profile.id        = document.getElementById('pEditId').value;
  profile.age       = document.getElementById('pEditAge').value;
  profile.gender    = document.getElementById('pEditGender').value;
  profile.phone     = document.getElementById('pEditPhone').value;
  profile.doctor    = document.getElementById('pEditDoctor').value;
  userProfiles[currentUser.id] = profile;
  localStorage.setItem('ded_profiles', JSON.stringify(userProfiles));
  document.getElementById('patientName').textContent      = profile.name;
  document.getElementById('patientGreetName').textContent = profile.name;
  document.getElementById('pProfileName').textContent     = profile.name;
  showToast('✓ Profil enregistré');
}

function loadPatientMessages() {
  const myMessages = messages.filter(m => m.patientId === currentUser.id);
  const container  = document.getElementById('doctorMessages');
  if (myMessages.length === 0) {
    container.innerHTML = '<div class="empty-state"><div class="empty-icon">💬</div><div class="empty-title">Aucun message</div><div class="empty-sub">Votre médecin n\'a pas encore envoyé de message</div></div>';
    return;
  }
  container.innerHTML = myMessages.map(m => `<div class="msg-card"><div class="msg-from">📩 Message du Dr. ${m.doctorName}</div><div class="msg-body">${m.text}</div><div class="msg-time">${m.time}</div></div>`).join('');
}

function renderPatientAlerts(data) {
  const container = document.getElementById('patientAlertsList');
  const badge     = document.getElementById('pAlertBadge');
  if (!container) return;

  if (!data) { if (badge) badge.style.display = 'none'; return; }

  const dht   = data.dht22    || {};
  const bh    = data.bh1750   || {};
  const mlx   = data.mlx90614 || {};
  const blink = data.blink_rate;
  const alerts = [];

  if (dht.humidity != null && dht.humidity < 40)
    alerts.push({ level: 'red',    icon: '💧', title: 'Humidité critique',        desc: `DHT22: ${dht.humidity}% — En dessous du seuil de 40%. Utilisez un humidificateur.` });
  if (dht.humidity != null && dht.humidity > 70)
    alerts.push({ level: 'yellow', icon: '💧', title: 'Humidité élevée',          desc: `DHT22: ${dht.humidity}% — Au-dessus de 70%. Aérez la pièce.` });
  if (bh.lux != null && bh.lux > 700)
    alerts.push({ level: 'yellow', icon: '☀️', title: 'Luminosité excessive',     desc: `BH1750: ${bh.lux} lux — Réduisez l'éclairage ou portez des lunettes filtrantes.` });
  if (bh.lux != null && bh.lux < 200)
    alerts.push({ level: 'yellow', icon: '🔅', title: 'Luminosité insuffisante',  desc: `BH1750: ${bh.lux} lux — Lumière trop faible, fatigue oculaire accrue.` });
  if (mlx.obj_temp != null && mlx.obj_temp < 33.5)
    alerts.push({ level: 'red',    icon: '🌡', title: 'Température oculaire basse', desc: `MLX90614: ${mlx.obj_temp}°C — En dessous de la normale (34–35°C).` });
  if (blink != null && blink < 12)
    alerts.push({ level: 'red',    icon: '👁', title: 'Clignement insuffisant',   desc: `${blink} clign/min (normale: 12–20). Appliquez la règle 20-20-20.` });
  if (blink != null && blink > 20)
    alerts.push({ level: 'yellow', icon: '👁', title: 'Clignement excessif',      desc: `${blink} clign/min — Peut indiquer une irritation. Consultez si persistant.` });

  if (alerts.length === 0) {
    container.innerHTML = '<div class="empty-state"><div class="empty-icon">✅</div><div class="empty-title">Aucune alerte active</div><div class="empty-sub">Tout est dans les normes</div></div>';
    if (badge) badge.style.display = 'none';
    return;
  }

  const now = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  container.innerHTML = alerts.map(a =>
    `<div class="alert-item"><div class="alert-dot ${a.level}"></div><div><div class="a-title">${a.icon} ${a.title}</div><div class="a-sub">${a.desc}</div><div class="alert-time">${now}</div></div></div>`
  ).join('');
  if (badge) { badge.style.display = ''; badge.textContent = alerts.length; }
}

// ════════════════════════════════════════════
//  DOCTOR APP
// ════════════════════════════════════════════
function loadDoctorApp() {
  showScreen('doctor-app');
  const initials = currentUser.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
  document.getElementById('doctorGreeting').textContent = currentUser.name;
  document.getElementById('doctorName').textContent     = currentUser.name;
  document.getElementById('doctorAvatar').textContent   = initials;
  document.getElementById('dSideAvatar').textContent    = initials;
  document.getElementById('dProfileAvatar').textContent = initials;
  document.getElementById('dProfileName').textContent   = currentUser.name;

  const profile = userProfiles[currentUser.id] || {};
  document.getElementById('dEditName').value      = profile.name      || currentUser.name;
  document.getElementById('dEditEmail').value     = profile.id        || currentUser.id;
  document.getElementById('dEditAge').value       = profile.age       || '';
  document.getElementById('dEditGender').value    = profile.gender    || '—';
  document.getElementById('dEditSpecialty').value = profile.specialty || currentUser.specialty || '';
  document.getElementById('dEditHospital').value  = profile.hospital  || '';

  renderPatientList();
  renderDocAlerts();
  updateDocStats();
  clearDoctorHistoryView();
  populatePatientSelects();
  dShowTab('dashboard', document.getElementById('dnav-dashboard'));
  startPolling();
}

function dShowTab(tab, btn) {
  document.querySelectorAll('#doctor-app .tab-panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('#doctor-app .nav-item').forEach(b => b.classList.remove('active'));
  const panel  = document.getElementById('dtab-' + tab);
  if (panel) panel.classList.add('active');
  const navBtn = btn || document.getElementById('dnav-' + tab);
  if (navBtn) navBtn.classList.add('active');
}

function saveDoctorProfile() {
  if (!currentUser) return;
  const profile      = userProfiles[currentUser.id] || {};
  profile.name       = document.getElementById('dEditName').value;
  profile.id         = document.getElementById('dEditEmail').value;
  profile.age        = document.getElementById('dEditAge').value;
  profile.gender     = document.getElementById('dEditGender').value;
  profile.specialty  = document.getElementById('dEditSpecialty').value;
  profile.hospital   = document.getElementById('dEditHospital').value;
  userProfiles[currentUser.id] = profile;
  localStorage.setItem('ded_profiles', JSON.stringify(userProfiles));
  document.getElementById('doctorGreeting').textContent = profile.name;
  document.getElementById('doctorName').textContent     = profile.name;
  document.getElementById('dProfileName').textContent   = profile.name;
  showToast('✓ Profil médecin enregistré');
}

// ════════════════════════════════════════════
//  PATIENT MANAGEMENT
// ════════════════════════════════════════════
function openAddPatientModal() {
  ['apName', 'apCode', 'apAge', 'apEmail', 'apNotes'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  document.getElementById('apGender').value   = '—';
  document.getElementById('apSeverity').value = 'Sévère';
  openModal('addPatientModal');
}

function addPatient() {
  const name     = document.getElementById('apName').value.trim();
  const code     = document.getElementById('apCode').value.trim();
  const age      = document.getElementById('apAge').value.trim();
  const gender   = document.getElementById('apGender').value;
  const email    = document.getElementById('apEmail').value.trim();
  const severity = document.getElementById('apSeverity').value;
  const notes    = document.getElementById('apNotes').value.trim();

  if (!name) { showToast('⚠ Nom requis'); return; }
  if (!code) { showToast('⚠ Code patient requis'); return; }
  if (patients.find(p => p.code === code)) { showToast('⚠ Ce code patient existe déjà'); return; }
  if (email && !validateEmail(email)) { showToast('⚠ Email invalide'); return; }

  const patient = { id: Date.now(), name, code, age, gender, email, severity, notes, addedBy: currentUser ? currentUser.name : 'Inconnu', addedAt: new Date().toLocaleString('fr-FR'), data: null };
  patients.push(patient);
  localStorage.setItem('ded_patients', JSON.stringify(patients));
  closeModal('addPatientModal');
  renderPatientList();
  updateDocStats();
  populatePatientSelects();
  showToast('✓ Patient ajouté avec succès');
}

function renderPatientList() {
  const container  = document.getElementById('patientListCard');
  const countLabel = document.getElementById('patientCountLabel');
  if (countLabel) countLabel.textContent = patients.length + ' patient(s) enregistré(s)';

  if (patients.length === 0) {
    container.innerHTML = '<div class="empty-state"><div class="empty-icon">👁</div><div class="empty-title">Aucun patient enregistré</div><div class="empty-sub">Utilisez le bouton <b>+ Ajouter</b> pour commencer.</div></div>';
    return;
  }

  const severityColors = { 'Sévère': 'av-red badge-severe', 'Modérée': 'av-yellow badge-dry', 'Légère': 'av-green badge-normal' };
  container.innerHTML = patients.map((p, i) => {
    const cls    = severityColors[p.severity] || 'av-green badge-normal';
    const avCls  = cls.split(' ')[0];
    const badgeCls = cls.split(' ')[1];
    const initials = p.name.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
    return `<div class="patient-item" data-patient-idx="${i}">
      <div class="patient-avatar ${avCls}">${initials}</div>
      <div style="flex:1;">
        <div class="p-name">${p.name}</div>
        <div class="p-meta">${p.code}${p.age ? ' · ' + p.age + ' ans' : ''}${p.gender && p.gender !== '—' ? ' · ' + p.gender : ''}</div>
      </div>
      <span class="p-badge ${badgeCls}">${p.severity}</span>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text3)" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
    </div>`;
  }).join('');

  // Attach click handlers to patient items
  container.querySelectorAll('.patient-item').forEach(item => {
    item.addEventListener('click', () => openPatientDetail(parseInt(item.dataset.patientIdx)));
  });
}

function openPatientDetail(idx) {
  const p = patients[idx];
  if (!p) return;
  document.getElementById('detailPatientName').textContent = p.name;
  const lastData   = dataHistory.filter(d => d.patientCode === p.code).slice(-1)[0];
  const myMessages = messages.filter(m => m.patientId === p.code);

  document.getElementById('patientDetailBody').innerHTML = `
    <div class="grid-2" style="margin-bottom:14px;">
      <div class="dkpi"><div class="dkpi-label">Code Patient</div><div class="dkpi-val" style="font-size:18px;">${p.code}</div><div class="dkpi-sub">${p.gender || '—'} · ${p.age ? p.age + ' ans' : '—'}</div></div>
      <div class="dkpi"><div class="dkpi-label">Sévérité</div><div class="dkpi-val" style="font-size:16px;color:var(--danger);">${p.severity}</div><div class="dkpi-sub">DED diagnostiqué</div></div>
    </div>
    ${lastData ? `<div style="margin-bottom:14px;"><div class="card-title">Dernières mesures reçues</div><div class="sensor-grid">
      <div class="sensor-tile"><div class="s-label">DHT22</div><div class="s-name">Température</div><div class="s-val">${lastData.dht22?.temperature ?? '--'}<span class="s-unit"> °C</span></div></div>
      <div class="sensor-tile"><div class="s-label">DHT22</div><div class="s-name">Humidité</div><div class="s-val">${lastData.dht22?.humidity ?? '--'}<span class="s-unit"> %</span></div></div>
      <div class="sensor-tile"><div class="s-label">BH1750</div><div class="s-name">Luminosité</div><div class="s-val">${lastData.bh1750?.lux ?? '--'}<span class="s-unit"> lux</span></div></div>
      <div class="sensor-tile"><div class="s-label">MLX90614</div><div class="s-name">Temp. oculaire</div><div class="s-val">${lastData.mlx90614?.obj_temp ?? '--'}<span class="s-unit"> °C</span></div></div>
    </div></div>` : '<p style="font-size:12px;color:var(--text3);margin-bottom:14px;">En attente de données capteurs pour ce patient.</p>'}
    ${p.notes ? `<div style="margin-bottom:14px;"><div class="card-title">Notes cliniques</div><div style="font-size:13px;color:var(--text2);background:var(--bg2);padding:12px;border-radius:var(--r2);">${p.notes}</div></div>` : ''}
    <div style="margin-bottom:14px;">
      <div class="card-title">Messages envoyés</div>
      ${myMessages.length ? myMessages.map(m => `<div class="msg-card"><div class="msg-from">📨 Envoyé par Dr. ${m.doctorName}</div><div class="msg-body">${m.text}</div><div class="msg-time">${m.time}</div></div>`).join('') : '<p style="font-size:12px;color:var(--text3);">Aucun message envoyé</p>'}
    </div>
    <button class="btn-danger" id="deletePatientBtn">🗑 Supprimer ce patient</button>
  `;

  document.getElementById('deletePatientBtn').addEventListener('click', () => {
    deletePatient(idx);
    closeModal('patientDetailModal');
  });

  openModal('patientDetailModal');
}

function deletePatient(idx) {
  patients.splice(idx, 1);
  localStorage.setItem('ded_patients', JSON.stringify(patients));
  renderPatientList(); updateDocStats(); populatePatientSelects();
  showToast('Patient supprimé');
}

function updateDocStats() {
  const criticals = patients.filter(p => p.severity === 'Sévère').length;
  const el = id => document.getElementById(id);
  if (el('totalPatients')) el('totalPatients').textContent = patients.length;
  if (el('criticalCount')) el('criticalCount').textContent = criticals;
  if (el('stableCount'))   el('stableCount').textContent   = patients.length - criticals;
}

// ════════════════════════════════════════════
//  ALERTS
// ════════════════════════════════════════════
function renderDocAlerts() {
  const container = document.getElementById('docAlertsList');
  const badge     = document.getElementById('dAlertBadge');
  const kpi       = document.getElementById('docAlertKpi');

  if (patients.length === 0) {
    container.innerHTML = '<div class="empty-state"><div class="empty-icon">✅</div><div class="empty-title">Aucune alerte</div><div class="empty-sub">Ajoutez des patients pour commencer</div></div>';
    if (badge) badge.textContent = '0';
    if (kpi)   kpi.textContent   = '0';
    return;
  }

  let alertsHtml = ''; let alertCount = 0;
  patients.forEach(p => {
    const lastData = dataHistory.filter(d => d.patientCode === p.code).slice(-1)[0];
    const pAlerts  = [];
    if (p.severity === 'Sévère') { pAlerts.push({ level: 'red', title: `🔴 Suivi urgent — ${p.name}`, desc: `Patient en phase sévère (DED). Suivi rapproché requis.` }); alertCount++; }
    if (lastData) {
      const hum     = lastData.dht22?.humidity;
      const lux     = lastData.bh1750?.lux;
      const eyeTemp = lastData.mlx90614?.obj_temp;
      if (hum     != null && hum < 40)      { pAlerts.push({ level: 'red',    title: `🔴 Humidité critique — ${p.name}`,      desc: `DHT22: ${hum}% — En dessous du seuil critique (40%).` }); alertCount++; }
      if (lux     != null && lux > 700)     { pAlerts.push({ level: 'yellow', title: `🟡 Luminosité élevée — ${p.name}`,      desc: `BH1750: ${lux} lux — Exposition prolongée (seuil: 700 lux).` }); alertCount++; }
      if (eyeTemp != null && eyeTemp < 33.5){ pAlerts.push({ level: 'yellow', title: `🟡 Temp. oculaire basse — ${p.name}`,  desc: `MLX90614: ${eyeTemp}°C — En dessous de la normale (34–35°C).` }); alertCount++; }
    }
    pAlerts.forEach(a => {
      alertsHtml += `<div class="alert-item"><div class="alert-dot ${a.level}"></div><div><div class="a-title">${a.title}</div><div class="a-sub">${a.desc}</div><div class="alert-time">${new Date().toLocaleString('fr-FR')}</div></div></div>`;
    });
  });

  if (!alertsHtml) alertsHtml = '<div class="empty-state"><div class="empty-icon">✅</div><div class="empty-title">Aucune alerte critique</div></div>';
  container.innerHTML = alertsHtml;
  if (badge) badge.textContent = alertCount;
  if (kpi)   kpi.textContent   = alertCount;
}

// ════════════════════════════════════════════
//  MESSAGES
// ════════════════════════════════════════════
function sendDoctorMessage() {
  const patientCode = document.getElementById('msgPatientSelect').value;
  const text        = document.getElementById('docMessage').value.trim();
  if (!patientCode) { showToast('⚠ Sélectionnez un patient'); return; }
  if (!text)        { showToast('⚠ Message vide'); return; }
  const msg = { patientId: patientCode, doctorName: currentUser ? currentUser.name : 'Médecin', text, time: new Date().toLocaleString('fr-FR'), timestamp: Date.now() };
  messages.push(msg);
  localStorage.setItem('ded_messages', JSON.stringify(messages));
  document.getElementById('docMessage').value = '';
  showToast('✓ Message envoyé au patient ' + patientCode);
}

function populatePatientSelects() {
  ['msgPatientSelect', 'histPatientFilter', 'reportPatientSelect'].forEach(selId => {
    const sel = document.getElementById(selId);
    if (!sel) return;
    const firstOpt = sel.options[0];
    sel.innerHTML  = '';
    sel.appendChild(firstOpt);
    patients.forEach(p => {
      const opt = document.createElement('option');
      opt.value       = p.code;
      opt.textContent = p.name + ' (' + p.code + ')';
      sel.appendChild(opt);
    });
  });
}

// ════════════════════════════════════════════
//  CHARTS & HISTORY
// ════════════════════════════════════════════
function renderHistoryChart() {
  const ctx = document.getElementById('histCanvas');
  if (!ctx) return;
  if (histChartInstance) { histChartInstance.destroy(); histChartInstance = null; }

  const myData  = dataHistory.filter(d => currentUser && d.patientCode === currentUser.id && d.sessionId === currentSessionId);
  const labels  = myData.length ? myData.slice(-7).map(d => d.timestamp ? new Date(d.timestamp).toLocaleDateString('fr-FR', { month: 'short', day: 'numeric' }) : '--') : ['J-7', 'J-6', 'J-5', 'J-4', 'J-3', 'J-2', 'J-1'];
  const scores  = myData.length ? myData.slice(-7).map(d => d.osdi_score || 0) : new Array(7).fill(null);

  histChartInstance = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [{ data: scores, borderColor: '#4d8fff', backgroundColor: 'rgba(77,143,255,0.08)', borderWidth: 2, pointRadius: 4, pointBackgroundColor: '#4d8fff', tension: 0.4, fill: true }]
    },
    options: {
      responsive: true,
      plugins: { legend: { display: false } },
      scales: {
        y: { beginAtZero: true, max: 100, grid: { color: 'rgba(100,160,255,0.08)' }, ticks: { color: '#6a8cb0', font: { size: 10, family: "'DM Mono'" } } },
        x: { grid: { display: false }, ticks: { color: '#6a8cb0', font: { size: 10 } } }
      }
    }
  });

  if (myData.length) {
    const scores7 = myData.slice(-7).map(d => d.osdi_score || 0).filter(s => s > 0);
    const avg     = scores7.length ? Math.round(scores7.reduce((a, b) => a + b, 0) / scores7.length) : '--';
    document.getElementById('avgScore').textContent    = avg;
    const dry = scores7.filter(s => s >= 33).length;
    document.getElementById('dryDays').textContent    = dry;
    document.getElementById('normalDays').textContent = scores7.length - dry;
  } else {
    ['avgScore', 'dryDays', 'normalDays'].forEach(id => { const e = document.getElementById(id); if (e) e.textContent = '--'; });
  }

  const tbody  = document.getElementById('historyRows');
  const noHist = document.getElementById('noHistory');
  if (myData.length) {
    if (noHist) noHist.style.display = 'none';
    tbody.innerHTML = myData.slice(-10).reverse().map(d =>
      `<tr><td>${d.timestamp ? new Date(d.timestamp).toLocaleString('fr-FR') : '--'}</td><td>${d.dht22?.temperature ?? '--'} °C</td><td>${d.dht22?.humidity ?? '--'} %</td><td>${d.bh1750?.lux ?? '--'} lux</td><td>${d.mlx90614?.obj_temp ?? '--'} °C</td><td>${d.osdi_score ?? '--'}</td></tr>`
    ).join('');
  } else {
    if (noHist) noHist.style.display = 'block';
    tbody.innerHTML = '';
  }
}

function renderHistoryTable() {
  const filter = document.getElementById('histPatientFilter')?.value || 'all';
  let data     = filter !== 'all' ? dataHistory.filter(d => d.patientCode === filter) : dataHistory;
  const tbody  = document.getElementById('docHistoryBody');
  const noHist = document.getElementById('noDocHistory');
  if (!tbody) return;
  if (data.length === 0) { if (noHist) noHist.style.display = 'block'; tbody.innerHTML = ''; return; }
  if (noHist) noHist.style.display = 'none';
  tbody.innerHTML = data.slice(-20).reverse().map(d => {
    const p = patients.find(pt => pt.code === d.patientCode);
    return `<tr><td>${d.timestamp ? new Date(d.timestamp).toLocaleString('fr-FR') : '--'}</td><td>${p ? p.name : d.patientCode}</td><td>${d.dht22?.temperature ?? '--'}</td><td>${d.dht22?.humidity ?? '--'}</td><td>${d.bh1750?.lux ?? '--'}</td><td>${d.mlx90614?.obj_temp ?? '--'}</td><td>${d.osdi_score ?? '--'}</td></tr>`;
  }).join('');
}

let docChartLabels = [];
let docChartValues = [];

function renderDocChart() {
  const ctx = document.getElementById('docMainChart');
  if (!ctx) return;
  if (docChartInstance) {
    docChartInstance.data.labels                = docChartLabels;
    docChartInstance.data.datasets[0].data      = docChartValues;
    docChartInstance.update();
    return;
  }
  docChartInstance = new Chart(ctx, {
    type: 'line',
    data: {
      labels: docChartLabels.length ? docChartLabels : ['--'],
      datasets: [{ data: docChartValues.length ? docChartValues : [null], borderColor: '#4d8fff', backgroundColor: 'rgba(77,143,255,0.08)', borderWidth: 2, tension: 0.4, fill: true, pointRadius: 3 }]
    },
    options: {
      responsive: true,
      plugins: { legend: { display: false } },
      scales: {
        y: { beginAtZero: true, grid: { color: 'rgba(100,160,255,0.08)' }, ticks: { color: '#6a8cb0', font: { size: 10, family: "'DM Mono'" } } },
        x: { grid: { display: false }, ticks: { color: '#6a8cb0', font: { size: 10 } } }
      }
    }
  });
}

function updateDocChartData(data) {
  const t = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  docChartLabels.push(t);
  docChartValues.push(data.osdi_score || data.dht22?.temperature || 0);
  if (docChartLabels.length > 12) { docChartLabels.shift(); docChartValues.shift(); }
  renderDocChart();
}

function clearJsonDisplay() {
  ['doctorJsonBox', 'patientJsonBox'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = '{\n  // En attente de données FastAPI...\n}';
  });
  showToast('Affichage effacé');
}

// ════════════════════════════════════════════
//  REAL-TIME DATA PIPELINE  (fetch-based)
// ════════════════════════════════════════════
function fetchWithTimeout(resource, options = {}) {
  const { timeout = 5000, ...fetchOptions } = options;
  const controller = new AbortController();
  const timer      = setTimeout(() => controller.abort(), timeout);
  return fetch(resource, { ...fetchOptions, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

async function fetchData() {
  try {
    const response = await fetchWithTimeout(backendUrl('/api/sensors'), {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      timeout: 4000
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const data = await response.json();
    console.debug('[DED] sensor payload', data);
    const normalized = normalizeSensorData(data);

    if (isEmptySensorPayload(normalized)) {
      backendConnected = false;
      reconnectAttempts++;
      setBackendStatus('no_sensors');
      resetSensorDisplays();
      return;
    }

    backendConnected  = true;
    reconnectAttempts = 0;
    setBackendStatus('connected');
    processNodeRedData(data);
  } catch (e) {
    backendConnected = false;
    reconnectAttempts++;
    setBackendStatus('disconnected');
    resetSensorDisplays();
    console.warn('[DED] Backend FastAPI non connecté:', e.message);
  }
}

function setBackendStatus(state) {
  const statusEl    = document.getElementById('backendStatus');
  const docStatusEl = document.getElementById('docBackendStatus');
  const liveBadges  = document.querySelectorAll('.live-badge');
  const liveDots    = document.querySelectorAll('.live-dot');
  const pBadgeText  = document.getElementById('pLiveBadgeText');
  const dBadgeText  = document.getElementById('dLiveBadgeText');

  if (state === 'connected') {
    if (statusEl)    statusEl.textContent    = 'Connected ✅';
    if (docStatusEl) docStatusEl.textContent = 'Connected ✅';
    if (pBadgeText)  pBadgeText.textContent  = 'En direct';
    if (dBadgeText)  dBadgeText.textContent  = 'FastAPI · Port 8000';
    liveBadges.forEach(b => { b.style.background = 'rgba(16,185,129,0.1)'; b.style.borderColor = 'rgba(16,185,129,0.25)'; b.style.color = 'var(--ok)'; });
    liveDots.forEach(d => { d.style.background = 'var(--ok)'; d.style.animationPlayState = 'running'; });
  } else if (state === 'no_sensors') {
    const attempt = reconnectAttempts > 1 ? ` (×${reconnectAttempts})` : '';
    if (statusEl)    { statusEl.textContent    = `Aucun capteur détecté ⚠️${attempt}`; statusEl.style.color    = 'var(--warn)'; }
    if (docStatusEl) { docStatusEl.textContent = `Aucun capteur détecté ⚠️${attempt}`;                 docStatusEl.style.color = 'var(--warn)'; }
    if (pBadgeText)  pBadgeText.textContent = 'Aucun capteur';
    if (dBadgeText)  dBadgeText.textContent = 'Capteurs absents';
    liveBadges.forEach(b => { b.style.background = 'rgba(245,158,11,0.1)'; b.style.borderColor = 'rgba(245,158,11,0.25)'; b.style.color = 'var(--warn)'; });
    liveDots.forEach(d => { d.style.background = 'var(--warn)'; d.style.animationPlayState = 'paused'; });
    resetSensorDisplays();
  } else {
    const attempt = reconnectAttempts > 1 ? ` (×${reconnectAttempts})` : '';
    if (statusEl)    { statusEl.textContent    = `Disconnected ❌${attempt}`; statusEl.style.color    = 'var(--danger)'; }
    if (docStatusEl) { docStatusEl.textContent = `Disconnected ❌${attempt}`;                 docStatusEl.style.color = 'var(--danger)'; }
    if (pBadgeText)  pBadgeText.textContent = 'Déconnecté';
    if (dBadgeText)  dBadgeText.textContent = 'Déconnecté';
    liveBadges.forEach(b => { b.style.background = 'rgba(220,38,38,0.08)'; b.style.borderColor = 'rgba(220,38,38,0.25)'; b.style.color = 'var(--danger)'; });
    liveDots.forEach(d => { d.style.background = 'var(--danger)'; d.style.animationPlayState = 'paused'; });
    resetSensorDisplays();
  }
}

function resetChip(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = '—';
  el.className = 's-chip';
}

function resetSensorDisplays() {
  ['sv-temp', 'sv-hum', 'sv-lux', 'sv-eye', 'sv-blink', 'sv-eye-state', 'doc-sv-temp', 'doc-sv-hum', 'doc-sv-lux', 'doc-sv-eye'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '--<span class="s-unit"> </span>';
  });

  ['sc-temp', 'sc-hum', 'sc-lux', 'sc-eye', 'sc-blink', 'sc-eye-state', 'doc-sc-temp', 'doc-sc-hum', 'doc-sc-lux', 'doc-sc-eye'].forEach(resetChip);

  ['blinkRate', 'scanBlinks', 'scanBlinkRate', 'scanEyeState'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = '--';
  });

  const blinkBar = document.getElementById('blinkBar');
  if (blinkBar) {
    blinkBar.style.width = '0%';
    blinkBar.style.background = 'var(--text3)';
  }

  ['patientJsonBox', 'doctorJsonBox'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = '{\n  "status": "En attente de données FastAPI…"\n}';
  });
}

function hideAIBanner() {
  const banner = document.getElementById('aiBanner');
  if (!banner) return;
  banner.style.display = 'none';
  banner.className = 'ai-banner normal';
  const ringVal = document.getElementById('ringVal');
  const ringStatus = document.getElementById('ringStatus');
  const ringFill = document.getElementById('ringFill');
  if (ringVal) ringVal.textContent = '--';
  if (ringStatus) { ringStatus.textContent = 'En attente'; ringStatus.style.color = 'var(--text3)'; }
  if (ringFill) ringFill.style.strokeDashoffset = 427;
}

function clearPatientHistoryView() {
  if (histChartInstance) { histChartInstance.destroy(); histChartInstance = null; }
  const tbody = document.getElementById('historyRows');
  if (tbody) tbody.innerHTML = '';
  const noHist = document.getElementById('noHistory');
  if (noHist) {
    noHist.style.display = 'block';
    noHist.textContent = 'En attente de données de session en direct...';
  }
  ['avgScore', 'dryDays', 'normalDays'].forEach(id => { const el = document.getElementById(id); if (el) el.textContent = '--'; });
}

function clearDoctorHistoryView() {
  if (docChartInstance) { docChartInstance.destroy(); docChartInstance = null; }
  docChartLabels = [];
  docChartValues = [];
  const tbody = document.getElementById('docHistoryBody');
  if (tbody) tbody.innerHTML = '';
  const noHist = document.getElementById('noDocHistory');
  if (noHist) {
    noHist.style.display = 'block';
    noHist.textContent = 'En attente de données de session en direct...';
  }
}

function isEmptySensorPayload(normalized) {
  if (!normalized) return true;
  return normalized.dht.temperature == null && normalized.dht.humidity == null && normalized.bh.lux == null && normalized.mlx.obj_temp == null && normalized.blink_rate == null && normalized.eye_score == null && normalized.scan_blinks == null && normalized.scan_eye_state == null;
}

function startPolling() {
  if (pollingInterval) clearInterval(pollingInterval);

  ['sv-temp', 'sv-hum', 'sv-lux', 'sv-eye'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '<span style="font-size:13px;color:var(--text3);">Connexion…</span>';
  });
  ['doc-sv-temp', 'doc-sv-hum', 'doc-sv-lux', 'doc-sv-eye'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = '<span style="font-size:13px;color:var(--text3);">Connexion…</span>';
  });

  const blinkEl = document.getElementById('blinkRate');
  if (blinkEl) blinkEl.textContent = '--';

  ['patientJsonBox', 'doctorJsonBox'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = '{\n  "status": "En attente de données FastAPI…"\n}';
  });

  resetSensorDisplays();
  hideAIBanner();
  clearPatientHistoryView();
  clearDoctorHistoryView();
  fetchData();
  pollingInterval = setInterval(fetchData, 1000);
}

// ── UPDATE SENSORS ──────────────────────────
function updateSensors(data) {
  const normalized = normalizeSensorData(data);
  const dht   = normalized.dht;
  const bh    = normalized.bh;
  const mlx   = normalized.mlx;
  const temp    = dht.temperature != null ? parseFloat(dht.temperature).toFixed(1) : null;
  const hum     = dht.humidity    != null ? parseFloat(dht.humidity).toFixed(1) : null;
  const lux     = bh.lux          != null ? Math.round(parseFloat(bh.lux)) : null;
  const eyeTemp = mlx.obj_temp    != null ? parseFloat(mlx.obj_temp).toFixed(1) : null;
  const blink   = normalized.blink_rate;
  const osdi    = normalized.osdi_score;

  setVal('sv-temp', temp,    '°C');
  setVal('sv-hum',  hum,     '%');
  setVal('sv-lux',  lux,     'lux');
  setVal('sv-eye',  eyeTemp, '°C');
  setVal('sv-blink', blink,  '/min');
  setVal('sv-eye-state', normalized.scan_eye_state, '');

  setChip('sc-temp', temp,    18, 27);
  setChip('sc-hum',  hum,     40, 70);
  setChipLux('sc-lux', lux);
  setChip('sc-eye',  eyeTemp, 33.5, 36);
  setChip('sc-blink', blink, 12, 20);
  setChipEyeState('sc-eye-state', normalized.scan_eye_state);

  if (blink !== null) {
    const blinkEl  = document.getElementById('blinkRate');
    const blinkBar = document.getElementById('blinkBar');
    if (blinkEl)  blinkEl.textContent = blink;
    if (blinkBar) {
      blinkBar.style.width      = Math.min((blink / 30) * 100, 100) + '%';
      blinkBar.style.background = blink < 12 ? 'var(--danger)' : blink <= 20 ? 'var(--ok)' : 'var(--warn)';
    }
  }

  const scanBlinksEl = document.getElementById('scanBlinks');
  const scanBlinkRateEl = document.getElementById('scanBlinkRate');
  const scanEyeStateEl  = document.getElementById('scanEyeState');
  if (scanBlinksEl) scanBlinksEl.textContent = blink !== null ? blink : '--';
  if (scanBlinkRateEl) scanBlinkRateEl.textContent = blink !== null ? blink + ' /min' : '-- /min';
  if (scanEyeStateEl) scanEyeStateEl.textContent = normalized.scan_eye_state || '—';

  const jsonBox2 = document.getElementById('patientJsonBox2');
  if (jsonBox2) jsonBox2.textContent = JSON.stringify(normalized.raw, null, 2);

  const syncEl = document.getElementById('lastSync');
  if (syncEl) syncEl.textContent = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

  // OSDI ring/score intentionally hidden — skipping ring update
}

function updateDoctorSensors(data) {
  const normalized = normalizeSensorData(data);
  const dht = normalized.dht;
  const bh  = normalized.bh;
  const mlx = normalized.mlx;
  const temp    = dht.temperature != null ? parseFloat(dht.temperature).toFixed(1) : null;
  const hum     = dht.humidity    != null ? parseFloat(dht.humidity).toFixed(1) : null;
  const lux     = bh.lux          != null ? Math.round(parseFloat(bh.lux)) : null;
  const eyeTemp = mlx.obj_temp    != null ? parseFloat(mlx.obj_temp).toFixed(1) : null;
  setVal('doc-sv-temp', temp,    '°C');
  setVal('doc-sv-hum',  hum,     '%');
  setVal('doc-sv-lux',  lux,     'lux');
  setVal('doc-sv-eye',  eyeTemp, '°C');
  setChip('doc-sc-temp', temp    !== null ? parseFloat(temp)    : null, 18,   27);
  setChip('doc-sc-hum',  hum     !== null ? parseFloat(hum)     : null, 40,   70);
  setChipLux('doc-sc-lux', lux);
  setChip('doc-sc-eye',  eyeTemp !== null ? parseFloat(eyeTemp) : null, 33.5, 36);
}

function updatePatientJsonBox(data) { const el = document.getElementById('patientJsonBox'); if (el) el.textContent = JSON.stringify(data, null, 2); }
function updateDoctorJsonBox(data)  { const el = document.getElementById('doctorJsonBox');  if (el) el.textContent = JSON.stringify(data, null, 2); }

// ── AI PREDICTION (FastAPI) ──────────────────
async function getPrediction(data) {
  try {
    const response = await fetchWithTimeout(backendUrl('/api/predict'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      timeout: 3000
    });
    if (response.ok) {
      const result = await response.json();
      console.log('[DED] AI Prediction:', result);
      if (result.prediction) {
        updateAI(result);
        // Also try to get OSDI from response
        if (result.osdi_score != null) {
          updateRing(Math.round(100 - result.osdi_score), result.osdi_score);
        }
      }
    }
  } catch (e) {
    // Fallback: use OSDI score if available
    const normalized = normalizeSensorData(data);
    const osdi = normalized.osdi_score;
    if (osdi != null) {
      updateRing(Math.round(100 - osdi), osdi);
    }
  }
}

// ── UPDATE AI DISPLAY ────────────────────────
function updateAI(result) {
  if (!result || (!result.prediction && !result.class && !result.label && result.score == null && result.osdi_score == null && result.confidence == null)) return;
  const banner     = document.getElementById('aiBanner');
  const aiTitle    = document.getElementById('aiTitle');
  const aiSub      = document.getElementById('aiSub');
  const ringFill   = document.getElementById('ringFill');
  const ringVal    = document.getElementById('ringVal');
  const ringStatus = document.getElementById('ringStatus');
  if (!banner) return;
  banner.style.display = 'flex';

  const cls          = (result.class || result.prediction || result.label || '').toLowerCase();
  const circumference = 427;
  let bannerClass, title, sub, color, score, status;

  if (cls === 'severe' || cls === 'sévère') {
    bannerClass = 'severe'; title = 'DED Sévère Détecté'; sub = 'Consultation urgente recommandée.'; color = 'var(--danger)'; score = result.score != null ? result.score : 20; status = '🔴 Sévère';
  } else if (cls === 'moderate' || cls === 'modéré' || cls === 'dry') {
    bannerClass = 'dry';    title = 'DED Modéré';         sub = 'Suivi médical recommandé.';         color = 'var(--warn)';   score = result.score != null ? result.score : 55; status = '🟡 Modéré';
  } else {
    bannerClass = 'normal'; title = 'Œil Sain';           sub = 'Continuez le suivi régulier.';      color = 'var(--ok)';     score = result.score != null ? result.score : 85; status = '🟢 Normal';
  }

  if (result.confidence != null) sub += ' (Confiance: ' + Math.round(result.confidence * 100) + '%)';

  banner.className = 'ai-banner ' + bannerClass;
  if (aiTitle)    aiTitle.textContent  = title;
  if (aiSub)      aiSub.textContent    = sub;
  if (ringVal)    ringVal.textContent  = score;
  if (ringStatus) { ringStatus.textContent = status; ringStatus.style.color = color; }
  if (ringFill)   { ringFill.style.stroke = color; ringFill.style.strokeDashoffset = circumference - (score / 100) * circumference; }
}

// ── UPDATE CLASSIFICATION DISPLAY ────────────────────────
function updateClassification(classification, eye_state, blink_rate) {
  const banner     = document.getElementById('aiBanner');
  const aiTitle    = document.getElementById('aiTitle');
  const aiSub      = document.getElementById('aiSub');
  const ringStatus = document.getElementById('ringStatus');
  if (!banner) return;

  let bannerClass, title, sub, color, status;

  if (classification.toLowerCase().includes('severe') || classification.toLowerCase().includes('sévère')) {
    bannerClass = 'severe'; title = classification; sub = `État œil: ${eye_state}, Clignement: ${blink_rate}/min`; color = 'var(--danger)'; status = '🔴 ' + classification;
  } else if (classification.toLowerCase().includes('dry') || classification.toLowerCase().includes('irritation')) {
    bannerClass = 'dry';    title = classification; sub = `État œil: ${eye_state}, Clignement: ${blink_rate}/min`; color = 'var(--warn)';   status = '🟡 ' + classification;
  } else {
    bannerClass = 'normal'; title = classification; sub = `État œil: ${eye_state}, Clignement: ${blink_rate}/min`; color = 'var(--ok)';     status = '🟢 ' + classification;
  }

  banner.className = 'ai-banner ' + bannerClass;
  if (aiTitle) aiTitle.textContent = title;
  if (aiSub)   aiSub.textContent   = sub;
  if (ringStatus) { ringStatus.textContent = status; ringStatus.style.color = color; }
}

// ── PROCESS INCOMING DATA ────────────────────
function processNodeRedData(data) {
  if (!data) return;

  const entry = { ...data, timestamp: Date.now(), patientCode: currentUser?.id || data.patient_id, sessionId: currentSessionId, sessionStart: currentSessionStart };
  dataHistory.push(entry);
  if (dataHistory.length > 1000) dataHistory = dataHistory.slice(-1000);
  localStorage.setItem('ded_dataHistory', JSON.stringify(dataHistory));

  if (currentRole === 'patient') {
    updateSensors(data);
    updatePatientJsonBox(data);
    renderHistoryChart();
    renderPatientAlerts(data);
    // Eye tracking UI updates are handled by eye_tracker_engine.js
  }
  if (currentRole === 'doctor') {
    updateDoctorSensors(data);
    updateDoctorJsonBox(data);
    renderHistoryTable();
    renderDocAlerts();
    updateDocChartData(data);
  }
}

// ════════════════════════════════════════════
//  HELPERS
// ════════════════════════════════════════════
function setVal(id, val, unit) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = (val !== null && val !== undefined)
    ? val + '<span class="s-unit"> ' + unit + '</span>'
    : '--<span class="s-unit"> ' + unit + '</span>';
}

function normalizeSensorData(data) {
  // Support both nested (dht22:{}) and flat (temp:, humidity:) MQTT payloads
  const dht = {
    temperature: data.dht22?.temperature ?? data.temperature ?? data.temp ?? null,
    humidity:    data.dht22?.humidity    ?? data.humidity    ?? data.hum  ?? null
  };

  const bh = {
    lux: data.bh1750?.lux ?? data.lux ?? data.light ?? null
  };

  const mlx = {
    obj_temp: data.mlx90614?.obj_temp ?? data.eye_temp ?? data.obj_temp ?? data.temperature_eye ?? null
  };

  return {
    dht,
    bh,
    mlx,
    blink_rate:     data.blink_rate  ?? data.blinkRate  ?? data.blinks ?? null,
    eye_score:      data.eye_score   ?? data.eyeScore   ?? null,
    scan_blinks:    data.scan_blinks ?? data.blinks     ?? data.blink_rate ?? null,
    scan_eye_state: data.eye_state   ?? data.eyeState   ?? null,
    classification: data.classification ?? null,
    raw: data
  };
}

function setChip(id, val, low, high) {
  const el = document.getElementById(id);
  if (!el || val === null || val === undefined) return;
  if (val < low)       { el.textContent = 'Faible'; el.className = 's-chip chip-danger'; }
  else if (val > high) { el.textContent = 'Élevé';  el.className = 's-chip chip-warn'; }
  else                 { el.textContent = 'Normal'; el.className = 's-chip chip-ok'; }
}

function setChipLux(id, lux) {
  const el = document.getElementById(id);
  if (!el || lux === null || lux === undefined) return;
  if (lux < 200)      { el.textContent = 'Faible'; el.className = 's-chip chip-warn'; }
  else if (lux > 700) { el.textContent = 'Élevé';  el.className = 's-chip chip-danger'; }
  else                { el.textContent = 'Normal'; el.className = 's-chip chip-ok'; }
}

function setChipEyeState(id, state) {
  const el = document.getElementById(id);
  if (!el || !state) return;
  if (state === 'Open') { el.textContent = 'Ouvert'; el.className = 's-chip chip-ok'; }
  else if (state === 'Closed') { el.textContent = 'Fermé'; el.className = 's-chip chip-warn'; }
  else { el.textContent = 'Inconnu'; el.className = 's-chip chip-danger'; }
}

function updateRing(eyeScore, classification) {
  if (eyeScore == null && !classification) return;
  const fill     = document.getElementById('ringFill');
  const valEl    = document.getElementById('ringVal');
  const statusEl = document.getElementById('ringStatus');
  const banner   = document.getElementById('aiBanner');
  const aiTitle  = document.getElementById('aiTitle');
  const aiSub    = document.getElementById('aiSub');
  if (!fill) return;

  const circumference = 427;
  const score = eyeScore != null ? eyeScore : 50;
  fill.style.strokeDashoffset = circumference - (score / 100) * circumference;
  valEl.textContent = Math.round(score);

  let cls, status, aiCls, aTitle, aSub;
  if (score >= 75)      { cls = 'var(--ok)';     status = '🟢 Sain'; aiCls = 'normal'; aTitle = 'Œil Sain';           aSub = 'Score: ' + Math.round(score) + '/100 · Continuez le suivi régulier.'; }
  else if (score >= 50) { cls = 'var(--warn)';   status = '🟡 À surveiller'; aiCls = 'dry';    aTitle = 'Suivi recommandé';         aSub = 'Score: ' + Math.round(score) + '/100 · ' + (classification || 'Analyse en cours'); }
  else                  { cls = 'var(--danger)'; status = '🔴 Attention'; aiCls = 'severe'; aTitle = 'Attention requise'; aSub = 'Score: ' + Math.round(score) + '/100 · Consultation recommandée.'; }

  fill.style.stroke = cls;
  statusEl.textContent = status; statusEl.style.color = cls;
  if (banner)  banner.className  = 'ai-banner ' + aiCls;
  if (aiTitle) aiTitle.textContent = aTitle;
  if (aiSub)   aiSub.textContent   = aSub;
}

// ════════════════════════════════════════════
//  MOTOR / SESSION
// ════════════════════════════════════════════
function toggleMotor(on) { showToast(on ? '🔵 Micro-vibrateur activé' : '⚪ Micro-vibrateur désactivé'); }

function startSession(minutes) {
  if (sessionInterval) clearInterval(sessionInterval);
  sessionSec = minutes * 60;
  document.getElementById('sessionTimer').style.display   = 'block';
  document.getElementById('stopSessionBtn').style.display = 'block';
  document.getElementById('motorToggle').checked          = true;
  updateTimerDisplay();
  sessionInterval = setInterval(() => {
    sessionSec--;
    if (sessionSec <= 0) { stopSession(); showToast('✓ Session terminée'); return; }
    updateTimerDisplay();
  }, 1000);
}

function stopSession() {
  if (sessionInterval) clearInterval(sessionInterval);
  document.getElementById('sessionTimer').style.display   = 'none';
  document.getElementById('stopSessionBtn').style.display = 'none';
  document.getElementById('motorToggle').checked          = false;
}

function updateTimerDisplay() {
  const m = Math.floor(sessionSec / 60);
  const s = sessionSec % 60;
  document.getElementById('timerDisplay').textContent = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

// ════════════════════════════════════════════
//  MODALS
// ════════════════════════════════════════════
function openModal(id)  { document.getElementById(id).classList.add('visible'); }
function closeModal(id) { document.getElementById(id).classList.remove('visible'); }

// ════════════════════════════════════════════
//  REPORTS & EXPORT
// ════════════════════════════════════════════
function generateReport(type) {
  const types = { weekly: 'hebdomadaire', monthly: 'mensuel', clinical: 'clinique' };
  showToast('📋 Rapport ' + (types[type] || type) + ' — Prêt pour liaison PHP');
}

function exportCSV() {
  if (dataHistory.length === 0) { showToast('⚠ Aucune donnée à exporter'); return; }
  const headers = ['Horodatage', 'Patient', 'Temp(°C)', 'Humidité(%)', 'Luminosité(lux)', 'TempOculaire(°C)', 'OSDI'];
  const rows    = dataHistory.map(d => [
    d.timestamp ? new Date(d.timestamp).toLocaleString('fr-FR') : '--',
    d.patientCode || '--',
    d.dht22?.temperature ?? '--',
    d.dht22?.humidity    ?? '--',
    d.bh1750?.lux        ?? '--',
    d.mlx90614?.obj_temp ?? '--',
    d.osdi_score         ?? '--'
  ]);
  const csv  = [headers, ...rows].map(r => r.join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url;
  a.download = 'DED_data_' + new Date().toLocaleDateString('fr-FR').replace(/\//g, '-') + '.csv';
  a.click();
  URL.revokeObjectURL(url);
  showToast('⬇ Export CSV téléchargé');
}

// ════════════════════════════════════════════
// ════════════════════════════════════════════
//  ESP32 SETTINGS
// ════════════════════════════════════════════
function showESP32Settings() {
  const currentIP = localStorage.getItem('esp32_ip') || '172.20.10.2';
  const newIP = prompt('Adresse IP ESP32-CAM:', currentIP);
  if (newIP && newIP !== currentIP) {
    localStorage.setItem('esp32_ip', newIP);
    showToast('📹 IP ESP32 mise à jour: ' + newIP);
    // Update the ESP32 tracker
    if (window.esp32Tracker) {
      window.esp32Tracker.updateIP(newIP);
    }
  }
}

//  TOAST
// ════════════════════════════════════════════
function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.remove('show'), 2800);
}

// ════════════════════════════════════════════
//  EVENT LISTENERS — wired on DOMContentLoaded
// ════════════════════════════════════════════
document.addEventListener('DOMContentLoaded', () => {

  // ── Init ──────────────────────────────────
  const savedTheme = localStorage.getItem('dedTheme') || 'light';
  applyTheme(savedTheme);
  renderDocChart();
  updateClocks();
  setInterval(updateClocks, 30000);

  // ── Splash role cards ─────────────────────
  const rolePatient = document.getElementById('rolePatientCard');
  const roleDoctor  = document.getElementById('roleDoctorCard');
  if (rolePatient) rolePatient.addEventListener('click', () => selectRole('patient'));
  if (roleDoctor)  roleDoctor.addEventListener('click',  () => selectRole('doctor'));

  // ── Login ─────────────────────────────────
  const loginBack = document.getElementById('loginBack');
  const loginBtn  = document.getElementById('loginBtn');
  if (loginBack) loginBack.addEventListener('click', goToSplash);
  if (loginBtn)  loginBtn.addEventListener('click',  doLogin);

  // Enter key on login inputs
  ['loginName', 'loginId', 'loginPass'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  });

  // ── Patient navigation ────────────────────
  ['home', 'alerts', 'history', 'scan', 'profile'].forEach(tab => {
    const btn = document.getElementById('pnav-' + tab);
    if (btn) btn.addEventListener('click', () => pShowTab(tab, btn));
  });

  // Patient avatar → profile tab
  const pAvatar = document.getElementById('patientAvatar');
  if (pAvatar) pAvatar.addEventListener('click', () => pShowTab('profile', null));

  // Patient logout buttons
  ['pLogoutBtn', 'pProfileLogoutBtn'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', doLogout);
  });

  // ── Patient theme toggle ──────────────────
  const pThemeBtn = document.getElementById('pThemeToggle');
  if (pThemeBtn) pThemeBtn.addEventListener('click', toggleTheme);

  // ── Patient profile save ──────────────────
  const savePatient = document.getElementById('savePatientProfileBtn');
  if (savePatient) savePatient.addEventListener('click', savePatientProfile);

  // ── Motor ─────────────────────────────────
  const motorToggle = document.getElementById('motorToggle');
  if (motorToggle) motorToggle.addEventListener('change', () => toggleMotor(motorToggle.checked));

  const motorIntensity = document.getElementById('motorIntensity');
  const intVal         = document.getElementById('intVal');
  if (motorIntensity && intVal) motorIntensity.addEventListener('input', () => { intVal.textContent = motorIntensity.value; });

  // Session buttons
  const sess3    = document.getElementById('sess3');
  const sess5    = document.getElementById('sess5');
  const sess10   = document.getElementById('sess10');
  const stopSess = document.getElementById('stopSessionBtn');
  if (sess3)    sess3.addEventListener('click',    () => startSession(3));
  if (sess5)    sess5.addEventListener('click',    () => startSession(5));
  if (sess10)   sess10.addEventListener('click',   () => startSession(10));
  if (stopSess) stopSess.addEventListener('click', () => stopSession());

  // ── Patient settings ──────────────────────
  const pSettingsTheme = document.getElementById('pThemeToggleSetting');
  const pSettingsNotif = document.getElementById('pSettingsNotif');
  const pSettingsApi   = document.getElementById('pSettingsApi');
  const pSettingsESP32 = document.getElementById('pESP32Item');
  if (pSettingsTheme) pSettingsTheme.addEventListener('click', toggleTheme);
  if (pSettingsNotif) pSettingsNotif.addEventListener('click', () => showToast('Notifications activées'));
  if (pSettingsApi)   pSettingsApi.addEventListener('click',   () => showToast('FastAPI: Port 8000 · /api/data'));
  if (pSettingsESP32) pSettingsESP32.addEventListener('click', () => showESP32Settings());

  // ── Doctor navigation ─────────────────────
  ['dashboard', 'patients', 'alerts', 'history', 'reports', 'profile'].forEach(tab => {
    const btn = document.getElementById('dnav-' + tab);
    if (btn) btn.addEventListener('click', () => dShowTab(tab, btn));
  });

  // Doctor avatar → profile tab
  const dAvatar = document.getElementById('doctorAvatar');
  if (dAvatar) dAvatar.addEventListener('click', () => dShowTab('profile', null));

  // Doctor logout buttons
  ['dLogoutBtn', 'dProfileLogoutBtn'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', doLogout);
  });

  // ── Doctor theme toggle ───────────────────
  const dThemeBtn = document.getElementById('dThemeToggle');
  if (dThemeBtn) dThemeBtn.addEventListener('click', toggleTheme);

  // ── Doctor profile save ───────────────────
  const saveDoctor = document.getElementById('saveDoctorProfileBtn');
  if (saveDoctor) saveDoctor.addEventListener('click', saveDoctorProfile);

  // ── Doctor settings ───────────────────────
  const dSettingsTheme  = document.getElementById('dSettingsTheme');
  const dSettingsLogins = document.getElementById('dSettingsLogins');
  const dSettingsApi    = document.getElementById('dSettingsApi');
  if (dSettingsTheme)  dSettingsTheme.addEventListener('click',  toggleTheme);
  if (dSettingsLogins) dSettingsLogins.addEventListener('click', () => showToast('Journal des connexions: ' + logins.length + ' entrée(s)'));
  if (dSettingsApi)    dSettingsApi.addEventListener('click',    () => showToast('FastAPI Port 8000 · /api/data'));

  // ── Doctor send message ───────────────────
  const sendMsgBtn = document.getElementById('sendDoctorMsgBtn');
  if (sendMsgBtn) sendMsgBtn.addEventListener('click', sendDoctorMessage);

  // ── Doctor history filter ─────────────────
  const histFilter = document.getElementById('histPatientFilter');
  if (histFilter) histFilter.addEventListener('change', renderHistoryTable);

  // ── Doctor add patient modal ──────────────
  const openAddPatient   = document.getElementById('openAddPatientModalBtn');
  const addPatientSubmit = document.getElementById('addPatientSubmitBtn');
  if (openAddPatient)   openAddPatient.addEventListener('click',   openAddPatientModal);
  if (addPatientSubmit) addPatientSubmit.addEventListener('click', addPatient);

  // ── Report buttons ────────────────────────
  ['weekly', 'monthly', 'clinical'].forEach(type => {
    const btn = document.getElementById('report' + type.charAt(0).toUpperCase() + type.slice(1) + 'Btn');
    if (btn) btn.addEventListener('click', () => generateReport(type));
  });

  // ── Export CSV buttons ────────────────────
  ['exportCsvBtn', 'exportCsvBtn2', 'exportCsvBtn3'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.addEventListener('click', exportCSV);
  });

  // ── Clear JSON ────────────────────────────
  const clearJson = document.getElementById('clearJsonBtn');
  if (clearJson) clearJson.addEventListener('click', clearJsonDisplay);

  // ── Modal close buttons ───────────────────
  const closePatient = document.getElementById('closePatientDetailModal');
  const closeAdd     = document.getElementById('closeAddPatientModal');
  if (closePatient) closePatient.addEventListener('click', () => closeModal('patientDetailModal'));
  if (closeAdd)     closeAdd.addEventListener('click',     () => closeModal('addPatientModal'));

  // Close modals by clicking backdrop
  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.classList.remove('visible'); });
  });
});