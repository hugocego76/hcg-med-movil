'use strict';

const SNAPSHOT_DB_NAME = 'hcg-med-mobile-v1';
const SNAPSHOT_STORE = 'snapshots';
const SNAPSHOT_KEY = 'current';
const SNAPSHOT_MAGIC = 'HCGMOB1\n';
const LOCK_AFTER_MS = 10 * 60 * 1000;
const BACKGROUND_LOCK_MS = 2 * 60 * 1000;

const state = {
  snapshotBlob: null,
  snapshotHeader: null,
  payload: null,
  patientId: '',
  activeTab: 'summary',
  indexes: null,
  objectUrl: '',
  lockTimer: null,
  backgroundAt: 0,
  installPrompt: null
};

const $ = id => document.getElementById(id);
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

document.addEventListener('DOMContentLoaded', initialize);

async function initialize() {
  bindEvents();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('service-worker.js').catch(() => {});
  const stored = await loadStoredSnapshot();
  if (stored?.blob) {
    try {
      state.snapshotBlob = stored.blob;
      state.snapshotHeader = await readSnapshotHeader(stored.blob);
      showUnlockScreen();
    } catch {
      await deleteStoredSnapshot();
      showWelcome('La actualización guardada no pudo leerse. Selecciona una copia nueva.', 'error');
    }
  } else showWelcome();
}

function bindEvents() {
  $('snapshotFileInput').addEventListener('change', event => importSnapshotFile(event.target.files?.[0]));
  $('unlockForm').addEventListener('submit', unlockSnapshot);
  $('replaceSnapshotBtn').addEventListener('click', chooseAnotherSnapshot);
  $('updateSnapshotBtn').addEventListener('click', chooseAnotherSnapshot);
  $('lockBtn').addEventListener('click', lockApp);
  $('patientSearch').addEventListener('input', debounce(renderPatientList, 120));
  $('closeFileModalBtn').addEventListener('click', closeFileModal);
  $('fileModal').addEventListener('click', event => { if (event.target === $('fileModal')) closeFileModal(); });
  $('installBtn').addEventListener('click', installApp);
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    state.installPrompt = event;
    $('installBtn').hidden = false;
  });
  ['pointerdown', 'keydown', 'touchstart'].forEach(name => document.addEventListener(name, resetLockTimer, { passive: true }));
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pagehide', closeFileModal);
}

function showWelcome(message = 'Aún no hay una copia móvil guardada.', type = '') {
  $('welcomeScreen').hidden = false;
  $('unlockScreen').hidden = true;
  $('appScreen').hidden = true;
  setStatus($('welcomeStatus'), message, type);
}

function showUnlockScreen() {
  $('welcomeScreen').hidden = true;
  $('unlockScreen').hidden = false;
  $('appScreen').hidden = true;
  renderSnapshotSummary();
  setStatus($('unlockStatus'), 'Escribe la clave que utilizaste en la computadora.');
  setTimeout(() => $('unlockPin').focus(), 0);
}

function showAppScreen() {
  $('welcomeScreen').hidden = true;
  $('unlockScreen').hidden = true;
  $('appScreen').hidden = false;
  $('lastUpdateText').textContent = formatDate(state.payload.createdAt, true);
  $('patientSearch').value = '';
  $('appWorkspace').classList.remove('show-detail');
  renderPatientList();
  resetLockTimer();
}

async function importSnapshotFile(file) {
  if (!file) return;
  setStatus($('welcomeStatus'), 'Revisando la actualización protegida…');
  try {
    const header = await readSnapshotHeader(file);
    state.snapshotBlob = file;
    state.snapshotHeader = header;
    await storeSnapshot(file, header);
    $('snapshotFileInput').value = '';
    showUnlockScreen();
  } catch (error) {
    setStatus($('welcomeStatus'), error.message || 'El archivo no es una copia válida de HCG MED.', 'error');
  }
}

async function unlockSnapshot(event) {
  event.preventDefault();
  const pin = $('unlockPin').value;
  const button = $('unlockBtn');
  button.disabled = true;
  setStatus($('unlockStatus'), 'Descifrando los expedientes…');
  try {
    const payload = await decryptSnapshot(state.snapshotBlob, pin);
    if (payload.format !== 'HCG_MED_MOBILE_READ_ONLY' || payload.readOnly !== true) throw new Error('Esta copia no corresponde al visor móvil de HCG MED.');
    state.payload = payload;
    state.indexes = buildIndexes(payload);
    state.patientId = '';
    state.activeTab = 'summary';
    $('unlockPin').value = '';
    showAppScreen();
  } catch (error) {
    const message = /decrypt|OperationError|clave/i.test(String(error?.message || error))
      ? 'La clave no es correcta o el archivo está dañado.'
      : (error.message || 'No fue posible abrir la copia móvil.');
    setStatus($('unlockStatus'), message, 'error');
    $('unlockPin').select();
  } finally {
    button.disabled = false;
  }
}

function lockApp() {
  clearTimeout(state.lockTimer);
  state.lockTimer = null;
  state.payload = null;
  state.indexes = null;
  state.patientId = '';
  closeFileModal();
  if (state.snapshotBlob) showUnlockScreen(); else showWelcome();
}

function chooseAnotherSnapshot() {
  lockApp();
  showWelcome('Selecciona la nueva actualización creada en la computadora.');
  $('snapshotFileInput').click();
}

function resetLockTimer() {
  if (!state.payload) return;
  clearTimeout(state.lockTimer);
  state.lockTimer = setTimeout(lockApp, LOCK_AFTER_MS);
}

function handleVisibilityChange() {
  if (document.hidden) state.backgroundAt = Date.now();
  else if (state.payload && state.backgroundAt && Date.now() - state.backgroundAt > BACKGROUND_LOCK_MS) lockApp();
}

async function installApp() {
  if (!state.installPrompt) return;
  state.installPrompt.prompt();
  await state.installPrompt.userChoice;
  state.installPrompt = null;
  $('installBtn').hidden = true;
}

async function readSnapshotHeader(blob) {
  if (!blob || blob.size < 20) throw new Error('El archivo seleccionado está vacío o incompleto.');
  const prefixBuffer = await blob.slice(0, Math.min(blob.size, 65536)).arrayBuffer();
  const prefix = new Uint8Array(prefixBuffer);
  if (textDecoder.decode(prefix.slice(0, 8)) !== SNAPSHOT_MAGIC) throw new Error('Selecciona un archivo .hcgmobile creado por HCG MED.');
  const headerLength = new DataView(prefixBuffer).getUint32(8, false);
  if (headerLength < 20 || headerLength > 60000 || 12 + headerLength > prefix.length) throw new Error('El encabezado de la copia móvil no es válido.');
  const header = JSON.parse(textDecoder.decode(prefix.slice(12, 12 + headerLength)));
  if (header.format !== 'HCG_MED_MOBILE_READ_ONLY' || header.schemaVersion !== 1) throw new Error('La versión de la copia móvil no es compatible.');
  return header;
}

async function decryptSnapshot(blob, pin) {
  if (!window.crypto?.subtle || typeof DecompressionStream === 'undefined') throw new Error('Actualiza el navegador del celular para abrir copias protegidas.');
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (textDecoder.decode(bytes.slice(0, 8)) !== SNAPSHOT_MAGIC) throw new Error('Formato inválido.');
  const headerLength = new DataView(buffer).getUint32(8, false);
  const headerBytes = bytes.slice(12, 12 + headerLength);
  const header = JSON.parse(textDecoder.decode(headerBytes));
  const ciphertext = bytes.slice(12 + headerLength);
  const keyMaterial = await crypto.subtle.importKey('raw', textEncoder.encode(pin), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: base64Bytes(header.salt), iterations: Number(header.iterations), hash: 'SHA-256' }, keyMaterial, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64Bytes(header.iv), additionalData: headerBytes, tagLength: 128 }, key, ciphertext);
  const stream = new Blob([decrypted]).stream().pipeThrough(new DecompressionStream('gzip'));
  const jsonBuffer = await new Response(stream).arrayBuffer();
  return JSON.parse(textDecoder.decode(jsonBuffer));
}

function buildIndexes(payload) {
  const byPatient = rows => {
    const map = new Map();
    (rows || []).forEach(row => {
      const key = String(row.patientId || '');
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    });
    return map;
  };
  const normalizedPatients = (payload.patients || []).map(patient => ({ patient, search: normalize(`${patient.name} ${patient.recordNumber} ${patient.curp} ${patient.phone} ${patient.whatsapp}`) }));
  return {
    normalizedPatients,
    consultations: byPatient(payload.consultations),
    prescriptions: byPatient(payload.prescriptions),
    appointments: byPatient(payload.appointments),
    documents: byPatient(payload.documents),
    results: byPatient(payload.results),
    files: byPatient(payload.files)
  };
}

function renderPatientList() {
  if (!state.payload || !state.indexes) return;
  const term = normalize($('patientSearch').value);
  const matches = state.indexes.normalizedPatients.filter(item => !term || item.search.includes(term));
  const visible = matches.slice(0, 80);
  $('patientCount').textContent = term ? `${matches.length} encontrados` : `${state.payload.counts.patients} expedientes`;
  $('patientList').innerHTML = visible.length ? visible.map(({ patient }) => `<button type="button" class="patient-row${String(patient.id) === state.patientId ? ' active' : ''}" data-patient-id="${escapeHtml(patient.id)}"><strong>${escapeHtml(patient.name || 'Paciente')}</strong><span>${escapeHtml(patient.recordNumber || 'Sin expediente')}${patient.phone ? ` · ${escapeHtml(patient.phone)}` : ''}</span></button>`).join('') : '<div class="list-message">No se encontraron pacientes.</div>';
  if (matches.length > visible.length) $('patientList').insertAdjacentHTML('beforeend', `<div class="list-message">Escribe más letras para reducir los ${matches.length} resultados.</div>`);
  $('patientList').querySelectorAll('[data-patient-id]').forEach(button => { button.onclick = () => openPatient(button.dataset.patientId); });
}

function openPatient(patientId) {
  state.patientId = String(patientId);
  state.activeTab = 'summary';
  renderPatientList();
  renderPatientDetail();
  $('appWorkspace').classList.add('show-detail');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderPatientDetail() {
  const patient = state.payload.patients.find(item => String(item.id) === state.patientId);
  if (!patient) return;
  const collections = patientCollections(patient.id);
  const photo = collections.files.find(file => file.available && String(file.category).toLowerCase().includes('fotograf') && String(file.mimeType).startsWith('image/'));
  const initials = (patient.name || 'P').split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
  const alert = [patient.clinicalAlert, patient.allergies ? `Alergias: ${patient.allergies}` : ''].filter(Boolean).join('\n');
  $('patientDetail').innerHTML = `
    <div class="patient-hero">
      <button type="button" id="backToPatientsBtn" class="back-to-list">← Volver a pacientes</button>
      <div class="patient-hero-top"><div class="patient-photo">${photo ? `<img src="data:${escapeHtml(photo.mimeType)};base64,${photo.dataBase64}" alt="Fotografía del paciente">` : escapeHtml(initials)}</div><div><span class="eyebrow">Expediente</span><h1>${escapeHtml(patient.name)}</h1><p>${escapeHtml(patient.recordNumber || 'Sin número')} · ${escapeHtml(ageText(patient.dob))} · ${escapeHtml(patient.sex || 'Sexo no registrado')}</p></div></div>
      ${alert ? `<div class="alert-banner">${escapeHtml(alert)}</div>` : ''}
      <div class="count-cards"><div class="count-card"><span>Consultas</span><strong>${collections.consultations.length}</strong></div><div class="count-card"><span>Recetas</span><strong>${collections.prescriptions.length}</strong></div><div class="count-card"><span>Estudios</span><strong>${collections.results.length}</strong></div><div class="count-card"><span>Archivos</span><strong>${collections.files.length}</strong></div></div>
    </div>
    <nav class="patient-tabs" aria-label="Secciones del expediente">
      ${tabButton('summary','Resumen')}${tabButton('consultations','Consultas')}${tabButton('prescriptions','Recetas')}${tabButton('results','Estudios')}${tabButton('documents','Documentos')}${tabButton('files','Imágenes')}${tabButton('appointments','Citas')}
    </nav>
    <div id="patientTabContent" class="patient-content"></div>`;
  $('backToPatientsBtn').onclick = () => { $('appWorkspace').classList.remove('show-detail'); state.patientId = ''; renderPatientList(); };
  $('patientDetail').querySelectorAll('[data-tab]').forEach(button => { button.onclick = () => { state.activeTab = button.dataset.tab; renderPatientTab(); }; });
  renderPatientTab();
}

function renderPatientTab() {
  const patient = state.payload.patients.find(item => String(item.id) === state.patientId);
  if (!patient) return;
  $('patientDetail').querySelectorAll('[data-tab]').forEach(button => button.classList.toggle('active', button.dataset.tab === state.activeTab));
  const data = patientCollections(patient.id);
  const renderers = {
    summary: () => renderSummary(patient),
    consultations: () => renderConsultations(data.consultations),
    prescriptions: () => renderPrescriptions(data.prescriptions),
    results: () => renderResults(data.results),
    documents: () => renderDocuments(data.documents),
    files: () => renderFiles(data.files),
    appointments: () => renderAppointments(data.appointments)
  };
  $('patientTabContent').innerHTML = (renderers[state.activeTab] || renderers.summary)();
  $('patientTabContent').querySelectorAll('[data-file-id]').forEach(button => { button.onclick = () => openFile(button.dataset.fileId); });
}

function patientCollections(patientId) {
  const get = key => state.indexes[key].get(String(patientId)) || [];
  return { consultations:get('consultations'), prescriptions:get('prescriptions'), appointments:get('appointments'), documents:get('documents'), results:get('results'), files:get('files') };
}

function tabButton(id, label) { return `<button type="button" class="patient-tab${state.activeTab === id ? ' active' : ''}" data-tab="${id}">${label}</button>`; }

function renderSummary(patient) {
  const facts = [
    ['Fecha de nacimiento', formatDate(patient.dob)], ['CURP', patient.curp], ['Teléfono', patient.phone], ['WhatsApp', patient.whatsapp], ['Correo', patient.email], ['Domicilio', patient.address],
    ['Grupo sanguíneo', patient.bloodType], ['Estado civil', patient.maritalStatus], ['Ocupación', patient.occupation], ['Seguro / póliza', [patient.insuranceProvider,patient.insurancePolicy].filter(Boolean).join(' · ')],
    ['Diagnósticos activos', patient.chronic], ['Tratamiento habitual', patient.meds], ['Antecedentes familiares', patient.familyHistory], ['Antecedentes personales', patient.nonPathologicalHistory],
    ['Cirugías', patient.surgeries], ['Hospitalizaciones', patient.hospitalizations], ['Notas', patient.notes]
  ];
  return `<h2 class="section-heading">Datos del paciente</h2><div class="facts-grid">${facts.map(([label,value]) => fact(label,value)).join('')}</div>`;
}

function renderConsultations(rows) {
  return recordList(rows, row => ({ title: row.diagnosis || row.reason || 'Consulta médica', subtitle: `${formatDate(row.date, true)} · ${row.type || ''}`, fields: [['Motivo',row.reason],['Padecimiento actual',row.history],['Signos vitales',vitals(row)],['Exploración',row.exam],['Diagnóstico',row.diagnosis],['CIE-10',row.cie10],['Tratamiento',row.treatment],['Laboratorios',row.laboratoryOrders],['Gabinete / imagen',row.imagingOrders],['Plan clínico',row.clinicalPlan],['Recomendaciones',row.recommendations],['Próximo control',formatDate(row.followUp)]] }));
}

function renderPrescriptions(rows) {
  return recordList(rows, row => ({ title: row.diagnosis || 'Receta médica', subtitle: formatDate(row.date, true), fields: [['Diagnóstico',row.diagnosis],['Medicamentos',(row.items || []).map(item => `${item.medication}${item.presentation ? ` · ${item.presentation}` : ''}\n${item.instructions}`).join('\n\n')],['Indicaciones generales',row.generalInstructions]] }));
}

function renderResults(rows) {
  return recordList(rows, row => ({ title: row.name || 'Estudio', subtitle: `${formatDate(row.date, true)} · ${row.type || ''}`, fields: [['Resultado',[row.value,row.unit].filter(Boolean).join(' ')],['Referencia',row.reference],['Interpretación',row.interpretation],['Notas',row.notes]] }));
}

function renderDocuments(rows) {
  return recordList(rows, row => ({ title: row.title || row.type || 'Documento', subtitle: `${formatDate(row.date, true)} · ${row.type || ''}`, fields: [['Contenido',row.content]] }));
}

function renderAppointments(rows) {
  return recordList(rows, row => ({ title: row.reason || 'Cita', subtitle: `${formatDate(row.date)} · ${row.time || ''} · ${row.status || ''}`, fields: [['Duración',`${row.durationMinutes || 30} minutos`],['Notas',row.notes]] }));
}

function renderFiles(rows) {
  if (!rows.length) return '<div class="list-message">Este paciente no tiene imágenes o documentos adjuntos.</div>';
  return `<div class="file-grid">${rows.map(file => `<button type="button" class="file-card${file.available ? '' : ' unavailable'}" data-file-id="${escapeHtml(file.id)}"><span class="file-icon">${escapeHtml(fileExtension(file))}</span><span><strong>${escapeHtml(file.name)}</strong><span>${escapeHtml(file.category || 'Archivo')} · ${formatFileSize(file.size)}${file.available ? '' : ' · No incluido'}</span></span></button>`).join('')}</div>`;
}

function recordList(rows, mapper) {
  if (!rows.length) return '<div class="list-message">No hay registros en esta sección.</div>';
  return `<div class="record-list">${rows.map(row => { const item = mapper(row); return `<details class="record-card"><summary><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.subtitle)}</span></summary><div class="record-body">${item.fields.filter(([,value]) => String(value || '').trim()).map(([label,value]) => `<div class="record-field"><span>${escapeHtml(label)}</span><p>${escapeHtml(value)}</p></div>`).join('')}</div></details>`; }).join('')}</div>`;
}

function fact(label, value) { return `<div class="fact"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value || 'No registrado')}</strong></div>`; }

function vitals(row) {
  return [row.systolic && row.diastolic ? `TA ${row.systolic}/${row.diastolic}` : '',row.heartRate ? `FC ${row.heartRate}` : '',row.respiratoryRate ? `FR ${row.respiratoryRate}` : '',row.temperature ? `Temp ${row.temperature} °C` : '',row.oxygen ? `SpO₂ ${row.oxygen}%` : '',row.weight ? `Peso ${row.weight} kg` : '',row.height ? `Talla ${row.height} m` : '',row.bmi ? `IMC ${row.bmi}` : '',row.glucose ? `Glucosa ${row.glucose}` : ''].filter(Boolean).join(' · ');
}

function openFile(fileId) {
  const file = (state.payload.files || []).find(item => String(item.id) === String(fileId));
  if (!file?.available || !file.dataBase64) return showToast('Este archivo no fue incluido en la copia móvil.');
  closeFileModal();
  const blob = new Blob([base64Bytes(file.dataBase64)], { type: file.mimeType || 'application/octet-stream' });
  state.objectUrl = URL.createObjectURL(blob);
  $('fileModalTitle').textContent = file.name || 'Archivo';
  $('fileModalDescription').textContent = file.description || `${file.category || 'Archivo'} · ${formatDate(file.date, true)}`;
  const mime = String(file.mimeType || '').toLowerCase();
  if (mime.startsWith('image/')) $('fileModalBody').innerHTML = `<img src="${state.objectUrl}" alt="${escapeHtml(file.name)}">`;
  else if (mime === 'application/pdf') $('fileModalBody').innerHTML = `<iframe src="${state.objectUrl}" title="${escapeHtml(file.name)}"></iframe>`;
  else $('fileModalBody').innerHTML = `<a href="${state.objectUrl}" download="${escapeHtml(file.name)}">Abrir o guardar archivo</a>`;
  $('fileModal').hidden = false;
}

function closeFileModal() {
  if ($('fileModal')) $('fileModal').hidden = true;
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.objectUrl = '';
  if ($('fileModalBody')) $('fileModalBody').innerHTML = '';
}

function renderSnapshotSummary() {
  const header = state.snapshotHeader || {};
  const counts = header.counts || {};
  $('snapshotSummary').innerHTML = `<div><span>Actualizada</span><strong>${escapeHtml(formatDate(header.createdAt, true))}</strong></div><div><span>Pacientes</span><strong>${Number(counts.patients || 0).toLocaleString('es-MX')}</strong></div><div><span>Consultas</span><strong>${Number(counts.consultations || 0).toLocaleString('es-MX')}</strong></div><div><span>Archivos disponibles</span><strong>${Number(counts.availableFiles || 0).toLocaleString('es-MX')}</strong></div>`;
}

function openSnapshotDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SNAPSHOT_DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(SNAPSHOT_STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storeSnapshot(blob, header) {
  const db = await openSnapshotDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(SNAPSHOT_STORE, 'readwrite');
    tx.objectStore(SNAPSHOT_STORE).put({ id: SNAPSHOT_KEY, blob, header, importedAt: new Date().toISOString() });
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
  });
  db.close();
}

async function loadStoredSnapshot() {
  const db = await openSnapshotDb();
  const value = await new Promise((resolve, reject) => {
    const request = db.transaction(SNAPSHOT_STORE, 'readonly').objectStore(SNAPSHOT_STORE).get(SNAPSHOT_KEY);
    request.onsuccess = () => resolve(request.result || null); request.onerror = () => reject(request.error);
  });
  db.close();
  return value;
}

async function deleteStoredSnapshot() {
  const db = await openSnapshotDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(SNAPSHOT_STORE, 'readwrite'); tx.objectStore(SNAPSHOT_STORE).delete(SNAPSHOT_KEY);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
  db.close();
}

function base64Bytes(value) {
  const binary = atob(String(value || ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function normalize(value) { return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase(); }
function escapeHtml(value) { return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#039;'); }
function formatDate(value, withTime = false) { if (!value) return 'No registrada'; const date = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? new Date(`${value}T12:00:00`) : new Date(value); if (Number.isNaN(date.getTime())) return String(value); return new Intl.DateTimeFormat('es-MX', { dateStyle:'medium', timeStyle:withTime && String(value).includes('T') ? 'short' : undefined }).format(date); }
function ageText(dob) { if (!dob) return 'Edad no registrada'; const birth = new Date(`${String(dob).slice(0,10)}T12:00:00`); if (Number.isNaN(birth.getTime())) return 'Edad no registrada'; const today = new Date(); let years = today.getFullYear()-birth.getFullYear(); if (today.getMonth()<birth.getMonth() || (today.getMonth()===birth.getMonth() && today.getDate()<birth.getDate())) years--; return `${years} años`; }
function formatFileSize(bytes) { const value=Number(bytes)||0; if(value<1024)return `${value} B`; if(value<1048576)return `${(value/1024).toFixed(1)} KB`; return `${(value/1048576).toFixed(1)} MB`; }
function fileExtension(file) { const match=String(file.name||'').match(/\.([a-z0-9]{1,5})$/i); return (match?.[1] || (String(file.mimeType).startsWith('image/') ? 'IMG' : 'DOC')).toUpperCase(); }
function setStatus(element, message, type='') { element.textContent=message; element.classList.toggle('error',type==='error'); element.classList.toggle('success',type==='success'); }
function showToast(message) { const toast=$('toast'); toast.textContent=message; toast.hidden=false; clearTimeout(showToast.timer); showToast.timer=setTimeout(()=>{toast.hidden=true;},2600); }
function debounce(fn, delay) { let timer; return (...args) => { clearTimeout(timer); timer=setTimeout(()=>fn(...args),delay); }; }
