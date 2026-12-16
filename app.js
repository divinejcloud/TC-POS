'use strict';

/* ============================================================
   APP CONSTANTS, GLOBAL STATE & SUPABASE INITIALIZATION
   ============================================================ */
const APP_VERSION = 'v4.2.4';
const KDS_STATUSES = ['CONFIRMED_BY_COUNTER', 'ACCEPTED_BY_KITCHEN', 'PREPARING'];
const FOOD_PLACEHOLDER = 'https://placehold.co/300x200/e2e8f0/475569?text=Menu+Item';
const EOD_DENOMINATIONS = [1000, 500, 200, 100, 50, 20, 10, 5, 1];

const state = {
  token: null,
  user: null,
  activeBranchId: 'branch-main',
  currentView: 'waiter',
  dashView: lsGet('pos_dash_view') || 'list',
  counterView: lsGet('pos_counter_view') || 'grid',
  settings: {},
  categories: [],
  menu: [],
  menuById: {},
  tables: [],
  orders: [],
  users: [],
  branches: [],
  stats: {},
  cart: [],
  activeCategoryFilter: 'ALL',
  queue: [],
  localPayments: {},
  prepInputs: {},
  polling: false,
  flushing: false,
  submitting: false,
  pollTimer: null,
  midnightWatcherTimer: null,
  autoClosingMidnight: false,
  lastTrackedBusinessDate: '',
  realtimeChannel: null,
  realtimeConnected: false,
  lastSync: '',
  version: null,
  bootVer: null,
  adminLoadedAt: 0,
  alertsPrimed: false,
  knownKdsOrderIds: new Set(),
  knownReadyOrderIds: new Set(),
  eodGenerated: null
};

let sbClient = null;
let sbClientSignature = '';

function getSupabaseCredentials() {
  const cfg = window.POS_CONFIG || {};
  const url = (lsGet('pos_sb_url') || cfg.SUPABASE_URL || '').trim();
  const key = (lsGet('pos_sb_key') || cfg.SUPABASE_ANON_KEY || '').trim();
  return { url, key };
}

function hasValidSupabaseCredentials() {
  const { url, key } = getSupabaseCredentials();
  return Boolean(url && key && /^https?:\/\//i.test(url));
}

function initSb(token) {
  const { url, key } = getSupabaseCredentials();
  if (!url || !key || !window.supabase) {
    sbClient = null;
    sbClientSignature = '';
    return null;
  }
  const sig = `${url}|${key}|${token || ''}`;
  if (sbClient && sbClientSignature === sig) {
    return sbClient;
  }
  const headers = token ? { 'x-pos-token': token } : {};
  sbClient = window.supabase.createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers }
  });
  sbClientSignature = sig;
  return sbClient;
}

/* ============================================================
   SECURITY HELPERS (XSS, PIN HASHING, RATE LIMIT, SESSION IDLE)
   ============================================================ */
function sanitizeImageUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return FOOD_PLACEHOLDER;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=]+$/i.test(raw)) return raw;
  return FOOD_PLACEHOLDER;
}

function safeJsonParse(rawText) {
  return JSON.parse(rawText, (key, value) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
    return value;
  });
}

async function hashPin(pin) {
  const clean = String(pin || '').trim();
  if (!clean) return '';
  const raw = `pos_pin_v1::${clean}`;
  try {
    if (window.crypto && window.crypto.subtle) {
      const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
      return 'sha256:' + Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch (e) {}
  return clean;
}

async function matchesStoredPin(stored, inputPin) {
  const s = String(stored || '').trim();
  const inp = String(inputPin || '').trim();
  if (!s || !inp) return false;
  if (s.startsWith('sha256:')) {
    const hashed = await hashPin(inp);
    return s === hashed;
  }
  return s === inp;
}

const loginSecurity = { failures: 0, lockedUntil: 0 };
const pinSecurity = { failures: 0, lockedUntil: 0 };
const IDLE_TIMEOUT_MS = 3 * 60 * 60 * 1000;
let lastActivityTs = Date.now();
let sessionGuardTimer = null;
let lastHeartbeatCheckTs = 0;

function recordUserActivity() {
  lastActivityTs = Date.now();
}

function startSessionGuard() {
  stopSessionGuard();
  lastActivityTs = Date.now();
  lastHeartbeatCheckTs = Date.now();
  ['click', 'keydown', 'touchstart', 'mousemove'].forEach(evt => {
    document.addEventListener(evt, recordUserActivity, { passive: true });
  });
  sessionGuardTimer = setInterval(async () => {
    if (!state.token || !state.user) return;
    if (Date.now() - lastActivityTs >= IDLE_TIMEOUT_MS) {
      toast('Session locked due to 3 hours of inactivity.', 'warning');
      logout();
      return;
    }
    if (navigator.onLine && sbClient && (Date.now() - lastHeartbeatCheckTs >= 5 * 60 * 1000)) {
      lastHeartbeatCheckTs = Date.now();
      try {
        const hb = await callServerT(8000, 'heartbeat', state.token);
        if (hb && hb.valid === false) {
          toast('Your session expired. Please sign in again.', 'warning');
          logout();
        }
      } catch (e) {}
    }
  }, 60000);
}

function stopSessionGuard() {
  clearInterval(sessionGuardTimer);
  sessionGuardTimer = null;
  ['click', 'keydown', 'touchstart', 'mousemove'].forEach(evt => {
    document.removeEventListener(evt, recordUserActivity);
  });
}

/* ============================================================
   CUSTOM CONFIRM / PROMPT DIALOGS (NO NATIVE ALERT/CONFIRM)
   ============================================================ */
function posConfirm(message, title = 'Confirm') {
  return new Promise((resolve) => {
    const modalEl = $('posDialogModal');
    if (!modalEl) return resolve(false);
    $('posDialogTitle').textContent = title;
    $('posDialogMessage').textContent = message;
    $('posDialogInput').classList.add('d-none');
    $('posDialogCancelBtn').classList.remove('d-none');

    let settled = false;
    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    const cleanup = (val) => {
      if (settled) return;
      settled = true;
      modalEl.removeEventListener('hidden.bs.modal', onHidden);
      modal.hide();
      resolve(val);
    };
    const onHidden = () => { if (!settled) { settled = true; resolve(false); } };

    modalEl.addEventListener('hidden.bs.modal', onHidden);
    $('posDialogOkBtn').onclick = () => cleanup(true);
    $('posDialogCancelBtn').onclick = () => cleanup(false);
    modal.show();
  });
}

function posPrompt(message, defaultVal = '', title = 'Input Required') {
  return new Promise((resolve) => {
    const modalEl = $('posDialogModal');
    if (!modalEl) return resolve(null);
    $('posDialogTitle').textContent = title;
    $('posDialogMessage').textContent = message;
    const inp = $('posDialogInput');
    inp.value = defaultVal;
    inp.classList.remove('d-none');
    $('posDialogCancelBtn').classList.remove('d-none');

    let settled = false;
    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
    const cleanup = (val) => {
      if (settled) return;
      settled = true;
      modalEl.removeEventListener('hidden.bs.modal', onHidden);
      modal.hide();
      resolve(val);
    };
    const onHidden = () => { if (!settled) { settled = true; resolve(null); } };

    modalEl.addEventListener('hidden.bs.modal', onHidden);
    $('posDialogOkBtn').onclick = () => cleanup(inp.value);
    $('posDialogCancelBtn').onclick = () => cleanup(null);
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); cleanup(inp.value); } };
    modal.show();
    setTimeout(() => { inp.focus(); inp.select(); }, 180);
  });
}

/* ============================================================
   DB CONFIG & OFFLINE CREDENTIAL HELPERS
   ============================================================ */
async function promptDbConfigSecurity() {
  if (state.user && !isGlobalAdmin()) {
    const approver = await verifyManagerOrAdminPin('configure Database Connection');
    if (!approver) return;
  }
  const { url, key } = getSupabaseCredentials();
  if ($('cfgSbUrlInput')) $('cfgSbUrlInput').value = url;
  if ($('cfgSbKeyInput')) $('cfgSbKeyInput').value = key;
  showModal('dbConfigModal');
}

function saveDbConfig() {
  const url = ($('cfgSbUrlInput')?.value || '').trim();
  const key = ($('cfgSbKeyInput')?.value || '').trim();
  if (!url || !key) return toast('Please enter both Supabase URL and Anon Key.', 'warning');
  if (!/^https?:\/\//i.test(url)) return toast('Supabase URL must start with https://', 'warning');
  lsSet('pos_sb_url', url);
  lsSet('pos_sb_key', key);
  sbClient = null;
  sbClientSignature = '';
  initSb(state.token);
  hideModal('dbConfigModal');
  if ($('loginAlert')) $('loginAlert').classList.add('d-none');
  toast('Database connection saved!', 'success');
}

async function clearDbConfig() {
  if (!(await posConfirm('Clear saved Supabase URL and Key from this browser?', 'Clear DB Config'))) return;
  lsDel('pos_sb_url');
  lsDel('pos_sb_key');
  sbClient = null;
  sbClientSignature = '';
  hideModal('dbConfigModal');
  toast('Database configuration cleared.', 'info');
}

async function hashOfflineCred(username, password) {
  const raw = `${String(username).trim().toLowerCase()}::${String(password)}`;
  try {
    if (window.crypto && window.crypto.subtle) {
      const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch (e) {}
  return btoa(unescape(encodeURIComponent(raw)));
}

async function saveOfflineUserCredential(username, password, user, token) {
  try {
    const key = String(username).trim().toLowerCase();
    const hash = await hashOfflineCred(key, password);
    const cache = JSON.parse(lsGet('pos_offline_users') || '{}') || {};
    cache[key] = { hash, user, token };
    lsSet('pos_offline_users', JSON.stringify(cache));
  } catch (e) {}
}

async function verifyOfflineUserCredential(username, password) {
  try {
    const key = String(username).trim().toLowerCase();
    const cache = JSON.parse(lsGet('pos_offline_users') || '{}') || {};
    const entry = cache[key];
    if (!entry) return null;
    const hash = await hashOfflineCred(key, password);
    return entry.hash === hash ? entry : null;
  } catch (e) { return null; }
}

/* ============================================================
   MENU ITEM FORM EDIT & IMAGE PREVIEW HELPERS
   ============================================================ */
function editMenuItem(id) {
  const m = state.menuById[id] || (state.menu || []).find(x => String(x.MenuItemID) === String(id));
  if (!m) return;
  $('cfgMenuId').value = m.MenuItemID;
  $('cfgMenuName').value = m.ItemName;
  $('cfgMenuCategory').value = m.CategoryID || '';
  $('cfgMenuPrice').value = resolveMenuPrice(m).toFixed(2);
  if ($('cfgMenuUom')) $('cfgMenuUom').value = resolveMenuUom(m);
  $('cfgMenuStation').value = m.Station || 'Kitchen';
  $('cfgMenuAvailable').value = m.Available === false ? 'false' : 'true';
  $('cfgMenuImageUrl').value = m.ImageURL || '';
  if ($('cfgMenuImageFile')) $('cfgMenuImageFile').value = '';

  const imgPrev = $('cfgMenuImagePreview');
  const noImg = $('cfgMenuNoImgText');
  const safeImg = sanitizeImageUrl(m.ImageURL);
  if (m.ImageURL && m.ImageURL.trim() && safeImg !== FOOD_PLACEHOLDER) {
    imgPrev.src = safeImg;
    imgPrev.classList.remove('d-none');
    noImg.classList.add('d-none');
  } else {
    imgPrev.src = '';
    imgPrev.classList.add('d-none');
    noImg.classList.remove('d-none');
  }
  $('cfgMenuFormTitle').textContent = `Edit Menu Item (${m.ItemName})`;
}

function resetMenuForm() {
  $('cfgMenuId').value = '';
  $('cfgMenuName').value = '';
  $('cfgMenuPrice').value = '';
  if ($('cfgMenuUom')) $('cfgMenuUom').value = 'Pcs';
  $('cfgMenuStation').value = 'Kitchen';
  $('cfgMenuAvailable').value = 'true';
  $('cfgMenuImageUrl').value = '';
  if ($('cfgMenuImageFile')) $('cfgMenuImageFile').value = '';
  if ($('cfgMenuImagePreview')) {
    $('cfgMenuImagePreview').src = '';
    $('cfgMenuImagePreview').classList.add('d-none');
  }
  if ($('cfgMenuNoImgText')) $('cfgMenuNoImgText').classList.remove('d-none');
  $('cfgMenuFormTitle').textContent = 'Add / Edit Menu Item';
}

function previewMenuImage(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 400;
      let w = img.width, h = img.height;
      if (w > maxDim || h > maxDim) {
        if (w > h) { h = Math.round((h * maxDim) / w); w = maxDim; }
        else { w = Math.round((w * maxDim) / h); h = maxDim; }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      $('cfgMenuImageUrl').value = dataUrl;
      $('cfgMenuImagePreview').src = dataUrl;
      $('cfgMenuImagePreview').classList.remove('d-none');
      $('cfgMenuNoImgText').classList.add('d-none');
    };
    img.src = ev.target.result;
  };
  reader.readAsDataURL(file);
}

/* ============================================================
   UOM (UNIT OF MEASURE) & STATION HELPERS
   ============================================================ */
const DEFAULT_UOMS = ['Pcs', 'Kg'];
const DEFAULT_STATIONS = ['Kitchen', 'Grill', 'Fryer', 'Drinks', 'Desserts'];

function normalizeUomLabel(val) {
  const raw = String(val || '').trim();
  if (!raw) return 'Pcs';
  if (raw.toLowerCase() === 'kg') return 'Kg';
  if (raw.toLowerCase() === 'pcs') return 'Pcs';
  return raw;
}

function getAllUoms() {
  let localList = [];
  let cloudList = [];
  try { localList = JSON.parse(lsGet('pos_custom_uoms') || '[]') || []; } catch (e) {}
  try { cloudList = JSON.parse((state.settings && state.settings.CUSTOM_UOMS_JSON) || '[]') || []; } catch (e) {}
  const seen = new Set();
  const result = [];
  [...DEFAULT_UOMS, ...cloudList, ...localList].forEach(u => {
    const clean = normalizeUomLabel(u);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  });
  return result;
}

function getAllStations() {
  let localList = [];
  let cloudList = [];
  try { localList = JSON.parse(lsGet('pos_custom_stations') || '[]') || []; } catch (e) {}
  try { cloudList = JSON.parse((state.settings && state.settings.CUSTOM_STATIONS_JSON) || '[]') || []; } catch (e) {}
  const seen = new Set();
  const result = [];
  [...DEFAULT_STATIONS, ...cloudList, ...localList].forEach(st => {
    const clean = String(st || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  });
  return result;
}

async function persistCustomListsToCloud(uoms, stations) {
  if (!sbClient) return;
  try {
    const rows = [
      { BranchID: 'branch-main', Key: 'CUSTOM_UOMS_JSON', Value: JSON.stringify(uoms) },
      { BranchID: 'branch-main', Key: 'CUSTOM_STATIONS_JSON', Value: JSON.stringify(stations) }
    ];
    await sbClient.from('system_settings').upsert(rows, { onConflict: 'BranchID,Key' });
    if (state.settings) {
      state.settings.CUSTOM_UOMS_JSON = JSON.stringify(uoms);
      state.settings.CUSTOM_STATIONS_JSON = JSON.stringify(stations);
    }
  } catch (e) {}
}

function getLocalMenuUomsMap() {
  try { return JSON.parse(lsGet('pos_menu_uoms') || '{}') || {}; } catch (e) { return {}; }
}

function getCloudMenuUomsMap() {
  try { return JSON.parse((state.settings && state.settings.MENU_UOMS_JSON) || '{}') || {}; } catch (e) { return {}; }
}

function setLocalMenuUom(itemId, uom) {
  if (!itemId) return;
  const map = getLocalMenuUomsMap();
  map[String(itemId)] = normalizeUomLabel(uom);
  lsSet('pos_menu_uoms', JSON.stringify(map));
}

async function syncCloudMenuUom(itemId, uom) {
  if (!itemId || !sbClient) return;
  const normalized = normalizeUomLabel(uom);
  try {
    const { data } = await sbClient
      .from('system_settings')
      .select('Value')
      .eq('BranchID', 'branch-main')
      .eq('Key', 'MENU_UOMS_JSON')
      .maybeSingle();
    let map = {};
    if (data && data.Value) {
      try { map = JSON.parse(data.Value) || {}; } catch (e) {}
    }
    map[String(itemId)] = normalized;
    const jsonVal = JSON.stringify(map);
    await sbClient.from('system_settings').upsert(
      { BranchID: 'branch-main', Key: 'MENU_UOMS_JSON', Value: jsonVal },
      { onConflict: 'BranchID,Key' }
    );
    if (state.settings) state.settings.MENU_UOMS_JSON = jsonVal;
  } catch (e) {}
}

function resolveMenuUom(m) {
  if (!m) return 'Pcs';
  const id = String(m.MenuItemID || m.ItemID || '');
  const cloudMap = getCloudMenuUomsMap();
  if (id && cloudMap[id]) return normalizeUomLabel(cloudMap[id]);
  const localMap = getLocalMenuUomsMap();
  if (id && localMap[id]) return normalizeUomLabel(localMap[id]);
  const dbVal = m.UOM || m.UnitOfMeasure || m.uom || '';
  if (dbVal) return normalizeUomLabel(dbVal);
  return 'Pcs';
}

function formatCartQtyLabel(item) {
  const uom = item.uom || 'Pcs';
  const q = Number(item.quantity || 0);
  if (uom === 'Kg') return `${q}kg`;
  return `${q}×`;
}

function formatOrderItemQtyLabel(it) {
  const q = Number(it.Quantity || it.Qty || 1);
  const name = String(it.ItemNameSnapshot || it.ItemName || '');
  const m = state.menuById[it.ItemID || it.MenuItemID];
  const isKg = (m && resolveMenuUom(m) === 'Kg') || /\(\s*kg\s*\)/i.test(name) || !Number.isInteger(q);
  return isKg ? `${q}kg` : `${q}×`;
}

function resolveSoldItemUom(it) {
  const m = state.menuById[it.ItemID || it.MenuItemID];
  if (m) return resolveMenuUom(m);
  const name = String(it.ItemNameSnapshot || it.ItemName || '');
  const mByName = (state.menu || []).find(x => String(x.ItemName || '').trim().toLowerCase() === name.replace(/\s*\([^)]+\)\s*$/, '').trim().toLowerCase());
  if (mByName) return resolveMenuUom(mByName);
  const unitMatch = name.match(/\(\s*([a-zA-Z]+)\s*\)/);
  if (unitMatch) return normalizeUomLabel(unitMatch[1]);
  const q = Number(it.Quantity || it.Qty || 0);
  return !Number.isInteger(q) ? 'Kg' : 'Pcs';
}

function formatSoldBreakdownSummary(byUomMap) {
  const entries = Object.entries(byUomMap || {}).filter(([, val]) => Number(val) > 0);
  if (!entries.length) return '0 Pcs';
  return entries.map(([uom, val]) => {
    const num = Number(val);
    const formatted = Number.isInteger(num) ? num.toLocaleString() : Number(num.toFixed(3)).toString();
    return `${formatted} ${uom}`;
  }).join(' | ');
}

function sortTablesNaturally(tablesList) {
  return [...(tablesList || [])].sort((a, b) =>
    String(a.TableNumber || '').localeCompare(String(b.TableNumber || ''), undefined, { numeric: true, sensitivity: 'base' })
  );
}

function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }

function applyDesktopSidebarState(collapsed) {
  const sidebar = $('desktopSidebar');
  const icon = $('sidebarToggleIcon');
  const btn = $('sidebarToggleBtn');
  if (!sidebar) return;
  sidebar.classList.toggle('sidebar-collapsed', collapsed);
  if (icon) {
    icon.className = collapsed ? 'fa-solid fa-angles-right text-warning' : 'fa-solid fa-angles-left';
  }
  if (btn) {
    btn.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  }
}

function toggleDesktopSidebar() {
  const sidebar = $('desktopSidebar');
  if (!sidebar) return;
  const nextCollapsed = !sidebar.classList.contains('sidebar-collapsed');
  lsSet('pos_sidebar_collapsed', nextCollapsed ? '1' : '0');
  applyDesktopSidebarState(nextCollapsed);
}

const Store = (function () {
  const mem = {};
  let db = null;
  const ready = new Promise(function (resolve) {
    try {
      if (!window.indexedDB) return resolve();
      const req = indexedDB.open('pos_offline_v4', 1);
      req.onupgradeneeded = function () { req.result.createObjectStore('kv'); };
      req.onsuccess = function () { db = req.result; resolve(); };
      req.onerror = function () { resolve(); };
      req.onblocked = function () { resolve(); };
    } catch (e) { resolve(); }
  });

  async function get(k) {
    await ready;
    if (db) {
      try {
        const v = await new Promise(function (res) {
          const r = db.transaction('kv', 'readonly').objectStore('kv').get(k);
          r.onsuccess = function () { res(r.result); };
          r.onerror = function () { res(undefined); };
        });
        if (v !== undefined) return v;
      } catch (e) {}
    }
    const raw = lsGet('kv_' + k);
    if (raw) { try { return JSON.parse(raw); } catch (e) {} }
    return mem[k];
  }

  async function set(k, v) {
    await ready;
    mem[k] = v;
    if (db) {
      try {
        await new Promise(function (res) {
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(v, k);
          tx.oncomplete = function () { res(); };
          tx.onerror = function () { res(); };
          tx.onabort = function () { res(); };
        });
        return;
      } catch (e) {}
    }
    try { localStorage.setItem('kv_' + k, JSON.stringify(v)); } catch (e) {}
  }

  return { get, set };
})();

function persistQueue() { return Store.set('queue', JSON.parse(JSON.stringify(state.queue))); }

/* ============================================================
   AUDIO ALERTS & UTILITIES
   ============================================================ */
let audioCtx = null;
function initAudioContext() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
}
document.addEventListener('click', initAudioContext, { passive: true });
document.addEventListener('touchend', initAudioContext, { passive: true });

function playKdsChime() {
  try {
    initAudioContext();
    if (!audioCtx) return;
    const now = audioCtx.currentTime;
    const osc1 = audioCtx.createOscillator(), gain1 = audioCtx.createGain();
    osc1.type = 'sine'; osc1.frequency.setValueAtTime(587.33, now);
    gain1.gain.setValueAtTime(0.3, now); gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.3);
    osc1.connect(gain1); gain1.connect(audioCtx.destination); osc1.start(now); osc1.stop(now + 0.3);

    const osc2 = audioCtx.createOscillator(), gain2 = audioCtx.createGain();
    osc2.type = 'sine'; osc2.frequency.setValueAtTime(880.00, now + 0.15);
    gain2.gain.setValueAtTime(0.4, now + 0.15); gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.6);
    osc2.connect(gain2); gain2.connect(audioCtx.destination); osc2.start(now + 0.15); osc2.stop(now + 0.6);
  } catch (e) {}
}

const $ = (id) => document.getElementById(id);
const curr = () => state.settings.CURRENCY_SYMBOL || '₱';

function toast(msg, type = 'info') {
  const colors = { success: 'bg-success', danger: 'bg-danger', info: 'bg-primary', warning: 'bg-warning text-dark' };
  const el = document.createElement('div');
  el.className = `toast align-items-center text-white ${colors[type] || 'bg-dark'} border-0 mb-2`;
  el.innerHTML = `<div class="d-flex"><div class="toast-body">${escapeHtml(msg)}</div>
    <button class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div>`;
  $('toastContainer').appendChild(el);
  new bootstrap.Toast(el, { delay: 3500 }).show();
  el.addEventListener('hidden.bs.toast', () => el.remove());
}

function escapeHtml(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function setHtml(el, html) { if (!el) return; if (el._h !== html) { el.innerHTML = html; el._h = html; } }

function debounce(fn, ms) {
  let t = null; return function () { clearTimeout(t); t = setTimeout(fn, ms); };
}

function uuid() {
  try { if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID(); } catch (e) {}
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16);
  });
}

function todayStr() {
  try {
    const tz = state.settings.TIMEZONE || 'Asia/Manila';
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch (e) {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
}

function yesterdayStr() {
  try {
    const tz = state.settings.TIMEZONE || 'Asia/Manila';
    const d = new Date(Date.now() - 86400000);
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch (e) {
    const d = new Date(Date.now() - 86400000), p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
}

/* Converts a local branch YYYY-MM-DD date string to accurate UTC ISO bounds
   so queries near midnight in Asia/Manila (UTC+8) never miss late-night or early-morning orders */
function getUtcBoundsForLocalDate(dateStr, isEnd = false) {
  if (!dateStr) return null;
  const tz = (state.settings && state.settings.TIMEZONE) || 'Asia/Manila';
  const offsetMap = {
    'Asia/Manila': '+08:00',
    'Asia/Singapore': '+08:00',
    'Asia/Hong_Kong': '+08:00',
    'Asia/Tokyo': '+09:00',
    'UTC': 'Z'
  };
  const offset = offsetMap[tz] || '+08:00';
  const suffix = isEnd ? `T23:59:59.999${offset}` : `T00:00:00.000${offset}`;
  const dt = new Date(`${dateStr}${suffix}`);
  if (!isNaN(dt.getTime())) return dt.toISOString();
  return isEnd ? `${dateStr}T23:59:59.999Z` : `${dateStr}T00:00:00.000Z`;
}

function toLocalDateStr(isoStr) {
  if (!isoStr) return '';
  try {
    const tz = (state.settings && state.settings.TIMEZONE) || 'Asia/Manila';
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(isoStr));
  } catch (e) {
    return String(isoStr).slice(0, 10);
  }
}

function getSeniorPct() {
  const raw = state.settings.SENIOR_PWD_DISCOUNT_PERCENT;
  if (raw === undefined || raw === null || raw === '') return 20;
  const p = parseFloat(raw);
  return isNaN(p) ? 20 : Math.min(100, Math.max(0, p));
}

function resolveMenuPrice(m) {
  if (!m) return 0;
  const raw = m.EffectivePrice ?? m.PriceOverride ?? m.Price ?? 0;
  const num = Number(raw);
  return Number.isFinite(num) ? num : 0;
}

function isManagerOrAdmin() {
  return state.user && ['Supervisor', 'Manager', 'Admin'].includes(state.user.role);
}

function isSupervisor() {
  return state.user && state.user.role === 'Supervisor';
}

function isGlobalAdmin() {
  return state.user && state.user.role === 'Admin';
}

function parseHybridBreakdown(o) {
  const pm = String(o.PaymentMethod || '').trim();
  if (!pm.includes('Hybrid')) return null;
  const grandTotal = Number(o.GrandTotal || 0);
  const changeAmt = Number(o.ChangeAmount || 0);
  const refStr = String(o.ReferenceNumber || '');
  const mCash = refStr.match(/Cash:\s*([0-9.]+)/i);
  const hybridInner = pm.match(/Hybrid(?::|\s*\()\s*Cash\s*\+\s*([^)]+)\)/i);
  const secondMethod = hybridInner ? hybridInner[1].trim() : 'GCash';
  const escapedSecond = secondMethod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mSecond = refStr.match(new RegExp(`${escapedSecond}:\\s*([0-9.]+)`, 'i'));

  const rawCash = mCash ? parseFloat(mCash[1]) : 0;
  const cashNet = Math.max(0, rawCash - changeAmt);
  const secondAmt = mSecond ? parseFloat(mSecond[1]) : Math.max(0, grandTotal - cashNet);
  const traceMatch = refStr.match(/\|\s*Ref:\s*(.+)$/i);
  const traceRef = traceMatch ? traceMatch[1].trim() : '';

  return { cashNet, rawCash, secondMethod, secondAmt, traceRef };
}

function getServedItemQty(it) {
  const totalQty = Number(it.Quantity || it.Qty || 1);
  if (it.ServedQty !== undefined && it.ServedQty !== null && !isNaN(Number(it.ServedQty))) {
    return Math.min(totalQty, Math.max(0, Number(it.ServedQty)));
  }
  const m = String(it.KitchenStatus || '').match(/^Partial\s+(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/i);
  if (m) return Math.min(totalQty, Math.max(0, parseFloat(m[1])));
  return (String(it.Status || '').toUpperCase() === 'SERVED' || String(it.KitchenStatus || '').toLowerCase() === 'served') ? totalQty : 0;
}

function showLoading(msg) {
  $('loadingOverlay').style.display = 'flex';
  $('loadingSpinner').style.display = 'inline-block';
  $('doneIcon').style.display = 'none';
  $('overlayText').textContent = msg || 'Processing…';
}
function hideLoading() { $('loadingOverlay').style.display = 'none'; }
function showDone(msg, cb) {
  $('loadingSpinner').style.display = 'none';
  $('doneIcon').style.display = 'block';
  $('overlayText').textContent = msg || 'Done!';
  setTimeout(() => { $('loadingOverlay').style.display = 'none'; cb && cb(); }, 350);
}
function showModal(id) { bootstrap.Modal.getOrCreateInstance($(id)).show(); }
function hideModal(id) { const m = bootstrap.Modal.getInstance($(id)); if (m) m.hide(); }

/* ============================================================
   OPENING CASH FLOAT, DENOMINATIONS & ACTUAL CASH COUNTED (EOD Z-READING)
   ============================================================ */
function getEodFloatKey(dateVal) {
  const bId = state.activeBranchId || (state.user && state.user.branchId) || 'branch-main';
  return `pos_eod_float_${bId}_${dateVal || todayStr()}`;
}
function getEodActualKey(dateVal) {
  const bId = state.activeBranchId || (state.user && state.user.branchId) || 'branch-main';
  return `pos_eod_actual_${bId}_${dateVal || todayStr()}`;
}
function getEodDenomKey(dateVal) {
  const bId = state.activeBranchId || (state.user && state.user.branchId) || 'branch-main';
  return `pos_eod_denom_${bId}_${dateVal || todayStr()}`;
}
function renderEodDenominationGrid() {
  const grid = $('eodDenomGrid');
  if (!grid) return;
  const c = curr();
  grid.innerHTML = EOD_DENOMINATIONS.map(d => `
    <div class="col-6 col-sm-4 col-md-4">
      <div class="input-group input-group-sm">
        <span class="input-group-text fw-bold bg-white" style="min-width: 68px;">${c}${d.toLocaleString()}</span>
        <input type="number" min="0" step="1" class="form-control text-center fw-bold eod-denom-input" data-denom="${d}" placeholder="0" oninput="onEodDenomChange()">
        <span class="input-group-text bg-white text-muted small eod-denom-sub" id="eodDenomSub_${d}" style="min-width: 74px;">${c}0</span>
      </div>
    </div>
  `).join('');
}
function loadEodDenominations(dateVal) {
  renderEodDenominationGrid();
  const c = curr();
  let saved = {};
  try { saved = JSON.parse(lsGet(getEodDenomKey(dateVal)) || '{}') || {}; } catch (e) {}
  let total = 0;
  document.querySelectorAll('.eod-denom-input').forEach(inp => {
    const d = Number(inp.dataset.denom || 0);
    const cnt = Math.max(0, parseInt(saved[d], 10) || 0);
    inp.value = cnt > 0 ? cnt : '';
    const sub = d * cnt;
    total += sub;
    const subEl = $(`eodDenomSub_${d}`);
    if (subEl) subEl.textContent = `${c}${sub.toLocaleString()}`;
  });
  if ($('eodDenomTotalDisplay')) $('eodDenomTotalDisplay').textContent = `${c}${total.toFixed(2)}`;
}
function onEodDenomChange() {
  const dateVal = $('eodDate')?.value || todayStr();
  const c = curr();
  const counts = {};
  let total = 0;
  document.querySelectorAll('.eod-denom-input').forEach(inp => {
    const d = Number(inp.dataset.denom || 0);
    const cnt = Math.max(0, parseInt(inp.value, 10) || 0);
    if (cnt > 0) counts[d] = cnt;
    const sub = d * cnt;
    total += sub;
    const subEl = $(`eodDenomSub_${d}`);
    if (subEl) subEl.textContent = `${c}${sub.toLocaleString()}`;
  });
  lsSet(getEodDenomKey(dateVal), JSON.stringify(counts));
  if ($('eodDenomTotalDisplay')) $('eodDenomTotalDisplay').textContent = `${c}${total.toFixed(2)}`;
  if ($('eodActualCash')) {
    $('eodActualCash').value = total > 0 ? total.toFixed(2) : '';
    onEodCashInputChange();
  }
}
function clearEodDenominations() {
  const dateVal = $('eodDate')?.value || todayStr();
  lsDel(getEodDenomKey(dateVal));
  loadEodDenominations(dateVal);
  if ($('eodActualCash')) {
    $('eodActualCash').value = '';
    onEodCashInputChange();
  }
}
function syncEodDrawerInputs() {
  const dateVal = $('eodDate')?.value || todayStr();
  const c = curr();
  if ($('eodFloatCurrencyPrefix')) $('eodFloatCurrencyPrefix').textContent = c;
  if ($('eodActualCurrencyPrefix')) $('eodActualCurrencyPrefix').textContent = c;

  const modeBadge = $('eodAutoCloseModeBadge');
  if (modeBadge) {
    modeBadge.style.display = isManualClosePos() ? 'none' : 'inline-block';
  }
  const closeBtn = $('btnClosePosManual');
  if (closeBtn) {
    closeBtn.title = isManualClosePos()
      ? 'Close POS for the Day'
      : 'Manual Close POS (Auto-Close at 12:00 Midnight is ON)';
  }

  const floatInput = $('eodOpeningFloat');
  if (floatInput) {
    const savedFloat = lsGet(getEodFloatKey(dateVal));
    floatInput.value = savedFloat !== null ? savedFloat : '';
  }
  const actualInput = $('eodActualCash');
  if (actualInput) {
    const savedActual = lsGet(getEodActualKey(dateVal));
    actualInput.value = savedActual !== null ? savedActual : '';
  }
  loadEodDenominations(dateVal);
}
function saveEodDrawerValues() {
  const dateVal = $('eodDate')?.value || todayStr();
  const rawFloat = $('eodOpeningFloat')?.value ?? '';
  if (rawFloat === '') lsDel(getEodFloatKey(dateVal));
  else lsSet(getEodFloatKey(dateVal), Math.max(0, parseFloat(rawFloat) || 0).toFixed(2));

  const rawActual = $('eodActualCash')?.value ?? '';
  if (rawActual === '') lsDel(getEodActualKey(dateVal));
  else lsSet(getEodActualKey(dateVal), Math.max(0, parseFloat(rawActual) || 0).toFixed(2));
}
function getEodOpeningFloat() {
  const raw = $('eodOpeningFloat')?.value;
  if (raw !== undefined && raw !== '') return Math.max(0, parseFloat(raw) || 0);
  const dateVal = $('eodDate')?.value || todayStr();
  const saved = lsGet(getEodFloatKey(dateVal));
  return saved ? Math.max(0, parseFloat(saved) || 0) : 0;
}
function getEodActualCash() {
  const raw = $('eodActualCash')?.value;
  if (raw !== undefined && raw !== '') return Math.max(0, parseFloat(raw) || 0);
  const dateVal = $('eodDate')?.value || todayStr();
  const saved = lsGet(getEodActualKey(dateVal));
  return saved !== null && saved !== '' ? Math.max(0, parseFloat(saved) || 0) : null;
}
function onEodCashInputChange() {
  saveEodDrawerValues();
  const dateVal = $('eodDate')?.value || todayStr();
  if (window._lastEOD && window._lastEOD.date === dateVal) {
    const openingFloat = getEodOpeningFloat();
    const actualCash = getEodActualCash();
    const cashSales = Number(window._lastEOD.cashDrawer?.cashSales || 0);
    const expectedCash = openingFloat + cashSales;
    const variance = actualCash !== null ? (actualCash - expectedCash) : null;
    window._lastEOD.cashDrawer = {
      ...window._lastEOD.cashDrawer,
      openingFloat,
      expectedCash,
      actualCash,
      variance
    };
    renderEODReportHtml(window._lastEOD);
  }
}

/* ============================================================
   AUTOMATIC MIDNIGHT Z-READING & CLOSE POS WATCHER
   ============================================================ */
function getBranchTodayStr() {
  return todayStr();
}

function getBranchYesterdayStr() {
  return yesterdayStr();
}

function startMidnightAutoCloseWatcher() {
  clearInterval(state.midnightWatcherTimer);
  state.lastTrackedBusinessDate = getBranchTodayStr();
  setTimeout(() => checkMidnightAutoClose(), 2500);
  state.midnightWatcherTimer = setInterval(checkMidnightAutoClose, 15000);
}

function stopMidnightAutoCloseWatcher() {
  clearInterval(state.midnightWatcherTimer);
  state.midnightWatcherTimer = null;
}

async function checkMidnightAutoClose() {
  if (!state.token || !state.user || state.autoClosingMidnight) return;
  if (navigator.onLine === false || !sbClient) return;
  if (isManualClosePos()) {
    state.lastTrackedBusinessDate = getBranchTodayStr();
    return;
  }

  const currentDay = getBranchTodayStr();
  const prevDay = getBranchYesterdayStr();
  const bId = state.activeBranchId || (state.user && state.user.branchId) || 'branch-main';
  const lockKey = `pos_autoclosed_${bId}_${prevDay}`;

  const crossedMidnight = Boolean(state.lastTrackedBusinessDate && state.lastTrackedBusinessDate !== currentDay);
  state.lastTrackedBusinessDate = currentDay;

  if (!crossedMidnight && lsGet(lockKey) === '1') return;

  state.autoClosingMidnight = true;
  try {
    const currentDayStartUtc = getUtcBoundsForLocalDate(currentDay, false);
    const prevDayStartUtc = getUtcBoundsForLocalDate(prevDay, false);
    const prevDayEndUtc = getUtcBoundsForLocalDate(prevDay, true);

    const { data: existingEod } = await sbClient
      .from('eod_reports')
      .select('ReportID')
      .eq('BranchID', bId)
      .eq('BusinessDate', prevDay)
      .limit(1);

    const alreadyArchived = Array.isArray(existingEod) && existingEod.length > 0;

    const { data: unclosedOrds } = await sbClient
      .from('orders')
      .select('OrderID,PaymentStatus,OrderStatus,CreatedAt')
      .eq('BranchID', bId)
      .lt('CreatedAt', currentDayStartUtc)
      .not('OrderStatus', 'in', '("COMPLETED","CANCELLED","VOIDED")');

    const hasUnclosedPrevOrders = Array.isArray(unclosedOrds) && unclosedOrds.length > 0;

    if (alreadyArchived && !hasUnclosedPrevOrders) {
      lsSet(lockKey, '1');
      return;
    }

    const { data: yOrds } = await sbClient
      .from('orders')
      .select('OrderID')
      .eq('BranchID', bId)
      .gte('CreatedAt', prevDayStartUtc)
      .lte('CreatedAt', prevDayEndUtc)
      .limit(1);

    if ((!Array.isArray(yOrds) || yOrds.length === 0) && !hasUnclosedPrevOrders) {
      lsSet(lockKey, '1');
      return;
    }

    const savedFloat = parseFloat(lsGet(getEodFloatKey(prevDay)) || '0') || 0;
    const savedActualRaw = lsGet(getEodActualKey(prevDay));
    const savedActual = savedActualRaw !== null && savedActualRaw !== '' ? parseFloat(savedActualRaw) : null;

    if (!alreadyArchived) {
      const report = await callServerT(15000, 'getEndOfDayReport', state.token, prevDay, savedFloat, savedActual);
      window._lastEOD = report;
      state.eodGenerated = prevDay;
      await callServerT(15000, 'archiveAndResetPOS', state.token, prevDay);
    } else {
      await Promise.all([
        sbClient.from('orders').update({ OrderStatus: 'COMPLETED' }).eq('BranchID', bId).eq('PaymentStatus', 'PAID').lt('CreatedAt', currentDayStartUtc),
        sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null, ReservedFor: null }).eq('BranchID', bId)
      ]);
    }

    lsSet(lockKey, '1');

    toast(`Midnight Auto-Close completed: Z-Reading archived for ${prevDay}.`, 'info');
    await poll(true);
    if (state.currentView === 'admin') {
      loadAdminStats();
      loadEodHistory();
      if ($('eodDate')) $('eodDate').value = currentDay;
      syncEodDrawerInputs();
    }
  } catch (err) {
    console.warn('Midnight auto-close check skipped:', err);
  } finally {
    state.autoClosingMidnight = false;
  }
}

/* ============================================================
   MANAGER & ADMIN PIN STORAGE & VERIFICATION
   ============================================================ */
function getLocalUserPinsMap() {
  try { return JSON.parse(lsGet('pos_user_pins') || '{}') || {}; } catch (e) { return {}; }
}

function getCloudUserPinsMap() {
  try { return JSON.parse((state.settings && state.settings.USER_PINS_JSON) || '{}') || {}; } catch (e) { return {}; }
}

async function syncCloudUserPin(username, pin) {
  if (!username || !sbClient) return;
  try {
    const { data } = await sbClient
      .from('system_settings')
      .select('Value')
      .eq('BranchID', 'branch-main')
      .eq('Key', 'USER_PINS_JSON')
      .maybeSingle();
    let map = {};
    if (data && data.Value) {
      try { map = JSON.parse(data.Value) || {}; } catch (e) {}
    }
    const key = String(username).trim().toLowerCase();
    if (pin) {
      const clean = String(pin).trim();
      map[key] = clean.startsWith('sha256:') ? clean : await hashPin(clean);
    }
    else delete map[key];
    const jsonVal = JSON.stringify(map);
    await sbClient.from('system_settings').upsert(
      { BranchID: 'branch-main', Key: 'USER_PINS_JSON', Value: jsonVal },
      { onConflict: 'BranchID,Key' }
    );
    if (state.settings) state.settings.USER_PINS_JSON = jsonVal;
  } catch (e) {}
}

async function setLocalUserPin(username, pin) {
  if (!username) return;
  const map = getLocalUserPinsMap();
  const key = String(username).trim().toLowerCase();
  if (pin) {
    const clean = String(pin).trim();
    map[key] = clean.startsWith('sha256:') ? clean : await hashPin(clean);
  } else {
    delete map[key];
  }
  lsSet('pos_user_pins', JSON.stringify(map));
}

function getStoredUserPin(u) {
  if (!u) return '';
  const dbPin = u.PinCode || u.PIN || u.Pin || '';
  if (dbPin) return String(dbPin).trim();
  const key = String(u.Username || '').trim().toLowerCase();
  const cloudMap = getCloudUserPinsMap();
  if (cloudMap[key]) return String(cloudMap[key]).trim();
  const localMap = getLocalUserPinsMap();
  return localMap[key] || '';
}

function onCfgUserRoleChange() {
  const role = $('cfgUserRole')?.value || 'Waiter';
  const pinWrap = $('cfgUserPinWrap');
  const pinInput = $('cfgUserPin');
  const showPin = ['Supervisor', 'Manager', 'Admin'].includes(role);
  if (pinWrap) pinWrap.classList.toggle('d-none', !showPin);
  if (!showPin && pinInput) pinInput.value = '';
  if ($('cfgUserEmailWrap')) {
    $('cfgUserEmailWrap').classList.toggle('d-none', !isGlobalAdmin());
  }
}

function appendMgrPinDigit(d) {
  const inp = $('mgrPinInput');
  if (!inp || inp.value.length >= 6) return;
  inp.value += String(d);
  if ($('mgrPinError')) $('mgrPinError').classList.add('d-none');
}

function clearMgrPinInput() {
  const inp = $('mgrPinInput');
  if (inp) inp.value = '';
  if ($('mgrPinError')) $('mgrPinError').classList.add('d-none');
}

function backspaceMgrPinInput() {
  const inp = $('mgrPinInput');
  if (inp) inp.value = inp.value.slice(0, -1);
  if ($('mgrPinError')) $('mgrPinError').classList.add('d-none');
}

async function verifyManagerOrAdminPin(actionLabel) {
  let usersList = Array.isArray(state.users) ? state.users : [];
  if (navigator.onLine && sbClient) {
    try {
      const [{ data }, { data: pinSetting }] = await Promise.all([
        sbClient.from('users').select('UserID,FullName,Username,Role,Active'),
        sbClient.from('system_settings').select('Value').eq('BranchID', 'branch-main').eq('Key', 'USER_PINS_JSON').maybeSingle()
      ]);
      if (Array.isArray(data) && data.length) {
        usersList = data;
        state.users = data;
      }
      if (pinSetting && pinSetting.Value && state.settings) {
        state.settings.USER_PINS_JSON = pinSetting.Value;
      }
    } catch (e) {}
  }

  const approvers = usersList.filter(u => u.Active !== false && ['Supervisor', 'Manager', 'Admin'].includes(u.Role));
  const approversWithPin = approvers.filter(u => getStoredUserPin(u).length > 0);
  if (!approversWithPin.length) {
    toast('No Manager or Admin PIN is set yet. Please set a PIN in Admin Setting → Users.', 'warning');
    return null;
  }

  const modalEl = $('managerPinModal');
  if (!modalEl) return null;

  $('mgrPinActionLabel').textContent = `Enter Manager or Admin PIN to ${actionLabel}`;
  const sel = $('mgrPinUserSelect');
  sel.innerHTML = '<option value="">Any Manager / Admin</option>' +
    approversWithPin.map(u => `<option value="${escapeHtml(u.UserID)}">${escapeHtml(u.FullName)} (${escapeHtml(u.Role)})</option>`).join('');

  const inp = $('mgrPinInput');
  const errEl = $('mgrPinError');
  inp.value = '';
  errEl.classList.add('d-none');
  errEl.textContent = '';

  return new Promise((resolve) => {
    let settled = false;
    const modalInstance = bootstrap.Modal.getOrCreateInstance(modalEl);

    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      modalEl.removeEventListener('hidden.bs.modal', onHidden);
      modalInstance.hide();
      resolve(result);
    };

    const onHidden = () => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    };

    const handleVerify = async () => {
      if (Date.now() < pinSecurity.lockedUntil) {
        const secs = Math.ceil((pinSecurity.lockedUntil - Date.now()) / 1000);
        errEl.textContent = `Too many failed PIN attempts. Wait ${secs}s.`;
        errEl.classList.remove('d-none');
        return;
      }
      const cleanPin = String(inp.value || '').trim();
      if (!cleanPin) {
        errEl.textContent = 'Please enter a 4–6 digit PIN.';
        errEl.classList.remove('d-none');
        inp.focus();
        return;
      }
      const selectedUserId = sel.value;
      const pool = selectedUserId
        ? approversWithPin.filter(u => String(u.UserID) === String(selectedUserId))
        : approversWithPin;

      let matched = null;
      for (const u of pool) {
        if (await matchesStoredPin(getStoredUserPin(u), cleanPin)) {
          matched = u;
          break;
        }
      }
      if (!matched) {
        pinSecurity.failures++;
        if (pinSecurity.failures >= 5) {
          pinSecurity.lockedUntil = Date.now() + 30000;
          pinSecurity.failures = 0;
          errEl.textContent = 'Too many failed PIN attempts. Locked for 30s.';
        } else {
          errEl.textContent = 'Invalid Manager or Admin PIN.';
        }
        errEl.classList.remove('d-none');
        inp.value = '';
        inp.focus();
        return;
      }
      pinSecurity.failures = 0;
      pinSecurity.lockedUntil = 0;
      cleanup(matched);
    };

    modalEl.addEventListener('hidden.bs.modal', onHidden);
    $('mgrPinVerifyBtn').onclick = handleVerify;
    $('mgrPinCancelBtn').onclick = () => cleanup(null);
    $('mgrPinCloseBtn').onclick = () => cleanup(null);
    inp.onkeydown = (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        handleVerify();
      }
    };

    modalInstance.show();
    setTimeout(() => {
      const backdrops = document.querySelectorAll('.modal-backdrop');
      if (backdrops.length > 1) {
        backdrops[backdrops.length - 1].style.zIndex = '2340';
      }
      inp.focus();
    }, 180);
  });
}

/* ============================================================
   SUPABASE BACKEND ADAPTER (OPTIMIZED QUERIES)
   ============================================================ */
async function callServer(fnName, ...args) {
  if (!sbClient) initSb(state.token);
  const bId = state.activeBranchId || (state.user && state.user.branchId) || 'branch-main';

  switch (fnName) {
    case 'loginUser': {
      const [u, p] = args;
      const { data, error } = await sbClient.rpc('pos_login', { p_username: u, p_password: p });
      if (error) throw new Error(error.message);
      return data;
    }
    case 'logoutUser': {
      const [tok] = args;
      if (tok) await sbClient.from('sessions').delete().eq('Token', tok);
      return { success: true };
    }
    case 'heartbeat': {
      const [tok] = args;
      const { data } = await sbClient.from('sessions').select('UserID, ExpiresAt').eq('Token', tok).maybeSingle();
      if (!data || new Date(data.ExpiresAt) <= new Date()) return { valid: false };
      return { valid: true };
    }
    case 'getBootstrapData': {
      const [setRes, catRes, menuRes, tblRes, usrRes, brRes] = await Promise.all([
        sbClient.from('system_settings').select('BranchID,Key,Value').in('BranchID', bId === 'branch-main' ? ['branch-main'] : ['branch-main', bId]),
        sbClient.from('categories').select('CategoryID,CategoryName,Description,SortOrder').order('SortOrder', { ascending: true }),
        sbClient.from('v_branch_menu').select('*').eq('BranchID', bId).order('Name', { ascending: true }),
        sbClient.from('restaurant_tables').select('TableID,BranchID,TableNumber,Capacity,Status,CurrentOrderID,ReservedFor').eq('BranchID', bId).order('TableNumber', { ascending: true }),
        sbClient.from('users').select('UserID,FullName,Username,Email,Role,BranchID,Active,LastLogin').order('FullName', { ascending: true }),
        sbClient.from('branches').select('BranchID,BranchName,BranchCode,Address,Active').eq('Active', true).order('BranchName', { ascending: true })
      ]);
      const settings = {};
      const rows = setRes.data || [];
      rows.filter(r => r.BranchID === 'branch-main').forEach(r => { settings[r.Key] = r.Value; });
      if (bId !== 'branch-main') {
        rows.filter(r => r.BranchID === bId).forEach(r => { settings[r.Key] = r.Value; });
      }
      return {
        settings,
        categories: catRes.data || [],
        menuItems: menuRes.data || [],
        tables: sortTablesNaturally(tblRes.data || []),
        users: usrRes.data || [],
        branches: brRes.data || [],
        version: Date.now()
      };
    }
    case 'getPolledUpdates': {
      const [tblRes, ordRes] = await Promise.all([
        sbClient.from('restaurant_tables')
          .select('TableID,BranchID,TableNumber,Capacity,Status,CurrentOrderID,ReservedFor')
          .eq('BranchID', bId)
          .order('TableNumber', { ascending: true }),
        sbClient.from('orders')
          .select('*')
          .eq('BranchID', bId)
          .not('OrderStatus', 'in', '("COMPLETED","CANCELLED","VOIDED")')
          .order('CreatedAt', { ascending: true })
      ]);
      if (tblRes.error) throw new Error(tblRes.error.message);
      if (ordRes.error) throw new Error(ordRes.error.message);

      const activeOrders = ordRes.data || [];
      const orderIds = activeOrders.map(o => o.OrderID).filter(Boolean);
      const itemsByOrder = {};

      if (orderIds.length > 0) {
        const { data: itmData, error: itmErr } = await sbClient
          .from('order_items')
          .select('*')
          .in('OrderID', orderIds);
        if (itmErr) throw new Error(itmErr.message);
        (itmData || []).forEach(it => {
          (itemsByOrder[it.OrderID] = itemsByOrder[it.OrderID] || []).push(it);
        });
      }

      const orders = activeOrders.map(o => {
        const items = itemsByOrder[o.OrderID] || [];
        const allItemsServed = items.length > 0 && items.every(i => String(i.Status || '').toUpperCase() === 'SERVED' || String(i.KitchenStatus || '').toLowerCase() === 'served');
        const normalizedOrderStatus = (o.OrderStatus === 'SERVED' || String(o.Status || '').toLowerCase() === 'served' || allItemsServed)
          ? 'SERVED'
          : o.OrderStatus;
        return { ...o, OrderStatus: normalizedOrderStatus, items };
      });
      const servedCount = orders.filter(o => o.OrderStatus === 'SERVED').length;
      return {
        tables: sortTablesNaturally(tblRes.data || []),
        orders,
        stats: { served: servedCount },
        version: Date.now()
      };
    }
    case 'createOrder': {
      const [, p] = args;
      const orderId = p.clientId || uuid();
      const orderNum = p.offlineOrderNumber || ('ORD-' + Date.now().toString().slice(-6));
      const { error: oErr } = await sbClient.from('orders').upsert({
        OrderID: orderId,
        OrderNumber: orderNum,
        BranchID: bId,
        TableID: p.tableId || null,
        TableNumber: p.tableNumber || 'Takeout',
        OrderType: p.tableId ? 'Dine-In' : 'Takeout',
        CustomerName: p.customerName || 'Walk-In Customer',
        WaiterID: p.waiterId || state.user?.userId || null,
        WaiterName: p.waiterName || state.user?.fullName || 'Staff',
        Subtotal: p.subtotal,
        GrandTotal: p.subtotal,
        Status: 'Open',
        OrderStatus: 'PENDING_COUNTER',
        PaymentStatus: 'UNPAID',
        CreatedAt: p.createdAt || new Date().toISOString(),
        CreatedBy: p.waiterId || state.user?.userId || null
      }, { onConflict: 'OrderID' });
      if (oErr) throw new Error(oErr.message);

      if (p.items && p.items.length) {
        await sbClient.from('order_items').delete().eq('OrderID', orderId);
        const rows = p.items.map(i => {
          const isKg = (i.uom === 'Kg');
          const snapName = isKg && !/\(\s*kg\s*\)/i.test(i.itemName) ? `${i.itemName} (Kg)` : i.itemName;
          return {
            OrderItemID: i.orderItemId || uuid(),
            OrderID: orderId,
            BranchID: bId,
            ItemID: i.isCustom ? null : i.menuItemId,
            ItemName: snapName,
            ItemNameSnapshot: snapName,
            Station: i.station || 'Kitchen',
            Qty: i.quantity,
            Quantity: i.quantity,
            UnitPrice: i.price,
            UnitPriceSnapshot: i.price,
            LineTotal: Number((i.price * i.quantity).toFixed(2)),
            KitchenStatus: 'Pending',
            Status: 'PENDING'
          };
        });
        const { error: iErr } = await sbClient.from('order_items').insert(rows);
        if (iErr) throw new Error(iErr.message);
      }

      if (p.tableId) {
        await sbClient.from('restaurant_tables').update({ Status: 'Waiting for Counter Confirmation', CurrentOrderID: orderId }).eq('TableID', p.tableId);
      }
      logActivity('CREATE_ORDER', 'Order', orderId, `${orderNum} (${p.tableNumber || 'Takeout'})`);
      return { success: true, orderId, orderNumber: orderNum };
    }
    case 'transitionOrder': {
      const [, orderId, action, params = {}] = args;
      const { data: o } = await sbClient.from('orders').select('OrderID,OrderNumber,TableID,PaymentStatus').eq('OrderID', orderId).single();
      if (!o) throw new Error('Order not found');

      if (action === 'REJECT_COUNTER') {
        await sbClient.from('orders').update({ OrderStatus: 'CANCELLED', Status: 'Cancelled', DiscountReason: params.reason || 'Rejected' }).eq('OrderID', orderId);
        if (o.TableID) await sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null }).eq('TableID', o.TableID);
      } else if (action === 'ACCEPT_KITCHEN') {
        await sbClient.from('orders').update({ OrderStatus: 'ACCEPTED_BY_KITCHEN' }).eq('OrderID', orderId);
      } else if (action === 'START_PREP') {
        const mins = parseInt(params.prepMinutes, 10) || 15;
        const eta = new Date(Date.now() + mins * 60000).toISOString();
        await sbClient.from('orders').update({ OrderStatus: 'PREPARING', EstimatedPreparationMinutes: mins, EstimatedCompletionTime: eta }).eq('OrderID', orderId);
        if (o.TableID) await sbClient.from('restaurant_tables').update({ Status: 'Preparing' }).eq('TableID', o.TableID);
      } else if (action === 'MARK_READY') {
        await sbClient.from('orders').update({ OrderStatus: 'READY' }).eq('OrderID', orderId);
        if (o.TableID) await sbClient.from('restaurant_tables').update({ Status: 'Ready to Serve' }).eq('TableID', o.TableID);
      } else if (action === 'SERVE') {
        const itemUpdates = Array.isArray(params.itemUpdates) ? params.itemUpdates : null;
        if (itemUpdates !== null) {
          const { data: orderItems } = await sbClient.from('order_items').select('OrderItemID,Quantity,Qty').eq('OrderID', orderId);
          const updMap = {};
          itemUpdates.forEach(u => { updMap[u.orderItemId] = Math.max(0, parseFloat(u.servedQty) || 0); });

          let allFullyServed = (orderItems || []).length > 0;
          await Promise.all((orderItems || []).map(it => {
            const totalQty = Number(it.Quantity || it.Qty || 1);
            const servedQty = Math.min(totalQty, updMap[it.OrderItemID] ?? 0);
            const isFull = servedQty >= totalQty - 0.0001;
            if (!isFull) allFullyServed = false;
            const statusStr = isFull ? 'SERVED' : 'PREPARING';
            const kStatusStr = isFull ? 'Served' : (servedQty > 0 ? `Partial ${servedQty}/${totalQty}` : 'Preparing');
            return sbClient.from('order_items').update({
              Status: statusStr,
              KitchenStatus: kStatusStr
            }).eq('OrderItemID', it.OrderItemID);
          }));

          const nextStatus = allFullyServed ? 'SERVED' : 'PREPARING';
          await sbClient.from('orders').update({
            OrderStatus: nextStatus,
            Status: allFullyServed ? 'Served' : (o.PaymentStatus === 'PAID' ? 'Paid' : 'Open')
          }).eq('OrderID', orderId);

          if (o.TableID) {
            await sbClient.from('restaurant_tables').update({
              Status: allFullyServed ? 'Served' : 'Preparing',
              CurrentOrderID: orderId
            }).eq('TableID', o.TableID);
          }
        } else {
          await sbClient.from('order_items').update({ Status: 'SERVED', KitchenStatus: 'Served' }).eq('OrderID', orderId);
          await sbClient.from('orders').update({
            OrderStatus: 'SERVED',
            Status: 'Served'
          }).eq('OrderID', orderId);
          if (o.TableID) {
            await sbClient.from('restaurant_tables').update({ Status: 'Served', CurrentOrderID: orderId }).eq('TableID', o.TableID);
          }
        }
      }
      logActivity(action, 'Order', orderId, `${o.OrderNumber} | ${JSON.stringify(params)}`);
      return { success: true };
    }
    case 'refundOrderItems': {
      const [, p] = args;
      if (!isManagerOrAdmin()) {
        throw new Error('Only a Manager or Admin can edit or refund counter orders.');
      }
      const { orderId, refunds, reason, fullVoid, refundDestination, approverName } = p;
      const [{ data: o }, { data: items }] = await Promise.all([
        sbClient.from('orders').select('*').eq('OrderID', orderId).single(),
        sbClient.from('order_items').select('*').eq('OrderID', orderId)
      ]);
      if (!o) throw new Error('Order not found.');
      const hybridInfo = parseHybridBreakdown(o);
      const destLabel = refundDestination ? ` | Refund Via: ${refundDestination}` : '';
      const authLabel = approverName ? ` | Approved By: ${approverName}` : '';

      if (fullVoid) {
        const voidAmt = Number(o.GrandTotal || o.Subtotal || 0);
        await sbClient.from('orders').update({
          OrderStatus: 'VOIDED',
          Status: 'Voided',
          PaymentStatus: o.PaymentStatus === 'PAID' ? 'REFUNDED' : 'UNPAID',
          DiscountReason: `FULL REFUND/VOID (${state.user.fullName}${approverName ? ', PIN: ' + approverName : ''}): ${reason}${destLabel}`
        }).eq('OrderID', orderId);
        if (o.TableID) {
          await sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null }).eq('TableID', o.TableID);
        }
        logActivity('FULL_ORDER_REFUND', 'Order', orderId, `${o.OrderNumber} | Refunded ${curr()}${voidAmt.toFixed(2)} | Reason: ${reason}${destLabel}${authLabel}`);
        return { success: true, message: `Order ${o.OrderNumber} refunded & voided.` };
      }

      let refundedSubtotal = 0;
      const refundedItemLabels = [];
      const refundMap = {};
      (refunds || []).forEach(r => { refundMap[r.orderItemId] = parseFloat(r.refundQty) || 0; });

      const itemOps = [];
      for (const it of (items || [])) {
        const curQty = Number(it.Quantity || it.Qty || 0);
        const unitPrice = Number(it.UnitPriceSnapshot || it.UnitPrice || 0);
        const itemName = it.ItemNameSnapshot || it.ItemName || 'Item';
        const rQty = Math.min(curQty, Math.max(0, refundMap[it.OrderItemID] || 0));
        if (rQty > 0) {
          refundedSubtotal += rQty * unitPrice;
          refundedItemLabels.push(`${rQty}x ${itemName}`);
          const remQty = Number((curQty - rQty).toFixed(4));
          if (remQty <= 0.0001) {
            itemOps.push(sbClient.from('order_items').delete().eq('OrderItemID', it.OrderItemID));
          } else {
            itemOps.push(sbClient.from('order_items').update({
              Qty: remQty,
              Quantity: remQty,
              LineTotal: Number((remQty * unitPrice).toFixed(2))
            }).eq('OrderItemID', it.OrderItemID));
          }
        }
      }
      if (itemOps.length) await Promise.all(itemOps);

      const itemsSummaryTxt = refundedItemLabels.join(', ');
      const { data: remainingItems } = await sbClient.from('order_items').select('*').eq('OrderID', orderId);
      if (!remainingItems || remainingItems.length === 0) {
        const fullRefundAmt = Number(o.GrandTotal || o.Subtotal || refundedSubtotal);
        await sbClient.from('orders').update({
          Subtotal: 0,
          GrandTotal: 0,
          OrderStatus: 'VOIDED',
          Status: 'Voided',
          PaymentStatus: o.PaymentStatus === 'PAID' ? 'REFUNDED' : 'UNPAID',
          DiscountReason: `ALL ITEMS REFUNDED (${state.user.fullName}${approverName ? ', PIN: ' + approverName : ''}): ${reason}${destLabel}`
        }).eq('OrderID', orderId);
        if (o.TableID) {
          await sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null }).eq('TableID', o.TableID);
        }
        logActivity('ITEM_REFUND_VOID', 'Order', orderId, `${o.OrderNumber} | Items: ${itemsSummaryTxt} | Refunded ${curr()}${fullRefundAmt.toFixed(2)} | Reason: ${reason}${destLabel}${authLabel}`);
        return { success: true, message: `All items refunded. Order ${o.OrderNumber} closed.` };
      }

      const newSub = remainingItems.reduce((s, it) => s + (Number(it.Quantity || it.Qty || 0) * Number(it.UnitPriceSnapshot || it.UnitPrice || 0)), 0);
      const isSeniorPwd = o.DiscountType === 'Senior/PWD';
      const oldSub = Number(o.Subtotal || 0);
      const manualPct = (!isSeniorPwd && oldSub > 0 && Number(o.Discount || 0) > 0)
        ? Math.min(50, (Number(o.Discount || 0) / oldSub) * 100)
        : 0;
      const t = computeTotals(newSub, isSeniorPwd, manualPct);

      const oldGrand = Number(o.GrandTotal || 0);
      const actualRefundedAmt = Math.max(0, oldGrand - t.total);
      const newPaid = o.PaymentStatus === 'PAID' ? Math.min(Number(o.AmountPaid || t.total), t.total) : Number(o.AmountPaid || 0);

      let updatedRefNum = o.ReferenceNumber || null;
      if (hybridInfo && o.PaymentStatus === 'PAID' && actualRefundedAmt > 0) {
        let newCash = hybridInfo.cashNet;
        let newSecond = hybridInfo.secondAmt;
        if (refundDestination === 'Cash') {
          newCash = Math.max(0, newCash - actualRefundedAmt);
        } else if (refundDestination === hybridInfo.secondMethod) {
          newSecond = Math.max(0, newSecond - actualRefundedAmt);
        } else {
          const fromCash = Math.min(newCash, actualRefundedAmt);
          newCash = Math.max(0, newCash - fromCash);
          newSecond = Math.max(0, newSecond - Math.max(0, actualRefundedAmt - fromCash));
        }
        updatedRefNum = `Cash: ${newCash.toFixed(2)}, ${hybridInfo.secondMethod}: ${newSecond.toFixed(2)}${hybridInfo.traceRef ? ' | Ref: ' + hybridInfo.traceRef : ''}`;
      }

      const notePrefix = o.DiscountReason ? `${o.DiscountReason} | ` : '';
      await sbClient.from('orders').update({
        Subtotal: t.subtotal,
        Discount: t.discount,
        DiscountAmount: t.discount,
        DiscountReason: `${notePrefix}Item Refund (${curr()}${actualRefundedAmt.toFixed(2)} - ${itemsSummaryTxt}): ${reason}${destLabel}${authLabel}`,
        LessVat: t.lessVat,
        VatableSales: t.vatableSales,
        VatExemptSales: t.vatExemptSales,
        Tax: t.tax,
        VatAmount: t.tax,
        ServiceCharge: t.srv,
        GrandTotal: t.total,
        AmountPaid: newPaid,
        ReferenceNumber: updatedRefNum
      }).eq('OrderID', orderId);

      logActivity('ITEM_REFUND', 'Order', orderId, `${o.OrderNumber} | Items: ${itemsSummaryTxt} | Refunded ${curr()}${actualRefundedAmt.toFixed(2)} | Reason: ${reason}${destLabel}${authLabel}`);
      return { success: true, message: `Refunded ${curr()}${actualRefundedAmt.toFixed(2)} on ${o.OrderNumber}.` };
    }
    case 'processPayment': {
      const [, p] = args;
      const { data: o } = await sbClient.from('orders').select('OrderID,OrderNumber,OrderStatus,Subtotal,GrandTotal,TableID').eq('OrderID', p.orderId).single();
      if (!o) throw new Error('Order not found');
      const t = p.computedTotals || {};
      const totalDue = Number(t.total ?? o.GrandTotal ?? 0);
      const changeAmount = p.changeAmount !== undefined
        ? Number(p.changeAmount)
        : Math.max(0, Number(p.amountReceived || 0) - totalDue);
      const nextOrderStatus = o.OrderStatus === 'PENDING_COUNTER'
        ? (isKdsDisabled() ? 'READY' : 'CONFIRMED_BY_COUNTER')
        : (o.OrderStatus === 'SERVED' ? 'SERVED' : o.OrderStatus);

      const discReasonStr = p.isSeniorPwd
        ? `SC/PWD (${p.seniorPwdId})`
        : (p.discount > 0 ? `${p.discountReason || 'Manual Discount'}${p.discountApprover ? ' [PIN: ' + p.discountApprover + ']' : ''}` : '');

      const { error } = await sbClient.from('orders').update({
        CustomerName: p.customerName || 'Walk-In Customer',
        CounterID: state.user?.userId || null,
        CounterName: state.user?.fullName || 'Counter',
        Subtotal: t.subtotal ?? o.Subtotal,
        DiscountType: p.isSeniorPwd ? 'Senior/PWD' : (p.discount > 0 ? 'Manual' : 'None'),
        SeniorPwdId: p.seniorPwdId || null,
        Discount: t.discount ?? 0,
        DiscountAmount: t.discount ?? 0,
        DiscountReason: discReasonStr,
        LessVat: t.lessVat ?? 0,
        VatableSales: t.vatableSales ?? 0,
        VatExemptSales: t.vatExemptSales ?? 0,
        Tax: t.tax ?? 0,
        VatAmount: t.tax ?? 0,
        ServiceCharge: t.srv ?? 0,
        GrandTotal: totalDue,
        PaymentMethod: p.paymentMethod,
        DeliveryPlatform: p.deliveryPlatform || null,
        ReferenceNumber: p.referenceNumber || null,
        AmountTendered: p.amountReceived,
        AmountPaid: totalDue,
        ChangeAmount: changeAmount,
        PaymentStatus: 'PAID',
        Status: 'Paid',
        OrderStatus: nextOrderStatus,
        PaidAt: new Date().toISOString()
      }).eq('OrderID', p.orderId);
      if (error) throw new Error(error.message);

      if (o.TableID && o.OrderStatus === 'PENDING_COUNTER') {
        await sbClient.from('restaurant_tables').update({ Status: isKdsDisabled() ? 'Ready to Serve' : 'Occupied' }).eq('TableID', o.TableID);
      }
      logActivity('PAYMENT', 'Order', p.orderId, `${o.OrderNumber} | ${p.paymentMethod} ${curr()}${totalDue.toFixed(2)}`);
      return { success: true, changeAmount };
    }
    case 'getReceiptData': {
      const [, orderId] = args;
      const [{ data: o }, { data: items }] = await Promise.all([
        sbClient.from('orders').select('*').eq('OrderID', orderId).single(),
        sbClient.from('order_items').select('*').eq('OrderID', orderId)
      ]);
      return {
        order: o,
        items: items || [],
        payments: [{
          PaymentMethod: o.PaymentMethod || 'Cash',
          DeliveryPlatform: o.DeliveryPlatform || '',
          AmountPaid: o.AmountTendered || o.AmountPaid || o.GrandTotal,
          ChangeAmount: o.ChangeAmount || 0,
          ReferenceNumber: o.ReferenceNumber || ''
        }],
        settings: state.settings
      };
    }
    case 'cleanTable': {
      const [, tableId] = args;
      await sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null, ReservedFor: null }).eq('TableID', tableId);
      logActivity('CLEAN_TABLE', 'Table', tableId, 'Marked table Available');
      return { success: true, message: 'Table is now Available' };
    }
    case 'toggleTableReservation': {
      const [, tableId, isReserved, note] = args;
      await sbClient.from('restaurant_tables').update({
        Status: isReserved ? 'Reserved' : 'Available',
        ReservedFor: isReserved ? (note || 'Reserved') : null
      }).eq('TableID', tableId);
      logActivity('RESERVE_TABLE', 'Table', tableId, isReserved ? `Reserved (${note || 'Reserved'})` : 'Cleared reservation');
      return { success: true, message: isReserved ? 'Table marked Reserved' : 'Reservation cleared' };
    }
    case 'transferReservation': {
      const [, fromId, toId] = args;
      const { data: src } = await sbClient.from('restaurant_tables').select('ReservedFor').eq('TableID', fromId).single();
      await Promise.all([
        sbClient.from('restaurant_tables').update({ Status: 'Reserved', ReservedFor: src?.ReservedFor || 'Reserved' }).eq('TableID', toId),
        sbClient.from('restaurant_tables').update({ Status: 'Available', ReservedFor: null }).eq('TableID', fromId)
      ]);
      logActivity('TRANSFER_RESERVATION', 'Table', toId, `From ${fromId} to ${toId}`);
      return { success: true, message: 'Reservation transferred!' };
    }
    case 'transferTableOrder': {
      const [, orderId, newTableId, newTableNumber] = args;
      const { data: o } = await sbClient.from('orders').select('TableID, OrderNumber').eq('OrderID', orderId).single();
      const { data: oldTbl } = o?.TableID ? await sbClient.from('restaurant_tables').select('Status').eq('TableID', o.TableID).single() : { data: { Status: 'Occupied' } };
      const updates = [
        sbClient.from('orders').update({ TableID: newTableId, TableNumber: newTableNumber }).eq('OrderID', orderId),
        sbClient.from('restaurant_tables').update({ Status: oldTbl?.Status || 'Occupied', CurrentOrderID: orderId }).eq('TableID', newTableId)
      ];
      if (o?.TableID) updates.push(sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null }).eq('TableID', o.TableID));
      await Promise.all(updates);
      logActivity('TRANSFER_TABLE', 'Order', orderId, `${o?.OrderNumber || orderId} moved to ${newTableNumber}`);
      return { success: true, message: `Transferred to ${newTableNumber}` };
    }
    case 'mergeTableOrders': {
      const [, srcTableId, tgtTableId, explicitSrcOrderId, explicitTgtOrderId] = args;
      let srcOrder = explicitSrcOrderId ? (await sbClient.from('orders').select('*').eq('OrderID', explicitSrcOrderId).maybeSingle()).data : null;
      let tgtOrder = explicitTgtOrderId ? (await sbClient.from('orders').select('*').eq('OrderID', explicitTgtOrderId).maybeSingle()).data : null;
      if (!srcOrder) srcOrder = state.orders.find(o => o.TableID === srcTableId);
      if (!tgtOrder) tgtOrder = state.orders.find(o => o.TableID === tgtTableId);
      if (!srcOrder || !tgtOrder) throw new Error('Active orders not found for selected tables.');
      if (srcOrder.OrderID === tgtOrder.OrderID) throw new Error('Cannot merge an order into itself.');
      if (srcOrder.PaymentStatus === 'PAID' || tgtOrder.PaymentStatus === 'PAID') {
        throw new Error('Cannot merge tables when one of the orders is already PAID. Please settle or refund separately.');
      }
      const newSub = Number((Number(tgtOrder.Subtotal || 0) + Number(srcOrder.Subtotal || 0)).toFixed(2));
      await Promise.all([
        sbClient.from('order_items').update({ OrderID: tgtOrder.OrderID }).eq('OrderID', srcOrder.OrderID),
        sbClient.from('orders').update({ Subtotal: newSub, GrandTotal: newSub }).eq('OrderID', tgtOrder.OrderID),
        sbClient.from('orders').update({ OrderStatus: 'CANCELLED', Status: 'Cancelled', DiscountReason: `Merged into ${tgtOrder.OrderNumber}` }).eq('OrderID', srcOrder.OrderID),
        sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null }).eq('TableID', srcTableId)
      ]);
      logActivity('MERGE_TABLES', 'Order', tgtOrder.OrderID, `Merged ${srcOrder.TableNumber} (${srcOrder.OrderNumber}) into ${tgtOrder.TableNumber} (${tgtOrder.OrderNumber})`);
      return { success: true, message: `Merged ${srcOrder.TableNumber} into ${tgtOrder.TableNumber}` };
    }
    case 'saveSystemSettings': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, cfg] = args;
      const rows = Object.keys(cfg).map(k => ({ BranchID: bId, Key: k, Value: String(cfg[k]) }));
      const { error } = await sbClient.from('system_settings').upsert(rows, { onConflict: 'BranchID,Key' });
      if (error) throw new Error(error.message);
      logActivity('UPDATE_SETTINGS', 'Settings', bId, 'Updated branch POS settings');
      return { success: true };
    }
    case 'deleteBranch': {
      if (!isGlobalAdmin()) throw new Error('Unauthorized: Admin role required.');
      const [, branchId] = args;
      if (!branchId || branchId === 'branch-main') throw new Error('The Main Branch cannot be deleted.');
      const [{ count: orderCount }, { count: userCount }] = await Promise.all([
        sbClient.from('orders').select('OrderID', { count: 'exact', head: true }).eq('BranchID', branchId),
        sbClient.from('users').select('UserID', { count: 'exact', head: true }).eq('BranchID', branchId)
      ]);
      if ((orderCount || 0) > 0) throw new Error(`Cannot delete this branch because it has ${orderCount} recorded order(s).`);
      if ((userCount || 0) > 0) throw new Error(`Cannot delete this branch while ${userCount} user(s) are still assigned to it.`);

      await Promise.all([
        sbClient.from('system_settings').delete().eq('BranchID', branchId),
        sbClient.from('branch_menu_items').delete().eq('BranchID', branchId),
        sbClient.from('restaurant_tables').delete().eq('BranchID', branchId),
        sbClient.from('eod_reports').delete().eq('BranchID', branchId)
      ]);

      const { error } = await sbClient.from('branches').delete().eq('BranchID', branchId);
      if (error) throw new Error(error.message);

      logActivity('DELETE_BRANCH', 'Branch', branchId, 'Deleted branch');
      return { success: true, message: 'Branch deleted!' };
    }
    case 'saveMenuItem': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, m] = args;
      const cat = state.categories.find(c => c.CategoryID === m.CategoryID);
      const isNew = !m.MenuItemID;
      const itemId = m.MenuItemID || uuid();
      const parsedPrice = parseFloat(m.Price) || 0;
      const uomVal = normalizeUomLabel(m.UOM || 'Pcs');

      const basePayload = {
        ItemID: itemId,
        Name: m.ItemName.trim(),
        CategoryID: m.CategoryID,
        Category: cat ? cat.CategoryName : 'General',
        Price: parsedPrice,
        Station: m.Station,
        ImageURL: m.ImageURL || null,
        Available: m.Available
      };

      let { error } = await sbClient.from('menu_items').upsert({ ...basePayload, UOM: uomVal }, { onConflict: 'ItemID' });
      if (error && /uom|column/i.test(error.message)) {
        const retry = await sbClient.from('menu_items').upsert(basePayload, { onConflict: 'ItemID' });
        error = retry.error;
      }
      if (error) throw new Error(error.message);

      setLocalMenuUom(itemId, uomVal);
      syncCloudMenuUom(itemId, uomVal);
      if (state.menuById && state.menuById[itemId]) {
        state.menuById[itemId].UOM = uomVal;
      }
      const existingItem = (state.menu || []).find(x => String(x.MenuItemID || x.ItemID) === String(itemId));
      if (existingItem) existingItem.UOM = uomVal;

      if (isNew && (state.branches || []).length > 0) {
        const branchRows = state.branches.map(br => ({
          BranchMenuID: uuid(),
          BranchID: br.BranchID,
          ItemID: itemId,
          PriceOverride: parsedPrice,
          Available: m.Available
        }));
        const { error: bmErr } = await sbClient.from('branch_menu_items').upsert(branchRows, { onConflict: 'BranchID,ItemID' });
        if (bmErr) throw new Error(bmErr.message);
      } else {
        const { error: bmErr } = await sbClient.from('branch_menu_items').upsert({
          BranchMenuID: uuid(),
          BranchID: bId,
          ItemID: itemId,
          PriceOverride: parsedPrice,
          Available: m.Available
        }, { onConflict: 'BranchID,ItemID' });
        if (bmErr) throw new Error(bmErr.message);
      }

      logActivity(isNew ? 'CREATE_MENU_ITEM' : 'UPDATE_MENU_ITEM', 'MenuItem', itemId, `${m.ItemName} (${parsedPrice.toFixed(2)} / ${uomVal})`);
      return { success: true };
    }
    case 'deleteMenuItem': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, itemId] = args;
      const { error } = await sbClient.from('branch_menu_items').delete().eq('BranchID', bId).eq('ItemID', itemId);
      if (error) throw new Error(error.message);
      const { count } = await sbClient.from('branch_menu_items').select('BranchMenuID', { count: 'exact', head: true }).eq('ItemID', itemId);
      if ((count || 0) === 0) {
        await sbClient.from('menu_items').delete().eq('ItemID', itemId);
      }
      logActivity('DELETE_MENU_ITEM', 'MenuItem', itemId, `Removed menu item from branch ${bId}`);
      return { success: true, message: 'Menu item removed from current branch!' };
    }
    case 'transferMenuItemToBranch': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, p] = args;
      const { item, targetBranchId, mode } = p;
      const allOtherBranches = (state.branches || []).filter(br => br.BranchID !== bId);
      const targets = targetBranchId === 'ALL'
        ? allOtherBranches
        : allOtherBranches.filter(br => br.BranchID === targetBranchId);
      if (!targets.length) throw new Error('Please select a valid destination branch.');

      const cat = state.categories.find(c => c.CategoryID === item.CategoryID);
      const itemId = item.MenuItemID || uuid();
      const parsedPrice = parseFloat(item.Price) || 0;
      const uomVal = normalizeUomLabel(item.UOM || 'Pcs');

      const basePayload = {
        ItemID: itemId,
        Name: item.ItemName.trim(),
        CategoryID: item.CategoryID,
        Category: cat ? cat.CategoryName : 'General',
        Price: parsedPrice,
        Station: item.Station || 'Kitchen',
        ImageURL: item.ImageURL || null,
        Available: item.Available !== false
      };

      let { error } = await sbClient.from('menu_items').upsert({ ...basePayload, UOM: uomVal }, { onConflict: 'ItemID' });
      if (error && /uom|column/i.test(error.message)) {
        const retry = await sbClient.from('menu_items').upsert(basePayload, { onConflict: 'ItemID' });
        error = retry.error;
      }
      if (error) throw new Error(error.message);

      setLocalMenuUom(itemId, uomVal);
      syncCloudMenuUom(itemId, uomVal);

      const branchRows = targets.map(br => ({
        BranchMenuID: uuid(),
        BranchID: br.BranchID,
        ItemID: itemId,
        PriceOverride: parsedPrice,
        Available: item.Available !== false
      }));
      const { error: bmErr } = await sbClient.from('branch_menu_items').upsert(branchRows, { onConflict: 'BranchID,ItemID' });
      if (bmErr) throw new Error(bmErr.message);

      if (mode === 'move') {
        await sbClient.from('branch_menu_items').delete().eq('BranchID', bId).eq('ItemID', itemId);
      }

      const destLabel = targetBranchId === 'ALL'
        ? `all other branches (${targets.length})`
        : targets[0].BranchName;
      logActivity(
        mode === 'move' ? 'MOVE_MENU_ITEM' : 'COPY_MENU_ITEM',
        'MenuItem',
        itemId,
        `${mode === 'move' ? 'Moved' : 'Copied'} "${item.ItemName}" to ${destLabel}`
      );
      return {
        success: true,
        message: `${mode === 'move' ? 'Moved' : 'Copied'} "${item.ItemName}" to ${destLabel}!`
      };
    }
    case 'transferAllMenuItemsToBranch': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, p] = args;
      const { targetBranchId, mode } = p;
      const allOtherBranches = (state.branches || []).filter(br => br.BranchID !== bId);
      const targets = targetBranchId === 'ALL'
        ? allOtherBranches
        : allOtherBranches.filter(br => br.BranchID === targetBranchId);
      if (!targets.length) throw new Error('Please select a valid destination branch.');

      const items = state.menu || [];
      if (!items.length) throw new Error('No existing menu items found in the current branch.');

      const branchRows = [];
      const itemIds = [];
      items.forEach(m => {
        const itemId = m.MenuItemID || m.ItemID;
        if (!itemId) return;
        itemIds.push(itemId);
        const parsedPrice = resolveMenuPrice(m);
        targets.forEach(br => {
          branchRows.push({
            BranchMenuID: uuid(),
            BranchID: br.BranchID,
            ItemID: itemId,
            PriceOverride: parsedPrice,
            Available: m.Available !== false
          });
        });
      });

      if (branchRows.length) {
        const { error: bmErr } = await sbClient.from('branch_menu_items').upsert(branchRows, { onConflict: 'BranchID,ItemID' });
        if (bmErr) throw new Error(bmErr.message);
      }

      if (mode === 'move' && itemIds.length) {
        const { error: delErr } = await sbClient.from('branch_menu_items').delete().eq('BranchID', bId).in('ItemID', itemIds);
        if (delErr) throw new Error(delErr.message);
      }

      const destLabel = targetBranchId === 'ALL'
        ? `all other branches (${targets.length})`
        : targets[0].BranchName;
      logActivity(
        mode === 'move' ? 'MOVE_ALL_MENU_ITEMS' : 'COPY_ALL_MENU_ITEMS',
        'MenuItem',
        bId,
        `${mode === 'move' ? 'Moved' : 'Copied'} all ${itemIds.length} menu item(s) to ${destLabel}`
      );
      return {
        success: true,
        message: `${mode === 'move' ? 'Moved' : 'Copied'} all ${itemIds.length} menu item(s) to ${destLabel}!`
      };
    }
    case 'saveTable': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, t] = args;
      const payload = {
        TableID: t.TableID || uuid(),
        BranchID: bId,
        TableNumber: t.TableNumber,
        Capacity: parseInt(t.Capacity, 10) || 4
      };
      if (!t.TableID) payload.Status = 'Available';
      const { error } = await sbClient.from('restaurant_tables').upsert(payload);
      if (error) throw new Error(error.message);
      logActivity('SAVE_TABLE', 'Table', payload.TableID, `${t.TableNumber} (${payload.Capacity} seats)`);
      return { success: true };
    }
    case 'deleteTable': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, tableId] = args;
      const { error } = await sbClient.from('restaurant_tables').delete().eq('TableID', tableId);
      if (error) throw new Error(error.message);
      logActivity('DELETE_TABLE', 'Table', tableId, 'Deleted table');
      return { success: true, message: 'Table deleted' };
    }
    case 'saveCategory': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, c] = args;
      const isUpdate = Boolean(c.CategoryID);
      const catId = c.CategoryID || uuid();
      const sortOrder = c.SortOrder !== undefined && c.SortOrder !== null
        ? parseInt(c.SortOrder, 10)
        : ((state.categories.length || 0) + 1);
      const { error } = await sbClient.from('categories').upsert({
        CategoryID: catId,
        CategoryName: c.CategoryName,
        Description: c.Description || '',
        SortOrder: isNaN(sortOrder) ? 1 : sortOrder
      }, { onConflict: 'CategoryID' });
      if (error) throw new Error(error.message);
      logActivity(isUpdate ? 'UPDATE_CATEGORY' : 'CREATE_CATEGORY', 'Category', catId, c.CategoryName);
      return { success: true, CategoryID: catId };
    }
    case 'deleteCategory': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, catId] = args;
      const inUse = (state.menu || []).some(m => String(m.CategoryID) === String(catId));
      if (inUse) throw new Error('Cannot delete category while menu items are still assigned to it.');
      const { error } = await sbClient.from('categories').delete().eq('CategoryID', catId);
      if (error) throw new Error(error.message);
      logActivity('DELETE_CATEGORY', 'Category', catId, 'Deleted category');
      return { success: true, message: 'Category deleted!' };
    }
    case 'saveUser': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, u] = args;
      if (!isGlobalAdmin()) {
        if (u.Role === 'Admin') throw new Error('Only Admin users can assign or create the Admin role.');
        if (isSupervisor() && u.Role === 'Manager') throw new Error('Supervisors cannot register or assign the Manager role.');
        if (u.UserID) {
          const existing = (state.users || []).find(x => String(x.UserID) === String(u.UserID));
          if (existing && existing.Role === 'Admin') throw new Error('Non-Admin users cannot edit Admin accounts.');
          if (isSupervisor() && existing && existing.Role === 'Manager') throw new Error('Supervisors cannot edit Manager accounts.');
        }
      }
      const isMgrOrAdm = ['Supervisor', 'Manager', 'Admin'].includes(u.Role);
      const effectivePin = isMgrOrAdm ? String(u.PinCode || '').trim() : '';
      const rpcParams = {
        p_user_id: u.UserID || null,
        p_full_name: u.FullName,
        p_username: u.Username,
        p_role: u.Role,
        p_password: u.Password || null,
        p_branch_id: u.BranchID || null,
        p_active: true,
        p_email: isGlobalAdmin() ? (u.Email || null) : null
      };
      let { data, error } = await sbClient.rpc('pos_admin_save_user', rpcParams);
      if (error && /p_email/i.test(error.message)) {
        const legacyParams = { ...rpcParams };
        delete legacyParams.p_email;
        const retry = await sbClient.rpc('pos_admin_save_user', legacyParams);
        data = retry.data;
        error = retry.error;
        if (!error && u.Username && isGlobalAdmin()) {
          await sbClient.from('users').update({ Email: u.Email || null }).eq('Username', u.Username.trim());
        }
      }
      if (error) throw new Error(error.message);
      if (data && data.success === false) throw new Error(data.message || 'Unable to save user.');

      if (u.Username) {
        const uname = u.Username.trim();
        if (effectivePin) {
          await setLocalUserPin(uname, effectivePin);
          await syncCloudUserPin(uname, effectivePin);
          try {
            const hashedForDb = await hashPin(effectivePin);
            await sbClient.from('users').update({ PinCode: hashedForDb || null }).eq('Username', uname);
          } catch (pinErr) {}
        } else if (!isMgrOrAdm) {
          await setLocalUserPin(uname, '');
          await syncCloudUserPin(uname, '');
          try {
            await sbClient.from('users').update({ PinCode: null }).eq('Username', uname);
          } catch (pinErr) {}
        }
      }

      logActivity('SAVE_USER', 'User', u.Username, `${u.FullName} (${u.Role})`);
      return data;
    }
    case 'deleteUser': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, userId] = args;
      if (!userId) throw new Error('Invalid user ID.');
      if (state.user && String(state.user.userId) === String(userId)) {
        throw new Error('You cannot delete your currently logged-in account.');
      }
      const targetUser = (state.users || []).find(u => String(u.UserID) === String(userId));
      if (!isGlobalAdmin() && targetUser && targetUser.Role === 'Admin') {
        throw new Error('Non-Admin users cannot delete Admin accounts.');
      }
      if (isSupervisor() && targetUser && targetUser.Role === 'Manager') {
        throw new Error('Supervisors cannot delete Manager accounts.');
      }
      if (targetUser && String(targetUser.Username).toLowerCase() === 'admin') {
        throw new Error('The primary admin account cannot be deleted.');
      }
      await Promise.all([
        sbClient.from('sessions').delete().eq('UserID', userId),
        sbClient.from('activity_logs').update({ UserID: null }).eq('UserID', userId)
      ]);
      const { error } = await sbClient.from('users').delete().eq('UserID', userId);
      if (error) throw new Error(error.message);
      if (targetUser && targetUser.Username) {
        setLocalUserPin(targetUser.Username, '');
        syncCloudUserPin(targetUser.Username, '');
      }
      logActivity('DELETE_USER', 'User', userId, `Deleted user ${targetUser ? targetUser.Username : userId}`);
      return { success: true, message: 'User deleted!' };
    }
    case 'resetPasswordByEmail': {
      const [username, email, newPassword] = args;
      const { data, error } = await sbClient.rpc('pos_reset_password_by_email', {
        p_username: username,
        p_email: email,
        p_new_password: newPassword
      });
      if (error) throw new Error(error.message);
      return data;
    }
    case 'changePassword': {
      const [, oldPw, newPw] = args;
      const { data, error } = await sbClient.rpc('pos_change_password', { p_old_pw: oldPw, p_new_pw: newPw });
      if (error) throw new Error(error.message);
      return data;
    }
    case 'getActivityLog': {
      if (!isGlobalAdmin()) return [];
      const { data } = await sbClient.from('activity_logs').select('*').order('Timestamp', { ascending: false }).limit(200);
      return data || [];
    }
    case 'getSalesReport': {
      const [, opts = {}] = args;
      const allBranches = isGlobalAdmin() && (opts.allBranches === true);
      let oQuery = sbClient.from('orders').select(
        opts.summaryOnly
          ? 'OrderID,GrandTotal,Tax,PaymentStatus,OrderStatus,PaidAt,CreatedAt'
          : '*'
      );

      if (!allBranches) {
        oQuery = oQuery.eq('BranchID', bId);
      }
      if (opts.startDate) {
        oQuery = oQuery.gte('CreatedAt', getUtcBoundsForLocalDate(opts.startDate, false));
      }
      if (opts.endDate) {
        oQuery = oQuery.lte('CreatedAt', getUtcBoundsForLocalDate(opts.endDate, true));
      }

      if (opts.summaryOnly) {
        const [{ data: allOrds }, { data: latestClose }] = await Promise.all([
          oQuery.order('CreatedAt', { ascending: false }),
          sbClient
            .from('eod_reports')
            .select('ClosedAt')
            .eq('BranchID', bId)
            .order('ClosedAt', { ascending: false })
            .limit(1)
            .maybeSingle()
        ]);
        const lastClosedAt = latestClose?.ClosedAt ? new Date(latestClose.ClosedAt) : null;
        const activePaid = (allOrds || []).filter(o => {
          if (o.PaymentStatus !== 'PAID') return false;
          if (['COMPLETED', 'CANCELLED', 'VOIDED'].includes(o.OrderStatus)) return false;
          if (lastClosedAt) {
            const orderTs = new Date(o.PaidAt || o.CreatedAt);
            if (!isNaN(orderTs.getTime()) && orderTs <= lastClosedAt) return false;
          }
          return true;
        });

        const activeTotalSales = activePaid.reduce((s, o) => s + Number(o.GrandTotal || 0), 0);
        const activeTotalTax = activePaid.reduce((s, o) => s + Number(o.Tax || 0), 0);
        return {
          totalSales: activeTotalSales,
          totalOrders: activePaid.length,
          averageOrderValue: activePaid.length ? activeTotalSales / activePaid.length : 0,
          totalTax: activeTotalTax
        };
      }

      let lQuery = sbClient.from('activity_logs').select('*').in('Action', ['ITEM_REFUND', 'ITEM_REFUND_VOID', 'FULL_ORDER_REFUND', 'REJECT_COUNTER']);
      if (opts.startDate) lQuery = lQuery.gte('Timestamp', getUtcBoundsForLocalDate(opts.startDate, false));
      if (opts.endDate) lQuery = lQuery.lte('Timestamp', getUtcBoundsForLocalDate(opts.endDate, true));

      const [{ data: allOrds }, { data: refundLogs }] = await Promise.all([
        oQuery.order('CreatedAt', { ascending: false }),
        lQuery.order('Timestamp', { ascending: false }).limit(250)
      ]);

      const orders = allOrds || [];
      const paid = orders.filter(o => o.PaymentStatus === 'PAID');
      const cancelled = orders.filter(o => ['CANCELLED', 'VOIDED'].includes(o.OrderStatus));
      const open = orders.filter(o => o.PaymentStatus !== 'PAID' && !['CANCELLED', 'VOIDED'].includes(o.OrderStatus));

      const paidIdsList = paid.map(o => o.OrderID).filter(Boolean);
      let allItms = [];
      if (paidIdsList.length > 0) {
        for (let idx = 0; idx < paidIdsList.length; idx += 200) {
          const slice = paidIdsList.slice(idx, idx + 200);
          const { data: chunkData } = await sbClient.from('order_items').select('*').in('OrderID', slice);
          if (chunkData && chunkData.length) allItms = allItms.concat(chunkData);
        }
      }

      const totalSales = paid.reduce((s, o) => s + Number(o.GrandTotal || 0), 0);
      const totalSub = paid.reduce((s, o) => s + Number(o.Subtotal || 0), 0);
      const totalDisc = paid.reduce((s, o) => s + Number(o.Discount || 0), 0);
      const totalTax = paid.reduce((s, o) => s + Number(o.Tax || 0), 0);
      const totalSrv = paid.reduce((s, o) => s + Number(o.ServiceCharge || 0), 0);
      const totalLessVat = paid.reduce((s, o) => s + Number(o.LessVat || 0), 0);
      const totalVatableSales = paid.reduce((s, o) => s + Number(o.VatableSales || 0), 0);
      const totalVatExemptSales = paid.reduce((s, o) => s + Number(o.VatExemptSales || 0), 0);

      const seniorOrders = paid.filter(o => o.DiscountType === 'Senior/PWD' || /SC\/PWD/i.test(String(o.DiscountReason || '')));
      const seniorDiscountTotal = seniorOrders.reduce((s, o) => s + Number(o.Discount || 0), 0);
      const seniorLessVatTotal = seniorOrders.reduce((s, o) => s + Number(o.LessVat || 0), 0);
      const seniorExemptTotal = seniorOrders.reduce((s, o) => s + Number(o.VatExemptSales || 0), 0);

      const manualDiscountOrders = paid.filter(o => o.DiscountType !== 'Senior/PWD' && !/SC\/PWD/i.test(String(o.DiscountReason || '')) && Number(o.Discount || 0) > 0);
      const manualDiscountTotal = manualDiscountOrders.reduce((s, o) => s + Number(o.Discount || 0), 0);

      const items = allItms;
      const itemsByUom = {};
      items.forEach(i => {
        const q = Number(i.Quantity || i.Qty || 0);
        const uom = resolveSoldItemUom(i);
        itemsByUom[uom] = Number(((itemsByUom[uom] || 0) + q).toFixed(3));
      });
      const totalItems = items.reduce((s, i) => s + Number(i.Quantity || i.Qty || 0), 0);

      const branchNameMap = {};
      (state.branches || []).forEach(b => { branchNameMap[b.BranchID] = `${b.BranchName} (${b.BranchCode})`; });

      const userNameMap = {};
      (state.users || []).forEach(u => { userNameMap[u.UserID] = `${u.FullName} (${u.Role})`; });

      const orderByIdMap = {};
      orders.forEach(o => { orderByIdMap[o.OrderID] = o; });

      const refundAuditRows = [];
      const seenLogOrderIds = new Set();
      (refundLogs || []).forEach(l => {
        const linkedOrder = orderByIdMap[l.EntityID];
        if (!allBranches && !linkedOrder) return;
        if (l.EntityID) seenLogOrderIds.add(l.EntityID);
        const dt = new Date(l.Timestamp);
        const amtMatch = String(l.NewValue || '').match(/Refunded\s*[^\d.-]*([0-9]+(?:\.[0-9]+)?)/i);
        const parsedAmt = amtMatch ? parseFloat(amtMatch[1]) : (linkedOrder ? Number(linkedOrder.GrandTotal || 0) : 0);
        refundAuditRows.push({
          dateTime: `${dt.toLocaleDateString()} ${dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
          branch: linkedOrder ? (branchNameMap[linkedOrder.BranchID] || linkedOrder.BranchID || 'Main') : 'Current Branch',
          orderNumber: linkedOrder ? linkedOrder.OrderNumber : (String(l.NewValue || '').split('|')[0]?.trim() || '—'),
          table: linkedOrder ? (linkedOrder.TableNumber || 'Takeout') : '—',
          action: l.Action,
          amount: Number.isFinite(parsedAmt) ? parsedAmt : 0,
          details: l.NewValue || linkedOrder?.DiscountReason || '—',
          staff: userNameMap[l.UserID] || l.UserID || 'Manager/Admin'
        });
      });

      orders.forEach(o => {
        const hasRefundNote = /refund|void/i.test(String(o.DiscountReason || '')) || ['VOIDED', 'CANCELLED'].includes(o.OrderStatus) || o.PaymentStatus === 'REFUNDED';
        if (hasRefundNote && !seenLogOrderIds.has(o.OrderID)) {
          const dt = new Date(o.UpdatedAt || o.CreatedAt);
          const amtMatch = String(o.DiscountReason || '').match(/Refund\s*\([^\d.-]*([0-9]+(?:\.[0-9]+)?)/i);
          const parsedAmt = amtMatch ? parseFloat(amtMatch[1]) : Number(o.GrandTotal || 0);
          refundAuditRows.push({
            dateTime: `${dt.toLocaleDateString()} ${dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
            branch: branchNameMap[o.BranchID] || o.BranchID || 'Main',
            orderNumber: o.OrderNumber,
            table: o.TableNumber || 'Takeout',
            action: o.OrderStatus === 'VOIDED' ? 'FULL_ORDER_REFUND' : (o.OrderStatus === 'CANCELLED' ? 'CANCELLED' : 'ITEM_REFUND'),
            amount: Number.isFinite(parsedAmt) ? parsedAmt : 0,
            details: o.DiscountReason || o.OrderStatus,
            staff: o.CounterName || o.WaiterName || 'Manager/Admin'
          });
        }
      });

      const totalRefundedAmount = refundAuditRows.reduce((s, r) => s + Number(r.amount || 0), 0);

      const branchMap = {};
      (state.branches || []).forEach(b => {
        branchMap[b.BranchID] = { branchId: b.BranchID, branchName: `${b.BranchName} (${b.BranchCode})`, orders: 0, subtotal: 0, discount: 0, tax: 0, sales: 0 };
      });
      paid.forEach(o => {
        const bid = o.BranchID || 'branch-main';
        if (!branchMap[bid]) branchMap[bid] = { branchId: bid, branchName: branchNameMap[bid] || bid, orders: 0, subtotal: 0, discount: 0, tax: 0, sales: 0 };
        branchMap[bid].orders++;
        branchMap[bid].subtotal += Number(o.Subtotal || 0);
        branchMap[bid].discount += Number(o.Discount || 0);
        branchMap[bid].tax += Number(o.Tax || 0);
        branchMap[bid].sales += Number(o.GrandTotal || 0);
      });
      const branchBreakdown = Object.values(branchMap)
        .sort((a, b) => b.sales - a.sales)
        .map(b => ({
          ...b,
          avgOrder: b.orders ? b.sales / b.orders : 0,
          share: totalSales ? ((b.sales / totalSales) * 100).toFixed(1) : '0.0'
        }));

      const paymentMap = {};
      const addSalesPaymentSplit = (methodLabel, amount) => {
        const amt = Number(amount || 0);
        if (amt <= 0) return;
        const key = String(methodLabel || 'Cash').trim();
        if (!paymentMap[key]) paymentMap[key] = { method: key, orders: 0, sales: 0 };
        paymentMap[key].orders++;
        paymentMap[key].sales += amt;
      };

      paid.forEach(o => {
        const pm = String(o.PaymentMethod || 'Cash').trim();
        const grandTotal = Number(o.GrandTotal || 0);
        const hInfo = parseHybridBreakdown(o);
        if (hInfo) {
          if (hInfo.cashNet > 0) addSalesPaymentSplit('Cash', hInfo.cashNet);
          if (hInfo.secondAmt > 0) addSalesPaymentSplit(hInfo.secondMethod, hInfo.secondAmt);
        } else {
          const label = pm === 'Delivery' && o.DeliveryPlatform
            ? `Delivery (${o.DeliveryPlatform})`
            : pm;
          addSalesPaymentSplit(label, grandTotal);
        }
      });
      const paymentBreakdown = Object.values(paymentMap)
        .sort((a, b) => b.sales - a.sales)
        .map(p => ({
          ...p,
          share: totalSales ? ((p.sales / totalSales) * 100).toFixed(1) : '0.0'
        }));

      const categoryByItemId = {};
      const categoryByItemName = {};
      (state.menu || []).forEach(m => {
        if (m.MenuItemID) categoryByItemId[String(m.MenuItemID)] = m.Category || 'General';
        if (m.ItemID) categoryByItemId[String(m.ItemID)] = m.Category || 'General';
        if (m.ItemName) categoryByItemName[String(m.ItemName).trim().toLowerCase()] = m.Category || 'General';
      });

      const topMap = {};
      const catMap = {};
      items.forEach(i => {
        const name = i.ItemNameSnapshot || i.ItemName;
        const qty = Number(i.Quantity || i.Qty || 0);
        const uom = resolveSoldItemUom(i);
        const line = Number(i.LineTotal || (qty * Number(i.UnitPriceSnapshot || i.UnitPrice || 0)));
        if (!topMap[name]) topMap[name] = { name, uom, quantity: 0, sales: 0 };
        topMap[name].quantity = Number((topMap[name].quantity + qty).toFixed(3));
        topMap[name].sales += line;

        const catName = categoryByItemId[String(i.ItemID || i.MenuItemID || '')]
          || categoryByItemName[String(name || '').trim().toLowerCase()]
          || 'General';
        if (!catMap[catName]) catMap[catName] = { category: catName, quantity: 0, byUom: {}, sales: 0 };
        catMap[catName].quantity = Number((catMap[catName].quantity + qty).toFixed(3));
        catMap[catName].byUom[uom] = Number(((catMap[catName].byUom[uom] || 0) + qty).toFixed(3));
        catMap[catName].sales += line;
      });
      const topItems = Object.values(topMap).sort((a, b) => b.sales - a.sales).map(x => ({
        ...x,
        avgPrice: x.quantity ? x.sales / x.quantity : 0,
        share: totalSub ? ((x.sales / totalSub) * 100).toFixed(1) : '0.0'
      }));
      const categoryBreakdown = Object.values(catMap).sort((a, b) => b.sales - a.sales).map(cItem => ({
        ...cItem,
        qtyLabel: formatSoldBreakdownSummary(cItem.byUom),
        share: totalSub ? ((cItem.sales / totalSub) * 100).toFixed(1) : '0.0'
      }));

      const serverMap = {};
      const hourlyMap = {};
      const orderTypeMap = {};
      paid.forEach(o => {
        const srvName = (o.WaiterName || o.CounterName || 'Unassigned').trim();
        if (!serverMap[srvName]) serverMap[srvName] = { server: srvName, orders: 0, sales: 0 };
        serverMap[srvName].orders++;
        serverMap[srvName].sales += Number(o.GrandTotal || 0);

        const oType = (o.PaymentMethod === 'Delivery' || String(o.PaymentMethod || '').startsWith('Delivery'))
          ? 'Delivery'
          : (o.OrderType || (o.TableID ? 'Dine-In' : 'Takeout'));
        if (!orderTypeMap[oType]) orderTypeMap[oType] = { type: oType, orders: 0, sales: 0 };
        orderTypeMap[oType].orders++;
        orderTypeMap[oType].sales += Number(o.GrandTotal || 0);

        const dt = new Date(o.PaidAt || o.CreatedAt);
        if (!isNaN(dt.getTime())) {
          const hr = dt.getHours();
          const hrLabel = `${String(hr).padStart(2, '0')}:00 - ${String(hr).padStart(2, '0')}:59`;
          if (!hourlyMap[hr]) hourlyMap[hr] = { hour: hr, label: hrLabel, orders: 0, sales: 0 };
          hourlyMap[hr].orders++;
          hourlyMap[hr].sales += Number(o.GrandTotal || 0);
        }
      });

      const serverBreakdown = Object.values(serverMap).sort((a, b) => b.sales - a.sales).map(s => ({
        ...s,
        avgOrder: s.orders ? s.sales / s.orders : 0,
        share: totalSales ? ((s.sales / totalSales) * 100).toFixed(1) : '0.0'
      }));
      const orderTypeBreakdown = Object.values(orderTypeMap).sort((a, b) => b.sales - a.sales).map(t => ({
        ...t,
        share: totalSales ? ((t.sales / totalSales) * 100).toFixed(1) : '0.0'
      }));
      const hourlyBreakdown = Object.values(hourlyMap).sort((a, b) => a.hour - b.hour).map(h => ({
        ...h,
        share: totalSales ? ((h.sales / totalSales) * 100).toFixed(1) : '0.0'
      }));

      const dailyMap = {};
      paid.forEach(o => {
        const dKey = toLocalDateStr(o.PaidAt || o.CreatedAt);
        if (!dailyMap[dKey]) dailyMap[dKey] = { date: dKey, orders: 0, subtotal: 0, discount: 0, tax: 0, service: 0, sales: 0 };
        dailyMap[dKey].orders++;
        dailyMap[dKey].subtotal += Number(o.Subtotal || 0);
        dailyMap[dKey].discount += Number(o.Discount || 0);
        dailyMap[dKey].tax += Number(o.Tax || 0);
        dailyMap[dKey].service += Number(o.ServiceCharge || 0);
        dailyMap[dKey].sales += Number(o.GrandTotal || 0);
      });

      const itemsByOrderId = {};
      items.forEach(i => { (itemsByOrderId[i.OrderID] = itemsByOrderId[i.OrderID] || []).push(i); });

      const orderRows = paid.slice(0, 1000).map(o => {
        const dt = new Date(o.PaidAt || o.CreatedAt);
        const oItems = itemsByOrderId[o.OrderID] || [];
        const pm = String(o.PaymentMethod || 'Cash').trim();
        const grandTotal = Number(o.GrandTotal || 0);
        const hInfo = parseHybridBreakdown(o);
        let cashAmount = 0;
        let nonCashLabel = '';
        let nonCashAmount = 0;

        if (hInfo) {
          cashAmount = hInfo.cashNet;
          nonCashLabel = hInfo.secondMethod;
          nonCashAmount = hInfo.secondAmt;
        } else if (pm === 'Cash') {
          cashAmount = grandTotal;
        } else {
          nonCashLabel = pm === 'Delivery' && o.DeliveryPlatform ? `Delivery (${o.DeliveryPlatform})` : pm;
          nonCashAmount = grandTotal;
        }

        return {
          date: dt.toLocaleDateString(),
          time: dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          branch: branchNameMap[o.BranchID] || o.BranchID || 'Main',
          orderNumber: o.OrderNumber,
          table: o.TableNumber || 'Takeout',
          customer: o.CustomerName || 'Walk-In',
          method: pm === 'Delivery' && o.DeliveryPlatform ? `Delivery (${o.DeliveryPlatform})` : pm,
          isHybrid: Boolean(hInfo),
          cashAmount,
          nonCashLabel,
          nonCashAmount,
          itemQty: oItems.reduce((s, i) => s + Number(i.Quantity || i.Qty || 0), 0),
          subtotal: Number(o.Subtotal || 0),
          discount: Number(o.Discount || 0),
          tax: Number(o.Tax || 0),
          service: Number(o.ServiceCharge || 0),
          total: grandTotal,
          notes: o.DiscountReason || ''
        };
      });

      return {
        currency: curr(),
        allBranches,
        range: { start: opts.startDate, end: opts.endDate },
        totals: {
          sales: totalSales,
          subtotal: totalSub,
          discount: totalDisc,
          tax: totalTax,
          service: totalSrv,
          lessVat: totalLessVat,
          vatableSales: totalVatableSales,
          vatExemptSales: totalVatExemptSales,
          seniorDiscount: seniorDiscountTotal,
          seniorLessVat: seniorLessVatTotal,
          seniorExemptSales: seniorExemptTotal,
          manualDiscount: manualDiscountTotal,
          items: totalItems,
          itemsByUom,
          refunded: totalRefundedAmount
        },
        counts: {
          paid: paid.length,
          cancelled: cancelled.length,
          open: open.length,
          refunds: refundAuditRows.length,
          seniorOrders: seniorOrders.length,
          manualDiscountOrders: manualDiscountOrders.length
        },
        averageOrderValue: paid.length ? totalSales / paid.length : 0,
        branchBreakdown,
        paymentBreakdown,
        categoryBreakdown,
        serverBreakdown,
        orderTypeBreakdown,
        hourlyBreakdown,
        topItems,
        daily: Object.values(dailyMap).sort((a, b) => b.date.localeCompare(a.date)),
        orders: orderRows,
        refunds: refundAuditRows
      };
    }
    case 'getEndOfDayReport': {
      const [, dateVal, openingFloatRaw, actualCashRaw] = args;
      const openingFloat = Math.max(0, Number(openingFloatRaw) || 0);
      const actualCash = (actualCashRaw !== null && actualCashRaw !== undefined && actualCashRaw !== '')
        ? Math.max(0, Number(actualCashRaw) || 0)
        : null;

      const startUtc = getUtcBoundsForLocalDate(dateVal, false);
      const endUtc = getUtcBoundsForLocalDate(dateVal, true);

      const [{ data: ords }, { data: actLogs }] = await Promise.all([
        sbClient.from('orders').select('*').eq('BranchID', bId).gte('CreatedAt', startUtc).lte('CreatedAt', endUtc).order('CreatedAt', { ascending: true }),
        sbClient.from('activity_logs').select('*').gte('Timestamp', startUtc).lte('Timestamp', endUtc).order('Timestamp', { ascending: true }).limit(400)
      ]);
      const orders = ords || [];
      const paid = orders.filter(o => o.PaymentStatus === 'PAID');
      const cancelled = orders.filter(o => ['CANCELLED', 'VOIDED'].includes(o.OrderStatus));
      const openOrders = orders.filter(o => o.PaymentStatus !== 'PAID' && !['CANCELLED', 'VOIDED'].includes(o.OrderStatus));

      const paidIds = paid.map(o => o.OrderID).filter(Boolean);
      let soldItems = [];
      if (paidIds.length > 0) {
        const { data: itmsData } = await sbClient.from('order_items').select('*').in('OrderID', paidIds);
        soldItems = itmsData || [];
      }

      const userNameMap = {};
      (state.users || []).forEach(u => { userNameMap[u.UserID] = u.FullName; });

      const orderMap = {};
      orders.forEach(o => { orderMap[o.OrderID] = o; });

      const refundLogs = [];
      const seenRefundOrders = new Set();
      (actLogs || []).forEach(l => {
        if (!['ITEM_REFUND', 'ITEM_REFUND_VOID', 'FULL_ORDER_REFUND', 'REJECT_COUNTER'].includes(l.Action)) return;
        const ord = orderMap[l.EntityID];
        if (!ord) return;
        seenRefundOrders.add(ord.OrderID);
        const dt = new Date(l.Timestamp);
        const amtMatch = String(l.NewValue || '').match(/Refunded\s*[^\d.-]*([0-9]+(?:\.[0-9]+)?)/i);
        const amt = amtMatch ? parseFloat(amtMatch[1]) : Number(ord.GrandTotal || 0);
        refundLogs.push({
          time: dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          orderNumber: ord.OrderNumber,
          table: ord.TableNumber || 'Takeout',
          action: l.Action,
          amount: Number.isFinite(amt) ? amt : 0,
          details: l.NewValue || ord.DiscountReason || '—',
          staff: userNameMap[l.UserID] || ord.CounterName || 'Manager/Admin'
        });
      });

      orders.forEach(o => {
        const hasRefundOrVoid = /refund|void/i.test(String(o.DiscountReason || '')) || ['VOIDED', 'CANCELLED'].includes(o.OrderStatus) || o.PaymentStatus === 'REFUNDED';
        if (hasRefundOrVoid && !seenRefundOrders.has(o.OrderID)) {
          const dt = new Date(o.UpdatedAt || o.CreatedAt);
          const amtMatch = String(o.DiscountReason || '').match(/Refund\s*\([^\d.-]*([0-9]+(?:\.[0-9]+)?)/i);
          const amt = amtMatch ? parseFloat(amtMatch[1]) : Number(o.GrandTotal || 0);
          refundLogs.push({
            time: dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            orderNumber: o.OrderNumber,
            table: o.TableNumber || 'Takeout',
            action: o.OrderStatus === 'VOIDED' ? 'FULL_ORDER_REFUND' : (o.OrderStatus === 'CANCELLED' ? 'CANCELLED' : 'ITEM_REFUND'),
            amount: Number.isFinite(amt) ? amt : 0,
            details: o.DiscountReason || o.OrderStatus,
            staff: o.CounterName || o.WaiterName || 'Manager/Admin'
          });
        }
      });

      const totalRefunded = refundLogs.reduce((s, r) => s + Number(r.amount || 0), 0);

      const transactionLogs = orders.map(o => {
        const dt = new Date(o.PaidAt || o.CreatedAt);
        const pm = o.PaymentMethod === 'Delivery' && o.DeliveryPlatform
          ? `Delivery (${o.DeliveryPlatform})`
          : (o.PaymentMethod || 'Unpaid');
        return {
          time: dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          orderNumber: o.OrderNumber,
          table: o.TableNumber || 'Takeout',
          customer: o.CustomerName || 'Walk-In',
          method: pm,
          status: o.OrderStatus,
          paymentStatus: o.PaymentStatus,
          total: Number(o.GrandTotal || 0),
          staff: o.CounterName || o.WaiterName || '—',
          note: o.DiscountReason || ''
        };
      });

      const totalSales = paid.reduce((s, o) => s + Number(o.GrandTotal || 0), 0);
      const totalCollected = paid.reduce((s, o) => s + Number(o.AmountTendered || o.GrandTotal || 0), 0);
      const totalChange = paid.reduce((s, o) => s + Number(o.ChangeAmount || 0), 0);

      const seniorDiscountTotal = paid
        .filter(o => o.DiscountType === 'Senior/PWD' || /SC\/PWD/i.test(String(o.DiscountReason || '')))
        .reduce((s, o) => s + Number(o.Discount || 0), 0);
      const regularDiscountTotal = paid
        .filter(o => o.DiscountType !== 'Senior/PWD' && !/SC\/PWD/i.test(String(o.DiscountReason || '')))
        .reduce((s, o) => s + Number(o.Discount || 0), 0);

      const methodMap = {};
      const addMethodSplit = (methodLabel, amount) => {
        const amt = Number(amount || 0);
        if (amt <= 0) return;
        const key = String(methodLabel || 'Cash').trim();
        if (!methodMap[key]) methodMap[key] = { method: key, count: 0, total: 0 };
        methodMap[key].count++;
        methodMap[key].total += amt;
      };

      let cashSales = 0;
      let cashTendered = 0;
      paid.forEach(o => {
        const pm = String(o.PaymentMethod || 'Cash').trim();
        const grandTotal = Number(o.GrandTotal || 0);
        const hInfo = parseHybridBreakdown(o);

        if (hInfo) {
          if (hInfo.cashNet > 0) {
            addMethodSplit('Cash', hInfo.cashNet);
            cashSales += hInfo.cashNet;
          }
          if (hInfo.rawCash > 0) cashTendered += hInfo.rawCash;
          if (hInfo.secondAmt > 0) addMethodSplit(hInfo.secondMethod, hInfo.secondAmt);
        } else {
          const label = pm === 'Delivery' && o.DeliveryPlatform
            ? `Delivery (${o.DeliveryPlatform})`
            : pm;
          addMethodSplit(label, grandTotal);

          if (pm === 'Cash') {
            cashSales += grandTotal;
            cashTendered += Number(o.AmountTendered || grandTotal);
          }
        }
      });

      const expectedCash = openingFloat + cashSales;
      const variance = actualCash !== null ? (actualCash - expectedCash) : null;

      const itemMap = {};
      const itemsByUom = {};
      let totalItemsQty = 0;
      soldItems.forEach(i => {
        const nm = i.ItemNameSnapshot || i.ItemName;
        const q = Number(i.Quantity || i.Qty || 0);
        const uom = resolveSoldItemUom(i);
        const up = Number(i.UnitPriceSnapshot || i.UnitPrice || 0);
        totalItemsQty = Number((totalItemsQty + q).toFixed(3));
        itemsByUom[uom] = Number(((itemsByUom[uom] || 0) + q).toFixed(3));
        if (!itemMap[nm]) itemMap[nm] = { name: nm, uom, quantity: 0, unitPrice: up, total: 0 };
        itemMap[nm].quantity = Number((itemMap[nm].quantity + q).toFixed(3));
        itemMap[nm].total += Number(i.LineTotal || (q * up));
      });

      const activeBr = (state.branches || []).find(b => b.BranchID === bId);
      return {
        restaurantName: state.settings.RESTAURANT_NAME || 'Tuna Choice POS',
        branchName: activeBr ? `${activeBr.BranchName} (${activeBr.BranchCode})` : 'Main Branch',
        branchAddress: activeBr?.Address || '',
        generatedBy: state.user?.fullName || 'Admin',
        printedAt: new Date().toLocaleString(),
        reportNo: 'Z-' + dateVal.replace(/-/g, ''),
        date: dateVal,
        currency: curr(),
        counts: {
          paid: paid.length,
          cancelled: cancelled.length,
          open: openOrders.length,
          itemsQty: totalItemsQty,
          itemsByUom,
          refunds: refundLogs.length
        },
        paymentBreakdown: Object.values(methodMap).sort((a, b) => b.total - a.total),
        cashDrawer: {
          openingFloat,
          cashSales,
          cashTendered,
          changeGiven: totalChange,
          expectedCash,
          actualCash,
          variance
        },
        totals: {
          subtotal: paid.reduce((s, o) => s + Number(o.Subtotal || 0), 0),
          lessVat: paid.reduce((s, o) => s + Number(o.LessVat || 0), 0),
          discount: paid.reduce((s, o) => s + Number(o.Discount || 0), 0),
          seniorDiscount: seniorDiscountTotal,
          regularDiscount: regularDiscountTotal,
          serviceCharge: paid.reduce((s, o) => s + Number(o.ServiceCharge || 0), 0),
          tax: paid.reduce((s, o) => s + Number(o.Tax || 0), 0),
          vatableSales: paid.reduce((s, o) => s + Number(o.VatableSales || 0), 0),
          vatExemptSales: paid.reduce((s, o) => s + Number(o.VatExemptSales || 0), 0),
          sales: totalSales,
          refunded: totalRefunded
        },
        totalCollected,
        totalChange,
        itemsSold: Object.values(itemMap).sort((a, b) => b.quantity - a.quantity),
        refundLogs,
        transactionLogs
      };
    }
    case 'getEodHistory': {
      const { data, error } = await sbClient
        .from('eod_reports')
        .select('*')
        .eq('BranchID', bId)
        .order('BusinessDate', { ascending: false })
        .limit(30);
      if (error) throw new Error(error.message);
      return data || [];
    }
    case 'deleteEodReport': {
      const [, reportId] = args;
      if (!isGlobalAdmin()) throw new Error('Only Admin users can delete Z-Reading closing records.');
      if (!reportId) throw new Error('Invalid Z-Reading report ID.');
      const { error } = await sbClient.from('eod_reports').delete().eq('ReportID', reportId).eq('BranchID', bId);
      if (error) throw new Error(error.message);
      logActivity('DELETE_EOD_REPORT', 'EOD', reportId, 'Deleted Z-Reading closing record');
      return { success: true, message: 'Z-Reading closing deleted.' };
    }
    case 'archiveAndResetPOS': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [, dateVal] = args;
      const eod = window._lastEOD || {};
      const t = eod.totals || {};
      const c = eod.counts || {};
      await Promise.all([
        sbClient.from('eod_reports').upsert({
          ReportID: uuid(),
          BranchID: bId,
          BusinessDate: dateVal,
          ClosedBy: state.user?.userId || null,
          PaidOrdersCount: c.paid || 0,
          CancelledOrdersCount: c.cancelled || 0,
          OpenOrdersCount: c.open || 0,
          TotalSubtotal: t.subtotal || 0,
          TotalLessVat: t.lessVat || 0,
          TotalDiscount: t.discount || 0,
          TotalVatableSales: t.vatableSales || 0,
          TotalVatExemptSales: t.vatExemptSales || 0,
          TotalVat: t.tax || 0,
          TotalServiceCharge: t.serviceCharge || 0,
          TotalSales: t.sales || 0,
          TotalCollected: eod.totalCollected || 0,
          TotalChange: eod.totalChange || 0,
          ReportJson: eod
        }, { onConflict: 'BranchID,BusinessDate' }),
        sbClient.from('orders').update({ OrderStatus: 'COMPLETED' }).eq('BranchID', bId).eq('PaymentStatus', 'PAID'),
        sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null, ReservedFor: null }).eq('BranchID', bId)
      ]);
      logActivity('CLOSE_POS', 'EOD', dateVal, `Z-Reading closed for ${dateVal}`);
      return { success: true, message: 'POS Closed & Z-Reading Archived!' };
    }
    case 'exportBackup': {
      if (!isManagerOrAdmin()) throw new Error('Unauthorized: Manager or Admin role required.');
      const [ordRes, itmRes, menuRes, tblRes] = await Promise.all([
        sbClient.from('orders').select('*').eq('BranchID', bId),
        sbClient.from('order_items').select('*').eq('BranchID', bId),
        sbClient.from('v_branch_menu').select('*').eq('BranchID', bId),
        sbClient.from('restaurant_tables').select('*').eq('BranchID', bId)
      ]);
      return {
        exportedAt: new Date().toISOString(),
        branchId: bId,
        settings: state.settings,
        menu: menuRes.data || [],
        tables: tblRes.data || [],
        orders: ordRes.data || [],
        orderItems: itmRes.data || []
      };
    }
    case 'restoreBackup': {
      const [, backupData] = args;
      if (!isGlobalAdmin()) throw new Error('Only Admin users can restore the database.');
      if (!backupData || typeof backupData !== 'object') throw new Error('Invalid backup file format.');

      const targetBranchId = bId;

      if (backupData.settings && typeof backupData.settings === 'object') {
        const settingRows = Object.entries(backupData.settings)
          .filter(([k]) => k && k !== 'USER_PINS_JSON')
          .map(([k, v]) => ({ BranchID: targetBranchId, Key: String(k), Value: String(v ?? '') }));
        if (settingRows.length) {
          const { error: sErr } = await sbClient.from('system_settings').upsert(settingRows, { onConflict: 'BranchID,Key' });
          if (sErr) throw new Error('Settings restore failed: ' + sErr.message);
        }
      }

      if (Array.isArray(backupData.menu) && backupData.menu.length) {
        const catNames = [...new Set(backupData.menu.map(m => String(m.Category || '').trim()).filter(Boolean))];
        const catMap = {};
        (state.categories || []).forEach(c => { catMap[String(c.CategoryName).trim().toLowerCase()] = c.CategoryID; });

        for (const cName of catNames) {
          const key = cName.toLowerCase();
          if (!catMap[key]) {
            const newCatId = uuid();
            await sbClient.from('categories').upsert({ CategoryID: newCatId, CategoryName: cName, Description: '', SortOrder: Object.keys(catMap).length + 1 });
            catMap[key] = newCatId;
          }
        }

        const menuRows = [];
        const branchMenuRows = [];
        backupData.menu.forEach(m => {
          const itemId = m.ItemID || m.MenuItemID;
          if (!itemId) return;
          const catName = String(m.Category || 'General').trim();
          const catId = m.CategoryID || catMap[catName.toLowerCase()] || null;
          const price = Number(m.EffectivePrice ?? m.PriceOverride ?? m.Price ?? 0);
          const avail = m.Available !== false;
          menuRows.push({
            ItemID: itemId,
            Name: String(m.Name || m.ItemName || 'Menu Item').trim(),
            CategoryID: catId,
            Category: catName,
            Price: Number(m.Price ?? price),
            Station: m.Station || 'Kitchen',
            ImageURL: m.ImageURL || null,
            Available: avail
          });
          branchMenuRows.push({
            BranchMenuID: m.BranchMenuID || uuid(),
            BranchID: targetBranchId,
            ItemID: itemId,
            PriceOverride: price,
            Available: avail
          });
        });

        if (menuRows.length) {
          const { error: mErr } = await sbClient.from('menu_items').upsert(menuRows, { onConflict: 'ItemID' });
          if (mErr) throw new Error('Menu items restore failed: ' + mErr.message);
        }
        if (branchMenuRows.length) {
          const { error: bmErr } = await sbClient.from('branch_menu_items').upsert(branchMenuRows, { onConflict: 'BranchID,ItemID' });
          if (bmErr) throw new Error('Branch menu restore failed: ' + bmErr.message);
        }
      }

      if (Array.isArray(backupData.tables) && backupData.tables.length) {
        const tableRows = backupData.tables
          .filter(t => t && t.TableID)
          .map(t => ({
            TableID: t.TableID,
            BranchID: targetBranchId,
            TableNumber: t.TableNumber || 'Table',
            Capacity: parseInt(t.Capacity, 10) || 4,
            Status: t.Status || 'Available',
            CurrentOrderID: t.CurrentOrderID || null,
            ReservedFor: t.ReservedFor || null
          }));
        if (tableRows.length) {
          const { error: tErr } = await sbClient.from('restaurant_tables').upsert(tableRows, { onConflict: 'TableID' });
          if (tErr) throw new Error('Tables restore failed: ' + tErr.message);
        }
      }

      if (Array.isArray(backupData.orders) && backupData.orders.length) {
        const orderRows = backupData.orders
          .filter(o => o && o.OrderID)
          .map(o => {
            const { items, ...cleanOrder } = o;
            return { ...cleanOrder, BranchID: targetBranchId };
          });
        for (let i = 0; i < orderRows.length; i += 200) {
          const slice = orderRows.slice(i, i + 200);
          const { error: oErr } = await sbClient.from('orders').upsert(slice, { onConflict: 'OrderID' });
          if (oErr) throw new Error('Orders restore failed: ' + oErr.message);
        }
      }

      if (Array.isArray(backupData.orderItems) && backupData.orderItems.length) {
        const itemRows = backupData.orderItems
          .filter(it => it && it.OrderItemID && it.OrderID)
          .map(it => ({ ...it, BranchID: targetBranchId }));
        for (let i = 0; i < itemRows.length; i += 250) {
          const slice = itemRows.slice(i, i + 250);
          const { error: oiErr } = await sbClient.from('order_items').upsert(slice, { onConflict: 'OrderItemID' });
          if (oiErr) throw new Error('Order items restore failed: ' + oiErr.message);
        }
      }

      logActivity('RESTORE_DATABASE', 'Database', targetBranchId, `Restored backup (${backupData.exportedAt || 'JSON'})`);
      return { success: true, message: 'Database backup restored successfully!' };
    }
    case 'resetDatabase': {
      if (!isGlobalAdmin()) throw new Error('Only Admin users can reset the database.');
      const { error: oiErr } = await sbClient.from('order_items').delete().neq('OrderItemID', '');
      if (oiErr) throw new Error(oiErr.message);
      const { error: ordErr } = await sbClient.from('orders').delete().neq('OrderID', '');
      if (ordErr) throw new Error(ordErr.message);
      const { error: eodErr } = await sbClient.from('eod_reports').delete().neq('ReportID', '');
      if (eodErr) throw new Error(eodErr.message);
      const { error: tblErr } = await sbClient.from('restaurant_tables').update({ Status: 'Available', CurrentOrderID: null, ReservedFor: null }).neq('TableID', '');
      if (tblErr) throw new Error(tblErr.message);
      await sbClient.from('activity_logs').delete().neq('LogID', '');

      logActivity('RESET_DATABASE', 'System', 'ALL', 'Admin executed full transactional database reset');
      return { success: true, message: 'Database reset complete. All orders, Z-readings, and table statuses have been cleared.' };
    }
    default:
      throw new Error(`Unsupported RPC: ${fnName}`);
  }
}

function logActivity(action, entityType, entityId, newValue) {
  if (!sbClient || !state.user) return;
  sbClient.from('activity_logs').insert({
    LogID: uuid(),
    UserID: state.user.userId,
    Action: action,
    EntityType: entityType,
    EntityID: String(entityId || ''),
    NewValue: String(newValue || '')
  }).then(() => {});
}

function callServerT(ms, fnName, ...args) {
  return new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; reject(new Error('Request timed out')); } }, ms);
    callServer(fnName, ...args).then(
      res => { if (!done) { done = true; clearTimeout(t); resolve(res); } },
      err => { if (!done) { done = true; clearTimeout(t); reject(err); } }
    );
  });
}

/* ============================================================
   INITIALIZATION & REALTIME SUBSCRIPTIONS
   ============================================================ */
document.addEventListener('DOMContentLoaded', async () => {
  if ($('loginVersion')) $('loginVersion').textContent = APP_VERSION;
  applyDesktopSidebarState(lsGet('pos_sidebar_collapsed') === '1');
  if (!hasValidSupabaseCredentials()) {
    const alertEl = $('loginAlert');
    alertEl.textContent = 'Supabase connection is not configured yet. Click "DB Config" below to enter your Project URL & Anon Key.';
    alertEl.classList.remove('d-none');
  } else {
    initSb();
  }

  window.addEventListener('online', () => {
    $('offlineBanner').style.display = 'none';
    subscribeRealtime();
    flushQueue();
    poll(true);
    checkMidnightAutoClose();
  });
  window.addEventListener('offline', () => {
    $('offlineBanner').style.display = 'block';
    updateSyncStatus('Offline');
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.token) {
      checkMidnightAutoClose();
      poll(true);
      if (state.currentView === 'admin') {
        loadAdminStats();
      } else if (state.currentView === 'live-report') {
        loadLiveAllBranchesReport();
      }
    }
  });

  document.querySelectorAll('.navMenu .nav-link').forEach(link => {
    link.addEventListener('click', e => {
      e.preventDefault();
      switchView(link.dataset.view);
    });
  });

  document.querySelectorAll('#view-admin .nav-tabs button[data-bs-toggle="tab"]').forEach(btn => {
    btn.addEventListener('shown.bs.tab', e => {
      const target = e.target.getAttribute('data-bs-target');
      if (target === '#tabEOD') {
        if ($('eodDate') && !$('eodDate').value) $('eodDate').value = todayStr();
        syncEodDrawerInputs();
        loadEodHistory();
      } else if (target === '#tabLogs' && isGlobalAdmin()) {
        loadActivityLogs();
      } else if (target === '#tabReports') {
        loadSalesReport();
      }
    });
  });

  const savedToken = lsGet('pos_token'), savedUser = lsGet('pos_user');
  if (savedToken && savedUser) {
    try {
      state.token = savedToken;
      state.user = JSON.parse(savedUser);
      state.activeBranchId = lsGet('pos_branch') || state.user.branchId || 'branch-main';
      initSb(state.token);
      enterApp();
      return;
    } catch (e) {}
  }
  showLogin();
});

function showLogin() {
  stopPolling();
  stopMidnightAutoCloseWatcher();
  stopSessionGuard();
  unsubscribeRealtime();
  $('loginScreen').style.display = 'flex';
  $('appLayout').style.display = 'none';
  if ($('loginPassword')) $('loginPassword').value = '';
}

/* ============================================================
   AUTHENTICATION & MULTI-BRANCH SWITCHING
   ============================================================ */
async function handleLogin(e) {
  e.preventDefault();
  const u = $('loginUsername').value.trim(), p = $('loginPassword').value;
  const alertEl = $('loginAlert'), btn = $('btnLoginSubmit');
  alertEl.classList.add('d-none');

  if (!hasValidSupabaseCredentials()) {
    alertEl.textContent = 'Supabase connection is not configured yet. Click "DB Config" below to enter your Project URL & Anon Key.';
    alertEl.classList.remove('d-none');
    return;
  }

  if (Date.now() < loginSecurity.lockedUntil) {
    const secs = Math.ceil((loginSecurity.lockedUntil - Date.now()) / 1000);
    alertEl.textContent = `Too many failed login attempts. Please wait ${secs} seconds before trying again.`;
    alertEl.classList.remove('d-none');
    return;
  }

  btn.disabled = true; btn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Signing in…';
  initSb();

  const finishOfflineLogin = async (offlineEntry) => {
    state.token = offlineEntry.token;
    state.user = offlineEntry.user;
    state.activeBranchId = lsGet('pos_branch') || state.user.branchId || 'branch-main';
    lsSet('pos_token', state.token);
    lsSet('pos_user', JSON.stringify(state.user));
    lsSet('pos_branch', state.activeBranchId);
    toast('Signed in Offline using cached credentials.', 'warning');
    enterApp();
  };

  try {
    if (navigator.onLine === false) {
      const offlineEntry = await verifyOfflineUserCredential(u, p);
      if (offlineEntry) {
        await finishOfflineLogin(offlineEntry);
        return;
      }
      throw new Error('Offline mode: No cached login found for this user. Connect to internet for first login.');
    }

    const res = await callServerT(15000, 'loginUser', u, p);
    if (!res || !res.success) {
      loginSecurity.failures++;
      if (loginSecurity.failures >= 5) {
        loginSecurity.lockedUntil = Date.now() + 30000;
        loginSecurity.failures = 0;
        alertEl.textContent = 'Too many failed login attempts. Sign in locked for 30 seconds.';
      } else {
        alertEl.textContent = (res && res.message) || 'Invalid username or password.';
      }
      alertEl.classList.remove('d-none');
    } else {
      loginSecurity.failures = 0;
      loginSecurity.lockedUntil = 0;
      state.token = res.token;
      state.user = res.user;
      state.activeBranchId = res.user.branchId || 'branch-main';
      lsSet('pos_token', state.token);
      lsSet('pos_user', JSON.stringify(state.user));
      lsSet('pos_branch', state.activeBranchId);
      await saveOfflineUserCredential(u, p, res.user, res.token);
      initSb(state.token);
      enterApp();
    }
  } catch (err) {
    const offlineEntry = await verifyOfflineUserCredential(u, p);
    if (offlineEntry) {
      await finishOfflineLogin(offlineEntry);
      return;
    }
    alertEl.textContent = 'Login error: ' + err.message;
    alertEl.classList.remove('d-none');
  } finally {
    btn.disabled = false; btn.textContent = 'Sign In';
  }
}

function openForgotPasswordModal() {
  if (!hasValidSupabaseCredentials()) {
    toast('Please configure Supabase DB Config first.', 'warning');
    return;
  }
  initSb();
  $('fpUsername').value = $('loginUsername')?.value.trim() || '';
  $('fpEmail').value = '';
  $('fpNewPassword').value = '';
  $('fpConfirmPassword').value = '';
  $('resetPwAlert').classList.add('d-none');
  showModal('forgotPasswordModal');
}

async function submitForgotPassword(e) {
  e.preventDefault();
  const username = $('fpUsername').value.trim();
  const email = $('fpEmail').value.trim();
  const newPw = $('fpNewPassword').value;
  const confirmPw = $('fpConfirmPassword').value;
  const alertEl = $('resetPwAlert');
  const btn = $('btnFpSubmit');

  alertEl.classList.add('d-none');
  if (newPw.length < 6) {
    alertEl.className = 'alert alert-danger';
    alertEl.textContent = 'New password must be at least 6 characters.';
    alertEl.classList.remove('d-none');
    return;
  }
  if (newPw !== confirmPw) {
    alertEl.className = 'alert alert-danger';
    alertEl.textContent = 'Passwords do not match.';
    alertEl.classList.remove('d-none');
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Resetting…';
  try {
    const res = await callServerT(15000, 'resetPasswordByEmail', username, email, newPw);
    if (!res || !res.success) {
      alertEl.className = 'alert alert-danger';
      alertEl.textContent = (res && res.message) || 'Unable to reset password.';
      alertEl.classList.remove('d-none');
    } else {
      alertEl.className = 'alert alert-success';
      alertEl.textContent = res.message || 'Password reset successfully!';
      alertEl.classList.remove('d-none');
      $('loginUsername').value = username;
      setTimeout(() => {
        hideModal('forgotPasswordModal');
        toast('Password reset! You may now sign in.', 'success');
      }, 1200);
    }
  } catch (err) {
    alertEl.className = 'alert alert-danger';
    alertEl.textContent = 'Error: ' + err.message;
    alertEl.classList.remove('d-none');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fa-solid fa-rotate me-1"></i>Reset Password';
  }
}

async function enterApp() {
  $('loginScreen').style.display = 'none';
  $('appLayout').style.display = 'block';
  $('userDisplayName').textContent = `${state.user.fullName} (${state.user.role})`;
  applyRoleAccess();

  const [cachedBoot, cachedQ, cachedPay] = await Promise.all([
    Store.get('boot_' + state.activeBranchId),
    Store.get('queue'),
    Store.get('localPayments')
  ]);
  state.queue = Array.isArray(cachedQ) ? cachedQ : [];
  state.localPayments = (cachedPay && typeof cachedPay === 'object') ? cachedPay : {};

  if (cachedBoot && cachedBoot.settings) applyBootData(cachedBoot);
  updateSyncQueueBadge();

  if (cachedBoot && cachedBoot.settings) {
    switchView(state.currentView, true);
  } else {
    showLoading('Loading Tuna Choice POS…');
  }

  if (navigator.onLine) {
    callServerT(15000, 'getBootstrapData', state.token)
      .then(boot => {
        if (boot) {
          applyBootData(boot);
          Store.set('boot_' + state.activeBranchId, boot);
          switchView(state.currentView, true);
        }
        hideLoading();
      })
      .catch(err => {
        console.warn('Bootstrap error:', err);
        hideLoading();
        if (!state.menu.length) toast('Could not load initial data: ' + err.message, 'warning');
      });
  } else {
    hideLoading();
  }

  subscribeRealtime();
  startPolling();
  startMidnightAutoCloseWatcher();
  startSessionGuard();
  if (state.queue.length > 0 && navigator.onLine) setTimeout(() => flushQueue(), 400);
}

function renderBranchSwitcher() {
  const wrap = $('branchSwitcherWrap');
  if (!wrap || !state.branches.length) return;
  const isAdmin = isGlobalAdmin();
  const activeBr = state.branches.find(b => b.BranchID === state.activeBranchId) || state.branches[0];
  if (isAdmin) {
    wrap.innerHTML = `<i class="fa-solid fa-store text-warning small"></i>
      <select class="form-select form-select-sm bg-dark text-white border-secondary py-0" style="width:auto;max-width:165px;font-size:0.78rem;" onchange="switchActiveBranch(this.value)">
        ${state.branches.map(b => `<option value="${b.BranchID}" ${b.BranchID === state.activeBranchId ? 'selected' : ''}>${escapeHtml(b.BranchName)}</option>`).join('')}
      </select>`;
  } else {
    wrap.innerHTML = `<span class="badge bg-secondary"><i class="fa-solid fa-store me-1"></i>${escapeHtml(activeBr ? activeBr.BranchName : 'Main Branch')}</span>`;
  }
}

async function switchActiveBranch(branchId) {
  if (!branchId || branchId === state.activeBranchId) return;
  state.activeBranchId = branchId;
  lsSet('pos_branch', branchId);
  state.alertsPrimed = false;
  state.knownKdsOrderIds.clear();
  state.knownReadyOrderIds.clear();
  state.eodGenerated = null;
  window._lastEOD = null;
  if ($('eodReport')) $('eodReport').innerHTML = '';

  showLoading('Switching branch…');
  try {
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) {
      applyBootData(boot);
      Store.set('boot_' + branchId, boot);
    }
    unsubscribeRealtime();
    subscribeRealtime();
    await poll(true);
    if (state.currentView === 'admin') {
      loadAdminStats();
      syncEodDrawerInputs();
      loadEodHistory();
      if (isGlobalAdmin()) loadActivityLogs();
    }
    toast('Switched branch!', 'info');
  } catch (err) {
    toast(err.message, 'danger');
  } finally {
    hideLoading();
  }
}

function applyRoleAccess() {
  const role = state.user.role;
  const kdsOff = isKdsDisabled();
  const dashOff = isDashboardDisabled();
  const map = {
    Waiter: ['waiter', 'counter', 'kitchen'],
    Counter: ['waiter', 'counter', 'kitchen'],
    Kitchen: ['kitchen', 'waiter', 'counter'],
    Supervisor: ['waiter', 'counter', 'kitchen', 'admin', 'live-report'],
    Manager: ['waiter', 'counter', 'kitchen', 'admin', 'live-report'],
    Admin: ['waiter', 'counter', 'kitchen', 'admin', 'live-report']
  };
  let allowed = map[role] || ['waiter'];
  if (dashOff) {
    allowed = allowed.filter(v => v !== 'waiter');
  }
  if (kdsOff) {
    allowed = allowed.filter(v => v !== 'kitchen');
  }
  if (!allowed.length) {
    allowed = [dashOff ? 'counter' : 'waiter'];
  }
  document.querySelectorAll('.navMenu .nav-link').forEach(l => {
    l.style.display = allowed.includes(l.dataset.view) ? '' : 'none';
  });
  const isAdmin = isGlobalAdmin();
  if ($('adminBranchesTabBtn')) $('adminBranchesTabBtn').style.display = isAdmin ? '' : 'none';
  if ($('adminLogsTabItem')) $('adminLogsTabItem').style.display = isAdmin ? '' : 'none';
  if ($('adminDbMaintenanceWrap')) $('adminDbMaintenanceWrap').classList.toggle('d-none', !isAdmin);
  if ($('reportScopeWrap')) $('reportScopeWrap').style.display = isAdmin ? '' : 'none';
  if ($('reportBranchScope') && !isAdmin) $('reportBranchScope').value = 'CURRENT';

  const roleSelect = $('cfgUserRole');
  if (roleSelect) {
    const roleOptions = isAdmin
      ? ['Waiter', 'Counter', 'Kitchen', 'Supervisor', 'Manager', 'Admin']
      : (isSupervisor()
          ? ['Waiter', 'Counter', 'Kitchen', 'Supervisor']
          : ['Waiter', 'Counter', 'Kitchen', 'Supervisor', 'Manager']);
    roleSelect.innerHTML = roleOptions.map(r => `<option value="${r}">${r}</option>`).join('');
    onCfgUserRoleChange();
  }

  const fallbackOp = dashOff ? 'counter' : 'waiter';
  const def = { Waiter: fallbackOp, Counter: 'counter', Kitchen: kdsOff ? fallbackOp : 'kitchen', Supervisor: 'admin', Manager: 'admin', Admin: 'admin' };
  const targetDefault = allowed.includes(def[role]) ? def[role] : allowed[0];
  if (!state.currentView || !allowed.includes(state.currentView)) {
    state.currentView = targetDefault;
  }
}

function applyBootData(boot) {
  state.settings = boot.settings || {};
  state.categories = boot.categories || [];
  state.branches = boot.branches || [];
  state.menu = (boot.menuItems || []).map(m => {
    const id = m.ItemID || m.MenuItemID;
    return {
      ...m,
      MenuItemID: id,
      ItemName: m.Name || m.ItemName,
      EffectivePrice: resolveMenuPrice(m),
      UOM: resolveMenuUom(m)
    };
  });
  state.menuById = {};
  state.menu.forEach(m => { state.menuById[m.MenuItemID] = m; });
  state.tables = sortTablesNaturally(boot.tables || []);
  state.users = boot.users || [];
  state.bootVer = boot.version;
  $('brandName').textContent = state.settings.RESTAURANT_NAME || 'Tuna Choice POS';
  renderBranchSwitcher();
  applyRoleAccess();
  populateAdminForms();
  if (state.currentView === 'waiter') renderWaiterView();
  if (state.currentView === 'counter') renderCounterView();
}

async function logout() {
  const tok = state.token;
  state.token = null;
  state.user = null;
  state.orders = [];
  state.users = [];
  window._lastEOD = null;
  window._lastSalesReport = null;
  window._eodHistoryList = [];
  sbClient = null;
  sbClientSignature = '';
  lsDel('pos_token');
  lsDel('pos_user');
  showLogin();
  if (tok && navigator.onLine) {
    initSb(tok);
    callServerT(5000, 'logoutUser', tok).catch(() => {});
  }
}

/* ============================================================
   REALTIME WEBSOCKETS + FALLBACK POLLING + OFFLINE SYNC
   ============================================================ */
function subscribeRealtime() {
  unsubscribeRealtime();
  if (!sbClient || !state.token || !navigator.onLine) return;
  const bId = state.activeBranchId;

  const debouncedRealtimeRefresh = debounce(() => {
    poll(true);
    if (state.currentView === 'admin') {
      loadAdminStats();
    } else if (state.currentView === 'live-report') {
      loadLiveAllBranchesReport();
    }
  }, 250);

  const liveReportRefresh = debounce(() => {
    if (state.currentView === 'live-report' && isManagerOrAdmin()) {
      loadLiveAllBranchesReport();
    }
  }, 350);

  state.realtimeChannel = sbClient
    .channel(`pos-branch-${bId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, () => {
      liveReportRefresh();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'orders', filter: `BranchID=eq.${bId}` }, debouncedRealtimeRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'order_items', filter: `BranchID=eq.${bId}` }, debouncedRealtimeRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'restaurant_tables', filter: `BranchID=eq.${bId}` }, debouncedRealtimeRefresh)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'system_settings' }, () => {
      if (navigator.onLine) {
        callServerT(10000, 'getBootstrapData', state.token).then(b => { if (b) applyBootData(b); }).catch(() => {});
      }
    })
    .subscribe((status) => {
      state.realtimeConnected = (status === 'SUBSCRIBED');
      updateSyncStatus(state.realtimeConnected ? 'Realtime Live' : 'Polling');
    });
}

function unsubscribeRealtime() {
  if (state.realtimeChannel && sbClient) {
    sbClient.removeChannel(state.realtimeChannel);
    state.realtimeChannel = null;
  }
  state.realtimeConnected = false;
}

function updateSyncStatus(modeLabel) {
  const el = $('syncStatus');
  if (!el) return;
  const t = state.lastSync || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const icon = modeLabel === 'Realtime Live'
    ? '<i class="fa-solid fa-bolt text-warning me-1"></i>'
    : (modeLabel === 'Offline' ? '<i class="fa-solid fa-wifi text-danger me-1"></i>' : '<i class="fa-solid fa-rotate text-info me-1"></i>');
  el.innerHTML = `${icon}${modeLabel} • ${t}`;
}

function startPolling() {
  stopPolling();
  poll(true);
  state.pollTimer = setInterval(() => {
    const intervalMs = state.realtimeConnected ? 15000 : 4000;
    if (!state.lastPollTs || Date.now() - state.lastPollTs >= intervalMs - 200) {
      poll();
    }
  }, 2000);
}

function stopPolling() { clearInterval(state.pollTimer); }

async function poll(force) {
  if (state.polling || !state.token || !navigator.onLine) return;
  state.polling = true;
  state.lastPollTs = Date.now();
  try {
    const res = await callServerT(12000, 'getPolledUpdates', state.token);
    if (!res) return;

    state.version = res.version;
    state.stats = res.stats || {};
    state.tables = sortTablesNaturally(res.tables || []);
    const incoming = res.orders || [];

    const lpIds = Object.keys(state.localPayments);
    if (lpIds.length) {
      let lpChanged = false;
      lpIds.forEach(oid => {
        const srvOrd = incoming.find(x => x.OrderID === oid);
        if (srvOrd && srvOrd.PaymentStatus === 'PAID') {
          delete state.localPayments[oid];
          lpChanged = true;
        }
      });
      if (lpChanged) Store.set('localPayments', state.localPayments);
    }

    const activeQueuedClientIds = new Set(
      state.queue.filter(q => q.type === 'createOrder' && q.payload?.clientId).map(q => q.payload.clientId)
    );
    const localPending = state.orders.filter(o =>
      (o._local && activeQueuedClientIds.has(o.OrderID)) ||
      (o._local && o._createdAt && (Date.now() - o._createdAt < 10000))
    );
    const merged = incoming.map(o => {
      const lp = state.localPayments[o.OrderID];
      if (!lp) return o;
      const mergedStatus = (o.OrderStatus === 'PENDING_COUNTER')
        ? (isKdsDisabled() ? 'READY' : 'CONFIRMED_BY_COUNTER')
        : o.OrderStatus;
      return { ...o, PaymentStatus: 'PAID', PaymentMethod: lp.paymentMethod, OrderStatus: mergedStatus };
    });
    localPending.forEach(lo => { if (!merged.find(o => o.OrderID === lo.OrderID)) merged.push(lo); });
    state.orders = merged;

    processAudioAlerts(merged);
    if (state.queue.length > 0 && !state.flushing) flushQueue();

    state.lastSync = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    updateSyncStatus(state.realtimeConnected ? 'Realtime Live' : 'Synced');

    if (state.currentView === 'waiter') renderWaiterView();
    else if (state.currentView === 'counter') renderCounterView();
    else if (state.currentView === 'kitchen') renderKitchenView();
    else if (state.currentView === 'live-report') loadLiveAllBranchesReport();
  } catch (e) {
    console.warn('Poll error:', e.message);
  } finally {
    state.polling = false;
  }
}

function processAudioAlerts(orders) {
  const kdsOrds = orders.filter(o => KDS_STATUSES.includes(o.OrderStatus));
  const readyOrds = orders.filter(o => o.OrderStatus === 'READY');

  if (!state.alertsPrimed) {
    kdsOrds.forEach(o => state.knownKdsOrderIds.add(o.OrderID));
    readyOrds.forEach(o => state.knownReadyOrderIds.add(o.OrderID));
    state.alertsPrimed = true;
    return;
  }

  let chimeNeeded = false;
  const newlyReady = [];

  if (!isKdsDisabled()) {
    kdsOrds.forEach(o => {
      if (!state.knownKdsOrderIds.has(o.OrderID)) {
        state.knownKdsOrderIds.add(o.OrderID);
        if (state.user && ['Kitchen', 'Manager', 'Admin'].includes(state.user.role)) chimeNeeded = true;
      }
    });
  }

  readyOrds.forEach(o => {
    if (!state.knownReadyOrderIds.has(o.OrderID)) {
      state.knownReadyOrderIds.add(o.OrderID);
      if (state.user && ['Waiter', 'Counter', 'Manager', 'Admin'].includes(state.user.role)) {
        chimeNeeded = true;
        newlyReady.push(o);
      }
    }
  });

  const activeIds = new Set(orders.map(o => o.OrderID));
  state.knownKdsOrderIds.forEach(id => { if (!activeIds.has(id)) state.knownKdsOrderIds.delete(id); });
  state.knownReadyOrderIds.forEach(id => { if (!activeIds.has(id)) state.knownReadyOrderIds.delete(id); });

  if (chimeNeeded) playKdsChime();
  if (newlyReady.length > 0 && state.currentView !== 'kitchen') {
    const o = newlyReady[0];
    $('orderReadyModalBody').innerHTML = `
      <div class="display-6 fw-bold text-success mb-1">${escapeHtml(o.OrderNumber)}</div>
      <div class="fs-5 mb-2"><span class="badge bg-dark">${escapeHtml(o.TableNumber || 'Takeout')}</span></div>
      <p class="text-muted mb-0">Order is prepared and ready to be served.</p>`;
    showModal('orderReadyModal');
  }
}

/* ============================================================
   OFFLINE QUEUE & MANUAL SYNC CONTROLS
   ============================================================ */
function updateSyncQueueBadge() {
  const count = state.queue.length;
  const btn = $('btnSyncNow');
  const cntEl = $('syncQueueCount');
  if (cntEl) cntEl.textContent = count;
  if (btn) {
    if (count > 0) btn.classList.remove('d-none');
    else btn.classList.add('d-none');
  }
}

async function syncNowManual() {
  const btn = $('btnSyncNow');
  if (!navigator.onLine) {
    toast('You are currently offline. Connect to the internet to sync.', 'warning');
    return;
  }
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-1"></span>Syncing…';
  }
  try {
    await flushQueue(true);
    await poll(true);
    toast('Offline transactions synced!', 'success');
  } catch (e) {
    toast('Sync error: ' + e.message, 'danger');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<i class="fa-solid fa-cloud-arrow-up me-1"></i>Sync (<span id="syncQueueCount">${state.queue.length}</span>)`;
      updateSyncQueueBadge();
    }
  }
}

async function enqueue(item) {
  item.id = item.id || uuid();
  item.attempts = 0;
  state.queue.push(item);
  await persistQueue();
  updateSyncQueueBadge();
  flushQueue();
}

async function flushQueue(isManual = false) {
  if (state.flushing || !state.queue.length || !navigator.onLine || !state.token) return;
  state.flushing = true;
  try {
    while (state.queue.length && navigator.onLine) {
      const item = state.queue[0];
      if (!isManual && item.nextRetryAt && Date.now() < item.nextRetryAt) break;

      try {
        if (item.type === 'createOrder') {
          await callServerT(15000, 'createOrder', state.token, item.payload);
        } else if (item.type === 'transition') {
          await callServerT(12000, 'transitionOrder', state.token, item.orderId, item.action, item.params || {});
        } else if (item.type === 'payment') {
          await callServerT(15000, 'processPayment', state.token, item.payload);
          delete state.localPayments[item.payload.orderId];
          Store.set('localPayments', state.localPayments);
        }
        state.queue.shift();
        await persistQueue();
        updateSyncQueueBadge();
      } catch (err) {
        item.attempts = (item.attempts || 0) + 1;
        const msg = String(err.message || '').toLowerCase();
        const isPermanent = msg.includes('not found') || msg.includes('invalid') || msg.includes('already');
        if (isPermanent || item.attempts >= 15) {
          console.warn('Dropping unrecoverable queued item:', item, err);
          state.queue.shift();
          await persistQueue();
          updateSyncQueueBadge();
        } else {
          const backoffMs = Math.min(30000, 1000 * Math.pow(2, item.attempts));
          item.nextRetryAt = Date.now() + backoffMs;
          await persistQueue();
          break;
        }
      }
    }
  } finally {
    state.flushing = false;
  }
}

/* ============================================================
   SPA VIEW NAVIGATION
   ============================================================ */
function switchView(view, silent) {
  const dashOff = isDashboardDisabled();
  const kdsOff = isKdsDisabled();
  const fallbackOp = dashOff ? 'counter' : 'waiter';
  if (view === 'waiter' && dashOff) {
    view = 'counter';
  }
  if (view === 'kitchen' && kdsOff) {
    view = fallbackOp;
  }
  if (view === 'live-report' && !isManagerOrAdmin()) {
    toast('Access denied: Live Report is for Managers and Admins only.', 'danger');
    view = fallbackOp;
  }
  state.currentView = view;
  document.querySelectorAll('.spa-view').forEach(el => el.style.display = 'none');
  const target = $(`view-${view}`);
  if (target) target.style.display = 'block';
  document.querySelectorAll('.navMenu .nav-link').forEach(l => l.classList.toggle('active', l.dataset.view === view));

  if (view === 'waiter') renderWaiterView();
  else if (view === 'counter') renderCounterView();
  else if (view === 'kitchen') renderKitchenView();
  else if (view === 'admin') {
    if (!silent || Date.now() - state.adminLoadedAt > 30000) {
      state.adminLoadedAt = Date.now();
      loadAdminStats();
      if (isGlobalAdmin()) loadActivityLogs();
      if (!$('reportStart').value) $('reportStart').value = todayStr();
      if (!$('reportEnd').value) $('reportEnd').value = todayStr();
      if (!$('eodDate').value) $('eodDate').value = todayStr();
      syncEodDrawerInputs();
      loadEodHistory();
      loadSalesReport();
    }
  } else if (view === 'live-report') {
    loadLiveAllBranchesReport(true);
  }
}

/* ============================================================
   DASHBOARD VIEW (TABLES, RESERVATIONS, MERGE, SERVING)
   ============================================================ */
function formatOrderDateTime(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return '—';
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })} • ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function setDashboardView(mode) {
  state.dashView = mode === 'grid' ? 'grid' : 'list';
  lsSet('pos_dash_view', state.dashView);
  renderWaiterView();
}

function setCounterView(mode) {
  state.counterView = mode === 'list' ? 'list' : 'grid';
  lsSet('pos_counter_view', state.counterView);
  renderCounterView();
}

function renderWaiterView() {
  const c = curr();
  const statusBadge = s => ({
    Available: 'bg-success',
    Reserved: 'text-white',
    'Waiting for Counter Confirmation': 'bg-warning text-dark',
    Occupied: 'bg-danger',
    Preparing: 'bg-primary',
    'Ready to Serve': 'bg-info text-dark',
    Served: 'bg-secondary'
  }[s] || 'bg-secondary');

  const statusBorder = s => ({
    Available: '#22c55e',
    Reserved: '#6f42c1',
    'Waiting for Counter Confirmation': '#f59e0b',
    Occupied: '#dc3545',
    Preparing: '#0d6efd',
    'Ready to Serve': '#0dcaf0',
    Served: '#64748b'
  }[s] || '#64748b');

  setHtml($('tableGrid'), state.tables.map(t => {
    const isReserved = t.Status === 'Reserved';
    const isAvailable = t.Status === 'Available';
    return `
    <div class="col-6 col-md-3 col-lg-2">
      <div class="card card-pos table-card p-3 text-center h-100" style="border-top-color:${statusBorder(t.Status)}" onclick="onTableClick('${t.TableID}')">
        <div class="fw-bold fs-5">${escapeHtml(t.TableNumber)}</div>
        <div class="small text-muted mb-2"><i class="fa-solid fa-chair me-1"></i>${t.Capacity} seats</div>
        <span class="badge ${statusBadge(t.Status)} mb-1" style="${isReserved ? 'background-color:#6f42c1;' : ''}">${escapeHtml(t.Status)}</span>
        ${isReserved && t.ReservedFor ? `<div class="small text-purple fw-semibold text-truncate mt-1" style="color:#6f42c1;" title="${escapeHtml(t.ReservedFor)}"><i class="fa-solid fa-bookmark me-1"></i>${escapeHtml(t.ReservedFor)}</div>` : ''}
        <div class="mt-auto pt-2 d-flex justify-content-center gap-1">
          ${isAvailable ? `<button class="btn btn-xs btn-outline-secondary py-0 px-2" style="font-size:0.75rem;" onclick="event.stopPropagation();openReservationModal('${t.TableID}')"><i class="fa-solid fa-bookmark me-1"></i>Reserve</button>` : ''}
          ${isReserved ? `<button class="btn btn-xs btn-outline-primary py-0 px-2" style="font-size:0.75rem;" onclick="event.stopPropagation();openReservationModal('${t.TableID}')"><i class="fa-solid fa-pen me-1"></i>Edit / Move</button>` : ''}
          ${!isAvailable && !isReserved ? `<button class="btn btn-xs btn-outline-secondary py-0 px-2" style="font-size:0.75rem;" onclick="event.stopPropagation();cleanTable('${t.TableID}')">Clean</button>` : ''}
        </div>
      </div>
    </div>`;
  }).join(''));

  const isGrid = state.dashView === 'grid';
  if ($('btnDashGrid')) $('btnDashGrid').classList.toggle('active', isGrid);
  if ($('btnDashList')) $('btnDashList').classList.toggle('active', !isGrid);
  if ($('waiterOrdersGrid')) $('waiterOrdersGrid').classList.toggle('d-none', !isGrid);
  if ($('waiterOrdersListWrap')) $('waiterOrdersListWrap').classList.toggle('d-none', isGrid);

  const visibleOrders = state.orders.filter(o => !['COMPLETED', 'CANCELLED', 'VOIDED'].includes(o.OrderStatus));
  const activeOrdersList = visibleOrders.filter(o => o.OrderStatus !== 'SERVED');
  const completeOrdersList = visibleOrders.filter(o => o.OrderStatus === 'SERVED');

  if ($('completeOrdersCount')) $('completeOrdersCount').textContent = completeOrdersList.length;

  const getOrderRowMeta = (o) => {
    const itemsHtml = (o.items || []).map(i => {
      const totalQ = Number(i.Quantity || i.Qty || 1);
      const servedQ = getServedItemQty(i);
      const partialTag = (servedQ > 0 && servedQ < totalQ)
        ? ` <span class="badge bg-info text-dark">Served ${servedQ}/${totalQ}</span>`
        : (servedQ >= totalQ && o.OrderStatus !== 'SERVED' ? ` <span class="badge bg-success">Served</span>` : '');
      return `${formatOrderItemQtyLabel(i)} ${escapeHtml(i.ItemNameSnapshot || i.ItemName)}${partialTag}`;
    }).join('<br>');

    const isPayable = o.PaymentStatus !== 'PAID';
    const isServable = (o.OrderStatus === 'READY') || (o.OrderStatus === 'PREPARING' && (o.items || []).some(i => getServedItemQty(i) > 0));
    const canTransfer = Boolean(o.TableID) && o.OrderStatus !== 'SERVED';

    let actionBtn = '';
    if (isPayable) {
      actionBtn += `<button class="btn btn-sm btn-success fw-bold me-1 mb-1" onclick="openPayModal('${o.OrderID}')">
        <i class="fa-solid fa-cash-register me-1"></i>Pay
      </button>`;
    }
    if (isServable) {
      actionBtn += `<button class="btn btn-sm btn-primary fw-bold me-1 mb-1" onclick="openServeChecklistModal('${o.OrderID}')">
        <i class="fa-solid fa-clipboard-check me-1"></i>${o.OrderStatus === 'READY' ? 'Serve' : 'Serve Checklist'}
      </button>`;
    }
    if (canTransfer) {
      actionBtn += `<button class="btn btn-sm btn-outline-dark me-1 mb-1" onclick="openTransferTableModal('${o.OrderID}')" title="Transfer Table">
        <i class="fa-solid fa-arrows-rotate"></i>
      </button>`;
    }
    if (o.PaymentStatus === 'PAID') {
      actionBtn += `<button class="btn btn-sm btn-outline-secondary mb-1" onclick="viewReceipt('${o.OrderID}')" title="Receipt">
        <i class="fa-solid fa-receipt"></i>
      </button>`;
    }
    if (!actionBtn) actionBtn = '—';

    return {
      itemsHtml,
      actionBtn,
      etaText: o.OrderStatus === 'PREPARING' ? formatEta(o.EstimatedCompletionTime) : '—',
      dateTimeStr: formatOrderDateTime(o.CreatedAt)
    };
  };

  if (isGrid) {
    setHtml($('waiterOrdersGrid'), activeOrdersList.length
      ? activeOrdersList.map(o => {
          const m = getOrderRowMeta(o);
          const isReady = o.OrderStatus === 'READY';
          return `
          <div class="col-md-6 col-lg-4">
            <div class="card card-pos p-3 h-100 border-top border-4 ${isReady ? 'border-success' : (o.PaymentStatus === 'PAID' ? 'border-primary' : 'border-warning')}">
              <div class="d-flex justify-content-between align-items-start mb-1">
                <div>
                  <strong class="fs-5 text-primary">${escapeHtml(o.OrderNumber)}</strong>
                  <span class="badge bg-dark ms-1">${escapeHtml(o.TableNumber || 'Takeout')}</span>
                </div>
                <span class="badge bg-info text-dark">${escapeHtml(o.OrderStatus)}</span>
              </div>
              <div class="small text-muted mb-2"><i class="fa-regular fa-clock me-1"></i>${m.dateTimeStr}</div>
              <div class="d-flex justify-content-between small mb-2">
                <span><i class="fa-solid fa-user me-1 text-muted"></i><strong>${escapeHtml(o.CustomerName || 'Walk-In')}</strong></span>
                <span class="text-muted">Waiter: <strong>${escapeHtml(o.WaiterName || '—')}</strong></span>
              </div>
              <div class="border-top border-bottom py-2 my-1 small flex-grow-1">${m.itemsHtml || '<span class="text-muted">No items</span>'}</div>
              <div class="d-flex justify-content-between align-items-center mt-2">
                <div>
                  <strong class="fs-6 text-danger">${c}${Number(o.GrandTotal || 0).toFixed(2)}</strong>
                  <span class="badge ${o.PaymentStatus === 'PAID' ? 'bg-success' : 'bg-danger'} ms-1">${o.PaymentStatus}</span>
                </div>
                <div class="small text-muted">ETA: <strong>${m.etaText}</strong></div>
              </div>
              <div class="mt-2 pt-2 border-top d-flex flex-wrap gap-1">${m.actionBtn}</div>
            </div>
          </div>`;
        }).join('')
      : '<div class="col-12 text-center text-muted py-4">No active orders</div>');
  } else {
    setHtml($('waiterOrdersBody'), activeOrdersList.length
      ? activeOrdersList.map(o => {
          const m = getOrderRowMeta(o);
          return `
          <tr>
            <td><strong>${escapeHtml(o.OrderNumber)}</strong></td>
            <td class="small text-muted text-nowrap">${m.dateTimeStr}</td>
            <td><span class="badge bg-dark">${escapeHtml(o.TableNumber || 'Takeout')}</span></td>
            <td><strong>${escapeHtml(o.CustomerName || 'Walk-In')}</strong></td>
            <td>${escapeHtml(o.WaiterName || '—')}</td>
            <td class="small">${m.itemsHtml}</td>
            <td><strong>${c}${Number(o.GrandTotal || 0).toFixed(2)}</strong><br><span class="badge ${o.PaymentStatus === 'PAID' ? 'bg-success' : 'bg-danger'}">${o.PaymentStatus}</span></td>
            <td><span class="badge bg-info text-dark">${escapeHtml(o.OrderStatus)}</span></td>
            <td>${m.etaText}</td>
            <td>${m.actionBtn}</td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="10" class="text-center text-muted py-4">No active orders</td></tr>');
  }

  setHtml($('completeOrdersBody'), completeOrdersList.length
    ? completeOrdersList.map(o => {
        const m = getOrderRowMeta(o);
        return `
        <tr>
          <td><strong>${escapeHtml(o.OrderNumber)}</strong></td>
          <td class="small text-muted text-nowrap">${m.dateTimeStr}</td>
          <td><span class="badge bg-dark">${escapeHtml(o.TableNumber || 'Takeout')}</span></td>
          <td><strong>${escapeHtml(o.CustomerName || 'Walk-In')}</strong></td>
          <td>${escapeHtml(o.WaiterName || '—')}</td>
          <td class="small">${m.itemsHtml}</td>
          <td><strong>${c}${Number(o.GrandTotal || 0).toFixed(2)}</strong><br><span class="badge ${o.PaymentStatus === 'PAID' ? 'bg-success' : 'bg-danger'}">${o.PaymentStatus}</span></td>
          <td><span class="badge bg-success">${escapeHtml(o.OrderStatus)}</span></td>
          <td>${m.etaText}</td>
          <td>${m.actionBtn}</td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="10" class="text-center text-muted py-3">No complete orders yet</td></tr>');
}

function onTableClick(tableId) {
  const t = state.tables.find(x => x.TableID === tableId);
  if (!t) return;
  if (t.Status === 'Available') openOrderModal(tableId);
  else if (t.Status === 'Reserved') openReservationModal(tableId);
  else if (t.Status === 'Ready to Serve' && t.CurrentOrderID) openServeChecklistModal(t.CurrentOrderID);
  else if (t.CurrentOrderID) {
    const o = state.orders.find(x => x.OrderID === t.CurrentOrderID);
    if (o && o.PaymentStatus !== 'PAID') openPayModal(o.OrderID);
    else openServeChecklistModal(t.CurrentOrderID);
  }
}

/* ============================================================
   RESERVATION, TABLE TRANSFER & TABLE MERGE
   ============================================================ */
function openReservationModal(tableId) {
  const t = state.tables.find(x => x.TableID === tableId);
  if (!t) return;
  $('resTableId').value = t.TableID;
  $('resTableNumber').value = `${t.TableNumber} (${t.Capacity} seats)`;
  $('resCustomerNote').value = t.ReservedFor || '';
  const isRes = t.Status === 'Reserved';
  $('btnUnreserve').style.display = isRes ? '' : 'none';

  const avail = state.tables.filter(x => x.Status === 'Available' && x.TableID !== tableId);
  if (isRes && avail.length) {
    $('resTransferBox').classList.remove('d-none');
    $('resTransferSelect').innerHTML = avail.map(x => `<option value="${x.TableID}">${escapeHtml(x.TableNumber)} (${x.Capacity} seats)</option>`).join('');
  } else {
    $('resTransferBox').classList.add('d-none');
  }
  showModal('reservationModal');
}

async function submitReservation(isReserved) {
  const tableId = $('resTableId').value;
  const note = $('resCustomerNote').value.trim();
  const t = state.tables.find(x => x.TableID === tableId);
  if (t) {
    t.Status = isReserved ? 'Reserved' : 'Available';
    t.ReservedFor = isReserved ? (note || 'Reserved') : null;
  }
  hideModal('reservationModal');
  renderWaiterView();
  try {
    const res = await callServerT(10000, 'toggleTableReservation', state.token, tableId, isReserved, note);
    toast(res.message, 'success');
    poll(true);
  } catch (err) {
    toast(err.message, 'danger');
    poll(true);
  }
}

async function submitReservationTransfer() {
  const fromId = $('resTableId').value;
  const toId = $('resTransferSelect').value;
  if (!toId) return;
  hideModal('reservationModal');
  showLoading('Transferring reservation…');
  try {
    const res = await callServerT(10000, 'transferReservation', state.token, fromId, toId);
    showDone(res.message, () => poll(true));
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

function openTransferTableModal(orderId) {
  const o = state.orders.find(x => x.OrderID === orderId);
  if (!o) return;
  const avail = state.tables.filter(t => t.Status === 'Available' || t.Status === 'Reserved');
  if (!avail.length) {
    toast('No available tables to transfer to.', 'warning');
    return;
  }
  $('transferOrderId').value = o.OrderID;
  $('transferOrderNum').textContent = o.OrderNumber;
  $('transferCurrentTable').textContent = o.TableNumber || 'Takeout';
  $('transferTargetTableSelect').innerHTML = avail.map(t => `<option value="${t.TableID}" data-num="${escapeHtml(t.TableNumber)}">${escapeHtml(t.TableNumber)} (${t.Capacity} seats - ${t.Status})</option>`).join('');
  showModal('transferTableModal');
}

async function submitTableTransfer() {
  const orderId = $('transferOrderId').value;
  const sel = $('transferTargetTableSelect');
  const newTableId = sel.value;
  const newTableNum = sel.options[sel.selectedIndex]?.dataset?.num || '';
  if (!newTableId) return;
  hideModal('transferTableModal');
  showLoading('Transferring table…');
  try {
    const res = await callServerT(12000, 'transferTableOrder', state.token, orderId, newTableId, newTableNum);
    showDone(res.message, () => poll(true));
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

function getMergeableActiveOrders() {
  const validTableIds = new Set(state.tables.map(t => t.TableID));
  return state.orders.filter(o =>
    o.TableID &&
    validTableIds.has(o.TableID) &&
    !['COMPLETED', 'CANCELLED', 'VOIDED', 'SERVED'].includes(o.OrderStatus)
  );
}

function openMergeModal() {
  const activeOrders = getMergeableActiveOrders();
  const distinctTables = new Set(activeOrders.map(o => o.TableID));
  if (distinctTables.size < 2) {
    toast('Need at least 2 active occupied tables to merge.', 'warning');
    return;
  }
  const optsHtml = activeOrders.map(o => {
    const tbl = state.tables.find(t => t.TableID === o.TableID);
    const tName = tbl ? tbl.TableNumber : (o.TableNumber || 'Table');
    return `<option value="${o.TableID}" data-order-id="${o.OrderID}">${escapeHtml(tName)} — ${escapeHtml(o.OrderNumber)} (${curr()}${Number(o.GrandTotal || 0).toFixed(2)})</option>`;
  }).join('');
  $('mergeSourceTableSelect').innerHTML = optsHtml;
  $('mergeTargetTableSelect').innerHTML = optsHtml;
  onMergeSourceTableChange();
  showModal('mergeTablesModal');
}

function onMergeSourceTableChange() {
  const srcSel = $('mergeSourceTableSelect');
  const tgtSel = $('mergeTargetTableSelect');
  if (!srcSel || !tgtSel) return;
  const srcTableId = srcSel.value;
  Array.from(tgtSel.options).forEach(opt => {
    opt.disabled = (opt.value === srcTableId);
  });
  if (tgtSel.value === srcTableId) {
    const firstValid = Array.from(tgtSel.options).find(opt => !opt.disabled);
    if (firstValid) tgtSel.value = firstValid.value;
  }
}

async function submitTableMerge() {
  const srcSel = $('mergeSourceTableSelect');
  const tgtSel = $('mergeTargetTableSelect');
  const srcId = srcSel.value;
  const tgtId = tgtSel.value;
  const srcOrderId = srcSel.options[srcSel.selectedIndex]?.dataset?.orderId || '';
  const tgtOrderId = tgtSel.options[tgtSel.selectedIndex]?.dataset?.orderId || '';
  if (!srcId || !tgtId || srcId === tgtId) {
    toast('Please select two different tables to merge.', 'warning');
    return;
  }
  hideModal('mergeTablesModal');
  showLoading('Merging table orders…');
  try {
    const res = await callServerT(15000, 'mergeTableOrders', state.token, srcId, tgtId, srcOrderId, tgtOrderId);
    showDone(res.message, () => poll(true));
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

/* ============================================================
   SERVE ITEMS CHECKLIST MODAL (PARTIAL OR FULL SERVE)
   ============================================================ */
function openServeChecklistModal(orderId) {
  const o = state.orders.find(x => x.OrderID === orderId);
  if (!o) return;
  $('serveCheckOrderId').value = o.OrderID;
  $('serveCheckOrderNum').textContent = o.OrderNumber;
  $('serveCheckTable').textContent = o.TableNumber || 'Takeout';

  const items = o.items || [];
  const container = $('serveChecklistContainer');
  if (!items.length) {
    container.innerHTML = '<div class="text-muted small p-2">No items found for this order.</div>';
  } else {
    container.innerHTML = items.map(it => {
      const totalQty = Number(it.Quantity || it.Qty || 1);
      const prevServed = getServedItemQty(it);
      const defaultServe = prevServed > 0 ? prevServed : totalQty;
      const isChecked = defaultServe >= totalQty - 0.0001;
      const stepVal = Number.isInteger(totalQty) ? 1 : 0.05;
      return `
        <div class="list-group-item d-flex justify-content-between align-items-center gap-2 py-2">
          <div class="form-check mb-0 flex-grow-1">
            <input class="form-check-input serve-item-chk" type="checkbox" id="chkServe_${it.OrderItemID}"
                   data-item-id="${it.OrderItemID}" data-total="${totalQty}" ${isChecked ? 'checked' : ''}
                   onchange="onServeChecklistToggle('${it.OrderItemID}')">
            <label class="form-check-label fw-semibold" for="chkServe_${it.OrderItemID}">
              ${escapeHtml(it.ItemNameSnapshot || it.ItemName)}
              <div class="small text-muted fw-normal">Ordered: <strong>${totalQty}</strong></div>
            </label>
          </div>
          <div style="width: 115px;">
            <label class="form-label mb-0 text-muted" style="font-size:0.7rem;">Served Qty</label>
            <input type="number" step="${stepVal}" min="0" max="${totalQty}"
                   class="form-control form-control-sm fw-bold text-center serve-item-qty"
                   id="qtyServe_${it.OrderItemID}" data-item-id="${it.OrderItemID}" data-total="${totalQty}"
                   value="${defaultServe}" oninput="onServeChecklistQtyInput('${it.OrderItemID}')">
          </div>
        </div>`;
    }).join('');
  }
  updateServeChecklistStatusNote();
  showModal('serveChecklistModal');
}

function onServeChecklistToggle(itemId) {
  const chk = $(`chkServe_${itemId}`);
  const inp = $(`qtyServe_${itemId}`);
  if (!chk || !inp) return;
  const total = parseFloat(chk.dataset.total) || 1;
  inp.value = chk.checked ? total : 0;
  updateServeChecklistStatusNote();
}

function onServeChecklistQtyInput(itemId) {
  const chk = $(`chkServe_${itemId}`);
  const inp = $(`qtyServe_${itemId}`);
  if (!chk || !inp) return;
  const total = parseFloat(inp.dataset.total) || 1;
  let val = parseFloat(inp.value);
  if (isNaN(val) || val < 0) val = 0;
  if (val > total) { val = total; inp.value = total; }
  chk.checked = (val >= total - 0.0001);
  updateServeChecklistStatusNote();
}

function toggleAllServeChecklist(checkAll) {
  document.querySelectorAll('.serve-item-chk').forEach(chk => {
    const itemId = chk.dataset.itemId;
    const total = parseFloat(chk.dataset.total) || 1;
    chk.checked = checkAll;
    const inp = $(`qtyServe_${itemId}`);
    if (inp) inp.value = checkAll ? total : 0;
  });
  updateServeChecklistStatusNote();
}

function updateServeChecklistStatusNote() {
  const noteEl = $('serveChecklistStatusNote');
  if (!noteEl) return;
  const inputs = Array.from(document.querySelectorAll('.serve-item-qty'));
  if (!inputs.length) {
    noteEl.className = 'alert alert-success small py-2 mb-3';
    noteEl.innerHTML = '<i class="fa-solid fa-circle-check me-1"></i>Order will be marked <strong>SERVED</strong>.';
    return;
  }
  let allFull = true;
  let totalOrdered = 0;
  let totalServed = 0;
  inputs.forEach(inp => {
    const tot = parseFloat(inp.dataset.total) || 0;
    const srv = Math.min(tot, Math.max(0, parseFloat(inp.value) || 0));
    totalOrdered += tot;
    totalServed += srv;
    if (srv < tot - 0.0001) allFull = false;
  });
  if (allFull) {
    noteEl.className = 'alert alert-success small py-2 mb-3';
    noteEl.innerHTML = `<i class="fa-solid fa-circle-check me-1"></i>All items (${totalServed}/${totalOrdered}) served &rarr; Status becomes <strong>SERVED</strong>.`;
  } else {
    noteEl.className = 'alert alert-warning small py-2 mb-3';
    noteEl.innerHTML = `<i class="fa-solid fa-clock me-1"></i>Partial serve (${totalServed}/${totalOrdered}) &rarr; Order remains in <strong>PREPARING</strong> until all items are served.`;
  }
}

function submitServeChecklist() {
  const orderId = $('serveCheckOrderId').value;
  if (!orderId) return;
  const itemUpdates = Array.from(document.querySelectorAll('.serve-item-qty')).map(inp => {
    const total = parseFloat(inp.dataset.total) || 0;
    const servedQty = Math.min(total, Math.max(0, parseFloat(inp.value) || 0));
    return { orderItemId: inp.dataset.itemId, servedQty };
  });
  hideModal('serveChecklistModal');
  transitionOrder(orderId, 'SERVE', { itemUpdates });
}

async function cleanTable(tableId) {
  if (!(await posConfirm('Mark this table Available & clean?', 'Clean Table'))) return;
  const t = state.tables.find(x => x.TableID === tableId);
  if (t) { t.Status = 'Available'; t.CurrentOrderID = null; t.ReservedFor = null; }
  renderWaiterView();
  callServerT(10000, 'cleanTable', state.token, tableId).then(r => { toast(r.message, 'success'); poll(true); }).catch(e => { toast(e.message, 'danger'); poll(true); });
}

/* ============================================================
   NEW ORDER MODAL & OFFLINE-FIRST SUBMISSION
   ============================================================ */
function openOrderModal(preselectTableId) {
  state.cart = [];
  state.activeCategoryFilter = 'ALL';
  $('menuSearch').value = '';
  const availTables = state.tables.filter(t => ['Available', 'Reserved'].includes(t.Status) || t.TableID === preselectTableId);
  $('cartTableSelect').innerHTML = availTables.map(t => `<option value="${t.TableID}" ${t.TableID === preselectTableId ? 'selected' : ''}>${escapeHtml(t.TableNumber)} (${t.Capacity} seats${t.Status === 'Reserved' ? ' - Reserved' : ''})</option>`).join('')
    + '<option value="">Takeout / Walk-In</option>';
  renderCategoryTabs();
  renderPosMenu();
  renderCart();
  showModal('orderModal');
}

function renderCategoryTabs() {
  const container = $('posCategoryTabs');
  if (!container) return;
  const active = state.activeCategoryFilter || 'ALL';
  const cats = [{ CategoryID: 'ALL', CategoryName: 'All Items' }, ...state.categories];
  container.innerHTML = cats.map(c => {
    const isSel = String(c.CategoryID) === String(active);
    return `<button type="button" class="btn btn-sm ${isSel ? 'btn-warning fw-bold text-dark' : 'btn-outline-secondary bg-white'} text-nowrap px-3"
              onclick="selectPosCategory('${escapeHtml(c.CategoryID)}')">
              ${escapeHtml(c.CategoryName)}
            </button>`;
  }).join('');
}

function selectPosCategory(catId) {
  state.activeCategoryFilter = catId;
  renderCategoryTabs();
  renderPosMenu();
}

const onMenuSearch = debounce(renderPosMenu, 120);

function renderPosMenu() {
  const q = ($('menuSearch').value || '').toLowerCase();
  const catFilter = state.activeCategoryFilter || 'ALL';
  const c = curr();
  const items = state.menu.filter(m => {
    if (m.Available === false) return false;
    if (catFilter !== 'ALL' && String(m.CategoryID) !== String(catFilter)) return false;
    if (q && !(m.ItemName || '').toLowerCase().includes(q)) return false;
    return true;
  });

  setHtml($('posMenuGrid'), items.length ? items.map(m => {
    const price = resolveMenuPrice(m);
    const uom = resolveMenuUom(m);
    const imgSrc = sanitizeImageUrl(m.ImageURL);
    return `
      <div class="col-6 col-sm-4 col-md-3">
        <div class="card pos-menu-item-card h-100 border shadow-sm overflow-hidden" onclick="addToCart('${m.MenuItemID}')">
          <img src="${escapeHtml(imgSrc)}" onerror="this.onerror=null;this.src='${FOOD_PLACEHOLDER}';" class="pos-menu-item-img border-bottom" alt="${escapeHtml(m.ItemName)}">
          <div class="p-2 d-flex flex-column flex-grow-1">
            <div class="fw-bold text-dark lh-sm mb-1" style="font-size:0.85rem;">${escapeHtml(m.ItemName)}</div>
            <div class="mt-auto d-flex justify-content-between align-items-center pt-1">
              <span class="text-danger fw-bold small">${c}${price.toFixed(2)}<span class="text-muted fw-normal">/${escapeHtml(uom)}</span></span>
              <span class="badge bg-warning text-dark"><i class="fa-solid fa-plus"></i></span>
            </div>
          </div>
        </div>
      </div>`;
  }).join('') : '<div class="col-12 text-center text-muted py-5">No menu items found in this category.</div>');
}

function addToCart(menuItemId) {
  const m = state.menuById[menuItemId];
  if (!m) return;
  const price = resolveMenuPrice(m);
  const uom = resolveMenuUom(m);
  const ex = state.cart.find(i => i.menuItemId === menuItemId && !i.isCustom);
  if (ex) {
    ex.quantity = Number((ex.quantity + (uom === 'Kg' ? 0.5 : 1)).toFixed(3));
  } else {
    state.cart.push({ menuItemId, itemName: m.ItemName, price, uom, quantity: 1, station: m.Station || 'Kitchen' });
  }
  renderCart();
}

function openCustomOtherItemModal() {
  if ($('customItemCurrLabel')) $('customItemCurrLabel').textContent = curr();
  if ($('customItemName')) $('customItemName').value = '';
  if ($('customItemPrice')) $('customItemPrice').value = '';
  if ($('customItemQty')) $('customItemQty').value = '1';

  const uomSel = $('customItemUom');
  if (uomSel) {
    uomSel.innerHTML = getAllUoms().map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('');
  }
  const stSel = $('customItemStation');
  if (stSel) {
    stSel.innerHTML = getAllStations().map(st => `<option value="${escapeHtml(st)}">${escapeHtml(st)}</option>`).join('');
  }

  showModal('customOtherItemModal');
  setTimeout(() => {
    const backdrops = document.querySelectorAll('.modal-backdrop');
    if (backdrops.length > 1) {
      backdrops[backdrops.length - 1].style.zIndex = '2240';
    }
    if ($('customItemName')) $('customItemName').focus();
  }, 180);
}

async function submitCustomOtherItem(e) {
  e.preventDefault();
  const itemName = ($('customItemName')?.value || '').trim();
  const price = parseFloat($('customItemPrice')?.value);
  const qty = parseFloat($('customItemQty')?.value);
  const uom = normalizeUomLabel($('customItemUom')?.value || 'Pcs');
  const station = ($('customItemStation')?.value || 'Kitchen').trim();

  if (!itemName) return toast('Please enter a product or item name.', 'warning');
  if (isNaN(price) || price < 0) return toast('Please enter a valid unit price.', 'warning');
  if (isNaN(qty) || qty <= 0) return toast('Please enter a valid quantity.', 'warning');

  const approver = await verifyManagerOrAdminPin(`add custom item "${itemName}" (${curr()}${price.toFixed(2)})`);
  if (!approver) return;

  state.cart.push({
    menuItemId: 'custom-' + uuid(),
    isCustom: true,
    itemName: `${itemName} [Auth: ${approver.FullName}]`,
    price: Number(price.toFixed(2)),
    uom,
    quantity: Number(qty.toFixed(3)),
    station
  });

  hideModal('customOtherItemModal');
  renderCart();
  toast(`Custom item "${itemName}" added (Approved by ${approver.FullName}).`, 'success');
}

function updateCartQty(idx, delta) {
  const item = state.cart[idx];
  if (!item) return;
  const step = item.uom === 'Kg' ? (delta > 0 ? 0.25 : -0.25) : delta;
  item.quantity = Number((item.quantity + step).toFixed(3));
  if (item.quantity <= 0) state.cart.splice(idx, 1);
  renderCart();
}

function setCartExactQty(idx, rawVal) {
  const item = state.cart[idx];
  if (!item) return;
  const val = parseFloat(rawVal);
  if (isNaN(val) || val <= 0) {
    state.cart.splice(idx, 1);
  } else {
    item.quantity = Number(val.toFixed(3));
  }
  renderCart();
}

function renderCart() {
  const c = curr();
  let sub = 0;
  setHtml($('cartItemsList'), state.cart.length ? state.cart.map((i, idx) => {
    const lineTotal = i.price * i.quantity;
    sub += lineTotal;
    const isKg = i.uom === 'Kg';
    return `<div class="d-flex justify-content-between align-items-center border-bottom py-2 gap-1">
      <div class="flex-grow-1">
        <div class="fw-semibold small">${escapeHtml(i.itemName)} <span class="badge bg-light text-dark border">${escapeHtml(i.uom || 'Pcs')}</span></div>
        <div class="text-muted small">${c}${i.price.toFixed(2)}/${escapeHtml(i.uom || 'Pcs')} &times; ${i.quantity} = <strong class="text-dark">${c}${lineTotal.toFixed(2)}</strong></div>
      </div>
      <div class="d-flex align-items-center gap-1">
        <button type="button" class="btn btn-sm btn-outline-secondary px-2" onclick="updateCartQty(${idx},-1)">-</button>
        ${isKg
          ? `<input type="number" step="0.05" min="0.05" class="form-control form-control-sm text-center fw-bold px-1" style="width:62px;" value="${i.quantity}" onchange="setCartExactQty(${idx}, this.value)">`
          : `<span class="fw-bold px-1">${i.quantity}</span>`
        }
        <button type="button" class="btn btn-sm btn-outline-secondary px-2" onclick="updateCartQty(${idx},1)">+</button>
      </div>
    </div>`;
  }).join('') : '<div class="text-muted text-center py-4 small">Tap items on the left to add</div>');
  $('cartSubtotal').textContent = c + sub.toFixed(2);
}

async function submitOrder() {
  if (state.submitting) return;
  if (!state.cart.length) { toast('Cart is empty.', 'warning'); return; }
  state.submitting = true;

  try {
    const tableId = $('cartTableSelect').value;
    const tableObj = state.tables.find(t => t.TableID === tableId);
    const items = state.cart.map(i => ({ ...i, orderItemId: uuid() }));
    const subtotal = items.reduce((s, i) => s + i.price * i.quantity, 0);
    const clientId = uuid();
    const offlineOrderNumber = 'ORD-' + Date.now().toString().slice(-6);
    const nowIso = new Date().toISOString();

    const localOrder = {
      OrderID: clientId, OrderNumber: offlineOrderNumber, TableID: tableId || '',
      TableNumber: tableObj ? tableObj.TableNumber : 'Takeout',
      CustomerName: 'Walk-In Customer',
      WaiterID: state.user.userId, WaiterName: state.user.fullName,
      Subtotal: subtotal, Tax: 0, ServiceCharge: 0, GrandTotal: subtotal,
      OrderStatus: 'PENDING_COUNTER', PaymentStatus: 'UNPAID', CreatedAt: nowIso,
      _local: true, _createdAt: Date.now(),
      items: items.map(i => {
        const snapName = (i.uom === 'Kg' && !/\(\s*kg\s*\)/i.test(i.itemName)) ? `${i.itemName} (Kg)` : i.itemName;
        return { OrderItemID: i.orderItemId, ItemNameSnapshot: snapName, Quantity: i.quantity, UnitPriceSnapshot: i.price, Status: 'PENDING' };
      })
    };
    state.orders.push(localOrder);
    if (tableObj) { tableObj.Status = 'Waiting for Counter Confirmation'; tableObj.CurrentOrderID = clientId; }

    state.cart = [];
    hideModal('orderModal');
    if (state.currentView === 'waiter') renderWaiterView();
    if (state.currentView === 'counter') renderCounterView();

    const payload = {
      clientId, offlineOrderNumber, createdAt: nowIso, tableId,
      tableNumber: tableObj ? tableObj.TableNumber : 'Takeout',
      customerName: 'Walk-In Customer',
      waiterId: state.user.userId, waiterName: state.user.fullName,
      subtotal, items
    };

    const autoOpenPay = (targetOrdId) => {
      if (state.user && ['Admin', 'Manager', 'Supervisor', 'Counter'].includes(state.user.role)) {
        setTimeout(() => openPayModal(targetOrdId), 220);
      }
    };

    if (!navigator.onLine) {
      await enqueue({ type: 'createOrder', payload });
      toast('Saved offline — will sync automatically.', 'info');
      autoOpenPay(localOrder.OrderID);
      return;
    }

    try {
      const res = await callServerT(15000, 'createOrder', state.token, payload);
      if (res && res.success) {
        localOrder.OrderID = res.orderId;
        localOrder.OrderNumber = res.orderNumber;
        localOrder._local = false;
        if (tableObj) tableObj.CurrentOrderID = res.orderId;
        toast('Order sent to Counter (' + res.orderNumber + ')', 'success');
        poll(true);
        autoOpenPay(res.orderId);
      } else {
        throw new Error((res && res.message) || 'Failed to submit order');
      }
    } catch (err) {
      await enqueue({ type: 'createOrder', payload });
      toast('Network slow — queued for automatic sync.', 'warning');
      autoOpenPay(localOrder.OrderID);
    }
  } finally {
    state.submitting = false;
  }
}

/* ============================================================
   COUNTER VIEW, ORDER LIST TABLE, ITEM REFUND & PAYMENT
   ============================================================ */
function renderCounterView() {
  const c = curr();
  const pending = state.orders.filter(o => o.OrderStatus === 'PENDING_COUNTER');
  const active = state.orders.filter(o => KDS_STATUSES.includes(o.OrderStatus));
  const ready = state.orders.filter(o => o.OrderStatus === 'READY');

  setHtml($('counterStats'), `
    <div class="col-6 col-md-3"><div class="stat-card bg-warning"><h6>Awaiting Payment</h6><h3>${pending.length}</h3></div></div>
    <div class="col-6 col-md-3"><div class="stat-card bg-primary"><h6>In Kitchen</h6><h3>${active.length}</h3></div></div>
    <div class="col-6 col-md-3"><div class="stat-card bg-success"><h6>Ready to Serve</h6><h3>${ready.length}</h3></div></div>
    <div class="col-6 col-md-3"><div class="stat-card bg-secondary"><h6>Served Today</h6><h3>${state.stats.served || 0}</h3></div></div>`);

  const isList = state.counterView === 'list';
  if ($('btnCounterGrid')) $('btnCounterGrid').classList.toggle('active', !isList);
  if ($('btnCounterList')) $('btnCounterList').classList.toggle('active', isList);

  const visibleCounterTickets = state.orders.filter(o => !['COMPLETED', 'CANCELLED', 'VOIDED', 'SERVED'].includes(o.OrderStatus));

  if (!visibleCounterTickets.length) {
    setHtml($('counterQueue'), '<div class="col-12"><div class="card card-pos p-4 text-center text-muted">No pending tickets at counter</div></div>');
  } else if (isList) {
    setHtml($('counterQueue'), `
      <div class="col-12">
        <div class="card card-pos p-2">
          <div class="table-responsive">
            <table class="table table-sm table-hover align-middle mb-0">
              <thead>
                <tr>
                  <th>Order #</th>
                  <th>Table</th>
                  <th>Customer</th>
                  <th>Server</th>
                  <th>Items</th>
                  <th>Total</th>
                  <th>Status</th>
                  <th class="text-end">Action</th>
                </tr>
              </thead>
              <tbody>
                ${visibleCounterTickets.map(o => `
                  <tr>
                    <td><strong>${escapeHtml(o.OrderNumber)}</strong></td>
                    <td><span class="badge bg-dark">${escapeHtml(o.TableNumber || 'Takeout')}</span></td>
                    <td><strong>${escapeHtml(o.CustomerName || 'Walk-In')}</strong></td>
                    <td>${escapeHtml(o.WaiterName || '—')}</td>
                    <td class="small">${(o.items || []).map(i => `${formatOrderItemQtyLabel(i)} ${escapeHtml(i.ItemNameSnapshot || i.ItemName)}`).join(', ')}</td>
                    <td><strong class="text-danger">${c}${Number(o.GrandTotal || o.Subtotal || 0).toFixed(2)}</strong><br><span class="badge ${o.PaymentStatus === 'PAID' ? 'bg-success' : 'bg-danger'}">${o.PaymentStatus}</span></td>
                    <td><span class="badge bg-info text-dark">${escapeHtml(o.OrderStatus)}</span></td>
                    <td class="text-end text-nowrap">
                      ${o.PaymentStatus !== 'PAID' ? `<button class="btn btn-sm btn-success fw-bold me-1" onclick="openPayModal('${o.OrderID}')">Pay</button>` : ''}
                      <button class="btn btn-sm btn-outline-secondary me-1" onclick="openKitchenTicketModal('${o.OrderID}')" title="Print Kitchen Ticket"><i class="fa-solid fa-print"></i></button>
                      ${o.PaymentStatus === 'PAID' ? `<button class="btn btn-sm btn-outline-primary me-1" onclick="viewReceipt('${o.OrderID}')" title="Receipt"><i class="fa-solid fa-receipt"></i></button>` : ''}
                      ${isDashboardDisabled() ? `<button class="btn btn-sm btn-outline-success me-1" onclick="markCounterTicketServed('${o.OrderID}')" title="Served"><i class="fa-solid fa-bell-concierge"></i></button>` : ''}
                      ${o.OrderStatus === 'PENDING_COUNTER' ? `<button class="btn btn-sm btn-outline-danger" onclick="rejectOrder('${o.OrderID}')">Reject</button>` : ''}
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>`);
  } else {
    setHtml($('counterQueue'), visibleCounterTickets.map(o => `
      <div class="col-sm-6 col-md-4 col-xl-3">
        <div class="card card-pos p-2 h-100 border-top border-4 ${o.OrderStatus === 'PENDING_COUNTER' ? 'border-warning' : 'border-primary'}">
          <div class="d-flex justify-content-between align-items-center mb-1">
            <strong class="fs-6 text-primary">${escapeHtml(o.OrderNumber)}</strong>
            <span class="badge bg-dark">${escapeHtml(o.TableNumber || 'Takeout')}</span>
          </div>
          <div class="text-muted mb-1" style="font-size:0.75rem;"><strong>${escapeHtml(o.CustomerName || 'Walk-In')}</strong> &bull; ${escapeHtml(o.WaiterName || '—')}</div>
          <div class="border-top border-bottom py-1 my-1 lh-sm flex-grow-1" style="font-size:0.78rem;">
            ${(o.items || []).map(i => `<div class="d-flex justify-content-between gap-2"><span>${formatOrderItemQtyLabel(i)} ${escapeHtml(i.ItemNameSnapshot || i.ItemName)}</span><span class="text-nowrap">${c}${(Number(i.UnitPriceSnapshot || i.UnitPrice || 0) * Number(i.Quantity || i.Qty || 1)).toFixed(2)}</span></div>`).join('')}
          </div>
          <div class="d-flex justify-content-between align-items-center mb-2">
            <span class="badge ${o.PaymentStatus === 'PAID' ? 'bg-success' : 'bg-danger'}">${o.PaymentStatus}</span>
            <strong class="fs-6 text-danger">${c}${Number(o.GrandTotal || o.Subtotal || 0).toFixed(2)}</strong>
          </div>
          <div class="d-flex gap-1">
            ${o.PaymentStatus !== 'PAID' ? `<button class="btn btn-sm btn-success flex-grow-1 fw-bold" onclick="openPayModal('${o.OrderID}')">Pay &amp; Confirm</button>` : ''}
            <button class="btn btn-sm btn-outline-secondary" onclick="openKitchenTicketModal('${o.OrderID}')" title="Print Kitchen Ticket"><i class="fa-solid fa-print"></i></button>
            ${o.PaymentStatus === 'PAID' ? `<button class="btn btn-sm btn-outline-primary" onclick="viewReceipt('${o.OrderID}')" title="Receipt"><i class="fa-solid fa-receipt"></i></button>` : ''}
            ${isDashboardDisabled() ? `<button class="btn btn-sm btn-outline-success" onclick="markCounterTicketServed('${o.OrderID}')" title="Served"><i class="fa-solid fa-bell-concierge"></i></button>` : ''}
            ${o.OrderStatus === 'PENDING_COUNTER' ? `<button class="btn btn-sm btn-outline-danger" onclick="rejectOrder('${o.OrderID}')">Reject</button>` : ''}
          </div>
        </div>
      </div>`).join(''));
  }

  renderCounterOrderListTable();
}

function renderCounterOrderListTable() {
  const tbody = $('counterOrdersTableBody');
  if (!tbody) return;
  const c = curr();
  const q = ($('counterOrderSearch')?.value || '').trim().toLowerCase();
  const payFilter = $('counterOrderPaymentFilter')?.value || 'ALL';
  const canEditRefund = isManagerOrAdmin();

  const list = state.orders
    .filter(o => !['COMPLETED', 'CANCELLED', 'VOIDED'].includes(o.OrderStatus))
    .filter(o => {
      if (payFilter === 'PAID' && o.PaymentStatus !== 'PAID') return false;
      if (payFilter === 'UNPAID' && o.PaymentStatus === 'PAID') return false;
      if (!q) return true;
      return String(o.OrderNumber || '').toLowerCase().includes(q)
        || String(o.TableNumber || '').toLowerCase().includes(q)
        || String(o.CustomerName || '').toLowerCase().includes(q);
    })
    .slice()
    .reverse();

  if ($('counterOrderListCount')) {
    $('counterOrderListCount').textContent = `${list.length} order${list.length === 1 ? '' : 's'}`;
  }

  setHtml(tbody, list.length ? list.map(o => `
      <tr>
        <td><strong>${escapeHtml(o.OrderNumber)}</strong></td>
        <td><strong>${escapeHtml(o.CustomerName || 'Walk-In')}</strong></td>
        <td class="small text-muted text-nowrap">${formatOrderDateTime(o.CreatedAt)}</td>
        <td><span class="badge bg-info text-dark">${escapeHtml(o.OrderStatus)}</span></td>
        <td><span class="badge ${o.PaymentStatus === 'PAID' ? 'bg-success' : 'bg-danger'}">${escapeHtml(o.PaymentStatus)}</span></td>
        <td class="text-end text-nowrap">
          <button class="btn btn-sm btn-outline-info me-1" onclick="viewCounterOrderDetails('${o.OrderID}')" title="View Order Details"><i class="fa-solid fa-eye"></i></button>
          ${o.PaymentStatus !== 'PAID' ? `<button class="btn btn-sm btn-success fw-bold me-1" onclick="openPayModal('${o.OrderID}')">Pay</button>` : ''}
          ${o.PaymentStatus === 'PAID' ? `<button class="btn btn-sm btn-outline-primary me-1" onclick="viewReceipt('${o.OrderID}')" title="Receipt"><i class="fa-solid fa-receipt"></i></button>` : ''}
          ${canEditRefund ? `<button class="btn btn-sm btn-warning fw-bold" onclick="openCounterEditOrderModal('${o.OrderID}')" title="Edit / Refund Items (Manager & Admin)"><i class="fa-solid fa-pen-to-square me-1"></i>Edit / Refund</button>` : ''}
        </td>
      </tr>`).join('') : '<tr><td colspan="6" class="text-center text-muted py-3">No matching orders found</td></tr>');
}

async function markCounterTicketServed(orderId) {
  const o = state.orders.find(x => x.OrderID === orderId);
  if (!o) return;
  await transitionOrder(orderId, 'SERVE');
  toast(`Order ${o.OrderNumber} marked as SERVED.`, 'success');
}

function viewCounterOrderDetails(orderId) {
  const o = state.orders.find(x => x.OrderID === orderId);
  if (!o) return;
  const c = curr();
  const branchObj = state.branches.find(b => b.BranchID === o.BranchID);
  const branchName = branchObj ? branchObj.BranchName : (state.settings.RESTAURANT_NAME || 'Branch');
  const items = o.items || [];
  const itemsHtml = items.length ? items.map(it => {
    const qty = Number(it.Quantity || it.Qty || 1);
    const up = Number(it.UnitPriceSnapshot || it.UnitPrice || 0);
    const lineTotal = up * qty;
    return `
      <tr>
        <td>
          <div class="fw-semibold">${escapeHtml(it.ItemNameSnapshot || it.ItemName)}</div>
          ${it.Notes ? `<div class="text-muted" style="font-size:0.75rem;">Note: ${escapeHtml(it.Notes)}</div>` : ''}
        </td>
        <td class="text-center">${formatOrderItemQtyLabel(it)}</td>
        <td class="text-end">${c}${up.toFixed(2)}</td>
        <td class="text-end fw-semibold">${c}${lineTotal.toFixed(2)}</td>
      </tr>`;
  }).join('') : '<tr><td colspan="4" class="text-center text-muted py-2">No items</td></tr>';

  const sub = Number(o.Subtotal || 0);
  const disc = Number(o.DiscountAmount || 0);
  const tax = Number(o.TaxAmount || 0);
  const srv = Number(o.ServiceChargeAmount || 0);
  const total = Number(o.GrandTotal || sub || 0);

  $('counterOrderDetailsTitle').textContent = `Order ${o.OrderNumber || ''}`;
  setHtml($('counterOrderDetailsBody'), `
    <div class="row g-2 small mb-3">
      <div class="col-6"><strong>Order #:</strong> ${escapeHtml(o.OrderNumber || '—')}</div>
      <div class="col-6"><strong>Table / Type:</strong> <span class="badge bg-dark">${escapeHtml(o.TableNumber || 'Takeout')}</span></div>
      <div class="col-6"><strong>Customer:</strong> ${escapeHtml(o.CustomerName || 'Walk-In')}</div>
      <div class="col-6"><strong>Server:</strong> ${escapeHtml(o.WaiterName || '—')}</div>
      <div class="col-6"><strong>Order Status:</strong> <span class="badge bg-info text-dark">${escapeHtml(o.OrderStatus || '—')}</span></div>
      <div class="col-6"><strong>Payment:</strong> <span class="badge ${o.PaymentStatus === 'PAID' ? 'bg-success' : 'bg-danger'}">${escapeHtml(o.PaymentStatus || 'UNPAID')}</span>${o.PaymentMethod ? ` (${escapeHtml(o.PaymentMethod)})` : ''}</div>
      <div class="col-6"><strong>Branch:</strong> ${escapeHtml(branchName)}</div>
      <div class="col-6"><strong>Time:</strong> ${formatOrderDateTime(o.CreatedAt)}</div>
      ${o.Notes ? `<div class="col-12"><strong>Notes:</strong> ${escapeHtml(o.Notes)}</div>` : ''}
    </div>
    <div class="table-responsive border rounded mb-3">
      <table class="table table-sm mb-0 small align-middle">
        <thead class="table-light">
          <tr>
            <th>Item</th>
            <th class="text-center">Qty</th>
            <th class="text-end">Price</th>
            <th class="text-end">Total</th>
          </tr>
        </thead>
        <tbody>${itemsHtml}</tbody>
      </table>
    </div>
    <div class="border-top pt-2 small">
      <div class="d-flex justify-content-between"><span>Subtotal</span><span>${c}${sub.toFixed(2)}</span></div>
      ${disc > 0 ? `<div class="d-flex justify-content-between text-success"><span>Discount${o.IsSeniorPwd ? ' (Senior/PWD)' : ''}</span><span>-${c}${disc.toFixed(2)}</span></div>` : ''}
      ${tax > 0 ? `<div class="d-flex justify-content-between"><span>Tax / VAT</span><span>${c}${tax.toFixed(2)}</span></div>` : ''}
      ${srv > 0 ? `<div class="d-flex justify-content-between"><span>Service Charge</span><span>${c}${srv.toFixed(2)}</span></div>` : ''}
      <div class="d-flex justify-content-between fw-bold fs-6 border-top mt-1 pt-1 text-danger">
        <span>Grand Total</span><span>${c}${total.toFixed(2)}</span>
      </div>
    </div>`);
  bootstrap.Modal.getOrCreateInstance($('counterOrderDetailsModal')).show();
}

function openCounterEditOrderModal(orderId) {
  if (!isManagerOrAdmin()) {
    toast('Access denied: Only Managers and Admins can edit or refund counter orders.', 'danger');
    return;
  }
  const o = state.orders.find(x => x.OrderID === orderId);
  if (!o) return;
  const c = curr();
  $('editRefundOrderId').value = o.OrderID;
  $('editRefundOrderNum').textContent = o.OrderNumber;
  $('editRefundTable').textContent = o.TableNumber || 'Takeout';
  $('editRefundCustomer').textContent = o.CustomerName || 'Walk-In Customer';
  $('editRefundCurrentTotal').textContent = c + Number(o.GrandTotal || o.Subtotal || 0).toFixed(2);
  $('editRefundReason').value = '';
  $('editRefundStatusBadges').innerHTML = `
    <span class="badge bg-info text-dark">${escapeHtml(o.OrderStatus)}</span>
    <span class="badge ${o.PaymentStatus === 'PAID' ? 'bg-success' : 'bg-danger'} ms-1">${escapeHtml(o.PaymentStatus)}</span>`;

  const hybridInfo = parseHybridBreakdown(o);
  const hybridBox = $('editRefundHybridBox');
  if (hybridInfo && o.PaymentStatus === 'PAID' && hybridBox) {
    hybridBox.classList.remove('d-none');
    $('editRefundHybridBadge').textContent = o.PaymentMethod || 'Hybrid';
    $('editRefundHybridCashAmt').textContent = c + hybridInfo.cashNet.toFixed(2);
    $('editRefundHybridSecondLabel').textContent = `${hybridInfo.secondMethod} Paid`;
    $('editRefundHybridSecondAmt').textContent = c + hybridInfo.secondAmt.toFixed(2);

    const destSel = $('editRefundDestinationSelect');
    const opts = [];
    if (hybridInfo.cashNet > 0) opts.push(`<option value="Cash">Cash Drawer (Up to ${c}${hybridInfo.cashNet.toFixed(2)})</option>`);
    if (hybridInfo.secondAmt > 0) opts.push(`<option value="${escapeHtml(hybridInfo.secondMethod)}">${escapeHtml(hybridInfo.secondMethod)} Transfer (Up to ${c}${hybridInfo.secondAmt.toFixed(2)})</option>`);
    opts.push(`<option value="Split (Cash + ${escapeHtml(hybridInfo.secondMethod)})">Split (Cash first, then ${escapeHtml(hybridInfo.secondMethod)})</option>`);
    destSel.innerHTML = opts.join('');
    destSel.value = hybridInfo.cashNet > 0 ? 'Cash' : hybridInfo.secondMethod;
  } else if (hybridBox) {
    hybridBox.classList.add('d-none');
  }

  const items = o.items || [];
  const tbody = $('editRefundItemsBody');
  tbody.innerHTML = items.length ? items.map(it => {
    const qty = Number(it.Quantity || it.Qty || 1);
    const up = Number(it.UnitPriceSnapshot || it.UnitPrice || 0);
    const stepVal = Number.isInteger(qty) ? 1 : 0.05;
    return `
      <tr>
        <td class="fw-semibold">${escapeHtml(it.ItemNameSnapshot || it.ItemName)}</td>
        <td class="text-center fw-bold">${qty}</td>
        <td class="text-end">${c}${up.toFixed(2)}</td>
        <td class="text-center">
          <div class="input-group input-group-sm">
            <input type="number" step="${stepVal}" min="0" max="${qty}" value="0"
                   class="form-control text-center fw-bold refund-item-qty"
                   data-item-id="${it.OrderItemID}" data-max="${qty}" data-price="${up}"
                   oninput="recalcCounterRefundPreview()">
            <button type="button" class="btn btn-outline-danger" onclick="setFullItemRefundQty('${it.OrderItemID}', ${qty})" title="Refund All">All</button>
          </div>
        </td>
        <td class="text-end fw-bold text-danger" id="refundLine_${it.OrderItemID}">${c}0.00</td>
      </tr>`;
  }).join('') : '<tr><td colspan="5" class="text-center text-muted py-3">No items found on this order.</td></tr>';

  recalcCounterRefundPreview();
  showModal('counterEditOrderModal');
}

function setFullItemRefundQty(itemId, maxQty) {
  const inp = document.querySelector(`.refund-item-qty[data-item-id="${itemId}"]`);
  if (!inp) return;
  inp.value = maxQty;
  recalcCounterRefundPreview();
}

function recalcCounterRefundPreview() {
  const orderId = $('editRefundOrderId')?.value;
  const o = state.orders.find(x => x.OrderID === orderId);
  if (!o) return;
  const c = curr();
  let remainingSub = 0;

  document.querySelectorAll('.refund-item-qty').forEach(inp => {
    const maxQ = parseFloat(inp.dataset.max) || 0;
    const price = parseFloat(inp.dataset.price) || 0;
    let rQ = parseFloat(inp.value);
    if (isNaN(rQ) || rQ < 0) rQ = 0;
    if (rQ > maxQ) { rQ = maxQ; inp.value = maxQ; }
    const lineRefund = rQ * price;
    remainingSub += (maxQ - rQ) * price;
    const lineEl = $(`refundLine_${inp.dataset.itemId}`);
    if (lineEl) lineEl.textContent = c + lineRefund.toFixed(2);
  });

  const isSeniorPwd = o.DiscountType === 'Senior/PWD';
  const oldSub = Number(o.Subtotal || 0);
  const manualPct = (!isSeniorPwd && oldSub > 0 && Number(o.Discount || 0) > 0)
    ? Math.min(50, (Number(o.Discount || 0) / oldSub) * 100)
    : 0;
  const newTotals = remainingSub > 0 ? computeTotals(remainingSub, isSeniorPwd, manualPct) : { total: 0 };
  const oldGrand = Number(o.GrandTotal || o.Subtotal || 0);
  const actualRefund = Math.max(0, oldGrand - newTotals.total);

  if ($('editRefundAmountPreview')) $('editRefundAmountPreview').textContent = c + actualRefund.toFixed(2);
  if ($('editRefundNewTotalPreview')) $('editRefundNewTotalPreview').textContent = c + newTotals.total.toFixed(2);

  const hybridInfo = parseHybridBreakdown(o);
  const splitNoteEl = $('editRefundSplitNote');
  if (hybridInfo && o.PaymentStatus === 'PAID' && splitNoteEl) {
    const dest = $('editRefundDestinationSelect')?.value || 'Cash';
    if (actualRefund <= 0) {
      splitNoteEl.textContent = 'Select item quantities above to preview how the refund will be returned.';
    } else if (dest === 'Cash' && actualRefund > hybridInfo.cashNet + 0.009) {
      const overflow = actualRefund - hybridInfo.cashNet;
      splitNoteEl.innerHTML = `<span class="text-danger fw-semibold">Refund exceeds Cash paid (${c}${hybridInfo.cashNet.toFixed(2)}). Please choose ${escapeHtml(hybridInfo.secondMethod)} or Split (${c}${hybridInfo.cashNet.toFixed(2)} Cash + ${c}${overflow.toFixed(2)} ${escapeHtml(hybridInfo.secondMethod)}).</span>`;
    } else if (dest === hybridInfo.secondMethod && actualRefund > hybridInfo.secondAmt + 0.009) {
      const overflow = actualRefund - hybridInfo.secondAmt;
      splitNoteEl.innerHTML = `<span class="text-danger fw-semibold">Refund exceeds ${escapeHtml(hybridInfo.secondMethod)} paid (${c}${hybridInfo.secondAmt.toFixed(2)}). Please choose Cash or Split (${c}${overflow.toFixed(2)} Cash + ${c}${hybridInfo.secondAmt.toFixed(2)} ${escapeHtml(hybridInfo.secondMethod)}).</span>`;
    } else if (dest.startsWith('Split')) {
      const fromCash = Math.min(hybridInfo.cashNet, actualRefund);
      const fromSecond = Math.max(0, actualRefund - fromCash);
      splitNoteEl.innerHTML = `<strong>Refund Breakdown:</strong> ${c}${fromCash.toFixed(2)} from Cash Drawer + ${c}${fromSecond.toFixed(2)} via ${escapeHtml(hybridInfo.secondMethod)}.`;
    } else {
      splitNoteEl.innerHTML = `<strong>Refund Breakdown:</strong> ${c}${actualRefund.toFixed(2)} returned via <strong>${escapeHtml(dest)}</strong>.`;
    }
  }
}

async function submitCounterItemRefund() {
  if (!isManagerOrAdmin()) return;
  const orderId = $('editRefundOrderId').value;
  const o = state.orders.find(x => x.OrderID === orderId);
  const reason = ($('editRefundReason').value || '').trim();
  if (!reason) {
    toast('Please enter a refund / edit reason.', 'warning');
    $('editRefundReason').focus();
    return;
  }

  const refunds = [];
  let totalRefundQty = 0;
  document.querySelectorAll('.refund-item-qty').forEach(inp => {
    const rQ = parseFloat(inp.value) || 0;
    if (rQ > 0) {
      totalRefundQty += rQ;
      refunds.push({ orderItemId: inp.dataset.itemId, refundQty: rQ });
    }
  });

  if (totalRefundQty <= 0) {
    toast('Enter at least 1 item quantity to refund.', 'warning');
    return;
  }

  let refundDestination = '';
  const hybridInfo = o ? parseHybridBreakdown(o) : null;
  if (hybridInfo && o.PaymentStatus === 'PAID') {
    const dest = $('editRefundDestinationSelect')?.value || 'Cash';
    const refundAmt = parseFloat(($('editRefundAmountPreview')?.textContent || '0').replace(/[^\d.-]/g, '')) || 0;
    if (dest === 'Cash' && refundAmt > hybridInfo.cashNet + 0.01) {
      toast(`Refund (${curr()}${refundAmt.toFixed(2)}) exceeds Cash paid (${curr()}${hybridInfo.cashNet.toFixed(2)}). Select ${hybridInfo.secondMethod} or Split.`, 'warning');
      return;
    }
    if (dest === hybridInfo.secondMethod && refundAmt > hybridInfo.secondAmt + 0.01) {
      toast(`Refund (${curr()}${refundAmt.toFixed(2)}) exceeds ${hybridInfo.secondMethod} paid (${curr()}${hybridInfo.secondAmt.toFixed(2)}). Select Cash or Split.`, 'warning');
      return;
    }
    refundDestination = dest;
  }

  const approver = await verifyManagerOrAdminPin(`refund items on order ${o ? o.OrderNumber : ''}`);
  if (!approver) return;

  hideModal('counterEditOrderModal');
  showLoading('Processing item refund…');
  try {
    const res = await callServerT(15000, 'refundOrderItems', state.token, {
      orderId,
      refunds,
      reason,
      fullVoid: false,
      refundDestination,
      approverName: `${approver.FullName} (${approver.Role})`
    });
    showDone(res.message || 'Item refund processed!', () => poll(true));
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function submitFullOrderRefund() {
  if (!isManagerOrAdmin()) return;
  const orderId = $('editRefundOrderId').value;
  const o = state.orders.find(x => x.OrderID === orderId);
  const reason = ($('editRefundReason').value || '').trim();
  if (!reason) {
    toast('Please enter a reason before voiding the entire order.', 'warning');
    $('editRefundReason').focus();
    return;
  }
  if (!(await posConfirm('Void this entire order and mark it refunded/cancelled?', 'Void Entire Order'))) return;

  let refundDestination = '';
  const hybridInfo = o ? parseHybridBreakdown(o) : null;
  if (hybridInfo && o.PaymentStatus === 'PAID') {
    refundDestination = `Split (${curr()}${hybridInfo.cashNet.toFixed(2)} Cash + ${curr()}${hybridInfo.secondAmt.toFixed(2)} ${hybridInfo.secondMethod})`;
  }

  const approver = await verifyManagerOrAdminPin(`void entire order ${o ? o.OrderNumber : ''}`);
  if (!approver) return;

  hideModal('counterEditOrderModal');
  showLoading('Voiding order…');
  try {
    const res = await callServerT(15000, 'refundOrderItems', state.token, {
      orderId,
      refunds: [],
      reason,
      fullVoid: true,
      refundDestination,
      approverName: `${approver.FullName} (${approver.Role})`
    });
    showDone(res.message || 'Order voided!', () => poll(true));
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function rejectOrder(orderId) {
  const reason = await posPrompt('Reason for rejecting order:', 'Out of stock', 'Reject Order');
  if (!reason) return;
  transitionOrder(orderId, 'REJECT_COUNTER', { reason });
}

function isTaxEnabled() { return state.settings.ENABLE_TAX !== 'false'; }
function isServiceChargeEnabled() { return state.settings.ENABLE_SERVICE_CHARGE !== 'false'; }
function isVatInclusive() { return state.settings.VAT_INCLUSIVE !== 'false'; }
function isKdsDisabled() { return state.settings.DISABLE_KDS === 'true'; }
function isDashboardDisabled() { return state.settings.DISABLE_DASHBOARD === 'true'; }
function isManualClosePos() { return state.settings.MANUAL_CLOSE_POS !== 'false'; }

function onToggleManualClosePos(cb) {
  if ($('cfgManualClosePosHelp')) {
    $('cfgManualClosePosHelp').textContent = cb.checked
      ? 'Manual mode ON: You close the POS and archive Z-Reading manually in End of Day.'
      : 'Auto-Close ON: POS automatically closes & archives Z-Reading at 12:00 Midnight.';
  }
}

async function onToggleDisableKds(cb) {
  if (!cb.checked) return;
  const approver = await verifyManagerOrAdminPin('Disable Kitchen Display System');
  if (!approver) {
    cb.checked = false;
    return;
  }
  toast(`Disable Kitchen Display System authorized by ${approver.FullName}. Click Save Settings to apply.`, 'info');
}

async function onToggleDisableDashboard(cb) {
  if (!cb.checked) return;
  const approver = await verifyManagerOrAdminPin('Disable Dashboard');
  if (!approver) {
    cb.checked = false;
    return;
  }
  toast(`Disable Dashboard authorized by ${approver.FullName}. Click Save Settings to apply.`, 'info');
}

function computeTotals(sub, isSeniorPwd = false, manualDiscPct = 0) {
  const taxRate = isTaxEnabled() ? (parseFloat(state.settings.TAX_RATE) || 0) : 0;
  const srvRate = isServiceChargeEnabled() ? (parseFloat(state.settings.SERVICE_CHARGE_RATE) || 0) : 0;
  const inclusive = isVatInclusive();

  let lessVat = 0;
  let disc = 0;
  let vatableSales = 0;
  let vatExemptSales = 0;
  let tax = 0;
  let netAfterDiscAndVat = 0;

  if (isSeniorPwd) {
    const seniorPct = getSeniorPct();
    if (taxRate > 0 && inclusive) {
      const vatExemptBase = sub / (1 + taxRate / 100);
      lessVat = sub - vatExemptBase;
      disc = vatExemptBase * (seniorPct / 100);
      vatExemptSales = vatExemptBase - disc;
      netAfterDiscAndVat = vatExemptSales;
    } else {
      lessVat = 0;
      disc = sub * (seniorPct / 100);
      vatExemptSales = sub - disc;
      netAfterDiscAndVat = vatExemptSales;
    }
    tax = 0;
    vatableSales = 0;
  } else {
    const pct = Math.min(50, Math.max(0, Number(manualDiscPct) || 0));
    disc = sub * (pct / 100);
    const afterDisc = sub - disc;
    if (taxRate > 0) {
      if (inclusive) {
        vatableSales = afterDisc / (1 + taxRate / 100);
        tax = afterDisc - vatableSales;
        netAfterDiscAndVat = afterDisc;
      } else {
        vatableSales = afterDisc;
        tax = vatableSales * (taxRate / 100);
        netAfterDiscAndVat = vatableSales + tax;
      }
    } else {
      vatableSales = afterDisc;
      tax = 0;
      netAfterDiscAndVat = afterDisc;
    }
  }

  const srv = srvRate > 0 ? netAfterDiscAndVat * (srvRate / 100) : 0;
  const total = netAfterDiscAndVat + srv;

  return {
    subtotal: Number(sub.toFixed(2)),
    lessVat: Number(lessVat.toFixed(2)),
    discount: Number(disc.toFixed(2)),
    vatableSales: Number(vatableSales.toFixed(2)),
    vatExemptSales: Number(vatExemptSales.toFixed(2)),
    tax: Number(tax.toFixed(2)),
    srv: Number(srv.toFixed(2)),
    total: Number(total.toFixed(2)),
    taxRate,
    srvRate,
    inclusive,
    isSeniorPwd
  };
}

function openPayModal(orderId) {
  const o = state.orders.find(x => x.OrderID === orderId);
  if (!o) return;
  const sub = Number(o.Subtotal || 0);
  const seniorPct = getSeniorPct();
  if ($('paySeniorPctLabel')) $('paySeniorPctLabel').textContent = seniorPct;
  if ($('paySeniorPctHelp')) $('paySeniorPctHelp').textContent = seniorPct;
  $('payOrderId').value = orderId;
  $('payCustomerName').value = (o.CustomerName && o.CustomerName !== 'Walk-In Customer') ? o.CustomerName : '';
  $('paySeniorPwdToggle').checked = false;
  $('paySeniorPwdFields').classList.add('d-none');
  $('paySeniorPwdIdInput').value = '';
  $('payManualDiscountGroup').classList.remove('d-none');
  $('payDiscount').value = '0';
  $('payDiscountReason').value = '';
  if ($('payDiscountPinNotice')) $('payDiscountPinNotice').classList.add('d-none');
  $('payMethod').value = 'Cash';
  $('payMethodOther').value = '';
  $('payMethodOther').classList.add('d-none');
  $('payDeliveryToggle').checked = false;
  $('payDeliveryFields').classList.add('d-none');
  $('payDeliveryPlatform').value = 'Food Panda';
  $('payDeliveryOther').value = '';
  $('payDeliveryOther').classList.add('d-none');
  $('singleMethodPickerWrap').classList.remove('d-none');
  $('payHybridToggle').checked = false;
  $('singlePaymentFields').classList.remove('d-none');
  $('hybridPaymentFields').classList.add('d-none');
  $('payHybridCash').value = '';
  $('payHybridMethod').value = 'GCash';
  $('payHybridSecondAmt').value = '';
  $('payHybridMethodOther').value = '';
  $('payHybridMethodOther').classList.add('d-none');
  $('payHybridRef').value = '';
  $('payRef').value = '';
  window._payOrderSubtotal = sub;

  setPaymentMode('single');
  selectSinglePayMethod('Cash');
  selectDeliveryPlatform('Food Panda');

  recalcPaymentSummary();
  const totalDue = Number($('payDue').value || 0);
  $('payReceived').value = totalDue.toFixed(2);
  calcChange();
  showModal('paymentModal');
}

function setPaymentMode(mode) {
  const isHybrid = mode === 'hybrid';
  const isDelivery = mode === 'delivery';
  $('payHybridToggle').checked = isHybrid;
  $('payDeliveryToggle').checked = isDelivery;

  if ($('btnPayModeSingle')) $('btnPayModeSingle').classList.toggle('active', mode === 'single');
  if ($('btnPayModeHybrid')) $('btnPayModeHybrid').classList.toggle('active', isHybrid);
  if ($('btnPayModeDelivery')) $('btnPayModeDelivery').classList.toggle('active', isDelivery);

  if (isDelivery) {
    $('payDeliveryFields').classList.remove('d-none');
    $('singlePaymentFields').classList.remove('d-none');
    $('hybridPaymentFields').classList.add('d-none');
    $('singleMethodPickerWrap').classList.add('d-none');
    $('payMethodOther').classList.add('d-none');
  } else if (isHybrid) {
    $('payDeliveryFields').classList.add('d-none');
    $('singlePaymentFields').classList.add('d-none');
    $('hybridPaymentFields').classList.remove('d-none');
    $('singleMethodPickerWrap').classList.remove('d-none');
    const due = Number($('payDue').value || 0);
    $('payHybridCash').value = '';
    $('payHybridSecondAmt').value = due.toFixed(2);
    onHybridMethodChange();
    calcHybridChange();
  } else {
    $('payDeliveryFields').classList.add('d-none');
    $('singlePaymentFields').classList.remove('d-none');
    $('hybridPaymentFields').classList.add('d-none');
    $('singleMethodPickerWrap').classList.remove('d-none');
    onPaymentMethodChange();
  }
}

function selectSinglePayMethod(method) {
  $('payMethod').value = method;
  document.querySelectorAll('.pay-method-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.method === method);
  });
  onPaymentMethodChange();
}

function selectDeliveryPlatform(platform) {
  $('payDeliveryPlatform').value = platform;
  document.querySelectorAll('.delivery-pill').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.platform === platform);
  });
  onDeliveryPlatformChange();
}

function applyQuickCash(val) {
  const due = Number($('payDue').value || 0);
  if (val === 'exact') {
    $('payReceived').value = due.toFixed(2);
  } else {
    const cur = parseFloat($('payReceived').value) || 0;
    const isDefaultExact = Math.abs(cur - due) < 0.01;
    $('payReceived').value = (isDefaultExact ? Number(val) : (cur + Number(val))).toFixed(2);
  }
  calcChange();
}

function applyHybridQuickCash(val) {
  const cur = parseFloat($('payHybridCash').value) || 0;
  $('payHybridCash').value = (cur + Number(val)).toFixed(2);
  onHybridAmountInput('cash');
}

function fillHybridRemaining() {
  const due = Number($('payDue').value || 0);
  const cash = Math.max(0, parseFloat($('payHybridCash').value) || 0);
  const rem = Math.max(0, due - cash);
  $('payHybridSecondAmt').value = rem.toFixed(2);
  calcHybridChange();
}

function togglePayDeliveryUI() {
  const isDelivery = $('payDeliveryToggle').checked;
  setPaymentMode(isDelivery ? 'delivery' : 'single');
}

function onDeliveryPlatformChange() {
  const platform = $('payDeliveryPlatform').value;
  const otherInput = $('payDeliveryOther');
  if (platform === 'Others') {
    otherInput.classList.remove('d-none');
    otherInput.focus();
  } else {
    otherInput.classList.add('d-none');
    otherInput.value = '';
  }
}

function togglePaySeniorPwdUI() {
  const isSenior = $('paySeniorPwdToggle').checked;
  if (isSenior) {
    $('paySeniorPwdFields').classList.remove('d-none');
    $('payManualDiscountGroup').classList.add('d-none');
    $('payDiscount').value = '0';
    $('payDiscountReason').value = '';
    if ($('payDiscountPinNotice')) $('payDiscountPinNotice').classList.add('d-none');
  } else {
    $('paySeniorPwdFields').classList.add('d-none');
    $('paySeniorPwdIdInput').value = '';
    $('payManualDiscountGroup').classList.remove('d-none');
  }
  recalcPaymentSummary();
}

function onPaymentMethodChange() {
  const method = $('payMethod').value;
  const otherInput = $('payMethodOther');
  if (method === 'Other') {
    otherInput.classList.remove('d-none');
    otherInput.focus();
  } else {
    otherInput.classList.add('d-none');
    otherInput.value = '';
  }
}

function toggleHybridPaymentUI() {
  const isHybrid = $('payHybridToggle').checked;
  setPaymentMode(isHybrid ? 'hybrid' : 'single');
}

function onHybridMethodChange() {
  const m = $('payHybridMethod').value;
  const otherEl = $('payHybridMethodOther');
  if (m === 'Other') {
    otherEl.classList.remove('d-none');
    otherEl.focus();
  } else {
    otherEl.classList.add('d-none');
    otherEl.value = '';
  }
}

function onHybridAmountInput(changedField) {
  const due = Number($('payDue').value || 0);
  if (changedField === 'cash') {
    const cash = Math.max(0, parseFloat($('payHybridCash').value) || 0);
    const remaining = Math.max(0, due - cash);
    $('payHybridSecondAmt').value = remaining.toFixed(2);
  }
  calcHybridChange();
}

function calcHybridChange() {
  const due = Number($('payDue').value || 0);
  const cash = Math.max(0, parseFloat($('payHybridCash').value) || 0);
  const second = Math.max(0, parseFloat($('payHybridSecondAmt').value) || 0);
  const totalPaid = cash + second;
  const change = Math.max(0, totalPaid - due);
  $('payHybridTotalPaid').textContent = curr() + totalPaid.toFixed(2);
  $('payHybridChange').textContent = curr() + change.toFixed(2);
  if ($('payTopBannerChange')) $('payTopBannerChange').textContent = curr() + change.toFixed(2);
}

function recalcPaymentSummary() {
  const sub = Number(window._payOrderSubtotal || 0);
  const isSeniorPwd = $('paySeniorPwdToggle').checked;
  let pct = parseFloat($('payDiscount').value) || 0;
  if (pct > 50) { pct = 50; $('payDiscount').value = '50'; }
  if (pct < 0) { pct = 0; $('payDiscount').value = '0'; }

  if ($('payDiscountPinNotice')) {
    $('payDiscountPinNotice').classList.toggle('d-none', isSeniorPwd || pct <= 0);
  }

  const prevDue = Number($('payDue').value || 0);
  const prevRec = parseFloat($('payReceived').value);
  const wasExact = isNaN(prevRec) || Math.abs(prevRec - prevDue) < 0.01;

  const t = computeTotals(sub, isSeniorPwd, pct);
  window._lastPayTotals = t;
  const c = curr();

  $('paySubtotalDisplay').textContent = c + t.subtotal.toFixed(2);

  if (isSeniorPwd && t.lessVat > 0) {
    $('payLessVatPct').textContent = t.taxRate;
    $('payLessVatRowDisplay').classList.remove('d-none');
    $('payLessVatDisplay').textContent = '-' + c + t.lessVat.toFixed(2);
  } else {
    $('payLessVatRowDisplay').classList.add('d-none');
  }

  $('payDiscountAmtDisplay').textContent = '-' + c + t.discount.toFixed(2);

  if (isSeniorPwd) {
    $('payTaxRowDisplay').style.display = 'flex';
    $('payTaxRowDisplay').firstElementChild.textContent = 'VAT (Exempt):';
    $('payTaxDisplay').textContent = c + '0.00';
  } else if (t.taxRate > 0) {
    $('payTaxRowDisplay').style.display = 'flex';
    $('payTaxRowDisplay').firstElementChild.textContent = t.inclusive ? `Included VAT (${t.taxRate}%):` : `Add-On VAT (${t.taxRate}%):`;
    $('payTaxDisplay').textContent = c + t.tax.toFixed(2);
  } else {
    $('payTaxRowDisplay').style.display = 'none';
  }

  if (t.srvRate > 0) {
    $('payServiceRowDisplay').style.display = 'flex';
    $('payServiceRowDisplay').firstElementChild.textContent = `Service Charge (${t.srvRate}%):`;
    $('payServiceDisplay').textContent = c + t.srv.toFixed(2);
  } else {
    $('payServiceRowDisplay').style.display = 'none';
  }

  const vatInfoEl = $('payVatInfoDisplay');
  if (isSeniorPwd) {
    vatInfoEl.classList.remove('d-none');
    vatInfoEl.innerHTML = `<div class="d-flex justify-content-between"><span>VAT-Exempt Sales:</span><span>${c}${t.vatExemptSales.toFixed(2)}</span></div>`;
  } else if (t.taxRate > 0) {
    vatInfoEl.classList.remove('d-none');
    vatInfoEl.innerHTML = `<div class="d-flex justify-content-between"><span>VATable Sales:</span><span>${c}${t.vatableSales.toFixed(2)}</span></div>` +
      `<div class="d-flex justify-content-between"><span>VAT Amount (${t.taxRate}%):</span><span>${c}${t.tax.toFixed(2)}</span></div>`;
  } else {
    vatInfoEl.classList.add('d-none');
  }

  $('payGrandTotalDisplay').textContent = c + t.total.toFixed(2);
  if ($('payTopBannerDue')) $('payTopBannerDue').textContent = c + t.total.toFixed(2);
  $('payDue').value = t.total.toFixed(2);

  if ($('payHybridToggle').checked) {
    onHybridAmountInput('cash');
  } else {
    if (wasExact) $('payReceived').value = t.total.toFixed(2);
    calcChange();
  }
}

function calcChange() {
  const due = Number($('payDue').value || 0), rec = Number($('payReceived').value || 0);
  const chg = Math.max(0, rec - due);
  $('payChange').value = chg.toFixed(2);
  if ($('payTopBannerChange')) $('payTopBannerChange').textContent = curr() + chg.toFixed(2);
}

async function submitPayment() {
  const orderId = $('payOrderId').value;
  const due = Number($('payDue').value || 0);
  const customerName = $('payCustomerName').value.trim() || 'Walk-In Customer';
  const isSeniorPwd = $('paySeniorPwdToggle').checked;
  const seniorPwdId = $('paySeniorPwdIdInput').value.trim();
  const discountPct = isSeniorPwd ? getSeniorPct() : (parseFloat($('payDiscount').value) || 0);
  const discountReason = $('payDiscountReason').value.trim();
  const isDelivery = $('payDeliveryToggle').checked;
  const isHybrid = $('payHybridToggle').checked;

  if (isSeniorPwd && !seniorPwdId) {
    toast('Please enter the Senior Citizen or PWD ID number.', 'warning');
    $('paySeniorPwdIdInput').focus();
    return;
  }

  let discountApprover = '';
  if (!isSeniorPwd && discountPct > 0) {
    const approver = await verifyManagerOrAdminPin(`apply ${discountPct}% manual discount`);
    if (!approver) return;
    discountApprover = `${approver.FullName} (${approver.Role})`;
  }

  let paymentMethod = '';
  let deliveryPlatform = '';
  let amountReceived = 0;
  let changeAmount = 0;
  let referenceNumber = '';

  if (isDelivery) {
    const platSelect = $('payDeliveryPlatform').value;
    deliveryPlatform = platSelect === 'Others' ? $('payDeliveryOther').value.trim() : platSelect;
    if (!deliveryPlatform) {
      toast('Please enter the delivery platform name.', 'warning');
      $('payDeliveryOther').focus();
      return;
    }
    paymentMethod = 'Delivery';
    amountReceived = Number($('payReceived').value || due);
    if (amountReceived < due - 0.009) {
      toast('Amount received is less than total due.', 'warning');
      return;
    }
    changeAmount = Math.max(0, amountReceived - due);
    referenceNumber = $('payRef').value.trim();
  } else if (isHybrid) {
    const cashAmt = Math.max(0, parseFloat($('payHybridCash').value) || 0);
    const secondAmt = Math.max(0, parseFloat($('payHybridSecondAmt').value) || 0);
    const secondSel = $('payHybridMethod').value;
    const secondName = secondSel === 'Other' ? $('payHybridMethodOther').value.trim() : secondSel;
    if (!secondName) {
      toast('Please enter the second payment method name.', 'warning');
      $('payHybridMethodOther').focus();
      return;
    }
    if (cashAmt <= 0 || secondAmt <= 0) {
      toast('For Hybrid Payment, enter both Cash and Second Method amounts greater than 0.', 'warning');
      return;
    }
    amountReceived = Number((cashAmt + secondAmt).toFixed(2));
    if (amountReceived < due - 0.009) {
      toast('Combined hybrid amount is less than total due.', 'warning');
      return;
    }
    changeAmount = Math.max(0, Number((amountReceived - due).toFixed(2)));
    paymentMethod = `Hybrid (Cash + ${secondName})`;
    const refNote = $('payHybridRef').value.trim();
    referenceNumber = `Cash: ${cashAmt.toFixed(2)}, ${secondName}: ${secondAmt.toFixed(2)}${refNote ? ' | Ref: ' + refNote : ''}`;
  } else {
    const selectedMethod = $('payMethod').value;
    paymentMethod = selectedMethod === 'Other' ? $('payMethodOther').value.trim() : selectedMethod;
    if (!paymentMethod) {
      toast('Please specify the payment method name.', 'warning');
      $('payMethodOther').focus();
      return;
    }
    amountReceived = Number($('payReceived').value || 0);
    if (amountReceived < due - 0.009) {
      toast('Amount received is less than total due.', 'warning');
      return;
    }
    changeAmount = Math.max(0, amountReceived - due);
    referenceNumber = $('payRef').value.trim();
  }

  const computedTotals = window._lastPayTotals || computeTotals(window._payOrderSubtotal || due, isSeniorPwd, discountPct);
  const payload = {
    orderId,
    customerName,
    isSeniorPwd,
    seniorPwdId,
    discount: discountPct,
    discountReason,
    discountApprover,
    computedTotals,
    paymentMethod,
    deliveryPlatform,
    amountReceived,
    changeAmount,
    referenceNumber
  };

  hideModal('paymentModal');
  const o = state.orders.find(x => x.OrderID === orderId);
  if (o) {
    o.CustomerName = customerName;
    o.PaymentStatus = 'PAID';
    o.PaymentMethod = paymentMethod;
    o.DeliveryPlatform = deliveryPlatform;
    o.Subtotal = computedTotals.subtotal;
    o.LessVat = computedTotals.lessVat;
    o.Discount = computedTotals.discount;
    o.VatableSales = computedTotals.vatableSales;
    o.VatExemptSales = computedTotals.vatExemptSales;
    o.Tax = computedTotals.tax;
    o.ServiceCharge = computedTotals.srv;
    o.GrandTotal = computedTotals.total;
    if (o.OrderStatus === 'PENDING_COUNTER') {
      o.OrderStatus = isKdsDisabled() ? 'READY' : 'CONFIRMED_BY_COUNTER';
      if (o.TableID) {
        const tbl = state.tables.find(t => t.TableID === o.TableID);
        if (tbl) tbl.Status = isKdsDisabled() ? 'Ready to Serve' : 'Occupied';
      }
    }
  }
  state.localPayments[orderId] = { paymentMethod, ts: Date.now() };
  Store.set('localPayments', state.localPayments);
  renderCounterView();

  const queuedCreateIdx = state.queue.findIndex(q => q.type === 'createOrder' && q.payload && q.payload.clientId === orderId);
  if (!navigator.onLine || queuedCreateIdx !== -1) {
    await enqueue({ type: 'payment', payload });
    toast('Payment queued — will sync automatically!', 'info');
    return;
  }

  showLoading('Completing payment…');
  try {
    const res = await callServerT(15000, 'processPayment', state.token, payload);
    if (res && res.success) {
      delete state.localPayments[orderId];
      Store.set('localPayments', state.localPayments);
      showDone('Paid! Change: ' + curr() + Number(res.changeAmount || 0).toFixed(2), () => {
        poll(true);
        viewReceipt(orderId, !isKdsDisabled());
      });
    } else {
      throw new Error((res && res.message) || 'Payment error');
    }
  } catch (err) {
    hideLoading();
    await enqueue({ type: 'payment', payload });
    toast('Network slow — payment queued safely.', 'warning');
  }
}

/* ============================================================
   KITCHEN DISPLAY SYSTEM (KDS) & LIVE ETA TIMERS
   ============================================================ */
function renderKitchenView() {
  const kdsOrders = state.orders.filter(o => KDS_STATUSES.includes(o.OrderStatus));
  $('kdsPendingCount').textContent = kdsOrders.length;

  setHtml($('kdsGrid'), kdsOrders.length ? kdsOrders.map(o => {
    let actions = '';
    if (o.OrderStatus === 'CONFIRMED_BY_COUNTER') {
      actions = `<button class="btn btn-info text-white w-100 fw-bold mb-2" onclick="transitionOrder('${o.OrderID}','ACCEPT_KITCHEN')">Accept Order</button>
                 <button class="btn btn-outline-secondary btn-sm w-100" onclick="openKitchenTicketModal('${o.OrderID}')"><i class="fa-solid fa-print me-1"></i>Print Ticket</button>`;
    } else if (o.OrderStatus === 'ACCEPTED_BY_KITCHEN') {
      const savedMins = state.prepInputs[o.OrderID] || 15;
      actions = `<div class="input-group mb-2">
        <input type="number" class="form-control" id="prepMin_${o.OrderID}" value="${savedMins}" min="1" max="180" oninput="state.prepInputs['${o.OrderID}']=this.value">
        <span class="input-group-text">mins</span>
        <button class="btn btn-primary fw-bold" onclick="startPrep('${o.OrderID}')">Start Prep</button>
      </div>
      <button class="btn btn-outline-secondary btn-sm w-100" onclick="openKitchenTicketModal('${o.OrderID}')"><i class="fa-solid fa-print me-1"></i>Print Ticket</button>`;
    } else if (o.OrderStatus === 'PREPARING') {
      actions = `<button class="btn btn-success w-100 fw-bold mb-2" onclick="transitionOrder('${o.OrderID}','MARK_READY')">Mark Ready to Serve</button>
                 <button class="btn btn-outline-secondary btn-sm w-100" onclick="openKitchenTicketModal('${o.OrderID}')"><i class="fa-solid fa-print me-1"></i>Print Ticket</button>`;
    }

    return `<div class="col-md-6 col-lg-4">
      <div class="card card-pos kds-card ${o.OrderStatus} p-3 h-100">
        <div class="d-flex justify-content-between mb-1">
          <strong class="fs-5">${escapeHtml(o.OrderNumber)}</strong>
          <span class="badge bg-dark">${escapeHtml(o.TableNumber || 'Takeout')}</span>
        </div>
        <div class="small text-muted mb-2">Customer: <strong>${escapeHtml(o.CustomerName || 'Walk-In')}</strong></div>
        <div class="mb-2">
          <span class="badge bg-secondary">${escapeHtml(o.OrderStatus)}</span>
          ${o.OrderStatus === 'PREPARING' ? `<span class="ms-2 eta-countdown" data-eta="${escapeHtml(o.EstimatedCompletionTime)}">${formatEta(o.EstimatedCompletionTime)}</span>` : ''}
        </div>
        <ul class="list-group list-group-flush mb-3 flex-grow-1">
          ${(o.items || []).map(i => `<li class="list-group-item px-0 py-1 d-flex justify-content-between">
            <span><strong>${formatOrderItemQtyLabel(i)}</strong> ${escapeHtml(i.ItemNameSnapshot || i.ItemName)}</span>
            <span class="badge bg-light text-dark">${escapeHtml(i.Station || 'Kitchen')}</span>
          </li>`).join('')}
        </ul>
        ${actions}
      </div>
    </div>`;
  }).join('') : '<div class="col-12"><div class="card card-pos p-5 text-center text-muted">Kitchen queue is clear</div></div>');
}

function startPrep(orderId) {
  const inp = $(`prepMin_${orderId}`);
  const mins = inp ? (parseInt(inp.value, 10) || 15) : (state.prepInputs[orderId] || 15);
  delete state.prepInputs[orderId];
  transitionOrder(orderId, 'START_PREP', { prepMinutes: mins });
}

async function transitionOrder(orderId, action, params = {}) {
  const o = state.orders.find(x => x.OrderID === orderId);
  if (o) {
    if (action === 'ACCEPT_KITCHEN') o.OrderStatus = 'ACCEPTED_BY_KITCHEN';
    else if (action === 'START_PREP') {
      const m = parseInt(params.prepMinutes, 10) || 15;
      o.OrderStatus = 'PREPARING';
      o.EstimatedPreparationMinutes = m;
      o.EstimatedCompletionTime = new Date(Date.now() + m * 60000).toISOString();
    } else if (action === 'MARK_READY') o.OrderStatus = 'READY';
    else if (action === 'SERVE') {
      if (Array.isArray(params.itemUpdates) && Array.isArray(o.items)) {
        const uMap = {};
        params.itemUpdates.forEach(u => { uMap[u.orderItemId] = u.servedQty; });
        let allDone = o.items.length > 0;
        o.items.forEach(it => {
          const tot = Number(it.Quantity || it.Qty || 1);
          const srv = uMap[it.OrderItemID] ?? 0;
          it.ServedQty = srv;
          if (srv >= tot - 0.0001) {
            it.Status = 'SERVED';
            it.KitchenStatus = 'Served';
          } else {
            allDone = false;
            it.Status = 'PREPARING';
            it.KitchenStatus = srv > 0 ? `Partial ${srv}/${tot}` : 'Preparing';
          }
        });
        o.OrderStatus = allDone ? 'SERVED' : 'PREPARING';
      } else {
        o.OrderStatus = 'SERVED';
      }
    } else if (action === 'REJECT_COUNTER') {
      state.orders = state.orders.filter(x => x.OrderID !== orderId);
    }
  }
  if (state.currentView === 'kitchen') renderKitchenView();
  if (state.currentView === 'counter') renderCounterView();
  if (state.currentView === 'waiter') renderWaiterView();

  const hasQueuedOpsForOrder = state.queue.some(q =>
    (q.type === 'createOrder' && q.payload && q.payload.clientId === orderId) ||
    (q.orderId === orderId) ||
    (q.payload && q.payload.orderId === orderId)
  );

  if (!navigator.onLine || hasQueuedOpsForOrder) {
    await enqueue({ type: 'transition', orderId, action, params });
    toast('Action queued — will sync automatically.', 'info');
    return;
  }

  try {
    const res = await callServerT(12000, 'transitionOrder', state.token, orderId, action, params);
    if (!res || !res.success) throw new Error((res && res.message) || 'Action failed');
    poll(true);
  } catch (err) {
    await enqueue({ type: 'transition', orderId, action, params });
    toast('Network slow — queued for automatic sync.', 'warning');
  }
}

function formatEta(iso) {
  if (!iso) return '—';
  const diff = new Date(iso).getTime() - Date.now();
  if (isNaN(diff)) return '—';
  if (diff <= 0) return 'LATE';
  const m = Math.floor(diff / 60000), s = Math.floor((diff % 60000) / 1000);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

setInterval(() => {
  document.querySelectorAll('.eta-countdown').forEach(el => {
    const txt = formatEta(el.dataset.eta);
    el.textContent = txt;
    el.classList.toggle('late', txt === 'LATE');
  });
}, 1000);

/* ============================================================
   ADMIN SETTINGS, MULTI-BRANCH, MENU, TABLES, USERS, LOGS & REPORTS
   ============================================================ */
async function loadAdminStats() {
  if (!navigator.onLine) return;
  try {
    const rep = await callServerT(12000, 'getSalesReport', state.token, { startDate: todayStr(), endDate: todayStr(), summaryOnly: true });
    if (!rep) return;
    const c = curr();
    $('statSales').textContent = c + Number(rep.totalSales || 0).toFixed(2);
    $('statOrders').textContent = rep.totalOrders || 0;
    $('statAvg').textContent = c + Number(rep.averageOrderValue || 0).toFixed(2);
    $('statTax').textContent = c + Number(rep.totalTax || 0).toFixed(2);
  } catch (e) {}
}

const liveReportCharts = { branch: null, hourly: null, payment: null };

function syncLiveReportBranchFilter() {
  const sel = $('liveReportBranchFilter');
  if (!sel) return;
  const branches = state.branches || [];
  if (isSupervisor()) {
    const ownBranchId = state.activeBranchId || (state.user && state.user.branchId) || 'branch-main';
    const ownBr = branches.find(b => b.BranchID === ownBranchId);
    sel.innerHTML = `<option value="${escapeHtml(ownBranchId)}">${escapeHtml(ownBr ? `${ownBr.BranchName} (${ownBr.BranchCode})` : 'Current Branch')}</option>`;
    sel.value = ownBranchId;
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  const prev = sel.value || 'ALL';
  sel.innerHTML = '<option value="ALL">All Branches (' + branches.length + ')</option>' +
    branches.map(b => `<option value="${escapeHtml(b.BranchID)}">${escapeHtml(b.BranchName)} (${escapeHtml(b.BranchCode)})</option>`).join('');
  sel.value = Array.from(sel.options).some(o => o.value === prev) ? prev : 'ALL';
}

function renderLiveReportCharts(c, branchRows, hourlyValues, paymentRows) {
  if (typeof window.Chart === 'undefined') return;

  const palette = ['#2563eb', '#f59e0b', '#10b981', '#8b5cf6', '#ef4444', '#06b6d4', '#ec4899', '#64748b'];

  const branchCanvas = $('lrBranchChart');
  if (branchCanvas) {
    if (liveReportCharts.branch) liveReportCharts.branch.destroy();
    liveReportCharts.branch = new Chart(branchCanvas, {
      type: 'bar',
      data: {
        labels: branchRows.length ? branchRows.map(b => b.branchName) : ['No Data'],
        datasets: [{
          label: 'Net Sales (' + c + ')',
          data: branchRows.length ? branchRows.map(b => Number(b.sales.toFixed(2))) : [0],
          backgroundColor: branchRows.map((_, i) => palette[i % palette.length]),
          borderRadius: 8,
          maxBarThickness: 42
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => `${c}${Number(ctx.parsed.y || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            }
          }
        },
        scales: {
          y: { beginAtZero: true, grid: { color: '#f1f5f9' } },
          x: { grid: { display: false } }
        }
      }
    });
  }

  const hourlyCanvas = $('lrHourlyChart');
  if (hourlyCanvas) {
    if (liveReportCharts.hourly) liveReportCharts.hourly.destroy();
    const hourLabels = hourlyValues.map((_, h) => `${String(h).padStart(2, '0')}:00`);
    liveReportCharts.hourly = new Chart(hourlyCanvas, {
      type: 'line',
      data: {
        labels: hourLabels,
        datasets: [{
          label: 'Hourly Sales (' + c + ')',
          data: hourlyValues.map(v => Number(v.toFixed(2))),
          borderColor: '#2563eb',
          backgroundColor: 'rgba(37, 99, 235, 0.14)',
          borderWidth: 2.5,
          fill: true,
          tension: 0.35,
          pointRadius: 2.5,
          pointHoverRadius: 5
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => `${c}${Number(ctx.parsed.y || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            }
          }
        },
        scales: {
          y: { beginAtZero: true, grid: { color: '#f1f5f9' } },
          x: { grid: { display: false }, ticks: { maxTicksLimit: 8 } }
        }
      }
    });
  }

  const paymentCanvas = $('lrPaymentChart');
  if (paymentCanvas) {
    if (liveReportCharts.payment) liveReportCharts.payment.destroy();
    const hasPay = paymentRows.length > 0;
    liveReportCharts.payment = new Chart(paymentCanvas, {
      type: 'doughnut',
      data: {
        labels: hasPay ? paymentRows.map(p => p.method) : ['No Sales'],
        datasets: [{
          data: hasPay ? paymentRows.map(p => Number(p.total.toFixed(2))) : [1],
          backgroundColor: hasPay ? paymentRows.map((_, i) => palette[i % palette.length]) : ['#e2e8f0'],
          borderWidth: 2,
          borderColor: '#ffffff'
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '62%',
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 12, font: { size: 11 } } },
          tooltip: {
            enabled: hasPay,
            callbacks: {
              label: (ctx) => `${ctx.label}: ${c}${Number(ctx.parsed || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            }
          }
        }
      }
    });
  }
}

async function loadLiveAllBranchesReport(showSpinner = false) {
  if (!isManagerOrAdmin()) return;
  const viewEl = $('view-live-report');
  if (!viewEl) return;

  syncLiveReportBranchFilter();
  const today = todayStr();
  if ($('liveReportDateLabel')) $('liveReportDateLabel').textContent = today;
  if (!navigator.onLine || !sbClient) return;

  const selectedBranch = isSupervisor() ? (state.activeBranchId || (state.user && state.user.branchId) || 'branch-main') : ($('liveReportBranchFilter')?.value || 'ALL');
  const c = curr();
  if (showSpinner && $('liveReportUpdatedAt')) {
    $('liveReportUpdatedAt').textContent = 'Updating…';
  }

  try {
    const startUtc = getUtcBoundsForLocalDate(today, false);
    const endUtc = getUtcBoundsForLocalDate(today, true);

    let ordQ = sbClient
      .from('orders')
      .select('OrderID,BranchID,OrderNumber,TableNumber,CustomerName,GrandTotal,Discount,PaymentMethod,DeliveryPlatform,ReferenceNumber,ChangeAmount,PaymentStatus,OrderStatus,PaidAt,CreatedAt')
      .gte('CreatedAt', startUtc)
      .lte('CreatedAt', endUtc)
      .order('CreatedAt', { ascending: false });

    let eodQ = sbClient
      .from('eod_reports')
      .select('BranchID,ClosedAt')
      .eq('BusinessDate', today)
      .order('ClosedAt', { ascending: false });

    if (selectedBranch !== 'ALL') {
      ordQ = ordQ.eq('BranchID', selectedBranch);
      eodQ = eodQ.eq('BranchID', selectedBranch);
    }

    const [{ data: ords }, { data: eodRows }] = await Promise.all([ordQ, eodQ]);

    const latestCloseByBranch = {};
    (eodRows || []).forEach(r => {
      if (!r.BranchID || !r.ClosedAt) return;
      const dt = new Date(r.ClosedAt);
      if (!isNaN(dt.getTime()) && (!latestCloseByBranch[r.BranchID] || dt > latestCloseByBranch[r.BranchID])) {
        latestCloseByBranch[r.BranchID] = dt;
      }
    });

    const allToday = (ords || []).filter(o => {
      if (['COMPLETED', 'CANCELLED', 'VOIDED'].includes(o.OrderStatus)) return false;
      const bClose = latestCloseByBranch[o.BranchID];
      if (!bClose) return true;
      const ts = new Date(o.PaidAt || o.CreatedAt);
      return isNaN(ts.getTime()) || ts > bClose;
    });

    const paidToday = allToday.filter(o => o.PaymentStatus === 'PAID');
    const openToday = allToday.filter(o => o.PaymentStatus !== 'PAID');

    const totalSales = paidToday.reduce((s, o) => s + Number(o.GrandTotal || 0), 0);
    const totalDiscounts = paidToday.reduce((s, o) => s + Number(o.Discount || 0), 0);
    const avgOrder = paidToday.length ? totalSales / paidToday.length : 0;

    const branchNameMap = {};
    const branchStatsMap = {};
    (state.branches || []).forEach(b => {
      branchNameMap[b.BranchID] = b.BranchName;
      if (selectedBranch === 'ALL' || selectedBranch === b.BranchID) {
        branchStatsMap[b.BranchID] = {
          branchId: b.BranchID,
          branchName: b.BranchName,
          paidCount: 0,
          openCount: 0,
          discounts: 0,
          sales: 0
        };
      }
    });

    const hourlyValues = new Array(24).fill(0);
    const payMap = {};
    const addLiveMethod = (label, amt) => {
      const val = Number(amt || 0);
      if (val <= 0) return;
      const key = String(label || 'Cash').trim();
      if (!payMap[key]) payMap[key] = { method: key, count: 0, total: 0 };
      payMap[key].count++;
      payMap[key].total += val;
    };

    openToday.forEach(o => {
      const bid = o.BranchID || 'branch-main';
      if (!branchStatsMap[bid]) {
        branchStatsMap[bid] = { branchId: bid, branchName: branchNameMap[bid] || bid, paidCount: 0, openCount: 0, discounts: 0, sales: 0 };
      }
      branchStatsMap[bid].openCount++;
    });

    paidToday.forEach(o => {
      const bid = o.BranchID || 'branch-main';
      if (!branchStatsMap[bid]) {
        branchStatsMap[bid] = { branchId: bid, branchName: branchNameMap[bid] || bid, paidCount: 0, openCount: 0, discounts: 0, sales: 0 };
      }
      const grand = Number(o.GrandTotal || 0);
      branchStatsMap[bid].paidCount++;
      branchStatsMap[bid].discounts += Number(o.Discount || 0);
      branchStatsMap[bid].sales += grand;

      const dt = new Date(o.PaidAt || o.CreatedAt);
      if (!isNaN(dt.getTime())) {
        hourlyValues[dt.getHours()] += grand;
      }

      const pm = String(o.PaymentMethod || 'Cash').trim();
      const hInfo = parseHybridBreakdown(o);
      if (hInfo) {
        if (hInfo.cashNet > 0) addLiveMethod('Cash', hInfo.cashNet);
        if (hInfo.secondAmt > 0) addLiveMethod(hInfo.secondMethod, hInfo.secondAmt);
      } else {
        const lbl = pm === 'Delivery' && o.DeliveryPlatform ? `Delivery (${o.DeliveryPlatform})` : pm;
        addLiveMethod(lbl, grand);
      }
    });

    const branchRows = Object.values(branchStatsMap).sort((a, b) => b.sales - a.sales);
    const payRows = Object.values(payMap).sort((a, b) => b.total - a.total);

    if ($('lrNetSales')) $('lrNetSales').textContent = c + totalSales.toFixed(2);
    if ($('lrPaidOrders')) $('lrPaidOrders').textContent = paidToday.length;
    if ($('lrAvgOrder')) $('lrAvgOrder').textContent = c + avgOrder.toFixed(2);
    if ($('lrOpenOrders')) $('lrOpenOrders').textContent = openToday.length;
    if ($('lrDiscounts')) $('lrDiscounts').textContent = c + totalDiscounts.toFixed(2);
    if ($('lrBranchCount')) $('lrBranchCount').textContent = branchRows.length;

    renderLiveReportCharts(c, branchRows, hourlyValues, payRows);

    setHtml($('lrBranchTableBody'), branchRows.length ? branchRows.map(b => {
      const share = totalSales > 0 ? ((b.sales / totalSales) * 100).toFixed(1) : '0.0';
      return `
        <tr>
          <td class="fw-bold">${escapeHtml(b.branchName)}</td>
          <td class="text-center"><span class="badge bg-success-subtle text-success">${b.paidCount}</span></td>
          <td class="text-center"><span class="badge ${b.openCount > 0 ? 'bg-warning text-dark' : 'bg-light text-muted'}">${b.openCount}</span></td>
          <td class="text-end text-danger">-${c}${b.discounts.toFixed(2)}</td>
          <td class="text-end fw-bold text-primary">${c}${b.sales.toFixed(2)}</td>
          <td class="text-end small text-muted">${share}%</td>
        </tr>`;
    }).join('') : '<tr><td colspan="6" class="text-center text-muted small py-3">No branches found.</td></tr>');

    setHtml($('lrPaymentTableBody'), payRows.length ? payRows.map(p => {
      const share = totalSales > 0 ? ((p.total / totalSales) * 100).toFixed(1) : '0.0';
      return `
        <tr>
          <td class="fw-semibold">${escapeHtml(p.method)}</td>
          <td class="text-center">${p.count}</td>
          <td class="text-end fw-bold text-primary">${c}${p.total.toFixed(2)}</td>
          <td class="text-end small text-muted">${share}%</td>
        </tr>`;
    }).join('') : '<tr><td colspan="4" class="text-center text-muted small py-3">No paid transactions yet today.</td></tr>');

    const recentPaid = paidToday.slice(0, 25);
    if ($('lrRecentCount')) $('lrRecentCount').textContent = `${recentPaid.length} txn${recentPaid.length === 1 ? '' : 's'}`;
    setHtml($('lrRecentOrdersBody'), recentPaid.length ? recentPaid.map(o => {
      const dt = new Date(o.PaidAt || o.CreatedAt);
      const timeStr = isNaN(dt.getTime()) ? '—' : dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const pm = o.PaymentMethod === 'Delivery' && o.DeliveryPlatform ? `Delivery (${o.DeliveryPlatform})` : (o.PaymentMethod || 'Cash');
      const bName = branchNameMap[o.BranchID] || o.BranchID || 'Main';
      return `
        <tr>
          <td class="small text-muted text-nowrap">${timeStr}</td>
          <td><span class="badge bg-light text-dark border">${escapeHtml(bName)}</span></td>
          <td><strong>${escapeHtml(o.OrderNumber)}</strong></td>
          <td><span class="badge bg-dark">${escapeHtml(o.TableNumber || 'Takeout')}</span></td>
          <td class="small">${escapeHtml(o.CustomerName || 'Walk-In')}</td>
          <td class="small">${escapeHtml(pm)}</td>
          <td class="text-end fw-bold text-success">${c}${Number(o.GrandTotal || 0).toFixed(2)}</td>
        </tr>`;
    }).join('') : '<tr><td colspan="7" class="text-center text-muted small py-3">No paid orders recorded today yet.</td></tr>');

    if ($('liveReportUpdatedAt')) {
      $('liveReportUpdatedAt').textContent = 'Updated ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
  } catch (err) {
    console.warn('Live all-branches report refresh skipped:', err);
  }
}

function populateAdminForms() {
  const s = state.settings, c = curr();
  const activeBr = state.branches.find(b => b.BranchID === state.activeBranchId);
  if ($('settingsBranchBadge')) {
    $('settingsBranchBadge').textContent = activeBr ? `Branch: ${activeBr.BranchName} (${activeBr.BranchCode})` : 'Current Branch Settings';
  }
  $('cfgRestaurantName').value = s.RESTAURANT_NAME || '';
  $('cfgEnableTax').checked = isTaxEnabled();
  $('cfgTaxRate').value = s.TAX_RATE || '12';
  $('cfgEnableServiceCharge').checked = isServiceChargeEnabled();
  $('cfgServiceCharge').value = s.SERVICE_CHARGE_RATE || '5';
  $('cfgCurrency').value = s.CURRENCY_SYMBOL || '₱';
  $('cfgTimezone').value = s.TIMEZONE || 'Asia/Manila';
  if ($('cfgDisableKds')) $('cfgDisableKds').checked = isKdsDisabled();
  if ($('cfgDisableDashboard')) $('cfgDisableDashboard').checked = isDashboardDisabled();
  if ($('cfgManualClosePos')) {
    $('cfgManualClosePos').checked = isManualClosePos();
    onToggleManualClosePos($('cfgManualClosePos'));
  }
  $('cfgReceiptFooter').value = s.RECEIPT_FOOTER || '';
  $('cfgSeniorPwdDiscount').value = s.SENIOR_PWD_DISCOUNT_PERCENT !== undefined && s.SENIOR_PWD_DISCOUNT_PERCENT !== '' ? s.SENIOR_PWD_DISCOUNT_PERCENT : '20';
  $('cfgVatInclusive').checked = isVatInclusive();

  const catOpts = state.categories.map(x => `<option value="${x.CategoryID}">${escapeHtml(x.CategoryName)}</option>`).join('');
  $('cfgMenuCategory').innerHTML = catOpts;

  const uomSel = $('cfgMenuUom');
  if (uomSel) {
    const curUom = uomSel.value || 'Pcs';
    const uoms = getAllUoms();
    uomSel.innerHTML = uoms.map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('');
    if (uoms.includes(curUom)) uomSel.value = curUom;
  }

  const stSel = $('cfgMenuStation');
  if (stSel) {
    const curSt = stSel.value || 'Kitchen';
    const stations = getAllStations();
    stSel.innerHTML = stations.map(st => `<option value="${escapeHtml(st)}">${escapeHtml(st)}</option>`).join('');
    if (stations.includes(curSt)) stSel.value = curSt;
  }

  const adminCatFilter = $('adminMenuCatFilter');
  if (adminCatFilter) {
    const prevCat = adminCatFilter.value || 'ALL';
    adminCatFilter.innerHTML = '<option value="ALL">All Categories</option>' + catOpts;
    adminCatFilter.value = Array.from(adminCatFilter.options).some(o => o.value === prevCat) ? prevCat : 'ALL';
  }

  const transferBtn = $('btnTransferMenuItem');
  if (transferBtn) {
    const otherBranches = (state.branches || []).filter(br => br.BranchID !== state.activeBranchId);
    transferBtn.classList.toggle('d-none', otherBranches.length === 0);
  }

  const branchOpts = '<option value="">All Branches (Global)</option>' +
    state.branches.map(b => `<option value="${b.BranchID}">${escapeHtml(b.BranchName)} (${escapeHtml(b.BranchCode)})</option>`).join('');
  $('cfgUserBranch').innerHTML = branchOpts;

  renderAdminMenuTable();

  setHtml($('tablesTableBody'), state.tables.map(t => `
    <tr>
      <td><strong>${escapeHtml(t.TableNumber)}</strong></td>
      <td>${t.Capacity} seats</td>
      <td><span class="badge ${t.Status === 'Available' ? 'bg-success' : 'bg-secondary'}">${escapeHtml(t.Status)}</span></td>
      <td class="text-end">
        <button class="btn btn-sm btn-outline-primary me-1" onclick="editTable('${t.TableID}')" title="Edit Table">
          <i class="fa-solid fa-pen"></i> Edit
        </button>
        <button class="btn btn-sm btn-outline-danger" onclick="deleteTable('${t.TableID}')" title="Delete Table">
          <i class="fa-solid fa-trash"></i>
        </button>
      </td>
    </tr>`).join(''));

  setHtml($('categoriesList'), state.categories.map(x => `
    <div class="d-flex justify-content-between align-items-center border-bottom py-2 gap-2">
      <div>
        <strong>${escapeHtml(x.CategoryName)}</strong>
        <span class="text-muted small ms-2">${escapeHtml(x.Description || '')}</span>
      </div>
      <div class="text-nowrap">
        <button type="button" class="btn btn-sm btn-outline-primary me-1" onclick="editCategory('${x.CategoryID}')" title="Edit Category">
          <i class="fa-solid fa-pen"></i>
        </button>
        <button type="button" class="btn btn-sm btn-outline-danger" onclick="deleteCategory('${x.CategoryID}')" title="Delete Category">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>
    </div>`).join(''));

  renderCustomUomAndStationLists();

  const isAdmin = isGlobalAdmin();
  if ($('usersEmailColHeader')) $('usersEmailColHeader').classList.toggle('d-none', !isAdmin);

  setHtml($('usersTableBody'), state.users.map(u => {
    const br = state.branches.find(b => b.BranchID === u.BranchID);
    const isRowAdmin = u.Role === 'Admin';
    const isSelf = state.user && String(state.user.userId) === String(u.UserID);
    const isPrimaryAdmin = String(u.Username || '').toLowerCase() === 'admin';
    const canModifyRow = isAdmin || (!isRowAdmin && !(isSupervisor() && u.Role === 'Manager'));
    const canDeleteRow = canModifyRow && !isSelf && !isPrimaryAdmin;
    const isMgrOrAdm = ['Supervisor', 'Manager', 'Admin'].includes(u.Role);
    const hasPin = isMgrOrAdm && getStoredUserPin(u).length > 0;

    return `<tr>
      <td><strong>${escapeHtml(u.FullName)}</strong></td>
      <td>${escapeHtml(u.Username)}</td>
      ${isAdmin ? `<td class="small text-muted">${escapeHtml(u.Email || '—')}</td>` : ''}
      <td><span class="badge ${isRowAdmin ? 'bg-danger' : 'bg-secondary'}">${escapeHtml(u.Role)}</span></td>
      <td>${isMgrOrAdm ? (hasPin ? '<span class="badge bg-success"><i class="fa-solid fa-key me-1"></i>Set</span>' : '<span class="badge bg-warning text-dark">Not Set</span>') : '<span class="text-muted small">—</span>'}</td>
      <td>${escapeHtml(br ? br.BranchName : 'All Branches')}</td>
      <td>${u.Active ? 'Yes' : 'No'}</td>
      <td class="small text-muted">${u.LastLogin ? new Date(u.LastLogin).toLocaleString() : '—'}</td>
      <td class="text-end text-nowrap">
        ${canModifyRow
          ? `<button class="btn btn-sm btn-outline-primary me-1" onclick="editUser('${u.UserID}')" title="Edit User"><i class="fa-solid fa-pen"></i></button>`
          : '<span class="text-muted small">Locked</span>'}
        ${canDeleteRow
          ? `<button class="btn btn-sm btn-outline-danger" onclick="deleteUser('${u.UserID}')" title="Delete User"><i class="fa-solid fa-trash"></i></button>`
          : ''}
      </td>
    </tr>`;
  }).join(''));

  setHtml($('branchesTableBody'), state.branches.map(b => {
    const isMain = b.BranchID === 'branch-main';
    return `<tr>
      <td><strong>${escapeHtml(b.BranchName)}</strong></td>
      <td><span class="badge bg-dark">${escapeHtml(b.BranchCode)}</span></td>
      <td class="small text-muted">${escapeHtml(b.Address || '—')}</td>
      <td><span class="badge ${b.Active ? 'bg-success' : 'bg-secondary'}">${b.Active ? 'Active' : 'Inactive'}</span></td>
      <td class="text-end text-nowrap">
        <button class="btn btn-sm btn-outline-primary me-1" onclick="editBranch('${b.BranchID}')" title="Edit Branch"><i class="fa-solid fa-pen"></i></button>
        ${!isMain
          ? `<button class="btn btn-sm btn-outline-danger" onclick="deleteBranch('${b.BranchID}')" title="Delete Branch"><i class="fa-solid fa-trash"></i></button>`
          : '<span class="badge bg-light text-muted border">Primary</span>'}
      </td>
    </tr>`;
  }).join(''));
}

function renderAdminMenuTable() {
  const tbody = $('menuTableBody');
  if (!tbody) return;
  const c = curr();
  const q = ($('adminMenuSearch')?.value || '').trim().toLowerCase();
  const catFilter = $('adminMenuCatFilter')?.value || 'ALL';

  const filtered = state.menu.filter(m => {
    if (catFilter !== 'ALL' && String(m.CategoryID) !== String(catFilter)) return false;
    if (q) {
      const nameMatch = String(m.ItemName || '').toLowerCase().includes(q);
      const stationMatch = String(m.Station || '').toLowerCase().includes(q);
      const catMatch = String(m.Category || '').toLowerCase().includes(q);
      if (!nameMatch && !stationMatch && !catMatch) return false;
    }
    return true;
  });

  if ($('adminMenuCountBadge')) {
    $('adminMenuCountBadge').textContent = `${filtered.length} of ${state.menu.length} item${state.menu.length === 1 ? '' : 's'}`;
  }

  setHtml(tbody, filtered.length ? filtered.map(m => {
    const price = resolveMenuPrice(m);
    const uom = resolveMenuUom(m);
    const imgSrc = sanitizeImageUrl(m.ImageURL);
    return `<tr>
      <td><img src="${escapeHtml(imgSrc)}" onerror="this.onerror=null;this.src='${FOOD_PLACEHOLDER}';" class="img-preview-thumb" alt="Menu"></td>
      <td><strong>${escapeHtml(m.ItemName)}</strong></td>
      <td>${escapeHtml(m.Category)}</td>
      <td>${c}${price.toFixed(2)}</td>
      <td><span class="badge ${uom === 'Kg' ? 'bg-info text-dark' : 'bg-light text-dark border'}">${escapeHtml(uom)}</span></td>
      <td>${escapeHtml(m.Station)}</td>
      <td><span class="badge ${m.Available ? 'bg-success' : 'bg-danger'}">${m.Available ? 'Available' : 'Unavailable'}</span></td>
      <td class="text-end text-nowrap">
        <button class="btn btn-sm btn-outline-primary me-1" onclick="editMenuItem('${m.MenuItemID}')" title="Edit Item"><i class="fa-solid fa-pen"></i></button>
        <button class="btn btn-sm btn-outline-danger" onclick="deleteMenuItem('${m.MenuItemID}')" title="Remove Item"><i class="fa-solid fa-trash"></i></button>
      </td>
    </tr>`;
  }).join('') : '<tr><td colspan="8" class="text-center text-muted py-3">No matching menu items found.</td></tr>');
}

function renderCustomUomAndStationLists() {
  const uomBox = $('uomListContainer');
  if (uomBox) {
    const uoms = getAllUoms();
    uomBox.innerHTML = uoms.map(u => {
      const isDefault = DEFAULT_UOMS.some(d => d.toLowerCase() === u.toLowerCase());
      return `<div class="d-flex justify-content-between align-items-center border-bottom py-1">
        <div>
          <strong>${escapeHtml(u)}</strong>
          ${isDefault ? '<span class="badge bg-light text-muted border ms-2">Default</span>' : '<span class="badge bg-primary-subtle text-primary ms-2">Custom</span>'}
        </div>
        ${!isDefault ? `<button type="button" class="btn btn-sm btn-outline-danger py-0 px-2" onclick="deleteCustomUom('${escapeHtml(u)}')" title="Remove UOM"><i class="fa-solid fa-trash"></i></button>` : ''}
      </div>`;
    }).join('');
  }

  const stBox = $('stationListContainer');
  if (stBox) {
    const stations = getAllStations();
    stBox.innerHTML = stations.map(st => {
      const isDefault = DEFAULT_STATIONS.some(d => d.toLowerCase() === st.toLowerCase());
      return `<div class="d-flex justify-content-between align-items-center border-bottom py-1">
        <div>
          <strong>${escapeHtml(st)}</strong>
          ${isDefault ? '<span class="badge bg-light text-muted border ms-2">Default</span>' : '<span class="badge bg-warning-subtle text-dark ms-2">Custom</span>'}
        </div>
        ${!isDefault ? `<button type="button" class="btn btn-sm btn-outline-danger py-0 px-2" onclick="deleteCustomStation('${escapeHtml(st)}')" title="Remove Station"><i class="fa-solid fa-trash"></i></button>` : ''}
      </div>`;
    }).join('');
  }
}

async function addCustomUom(e) {
  e.preventDefault();
  const raw = ($('cfgNewUomName')?.value || '').trim();
  if (!raw) return;
  const clean = normalizeUomLabel(raw);
  const existing = getAllUoms();
  if (existing.some(u => u.toLowerCase() === clean.toLowerCase())) {
    toast(`UOM "${clean}" already exists.`, 'warning');
    return;
  }
  const updated = [...existing, clean];
  const customOnly = updated.filter(u => !DEFAULT_UOMS.some(d => d.toLowerCase() === u.toLowerCase()));
  lsSet('pos_custom_uoms', JSON.stringify(customOnly));
  $('cfgNewUomName').value = '';
  populateAdminForms();
  await persistCustomListsToCloud(customOnly, getAllStations().filter(s => !DEFAULT_STATIONS.some(d => d.toLowerCase() === s.toLowerCase())));
  toast(`UOM "${clean}" added!`, 'success');
}

async function deleteCustomUom(uomName) {
  if (!(await posConfirm(`Remove custom UOM "${uomName}"?`, 'Remove UOM'))) return;
  const remaining = getAllUoms().filter(u => u.toLowerCase() !== String(uomName).toLowerCase());
  const customOnly = remaining.filter(u => !DEFAULT_UOMS.some(d => d.toLowerCase() === u.toLowerCase()));
  lsSet('pos_custom_uoms', JSON.stringify(customOnly));
  populateAdminForms();
  await persistCustomListsToCloud(customOnly, getAllStations().filter(s => !DEFAULT_STATIONS.some(d => d.toLowerCase() === s.toLowerCase())));
  toast(`UOM "${uomName}" removed.`, 'info');
}

async function addCustomStation(e) {
  e.preventDefault();
  const clean = ($('cfgNewStationName')?.value || '').trim();
  if (!clean) return;
  const existing = getAllStations();
  if (existing.some(s => s.toLowerCase() === clean.toLowerCase())) {
    toast(`Station "${clean}" already exists.`, 'warning');
    return;
  }
  const updated = [...existing, clean];
  const customOnly = updated.filter(s => !DEFAULT_STATIONS.some(d => d.toLowerCase() === s.toLowerCase()));
  lsSet('pos_custom_stations', JSON.stringify(customOnly));
  $('cfgNewStationName').value = '';
  populateAdminForms();
  await persistCustomListsToCloud(getAllUoms().filter(u => !DEFAULT_UOMS.some(d => d.toLowerCase() === u.toLowerCase())), customOnly);
  toast(`Station "${clean}" added!`, 'success');
}

async function deleteCustomStation(stationName) {
  if (!(await posConfirm(`Remove custom station "${stationName}"?`, 'Remove Station'))) return;
  const remaining = getAllStations().filter(s => s.toLowerCase() !== String(stationName).toLowerCase());
  const customOnly = remaining.filter(s => !DEFAULT_STATIONS.some(d => d.toLowerCase() === s.toLowerCase()));
  lsSet('pos_custom_stations', JSON.stringify(customOnly));
  populateAdminForms();
  await persistCustomListsToCloud(getAllUoms().filter(u => !DEFAULT_UOMS.some(d => d.toLowerCase() === u.toLowerCase())), customOnly);
  toast(`Station "${stationName}" removed.`, 'info');
}

/* ============================================================
   CSV EXPORT & IMPORT FOR MENU ITEMS & CATEGORIES
   ============================================================ */
function csvEscapeCell(val) {
  let str = String(val === undefined || val === null ? '' : val);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const cleanText = String(text || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    const next = cleanText[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter(r => r.some(c => String(c || '').trim() !== ''));
}

function triggerCsvDownload(filename, csvString) {
  const blob = new Blob(['\uFEFF' + csvString], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

function exportMenuCsv() {
  const headers = ['ItemName', 'Category', 'Price', 'UOM', 'Station', 'Available', 'ImageURL'];
  const lines = [headers.join(',')];
  (state.menu || []).forEach(m => {
    const imgUrl = (m.ImageURL && !String(m.ImageURL).startsWith('data:')) ? m.ImageURL : '';
    lines.push([
      csvEscapeCell(m.ItemName),
      csvEscapeCell(m.Category || 'General'),
      csvEscapeCell(resolveMenuPrice(m).toFixed(2)),
      csvEscapeCell(resolveMenuUom(m)),
      csvEscapeCell(m.Station || 'Kitchen'),
      csvEscapeCell(m.Available !== false ? 'true' : 'false'),
      csvEscapeCell(imgUrl)
    ].join(','));
  });
  triggerCsvDownload(`menu_items_${state.activeBranchId || 'branch'}_${todayStr()}.csv`, lines.join('\r\n'));
  toast(`Downloaded ${(state.menu || []).length} menu item(s) to CSV.`, 'success');
}

function openMenuCsvUploadModal() {
  if ($('cfgMenuCsvUpload')) $('cfgMenuCsvUpload').value = '';
  showModal('menuCsvUploadModal');
}

function submitMenuCsvUpload() {
  const input = $('cfgMenuCsvUpload');
  if (!input || !input.files || !input.files[0]) {
    toast('Please choose a CSV file first.', 'warning');
    return;
  }
  hideModal('menuCsvUploadModal');
  importMenuCsv(input);
}

async function importMenuCsv(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const rows = parseCsvRows(text);
    if (rows.length < 2) {
      toast('CSV file is empty or missing data rows.', 'warning');
      return;
    }

    const headerMap = {};
    rows[0].forEach((h, idx) => {
      headerMap[String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')] = idx;
    });

    const idxName = headerMap.itemname ?? headerMap.name ?? 0;
    const idxCat = headerMap.category ?? headerMap.categoryname ?? 1;
    const idxPrice = headerMap.price ?? headerMap.unitprice ?? 2;
    const idxUom = headerMap.uom ?? headerMap.unit ?? headerMap.unitofmeasure ?? 3;
    const idxStation = headerMap.station ?? 4;
    const idxAvail = headerMap.available ?? headerMap.status ?? 5;
    const idxImg = headerMap.imageurl ?? headerMap.image ?? 6;

    showLoading('Importing Menu CSV…');

    const catByName = {};
    (state.categories || []).forEach(c => {
      catByName[String(c.CategoryName || '').trim().toLowerCase()] = c;
    });

    const existingMenuByName = {};
    (state.menu || []).forEach(m => {
      existingMenuByName[String(m.ItemName || '').trim().toLowerCase()] = m;
    });

    let importedCount = 0;
    for (let r = 1; r < rows.length; r++) {
      const cols = rows[r];
      const itemName = String(cols[idxName] || '').trim();
      if (!itemName) continue;

      const catName = String(cols[idxCat] || 'General').trim() || 'General';
      const price = Math.max(0, parseFloat(String(cols[idxPrice] || '0').replace(/[^\d.-]/g, '')) || 0);
      const uom = normalizeUomLabel(cols[idxUom] || 'Pcs');
      const station = String(cols[idxStation] || 'Kitchen').trim() || 'Kitchen';
      const availRaw = String(cols[idxAvail] || 'true').trim().toLowerCase();
      const available = !['false', '0', 'no', 'unavailable'].includes(availRaw);
      const imageUrl = String(cols[idxImg] || '').trim();

      let catObj = catByName[catName.toLowerCase()];
      if (!catObj) {
        const savedCat = await callServerT(12000, 'saveCategory', state.token, {
          CategoryName: catName,
          Description: ''
        });
        catObj = { CategoryID: savedCat.CategoryID, CategoryName: catName };
        catByName[catName.toLowerCase()] = catObj;
        state.categories.push(catObj);
      }

      const existingItem = existingMenuByName[itemName.toLowerCase()];
      await callServerT(12000, 'saveMenuItem', state.token, {
        MenuItemID: existingItem ? existingItem.MenuItemID : '',
        ItemName: itemName,
        CategoryID: catObj.CategoryID,
        Price: price,
        UOM: uom,
        Station: station,
        ImageURL: imageUrl || (existingItem ? (existingItem.ImageURL || '') : ''),
        Available: available
      });
      importedCount++;
    }

    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(`Imported ${importedCount} menu item(s)!`);
  } catch (err) {
    hideLoading();
    toast('Menu CSV import failed: ' + err.message, 'danger');
  } finally {
    input.value = '';
  }
}

function exportCategoryCsv() {
  const headers = ['CategoryName', 'Description', 'SortOrder'];
  const lines = [headers.join(',')];
  (state.categories || []).forEach((c, idx) => {
    lines.push([
      csvEscapeCell(c.CategoryName),
      csvEscapeCell(c.Description || ''),
      csvEscapeCell(c.SortOrder !== undefined && c.SortOrder !== null ? c.SortOrder : (idx + 1))
    ].join(','));
  });
  triggerCsvDownload(`categories_${todayStr()}.csv`, lines.join('\r\n'));
  toast(`Downloaded ${(state.categories || []).length} categor(y/ies) to CSV.`, 'success');
}

async function importCategoryCsv(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const rows = parseCsvRows(text);
    if (rows.length < 2) {
      toast('CSV file is empty or missing data rows.', 'warning');
      return;
    }

    const headerMap = {};
    rows[0].forEach((h, idx) => {
      headerMap[String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')] = idx;
    });

    const idxName = headerMap.categoryname ?? headerMap.name ?? headerMap.category ?? 0;
    const idxDesc = headerMap.description ?? headerMap.desc ?? 1;
    const idxOrder = headerMap.sortorder ?? headerMap.order ?? 2;

    showLoading('Importing Categories CSV…');
    const existingByName = {};
    (state.categories || []).forEach(c => {
      existingByName[String(c.CategoryName || '').trim().toLowerCase()] = c;
    });

    let importedCount = 0;
    for (let r = 1; r < rows.length; r++) {
      const cols = rows[r];
      const catName = String(cols[idxName] || '').trim();
      if (!catName) continue;
      const desc = String(cols[idxDesc] || '').trim();
      const sortOrder = parseInt(cols[idxOrder], 10);
      const existing = existingByName[catName.toLowerCase()];

      await callServerT(12000, 'saveCategory', state.token, {
        CategoryID: existing ? existing.CategoryID : '',
        CategoryName: catName,
        Description: desc,
        SortOrder: isNaN(sortOrder) ? undefined : sortOrder
      });
      importedCount++;
    }

    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(`Imported ${importedCount} categor(y/ies)!`);
  } catch (err) {
    hideLoading();
    toast('Category CSV import failed: ' + err.message, 'danger');
  } finally {
    input.value = '';
  }
}

async function saveSettings(e) {
  e.preventDefault();
  const srInput = parseFloat($('cfgSeniorPwdDiscount').value);
  const seniorPct = isNaN(srInput) ? 20 : Math.min(100, Math.max(0, srInput));
  const cfg = {
    RESTAURANT_NAME: $('cfgRestaurantName').value.trim(),
    ENABLE_TAX: $('cfgEnableTax').checked ? 'true' : 'false',
    TAX_RATE: $('cfgTaxRate').value || '0',
    ENABLE_SERVICE_CHARGE: $('cfgEnableServiceCharge').checked ? 'true' : 'false',
    SERVICE_CHARGE_RATE: $('cfgServiceCharge').value || '0',
    CURRENCY_SYMBOL: $('cfgCurrency').value.trim(),
    TIMEZONE: $('cfgTimezone').value.trim(),
    DISABLE_KDS: $('cfgDisableKds')?.checked ? 'true' : 'false',
    DISABLE_DASHBOARD: $('cfgDisableDashboard')?.checked ? 'true' : 'false',
    MANUAL_CLOSE_POS: $('cfgManualClosePos')?.checked ? 'true' : 'false',
    RECEIPT_FOOTER: $('cfgReceiptFooter').value.trim(),
    SENIOR_PWD_DISCOUNT_PERCENT: String(seniorPct),
    VAT_INCLUSIVE: $('cfgVatInclusive').checked ? 'true' : 'false'
  };
  showLoading('Saving settings…');
  try {
    await callServerT(12000, 'saveSystemSettings', state.token, cfg);
    Object.assign(state.settings, cfg);
    $('brandName').textContent = cfg.RESTAURANT_NAME;
    applyRoleAccess();
    syncEodDrawerInputs();
    if (!isManualClosePos()) checkMidnightAutoClose();
    showDone('Settings saved!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function triggerRestoreDatabase() {
  if (!isGlobalAdmin()) return;
  const approver = await verifyManagerOrAdminPin('Restore Database Backup');
  if (!approver) return;
  const inp = $('cfgRestoreDbFile');
  if (!inp) return;
  inp.value = '';
  inp.click();
}

async function onRestoreDbFileSelected(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const rawText = await file.text();
    const parsed = safeJsonParse(rawText);
    if (!parsed || typeof parsed !== 'object' || (!parsed.orders && !parsed.menu && !parsed.tables && !parsed.settings)) {
      toast('Invalid POS backup JSON file.', 'danger');
      return;
    }

    const ok = await posConfirm(
      `Restore database snapshot from "${file.name}" into the current active branch? Existing records with matching IDs will be updated.`,
      'Confirm Database Restore'
    );
    if (!ok) return;

    showLoading('Restoring database backup…');
    const res = await callServerT(30000, 'restoreBackup', state.token, parsed);
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    await poll(true);
    loadAdminStats();
    showDone(res.message || 'Database restored!');
  } catch (err) {
    hideLoading();
    toast('Restore failed: ' + err.message, 'danger');
  } finally {
    input.value = '';
  }
}

async function triggerDbReset() {
  if (!isGlobalAdmin()) return;
  const approver = await verifyManagerOrAdminPin('Reset Database');
  if (!approver) return;
  const ok = await posConfirm(
    'WARNING: This will permanently delete ALL Orders, Order Items, Activity Logs, and Z-Reading reports across all branches, and reset all tables to Available. Menu items, Categories, Branches, and Users will be kept. Continue?',
    'Confirm Full Database Reset'
  );
  if (!ok) return;

  showLoading('Resetting database…');
  try {
    const res = await callServerT(20000, 'resetDatabase', state.token);
    state.orders = [];
    state.localPayments = {};
    Store.set('localPayments', {});
    await poll(true);
    loadAdminStats();
    loadEodHistory();
    if (isGlobalAdmin()) loadActivityLogs();
    showDone(res.message || 'Database reset complete!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

/* ============================================================
   BRANCHES MANAGEMENT (ADMIN ONLY)
   ============================================================ */
function editBranch(id) {
  const b = state.branches.find(x => x.BranchID === id);
  if (!b) return;
  $('cfgBranchId').value = b.BranchID;
  $('cfgBranchName').value = b.BranchName;
  $('cfgBranchCode').value = b.BranchCode;
  $('cfgBranchAddress').value = b.Address || '';
  $('cfgBranchFormTitle').textContent = `Edit Branch (${b.BranchName})`;
}

function resetBranchForm() {
  $('cfgBranchId').value = '';
  $('cfgBranchName').value = '';
  $('cfgBranchCode').value = '';
  $('cfgBranchAddress').value = '';
  $('cfgBranchFormTitle').textContent = 'Add / Edit Branch';
}

async function saveBranch(e) {
  e.preventDefault();
  if (!isGlobalAdmin()) return;
  const branchId = $('cfgBranchId').value;
  const name = $('cfgBranchName').value.trim();
  const code = $('cfgBranchCode').value.trim().toUpperCase();
  const address = $('cfgBranchAddress').value.trim();
  const isNew = !branchId;
  const targetId = branchId || uuid();

  showLoading(isNew ? 'Creating branch & copying Main Branch data…' : 'Updating branch…');
  try {
    const { error } = await sbClient.from('branches').upsert({
      BranchID: targetId,
      BranchName: name,
      BranchCode: code,
      Address: address,
      Active: true
    });
    if (error) throw new Error(error.message);

    if (isNew) {
      const [mainSetRes, mainMenuRes, mainTblRes] = await Promise.all([
        sbClient.from('system_settings').select('Key,Value').eq('BranchID', 'branch-main'),
        sbClient.from('v_branch_menu').select('*').eq('BranchID', 'branch-main'),
        sbClient.from('restaurant_tables').select('*').eq('BranchID', 'branch-main')
      ]);

      const settingsRows = (mainSetRes.data || []).map(r => ({
        BranchID: targetId,
        Key: r.Key,
        Value: r.Value
      }));
      if (settingsRows.length) {
        await sbClient.from('system_settings').upsert(settingsRows, { onConflict: 'BranchID,Key' });
      }

      const menuRows = (mainMenuRes.data || []).map(m => ({
        BranchMenuID: uuid(),
        BranchID: targetId,
        ItemID: m.ItemID,
        PriceOverride: resolveMenuPrice(m),
        Available: m.Available !== false
      }));
      if (menuRows.length) {
        await sbClient.from('branch_menu_items').upsert(menuRows, { onConflict: 'BranchID,ItemID' });
      }

      const tableRows = (mainTblRes.data || []).map(t => ({
        TableID: uuid(),
        BranchID: targetId,
        TableNumber: t.TableNumber,
        Capacity: t.Capacity || 4,
        Status: 'Available',
        CurrentOrderID: null,
        ReservedFor: null
      }));
      if (tableRows.length) {
        await sbClient.from('restaurant_tables').insert(tableRows);
      }

      logActivity('CREATE_BRANCH', 'Branch', targetId, `Created ${name} (${code}) with Main Branch template`);
    } else {
      logActivity('UPDATE_BRANCH', 'Branch', targetId, `Updated ${name} (${code})`);
    }

    resetBranchForm();
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(isNew ? 'Branch created & synced with Main Branch!' : 'Branch saved!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function deleteBranch(branchId) {
  if (!isGlobalAdmin()) return;
  const b = state.branches.find(x => x.BranchID === branchId);
  if (!b) return;
  if (!(await posConfirm(`Delete branch "${b.BranchName} (${b.BranchCode})"? This will remove its branch settings, menu links, and tables.`, 'Delete Branch'))) return;
  showLoading('Deleting branch…');
  try {
    const res = await callServerT(15000, 'deleteBranch', state.token, branchId);
    if (state.activeBranchId === branchId) {
      state.activeBranchId = 'branch-main';
      lsSet('pos_branch', 'branch-main');
    }
    resetBranchForm();
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(res.message || 'Branch deleted!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

/* ============================================================
   MENU, TABLES, CATEGORIES, USERS & LOGS CRUD
   ============================================================ */
function openTransferMenuItemModal() {
  const otherBranches = (state.branches || []).filter(br => br.BranchID !== state.activeBranchId);
  if (!otherBranches.length) {
    toast('No other branches available to transfer to.', 'warning');
    return;
  }

  const scopeSel = $('tmTransferScope');
  if (scopeSel) scopeSel.value = 'single';

  const targetSel = $('tmTargetBranchSelect');
  targetSel.innerHTML = (otherBranches.length > 1 ? '<option value="ALL">All Other Branches</option>' : '') +
    otherBranches.map(br => `<option value="${br.BranchID}">${escapeHtml(br.BranchName)} (${escapeHtml(br.BranchCode)})</option>`).join('');
  $('tmTransferMode').value = 'copy';

  onTransferMenuScopeChange();
  showModal('transferMenuItemModal');
}

function onTransferMenuScopeChange() {
  const scope = $('tmTransferScope')?.value || 'single';
  const c = curr();
  if (scope === 'all') {
    const count = (state.menu || []).length;
    const activeBr = (state.branches || []).find(b => b.BranchID === state.activeBranchId);
    $('tmItemScopeLabel').textContent = 'Bulk Branch Menu Transfer';
    $('tmItemNamePreview').textContent = `All ${count} Existing Menu Item${count === 1 ? '' : 's'}`;
    $('tmItemMetaPreview').textContent = `From ${activeBr ? activeBr.BranchName : 'Current Branch'}`;
  } else {
    const itemName = ($('cfgMenuName')?.value || '').trim();
    const price = parseFloat($('cfgMenuPrice')?.value || '0') || 0;
    const uom = normalizeUomLabel($('cfgMenuUom')?.value || 'Pcs');
    const station = $('cfgMenuStation')?.value || 'Kitchen';
    const catSel = $('cfgMenuCategory');
    const catName = catSel && catSel.selectedIndex >= 0 ? catSel.options[catSel.selectedIndex].text : 'General';
    $('tmItemScopeLabel').textContent = 'Single Menu Item';
    $('tmItemNamePreview').textContent = itemName || '(No single item selected in form — switch to "All Existing Menu Items" above or pick an item)';
    $('tmItemMetaPreview').textContent = itemName
      ? `${catName} • ${c}${price.toFixed(2)} / ${uom} • Station: ${station}`
      : 'Tip: Select "All Existing Menu Items" above to transfer the entire branch menu.';
  }
}

async function submitTransferMenuItem() {
  const scope = $('tmTransferScope')?.value || 'single';
  const targetBranchId = $('tmTargetBranchSelect').value;
  const mode = $('tmTransferMode').value;
  if (!targetBranchId) {
    toast('Please select a destination branch.', 'warning');
    return;
  }

  if (scope === 'all') {
    const count = (state.menu || []).length;
    if (!count) {
      toast('No existing menu items found in the current branch.', 'warning');
      return;
    }
    if (mode === 'move' && !(await posConfirm(`Move all ${count} menu item(s) to the target branch and remove them from the current branch?`, 'Move All Menu Items'))) {
      return;
    }
    hideModal('transferMenuItemModal');
    showLoading(mode === 'move' ? `Moving all ${count} menu items…` : `Copying all ${count} menu items…`);
    try {
      const res = await callServerT(20000, 'transferAllMenuItemsToBranch', state.token, {
        targetBranchId,
        mode
      });
      resetMenuForm();
      const boot = await callServerT(15000, 'getBootstrapData', state.token);
      if (boot) applyBootData(boot);
      showDone(res.message || 'All menu items transferred!');
    } catch (err) {
      hideLoading();
      toast(err.message, 'danger');
    }
    return;
  }

  const itemName = ($('cfgMenuName')?.value || '').trim();
  const catId = $('cfgMenuCategory')?.value || '';
  const price = parseFloat($('cfgMenuPrice')?.value || '0') || 0;
  if (!itemName || !catId) {
    toast('Please select an existing menu item or enter its Name & Category first.', 'warning');
    return;
  }
  if (mode === 'move' && !(await posConfirm(`Move "${itemName}" to the target branch and remove it from the current branch?`, 'Move Menu Item'))) {
    return;
  }

  const itemPayload = {
    MenuItemID: $('cfgMenuId')?.value || '',
    ItemName: itemName,
    CategoryID: catId,
    Price: price,
    UOM: $('cfgMenuUom')?.value || 'Pcs',
    Station: $('cfgMenuStation')?.value || 'Kitchen',
    ImageURL: $('cfgMenuImageUrl')?.value || '',
    Available: $('cfgMenuAvailable')?.value !== 'false'
  };

  hideModal('transferMenuItemModal');
  showLoading(mode === 'move' ? 'Moving menu item…' : 'Copying menu item…');
  try {
    const res = await callServerT(15000, 'transferMenuItemToBranch', state.token, {
      item: itemPayload,
      targetBranchId,
      mode
    });
    resetMenuForm();
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(res.message || 'Menu item transferred!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function saveMenuItem(e) {
  e.preventDefault();
  showLoading('Saving item…');
  try {
    await callServerT(12000, 'saveMenuItem', state.token, {
      MenuItemID: $('cfgMenuId').value,
      ItemName: $('cfgMenuName').value.trim(),
      CategoryID: $('cfgMenuCategory').value,
      Price: $('cfgMenuPrice').value,
      UOM: $('cfgMenuUom')?.value || 'Pcs',
      Station: $('cfgMenuStation').value,
      ImageURL: $('cfgMenuImageUrl').value,
      Available: $('cfgMenuAvailable').value === 'true'
    });
    resetMenuForm();
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone('Menu item saved!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function deleteMenuItem(id) {
  const m = state.menuById[id];
  if (!m) return;
  if (!(await posConfirm(`Remove "${m.ItemName}" from this branch menu?`, 'Delete Menu Item'))) return;
  showLoading('Removing menu item…');
  try {
    const res = await callServerT(12000, 'deleteMenuItem', state.token, id);
    if ($('cfgMenuId').value === id) resetMenuForm();
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(res.message || 'Menu item removed!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

function editTable(id) {
  const t = state.tables.find(x => x.TableID === id);
  if (!t) return;
  $('cfgTableId').value = t.TableID;
  $('cfgTableName').value = t.TableNumber;
  $('cfgTableCapacity').value = t.Capacity;
  $('cfgTableFormTitle').textContent = `Edit Table (${t.TableNumber})`;
}

function resetTableForm() {
  $('cfgTableId').value = '';
  $('cfgTableName').value = '';
  $('cfgTableCapacity').value = '4';
  $('cfgTableFormTitle').textContent = 'Add / Edit Table';
}

async function saveTable(e) {
  e.preventDefault();
  showLoading('Saving table…');
  try {
    await callServerT(12000, 'saveTable', state.token, {
      TableID: $('cfgTableId').value,
      TableNumber: $('cfgTableName').value.trim(),
      Capacity: $('cfgTableCapacity').value
    });
    resetTableForm();
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone('Table saved!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function deleteTable(id) {
  if (!(await posConfirm('Delete this table?', 'Delete Table'))) return;
  showLoading('Deleting table…');
  try {
    const res = await callServerT(12000, 'deleteTable', state.token, id);
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(res.message || 'Table deleted!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function saveCategory(e) {
  e.preventDefault();
  showLoading('Saving category…');
  try {
    await callServerT(12000, 'saveCategory', state.token, {
      CategoryName: $('cfgCatName').value.trim(),
      Description: $('cfgCatDesc').value.trim()
    });
    $('cfgCatName').value = '';
    $('cfgCatDesc').value = '';
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone('Category saved!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function editCategory(catId) {
  const cat = (state.categories || []).find(x => String(x.CategoryID) === String(catId));
  if (!cat) return;
  const newName = await posPrompt('Update Category Name:', cat.CategoryName || '', 'Edit Category');
  if (newName === null) return;
  const cleanName = String(newName).trim();
  if (!cleanName) {
    toast('Category name cannot be empty.', 'warning');
    return;
  }
  const newDesc = await posPrompt('Update Description (optional):', cat.Description || '', 'Edit Category Description');
  if (newDesc === null) return;

  showLoading('Updating category…');
  try {
    await callServerT(12000, 'saveCategory', state.token, {
      CategoryID: cat.CategoryID,
      CategoryName: cleanName,
      Description: String(newDesc).trim(),
      SortOrder: cat.SortOrder
    });
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone('Category updated!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function deleteCategory(catId) {
  const cat = (state.categories || []).find(x => String(x.CategoryID) === String(catId));
  if (!cat) return;
  if (!(await posConfirm(`Delete category "${cat.CategoryName}"?`, 'Delete Category'))) return;
  showLoading('Deleting category…');
  try {
    const res = await callServerT(12000, 'deleteCategory', state.token, catId);
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(res.message || 'Category deleted!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

function editUser(id) {
  const u = state.users.find(x => x.UserID === id);
  if (!u) return;
  if (!isGlobalAdmin() && u.Role === 'Admin') {
    toast('Non-Admin users cannot edit Admin accounts.', 'warning');
    return;
  }
  if (isSupervisor() && u.Role === 'Manager') {
    toast('Supervisors cannot edit Manager accounts.', 'warning');
    return;
  }
  $('cfgUserId').value = u.UserID;
  $('cfgUserFullName').value = u.FullName;
  $('cfgUserUsername').value = u.Username;
  $('cfgUserEmail').value = u.Email || '';
  $('cfgUserRole').value = u.Role;
  $('cfgUserBranch').value = u.BranchID || '';
  $('cfgUserPassword').value = '';
  $('cfgUserPassword').placeholder = '(Unchanged)';
  onCfgUserRoleChange();
  if ($('cfgUserPin')) {
    const existingPin = getStoredUserPin(u);
    $('cfgUserPin').value = existingPin.startsWith('sha256:') ? '' : existingPin;
    $('cfgUserPin').placeholder = existingPin ? 'PIN set (leave blank to keep)' : '4-6 digit PIN';
  }
  $('cfgUserFormTitle').textContent = `Edit User (${u.Username})`;
}

function resetUserForm() {
  $('cfgUserId').value = '';
  $('cfgUserFullName').value = '';
  $('cfgUserUsername').value = '';
  $('cfgUserEmail').value = '';
  $('cfgUserPassword').value = '';
  $('cfgUserPassword').placeholder = 'Password';
  $('cfgUserRole').value = 'Waiter';
  $('cfgUserBranch').value = '';
  if ($('cfgUserPin')) { $('cfgUserPin').value = ''; $('cfgUserPin').placeholder = '4-6 digit PIN'; }
  onCfgUserRoleChange();
  $('cfgUserFormTitle').textContent = 'Add / Edit User';
}

async function saveUser(e) {
  e.preventDefault();
  const roleVal = $('cfgUserRole').value;
  const rawPin = ($('cfgUserPin')?.value || '').trim();
  if (['Manager', 'Admin'].includes(roleVal) && rawPin && !/^\d{4,6}$/.test(rawPin)) {
    toast('Manager/Admin Approval PIN must be 4 to 6 numeric digits.', 'warning');
    $('cfgUserPin')?.focus();
    return;
  }

  showLoading('Saving user…');
  try {
    await callServerT(12000, 'saveUser', state.token, {
      UserID: $('cfgUserId').value,
      FullName: $('cfgUserFullName').value.trim(),
      Username: $('cfgUserUsername').value.trim(),
      Email: $('cfgUserEmail').value.trim(),
      Password: $('cfgUserPassword').value,
      Role: roleVal,
      PinCode: rawPin,
      BranchID: $('cfgUserBranch').value
    });
    resetUserForm();
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone('User saved!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function deleteUser(userId) {
  const u = (state.users || []).find(x => String(x.UserID) === String(userId));
  if (!u) return;
  if (!(await posConfirm(`Delete user "${u.FullName} (${u.Username})"?`, 'Delete User'))) return;
  showLoading('Deleting user…');
  try {
    const res = await callServerT(12000, 'deleteUser', state.token, userId);
    if ($('cfgUserId').value === userId) resetUserForm();
    const boot = await callServerT(15000, 'getBootstrapData', state.token);
    if (boot) applyBootData(boot);
    showDone(res.message || 'User deleted!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function loadActivityLogs() {
  if (!isGlobalAdmin()) return;
  try {
    const logs = await callServerT(12000, 'getActivityLog', state.token);
    setHtml($('logsTableBody'), (logs || []).map(l => `
      <tr>
        <td class="small">${new Date(l.Timestamp).toLocaleString()}</td>
        <td>${escapeHtml(l.UserID)}</td>
        <td><span class="badge bg-info text-dark">${escapeHtml(l.Action)}</span></td>
        <td>${escapeHtml(l.EntityType)} (${escapeHtml(l.EntityID)})</td>
        <td class="small text-muted">${escapeHtml(l.NewValue || '')}</td>
      </tr>`).join(''));
  } catch (e) {}
}

function setReportRange(preset) {
  const t = todayStr();
  if (preset === 'today') { $('reportStart').value = t; $('reportEnd').value = t; }
  else if (preset === '7d') { const d = new Date(); d.setDate(d.getDate() - 6); $('reportStart').value = d.toISOString().slice(0, 10); $('reportEnd').value = t; }
  else if (preset === 'month') { $('reportStart').value = t.slice(0, 8) + '01'; $('reportEnd').value = t; }
  else if (preset === 'all') { $('reportStart').value = ''; $('reportEnd').value = ''; }
  loadSalesReport();
}

async function loadSalesReport() {
  const startDate = $('reportStart').value, endDate = $('reportEnd').value;
  const scope = isGlobalAdmin() ? ($('reportBranchScope')?.value || 'ALL') : 'CURRENT';
  const allBranches = (scope === 'ALL');
  if ($('reportScopeBadge')) {
    const activeBr = state.branches.find(b => b.BranchID === state.activeBranchId);
    $('reportScopeBadge').textContent = allBranches ? 'All Branches (Consolidated)' : (activeBr ? activeBr.BranchName : 'Current Branch');
  }
  showLoading('Generating Sales Report…');
  try {
    const r = await callServerT(15000, 'getSalesReport', state.token, { startDate, endDate, allBranches });
    hideLoading();
    if (!r) return;
    window._lastSalesReport = r;
    const c = r.currency || curr();
    const restName = state.settings.RESTAURANT_NAME || 'Tuna Choice POS';
    const activeBr = state.branches.find(b => b.BranchID === state.activeBranchId);
    const scopeTitle = allBranches ? 'All Branches (Consolidated)' : (activeBr ? `${activeBr.BranchName} (${activeBr.BranchCode})` : 'Main Branch');
    const periodLabel = `${startDate || 'Beginning'} to ${endDate || 'Present'}`;
    const generatedAt = new Date().toLocaleString();

    if ($('reportHeaderMeta')) {
      $('reportHeaderMeta').innerHTML = `
        <div class="border rounded-3 p-3 bg-light d-flex flex-wrap justify-content-between align-items-center gap-2">
          <div>
            <h5 class="fw-bold mb-1">${escapeHtml(restName)} — Official Sales Report</h5>
            <div class="small text-muted">Branch Scope: <strong>${escapeHtml(scopeTitle)}</strong> &bull; Period: <strong>${escapeHtml(periodLabel)}</strong></div>
          </div>
          <div class="text-md-end small text-muted">
            <div>Generated By: <strong>${escapeHtml(state.user?.fullName || 'Admin')}</strong></div>
            <div>Printed / Generated: <strong>${escapeHtml(generatedAt)}</strong></div>
          </div>
        </div>`;
    }

    $('reportSummary').innerHTML = `
      <div class="row g-2 mb-2">
        <div class="col-6 col-md-3"><div class="stat-card bg-primary"><h6>Net Sales</h6><h4>${c}${r.totals.sales.toFixed(2)}</h4></div></div>
        <div class="col-6 col-md-3"><div class="stat-card bg-success"><h6>Paid Orders</h6><h4>${r.counts.paid}</h4></div></div>
        <div class="col-6 col-md-3"><div class="stat-card bg-warning"><h6>Discounts Given</h6><h4>${c}${r.totals.discount.toFixed(2)}</h4></div></div>
        <div class="col-6 col-md-3"><div class="stat-card bg-danger"><h6>Refunded / Voided</h6><h4>${c}${Number(r.totals.refunded || 0).toFixed(2)}</h4></div></div>
      </div>
      <div class="border rounded-3 p-2 px-3 bg-white small d-flex flex-wrap justify-content-between gap-2 text-muted">
        <span>Gross Subtotal: <strong class="text-dark">${c}${r.totals.subtotal.toFixed(2)}</strong></span>
        <span>Avg Order Value: <strong class="text-dark">${c}${r.averageOrderValue.toFixed(2)}</strong></span>
        <span>Items Sold: <strong class="text-dark">${escapeHtml(formatSoldBreakdownSummary(r.totals.itemsByUom))}</strong></span>
        <span>VAT Collected: <strong class="text-dark">${c}${r.totals.tax.toFixed(2)}</strong></span>
        <span>Service Charge: <strong class="text-dark">${c}${r.totals.service.toFixed(2)}</strong></span>
        <span>Open / Voided: <strong class="text-dark">${r.counts.open} / ${r.counts.cancelled}</strong></span>
      </div>`;

    if (allBranches && r.branchBreakdown && r.branchBreakdown.length) {
      $('reportBranchComparison').innerHTML = `<h6><i class="fa-solid fa-store text-warning me-1"></i>Sales Breakdown by Branch</h6>
        <div class="table-responsive"><table class="table table-sm table-bordered">
          <thead class="table-dark"><tr><th>Branch</th><th>Paid Orders</th><th>Gross Subtotal</th><th>Discounts</th><th>VAT</th><th>Net Sales</th><th>Avg Order</th><th>Share</th></tr></thead>
          <tbody>${r.branchBreakdown.map(b => `<tr>
            <td><strong>${escapeHtml(b.branchName)}</strong></td>
            <td>${b.orders}</td>
            <td>${c}${b.subtotal.toFixed(2)}</td>
            <td class="text-danger">-${c}${b.discount.toFixed(2)}</td>
            <td>${c}${b.tax.toFixed(2)}</td>
            <td class="fw-bold text-primary">${c}${b.sales.toFixed(2)}</td>
            <td>${c}${b.avgOrder.toFixed(2)}</td>
            <td>${b.share}%</td>
          </tr>`).join('')}</tbody>
        </table></div>`;
    } else {
      $('reportBranchComparison').innerHTML = '';
    }

    $('reportPaymentMethods').innerHTML = `<h6>Payment Methods</h6><div class="table-responsive"><table class="table table-sm table-bordered">
      <thead><tr><th>Method</th><th>Orders</th><th>Sales</th><th>Share</th></tr></thead>
      <tbody>${(r.paymentBreakdown.length ? r.paymentBreakdown : [{ method: '—', orders: 0, sales: 0, share: '0.0' }]).map(p => `<tr><td>${escapeHtml(p.method)}</td><td>${p.orders}</td><td>${c}${p.sales.toFixed(2)}</td><td>${p.share}%</td></tr>`).join('')}</tbody>
    </table></div>`;

    $('reportTopItems').innerHTML = `<h6>Top Selling Items</h6><div class="table-responsive"><table class="table table-sm table-bordered">
      <thead><tr><th>#</th><th>Item</th><th>Qty / Weight Sold</th><th>Avg Price</th><th>Gross Sales</th><th>Share</th></tr></thead>
      <tbody>${(r.topItems.length ? r.topItems : []).map((x, idx) => `<tr><td>${idx + 1}</td><td>${escapeHtml(x.name)}</td><td><strong>${x.quantity} ${escapeHtml(x.uom || 'Pcs')}</strong></td><td>${c}${x.avgPrice.toFixed(2)}</td><td>${c}${x.sales.toFixed(2)}</td><td>${x.share}%</td></tr>`).join('') || '<tr><td colspan="6" class="text-center text-muted">No items sold in selected range</td></tr>'}</tbody>
    </table></div>`;

    if ($('reportDiscountTaxBreakdown')) {
      $('reportDiscountTaxBreakdown').innerHTML = `
        <div class="row g-3">
          <div class="col-md-6">
            <h6>Discount Summary</h6>
            <div class="table-responsive">
              <table class="table table-sm table-bordered mb-0">
                <thead><tr><th>Discount Category</th><th class="text-center">Orders</th><th class="text-end">Amount</th></tr></thead>
                <tbody>
                  <tr><td>Senior Citizen / PWD Discount</td><td class="text-center">${r.counts.seniorOrders || 0}</td><td class="text-end text-danger">-${c}${Number(r.totals.seniorDiscount || 0).toFixed(2)}</td></tr>
                  <tr><td>Regular / Manual Discounts</td><td class="text-center">${r.counts.manualDiscountOrders || 0}</td><td class="text-end text-danger">-${c}${Number(r.totals.manualDiscount || 0).toFixed(2)}</td></tr>
                  <tr class="table-light fw-bold"><td>Total Discounts</td><td class="text-center">${(r.counts.seniorOrders || 0) + (r.counts.manualDiscountOrders || 0)}</td><td class="text-end text-danger">-${c}${r.totals.discount.toFixed(2)}</td></tr>
                </tbody>
              </table>
            </div>
          </div>
          <div class="col-md-6">
            <h6>Tax &amp; VAT Summary (Philippines)</h6>
            <div class="table-responsive">
              <table class="table table-sm table-bordered mb-0">
                <thead><tr><th>Classification</th><th class="text-end">Amount</th></tr></thead>
                <tbody>
                  <tr><td>VATable Sales (Net of VAT)</td><td class="text-end">${c}${Number(r.totals.vatableSales || 0).toFixed(2)}</td></tr>
                  <tr><td>VAT-Exempt Sales (SC/PWD)</td><td class="text-end">${c}${Number(r.totals.vatExemptSales || 0).toFixed(2)}</td></tr>
                  <tr><td>Less: SC/PWD VAT-Exempt Deducted</td><td class="text-end text-danger">-${c}${Number(r.totals.lessVat || 0).toFixed(2)}</td></tr>
                  <tr class="table-light fw-bold"><td>Output VAT Collected</td><td class="text-end">${c}${r.totals.tax.toFixed(2)}</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>`;
    }

    if ($('reportCategoryStaffOrderType')) {
      $('reportCategoryStaffOrderType').innerHTML = `
        <div class="row g-3">
          <div class="col-lg-4">
            <h6>Sales by Category</h6>
            <div class="table-responsive">
              <table class="table table-sm table-bordered mb-0">
                <thead><tr><th>Category</th><th class="text-center">Qty Sold</th><th class="text-end">Sales</th><th>Share</th></tr></thead>
                <tbody>${(r.categoryBreakdown || []).map(cat => `<tr><td>${escapeHtml(cat.category)}</td><td class="text-center">${escapeHtml(cat.qtyLabel)}</td><td class="text-end">${c}${cat.sales.toFixed(2)}</td><td>${cat.share}%</td></tr>`).join('') || '<tr><td colspan="4" class="text-center text-muted">No category data</td></tr>'}</tbody>
              </table>
            </div>
          </div>
          <div class="col-lg-4">
            <h6>Sales by Order Type</h6>
            <div class="table-responsive">
              <table class="table table-sm table-bordered mb-0">
                <thead><tr><th>Order Type</th><th class="text-center">Orders</th><th class="text-end">Sales</th><th>Share</th></tr></thead>
                <tbody>${(r.orderTypeBreakdown || []).map(ot => `<tr><td>${escapeHtml(ot.type)}</td><td class="text-center">${ot.orders}</td><td class="text-end">${c}${ot.sales.toFixed(2)}</td><td>${ot.share}%</td></tr>`).join('') || '<tr><td colspan="4" class="text-center text-muted">No order type data</td></tr>'}</tbody>
              </table>
            </div>
          </div>
          <div class="col-lg-4">
            <h6>Staff Performance</h6>
            <div class="table-responsive">
              <table class="table table-sm table-bordered mb-0">
                <thead><tr><th>Staff / Server</th><th class="text-center">Orders</th><th class="text-end">Sales</th><th>Share</th></tr></thead>
                <tbody>${(r.serverBreakdown || []).map(sv => `<tr><td>${escapeHtml(sv.server)}</td><td class="text-center">${sv.orders}</td><td class="text-end">${c}${sv.sales.toFixed(2)}</td><td>${sv.share}%</td></tr>`).join('') || '<tr><td colspan="4" class="text-center text-muted">No staff data</td></tr>'}</tbody>
              </table>
            </div>
          </div>
        </div>`;
    }

    if ($('reportHourly')) {
      $('reportHourly').innerHTML = `<h6>Hourly Sales Distribution (Peak Hours)</h6><div class="table-responsive"><table class="table table-sm table-bordered">
        <thead><tr><th>Hour Window</th><th class="text-center">Orders</th><th class="text-end">Sales</th><th>Share</th></tr></thead>
        <tbody>${(r.hourlyBreakdown || []).map(h => `<tr><td>${escapeHtml(h.label)}</td><td class="text-center">${h.orders}</td><td class="text-end">${c}${h.sales.toFixed(2)}</td><td>${h.share}%</td></tr>`).join('') || '<tr><td colspan="4" class="text-center text-muted">No hourly data in selected range</td></tr>'}</tbody>
      </table></div>`;
    }

    $('reportDaily').innerHTML = `<h6>Daily Sales Breakdown</h6><div class="table-responsive"><table class="table table-sm table-bordered">
      <thead><tr><th>Date</th><th>Orders</th><th>Subtotal</th><th>Discount</th><th>Tax</th><th>Service</th><th>Net Sales</th></tr></thead>
      <tbody>${(r.daily.length ? r.daily : []).map(d => `<tr><td>${d.date}</td><td>${d.orders}</td><td>${c}${d.subtotal.toFixed(2)}</td><td>-${c}${d.discount.toFixed(2)}</td><td>${c}${d.tax.toFixed(2)}</td><td>${c}${d.service.toFixed(2)}</td><td><strong>${c}${d.sales.toFixed(2)}</strong></td></tr>`).join('') || '<tr><td colspan="7" class="text-center text-muted">No paid orders in selected range</td></tr>'}</tbody>
    </table></div>`;

    $('reportOrders').innerHTML = `<h6>Paid Order Details (${r.orders.length})</h6><div class="table-responsive" style="max-height:360px;overflow:auto;"><table class="table table-sm table-bordered">
      <thead><tr><th>Date/Time</th>${allBranches ? '<th>Branch</th>' : ''}<th>Order #</th><th>Table</th><th>Customer</th><th>Payment &amp; Split</th><th class="text-end">Cash</th><th class="text-end">Non-Cash</th><th>Qty</th><th>Subtotal</th><th>Discount</th><th>Tax</th><th>Service</th><th class="text-end">Total</th></tr></thead>
      <tbody>${(r.orders.length ? r.orders : []).map(o => `<tr>
        <td class="small">${o.date} ${o.time}</td>
        ${allBranches ? `<td class="small fw-semibold">${escapeHtml(o.branch)}</td>` : ''}
        <td><strong>${escapeHtml(o.orderNumber)}</strong></td>
        <td>${escapeHtml(o.table)}</td>
        <td>${escapeHtml(o.customer)}</td>
        <td><span class="badge ${o.isHybrid ? 'bg-primary' : 'bg-secondary'}">${escapeHtml(o.method)}</span></td>
        <td class="text-end">${o.cashAmount > 0 ? c + o.cashAmount.toFixed(2) : '—'}</td>
        <td class="text-end">${o.nonCashAmount > 0 ? `${c}${o.nonCashAmount.toFixed(2)} <span class="small text-muted">(${escapeHtml(o.nonCashLabel)})</span>` : '—'}</td>
        <td>${o.itemQty}</td>
        <td>${c}${o.subtotal.toFixed(2)}</td>
        <td>-${c}${o.discount.toFixed(2)}</td>
        <td>${c}${o.tax.toFixed(2)}</td>
        <td>${c}${o.service.toFixed(2)}</td>
        <td class="text-end"><strong>${c}${o.total.toFixed(2)}</strong></td>
      </tr>`).join('') || `<tr><td colspan="${allBranches ? 14 : 13}" class="text-center text-muted">No orders</td></tr>`}</tbody>
    </table></div>`;

    if ($('reportRefunds')) {
      const refList = r.refunds || [];
      $('reportRefunds').innerHTML = `<h6 class="text-danger"><i class="fa-solid fa-rotate-left me-1"></i>Item Refunds &amp; Voided Orders Log (${refList.length})</h6><div class="table-responsive" style="max-height:280px;overflow:auto;"><table class="table table-sm table-bordered">
        <thead class="table-light"><tr><th>Date/Time</th>${allBranches ? '<th>Branch</th>' : ''}<th>Order #</th><th>Table</th><th>Action</th><th>Refunded Amt</th><th>Authorized By</th><th>Details &amp; Reason</th></tr></thead>
        <tbody>${refList.length ? refList.map(rf => `<tr>
          <td class="small">${escapeHtml(rf.dateTime)}</td>
          ${allBranches ? `<td class="small fw-semibold">${escapeHtml(rf.branch)}</td>` : ''}
          <td><strong>${escapeHtml(rf.orderNumber)}</strong></td>
          <td>${escapeHtml(rf.table)}</td>
          <td><span class="badge bg-danger">${escapeHtml(rf.action)}</span></td>
          <td class="text-danger fw-bold">${c}${Number(rf.amount || 0).toFixed(2)}</td>
          <td class="small">${escapeHtml(rf.staff)}</td>
          <td class="small text-muted">${escapeHtml(rf.details)}</td>
        </tr>`).join('') : `<tr><td colspan="${allBranches ? 8 : 7}" class="text-center text-muted">No item refunds or voided orders in selected range</td></tr>`}</tbody>
      </table></div>`;
    }

    if ($('reportSignatures')) {
      $('reportSignatures').innerHTML = `
        <div class="row g-4 text-center small text-muted pt-3 border-top">
          <div class="col-4">
            <div class="border-bottom border-dark mx-auto mb-1" style="height:28px;max-width:210px;"></div>
            <div class="fw-bold text-dark">${escapeHtml(state.user?.fullName || 'Prepared By')}</div>
            <div>Prepared By (Cashier / Staff)</div>
          </div>
          <div class="col-4">
            <div class="border-bottom border-dark mx-auto mb-1" style="height:28px;max-width:210px;"></div>
            <div class="fw-bold text-dark">Store Manager / Supervisor</div>
            <div>Verified By</div>
          </div>
          <div class="col-4">
            <div class="border-bottom border-dark mx-auto mb-1" style="height:28px;max-width:210px;"></div>
            <div class="fw-bold text-dark">Owner / Accounting</div>
            <div>Approved By</div>
          </div>
        </div>`;
    }
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

function exportSalesReportCsv() {
  const r = window._lastSalesReport;
  if (!r) return toast('Generate report first', 'warning');
  const esc = v => csvEscapeCell(v);
  const lines = [
    ['Sales Report', `${r.range.start || 'All'} to ${r.range.end || 'Present'}`].map(esc).join(','),
    ['Net Sales', r.totals.sales.toFixed(2), 'Paid Orders', r.counts.paid, 'Avg Order Value', r.averageOrderValue.toFixed(2), 'Discounts Given', r.totals.discount.toFixed(2), 'Refunded / Voided', Number(r.totals.refunded || 0).toFixed(2)].map(esc).join(','),
    ['VATable Sales', Number(r.totals.vatableSales || 0).toFixed(2), 'VAT-Exempt Sales', Number(r.totals.vatExemptSales || 0).toFixed(2), 'Less VAT', Number(r.totals.lessVat || 0).toFixed(2), 'Output VAT', r.totals.tax.toFixed(2), 'Service Charge', r.totals.service.toFixed(2)].map(esc).join(','),
    '',
    ['Payment Methods', 'Orders', 'Sales', 'Share'].map(esc).join(','),
    ...(r.paymentBreakdown || []).map(p => [p.method, p.orders, p.sales.toFixed(2), p.share + '%'].map(esc).join(',')),
    '',
    ['Top Selling Items', 'Qty Sold', 'Unit', 'Avg Price', 'Gross Sales', 'Share'].map(esc).join(','),
    ...(r.topItems || []).map(x => [x.name, x.quantity, x.uom || 'Pcs', x.avgPrice.toFixed(2), x.sales.toFixed(2), x.share + '%'].map(esc).join(',')),
    '',
    ['Sales by Category', 'Qty Sold', 'Gross Sales', 'Share'].map(esc).join(','),
    ...(r.categoryBreakdown || []).map(cItem => [cItem.category, cItem.qtyLabel, cItem.sales.toFixed(2), cItem.share + '%'].map(esc).join(',')),
    '',
    ['Staff Performance', 'Orders', 'Net Sales', 'Share'].map(esc).join(','),
    ...(r.serverBreakdown || []).map(sv => [sv.server, sv.orders, sv.sales.toFixed(2), sv.share + '%'].map(esc).join(',')),
    '',
    ['Date', 'Time', 'Branch', 'Order #', 'Table', 'Customer', 'Payment & Split', 'Cash Amount', 'Non-Cash Method', 'Non-Cash Amount', 'Qty', 'Subtotal', 'Discount', 'Tax', 'Service', 'Total'].map(esc).join(','),
    ...r.orders.map(o => [o.date, o.time, o.branch, o.orderNumber, o.table, o.customer, o.method, Number(o.cashAmount || 0).toFixed(2), o.nonCashLabel || '', Number(o.nonCashAmount || 0).toFixed(2), o.itemQty, o.subtotal.toFixed(2), o.discount.toFixed(2), o.tax.toFixed(2), o.service.toFixed(2), o.total.toFixed(2)].map(esc).join(',')),
    '',
    ['Item Refunds & Voided Orders', 'Branch', 'Order #', 'Table', 'Action', 'Refunded Amount', 'Authorized By', 'Details'].map(esc).join(','),
    ...(r.refunds || []).map(rf => [rf.dateTime, rf.branch, rf.orderNumber, rf.table, rf.action, Number(rf.amount || 0).toFixed(2), rf.staff, rf.details].map(esc).join(','))
  ];
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `sales_report_${r.range.start || 'all'}.csv`;
  a.click();
}

function printSalesReport() {
  if (!window._lastSalesReport) {
    toast('Generate the Sales Report first.', 'warning');
    return;
  }
  const el = $('salesReportPrintArea');
  if (!el) return;
  const w = window.open('', '_blank', 'width=980,height=780');
  if (!w) {
    toast('Please allow pop-ups to print the Sales Report.', 'warning');
    return;
  }
  w.document.write(`<!DOCTYPE html><html><head><title>Sales Report</title>
    <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css" rel="stylesheet">
    <style>
      body { padding: 18px; font-family: system-ui, -apple-system, sans-serif; color: #000; }
      .stat-card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 12px; background: #f8fafc !important; color: #000 !important; }
      .stat-card h6 { font-size: 0.72rem; text-transform: uppercase; color: #475569; margin-bottom: 2px; }
      .stat-card h4 { font-weight: 700; margin-bottom: 0; }
      h6 { font-weight: 700; margin-top: 12px; }
      table { font-size: 0.8rem; }
      .table-responsive { max-height: none !important; overflow: visible !important; }
      @media print {
        @page { margin: 12mm; }
        body { padding: 0; }
      }
    </style>
  </head><body>${el.innerHTML}
  <script>window.onload=function(){window.print();setTimeout(()=>window.close(),300);}<\/script></body></html>`);
  w.document.close();
}

function renderEODReportHtml(r) {
  if (!r) return;
  const c = r.currency || curr();
  const warnBadge = $('eodOpenWarningBadge');
  if (warnBadge) {
    if (r.counts.open > 0) {
      warnBadge.style.display = 'inline-block';
      warnBadge.textContent = `${r.counts.open} Open Order(s) Pending`;
    } else {
      warnBadge.style.display = 'none';
    }
  }

  const cd = r.cashDrawer || {
    openingFloat: getEodOpeningFloat(),
    cashSales: 0,
    expectedCash: getEodOpeningFloat(),
    actualCash: getEodActualCash(),
    variance: null
  };
  const hasActual = cd.actualCash !== null && cd.actualCash !== undefined;
  const varianceVal = hasActual ? Number(cd.variance || 0) : null;
  let varianceBadge = '<span class="text-muted">Not entered</span>';
  if (hasActual) {
    if (Math.abs(varianceVal) < 0.01) {
      varianceBadge = `<strong class="text-success">${c}0.00 (BALANCED)</strong>`;
    } else if (varianceVal > 0) {
      varianceBadge = `<strong class="text-primary">+${c}${varianceVal.toFixed(2)} (OVER)</strong>`;
    } else {
      varianceBadge = `<strong class="text-danger">-${c}${Math.abs(varianceVal).toFixed(2)} (SHORT)</strong>`;
    }
  }

  $('eodReport').innerHTML = `<div class="border p-3 bg-light rounded" id="eodPrintArea">
    <div class="d-flex justify-content-between align-items-start border-bottom pb-2 mb-3">
      <div>
        <h5 class="fw-bold mb-0">${escapeHtml(r.restaurantName || state.settings.RESTAURANT_NAME || 'Tuna Choice POS')}</h5>
        <div class="small text-muted">${escapeHtml(r.branchName || '')} ${r.branchAddress ? '• ' + escapeHtml(r.branchAddress) : ''}</div>
      </div>
      <div class="text-end small">
        <div class="fw-bold text-primary">Z-READING #${escapeHtml(r.reportNo || 'Z-' + r.date.replace(/-/g, ''))}</div>
        <div>Business Date: <strong>${escapeHtml(r.date)}</strong></div>
        <div class="text-muted">Generated: ${escapeHtml(r.printedAt || new Date().toLocaleString())}</div>
      </div>
    </div>

    <div class="row g-2 mb-3">
      <div class="col-6 col-md-3"><div class="border rounded bg-white p-2 text-center"><div class="small text-muted">Paid Orders</div><strong class="fs-5 text-success">${r.counts.paid}</strong></div></div>
      <div class="col-6 col-md-3"><div class="border rounded bg-white p-2 text-center"><div class="small text-muted">Items Sold</div><strong class="fs-6 text-dark">${escapeHtml(formatSoldBreakdownSummary(r.counts.itemsByUom))}</strong></div></div>
      <div class="col-6 col-md-3"><div class="border rounded bg-white p-2 text-center"><div class="small text-muted">Cancelled / Voided</div><strong class="fs-5 text-danger">${r.counts.cancelled}</strong></div></div>
      <div class="col-6 col-md-3"><div class="border rounded bg-white p-2 text-center"><div class="small text-muted">Open Orders</div><strong class="fs-5 text-warning">${r.counts.open}</strong></div></div>
    </div>

    <div class="row g-3">
      <div class="col-md-6">
        <div class="border rounded bg-white p-3 h-100">
          <h6 class="fw-bold border-bottom pb-1 mb-2"><i class="fa-solid fa-coins text-warning me-1"></i>Sales &amp; Tax Breakdown</h6>
          <div class="d-flex justify-content-between small mb-1"><span>Gross Subtotal:</span><span>${c}${Number(r.totals.subtotal || 0).toFixed(2)}</span></div>
          ${Number(r.totals.lessVat || 0) > 0 ? `<div class="d-flex justify-content-between small mb-1"><span>Less: SC/PWD VAT-Exempt:</span><span class="text-danger">-${c}${Number(r.totals.lessVat).toFixed(2)}</span></div>` : ''}
          ${Number(r.totals.seniorDiscount || 0) > 0 ? `<div class="d-flex justify-content-between small mb-1"><span>Senior / PWD Discounts:</span><span class="text-danger">-${c}${Number(r.totals.seniorDiscount).toFixed(2)}</span></div>` : ''}
          ${Number(r.totals.regularDiscount || 0) > 0 ? `<div class="d-flex justify-content-between small mb-1"><span>Regular / Promo Discounts:</span><span class="text-danger">-${c}${Number(r.totals.regularDiscount).toFixed(2)}</span></div>` : ''}
          <div class="d-flex justify-content-between small mb-1"><span>Total Discounts:</span><span class="text-danger">-${c}${Number(r.totals.discount || 0).toFixed(2)}</span></div>
          <div class="d-flex justify-content-between small mb-1"><span>Service Charge:</span><span>${c}${Number(r.totals.serviceCharge || 0).toFixed(2)}</span></div>
          <hr class="my-2">
          <div class="d-flex justify-content-between small mb-1"><span>VATable Sales:</span><span>${c}${Number(r.totals.vatableSales || 0).toFixed(2)}</span></div>
          <div class="d-flex justify-content-between small mb-1"><span>VAT-Exempt Sales:</span><span>${c}${Number(r.totals.vatExemptSales || 0).toFixed(2)}</span></div>
          <div class="d-flex justify-content-between small mb-1"><span>VAT Amount:</span><span>${c}${Number(r.totals.tax || 0).toFixed(2)}</span></div>
          <hr class="my-2">
          <div class="d-flex justify-content-between fs-5 fw-bold text-danger"><span>NET TOTAL SALES:</span><span>${c}${Number(r.totals.sales || 0).toFixed(2)}</span></div>
          ${Number(r.totals.refunded || 0) > 0 ? `<div class="d-flex justify-content-between small text-danger mt-1 pt-1 border-top"><span>Total Refunded / Voided:</span><strong>-${c}${Number(r.totals.refunded).toFixed(2)}</strong></div>` : ''}
        </div>
      </div>

      <div class="col-md-6">
        <div class="border rounded bg-white p-3 mb-3">
          <h6 class="fw-bold border-bottom pb-1 mb-2"><i class="fa-solid fa-cash-register text-success me-1"></i>Cash Drawer Reconciliation</h6>
          <div class="d-flex justify-content-between small mb-1"><span>Opening Cash Float:</span><strong>${c}${Number(cd.openingFloat || 0).toFixed(2)}</strong></div>
          <div class="d-flex justify-content-between small mb-1"><span>+ Net Cash Sales:</span><strong class="text-success">+${c}${Number(cd.cashSales || 0).toFixed(2)}</strong></div>
          <div class="d-flex justify-content-between small mb-1 border-top pt-1"><span>Expected Cash in Drawer:</span><strong class="text-primary">${c}${Number(cd.expectedCash || 0).toFixed(2)}</strong></div>
          <div class="d-flex justify-content-between small mb-1"><span>Actual Cash Counted:</span><strong>${hasActual ? c + Number(cd.actualCash).toFixed(2) : '<span class="text-muted">—</span>'}</strong></div>
          <div class="d-flex justify-content-between small border-top pt-1"><span>Over / Short Variance:</span>${varianceBadge}</div>
        </div>

        <div class="border rounded bg-white p-3">
          <h6 class="fw-bold border-bottom pb-1 mb-2"><i class="fa-solid fa-wallet text-primary me-1"></i>Payment Method Totals</h6>
          <table class="table table-sm mb-0">
            <thead><tr><th>Method</th><th class="text-center">Txns</th><th class="text-end">Total</th></tr></thead>
            <tbody>
              ${(r.paymentBreakdown && r.paymentBreakdown.length ? r.paymentBreakdown : [{ method: 'None', count: 0, total: 0 }]).map(p => `
                <tr>
                  <td>${escapeHtml(p.method)}</td>
                  <td class="text-center">${p.count}</td>
                  <td class="text-end fw-semibold">${c}${Number(p.total || 0).toFixed(2)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="border rounded bg-white p-3 mt-3">
      <h6 class="fw-bold border-bottom pb-1 mb-2"><i class="fa-solid fa-utensils text-secondary me-1"></i>Selling Items Summary (${escapeHtml(formatSoldBreakdownSummary(r.counts.itemsByUom))})</h6>
      <div class="table-responsive">
        <table class="table table-sm table-striped mb-0">
          <thead><tr><th>Menu Item</th><th class="text-center">Qty / Weight Sold</th><th class="text-end">Total Sales</th></tr></thead>
          <tbody>
            ${(r.itemsSold && r.itemsSold.length ? r.itemsSold : []).map(it => `
              <tr>
                <td>${escapeHtml(it.name)}</td>
                <td class="text-center fw-bold">${it.quantity} ${escapeHtml(it.uom || 'Pcs')}</td>
                <td class="text-end">${c}${Number(it.total || 0).toFixed(2)}</td>
              </tr>`).join('') || '<tr><td colspan="3" class="text-center text-muted small">No items sold on this date.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>

    ${(r.refundLogs && r.refundLogs.length) ? `
    <div class="border border-danger rounded bg-white p-3 mt-3">
      <h6 class="fw-bold text-danger border-bottom pb-1 mb-2"><i class="fa-solid fa-rotate-left me-1"></i>Item Refunds &amp; Voided Orders Log (${r.refundLogs.length})</h6>
      <div class="table-responsive">
        <table class="table table-sm mb-0">
          <thead><tr><th>Time</th><th>Order #</th><th>Table</th><th>Action</th><th class="text-end">Refund Amt</th><th>Details &amp; Reason</th></tr></thead>
          <tbody>
            ${r.refundLogs.map(rf => `
              <tr>
                <td class="small">${escapeHtml(rf.time)}</td>
                <td><strong>${escapeHtml(rf.orderNumber)}</strong></td>
                <td>${escapeHtml(rf.table)}</td>
                <td><span class="badge bg-danger">${escapeHtml(rf.action)}</span></td>
                <td class="text-end text-danger fw-bold">${c}${Number(rf.amount || 0).toFixed(2)}</td>
                <td class="small text-muted">${escapeHtml(rf.details)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>` : ''}

    <div class="border rounded bg-white p-3 mt-3">
      <h6 class="fw-bold border-bottom pb-1 mb-2"><i class="fa-solid fa-list-ol text-primary me-1"></i>Daily Transaction Log (${(r.transactionLogs || []).length} orders)</h6>
      <div class="table-responsive" style="max-height: 260px; overflow-y: auto;">
        <table class="table table-sm table-hover mb-0">
          <thead><tr><th>Time</th><th>Order #</th><th>Table</th><th>Customer</th><th>Payment</th><th>Status</th><th class="text-end">Total</th></tr></thead>
          <tbody>
            ${(r.transactionLogs && r.transactionLogs.length ? r.transactionLogs : []).map(tx => `
              <tr>
                <td class="small">${escapeHtml(tx.time)}</td>
                <td><strong>${escapeHtml(tx.orderNumber)}</strong></td>
                <td>${escapeHtml(tx.table)}</td>
                <td class="small">${escapeHtml(tx.customer)}</td>
                <td class="small">${escapeHtml(tx.method)}</td>
                <td><span class="badge ${tx.paymentStatus === 'PAID' ? 'bg-success' : (['VOIDED', 'CANCELLED', 'REFUNDED'].includes(tx.paymentStatus) || ['VOIDED', 'CANCELLED'].includes(tx.status) ? 'bg-danger' : 'bg-warning text-dark')}">${escapeHtml(tx.status)}</span></td>
                <td class="text-end fw-semibold">${c}${Number(tx.total || 0).toFixed(2)}</td>
              </tr>`).join('') || '<tr><td colspan="7" class="text-center text-muted small">No transactions recorded on this date.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>

    <div class="d-flex justify-content-between small text-muted border-top mt-3 pt-2">
      <span>Generated by: <strong>${escapeHtml(r.generatedBy || state.user?.fullName || 'Admin')}</strong></span>
      <span>Signature: ______________________</span>
    </div>
  </div>`;
}

async function loadEODReport() {
  const dateVal = $('eodDate').value || todayStr();
  saveEodDrawerValues();
  const openingFloat = getEodOpeningFloat();
  const actualCash = getEodActualCash();
  showLoading('Generating Z-Reading…');
  try {
    const r = await callServerT(15000, 'getEndOfDayReport', state.token, dateVal, openingFloat, actualCash);
    hideLoading();
    if (!r) return;
    window._lastEOD = r;
    state.eodGenerated = dateVal;
    renderEODReportHtml(r);
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function loadEodHistory() {
  const tbody = $('eodHistoryBody');
  if (!tbody || !navigator.onLine) return;
  const c = curr();
  const canDelete = isGlobalAdmin();
  try {
    const list = await callServerT(12000, 'getEodHistory', state.token);
    window._eodHistoryList = list || [];
    setHtml(tbody, (list && list.length) ? list.map((row, idx) => `
      <tr>
        <td><strong>${escapeHtml(row.BusinessDate)}</strong></td>
        <td class="small text-muted">${row.ClosedAt ? new Date(row.ClosedAt).toLocaleString() : '—'}</td>
        <td class="text-end fw-bold text-primary">${c}${Number(row.TotalSales || 0).toFixed(2)}</td>
        <td class="text-end text-danger">-${c}${Number(row.TotalDiscount || 0).toFixed(2)}</td>
        <td class="text-end">${c}${Number(row.TotalVatableSales || 0).toFixed(2)}</td>
        <td class="text-end">${c}${Number(row.TotalVatExemptSales || 0).toFixed(2)}</td>
        <td class="text-end">${c}${Number(row.TotalVat || 0).toFixed(2)}</td>
        <td class="text-end text-nowrap">
          <button class="btn btn-sm btn-outline-primary me-1" onclick="viewArchivedEOD(${idx})" title="View Z-Reading">
            <i class="fa-solid fa-eye"></i>
          </button>
          ${canDelete ? `<button class="btn btn-sm btn-outline-danger" onclick="deleteArchivedEOD('${row.ReportID}', '${escapeHtml(row.BusinessDate)}')" title="Delete Z-Reading Closing">
            <i class="fa-solid fa-trash"></i>
          </button>` : ''}
        </td>
      </tr>`).join('') : '<tr><td colspan="8" class="text-center text-muted small py-2">No archived Z-Readings found for this branch yet.</td></tr>');
  } catch (err) {
    console.warn('EOD history load error:', err);
  }
}

async function deleteArchivedEOD(reportId, businessDate) {
  if (!isGlobalAdmin()) {
    toast('Only Admin users can delete Z-Reading closing records.', 'danger');
    return;
  }
  const ok = await posConfirm(
    `Delete Z-Reading closing record for ${businessDate}?`,
    'Delete Z-Reading Closing'
  );
  if (!ok) return;

  const approver = await verifyManagerOrAdminPin(`delete Z-Reading closing (${businessDate})`);
  if (!approver) return;

  showLoading('Deleting Z-Reading closing…');
  try {
    const res = await callServerT(12000, 'deleteEodReport', state.token, reportId);
    if (window._lastEOD && window._lastEOD.date === businessDate) {
      window._lastEOD = null;
      state.eodGenerated = null;
      if ($('eodReport')) $('eodReport').innerHTML = '';
    }
    await loadEodHistory();
    loadAdminStats();
    showDone(res.message || 'Z-Reading deleted!');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

function viewArchivedEOD(idx) {
  const row = (window._eodHistoryList || [])[idx];
  if (!row) return;
  const r = row.ReportJson && typeof row.ReportJson === 'object' ? row.ReportJson : {
    restaurantName: state.settings.RESTAURANT_NAME || 'Tuna Choice POS',
    reportNo: 'Z-' + String(row.BusinessDate || '').replace(/-/g, ''),
    date: row.BusinessDate,
    currency: curr(),
    counts: {
      paid: row.PaidOrdersCount || 0,
      cancelled: row.CancelledOrdersCount || 0,
      open: row.OpenOrdersCount || 0,
      itemsQty: 0
    },
    paymentBreakdown: [],
    totals: {
      subtotal: row.TotalSubtotal || 0,
      lessVat: row.TotalLessVat || 0,
      discount: row.TotalDiscount || 0,
      serviceCharge: row.TotalServiceCharge || 0,
      tax: row.TotalVat || 0,
      vatableSales: row.TotalVatableSales || 0,
      vatExemptSales: row.TotalVatExemptSales || 0,
      sales: row.TotalSales || 0
    },
    itemsSold: []
  };
  window._lastEOD = r;
  $('eodDate').value = r.date;
  syncEodDrawerInputs();
  renderEODReportHtml(r);
}

function printEODReport() {
  const el = $('eodPrintArea');
  if (!el) return toast('Generate Z-Reading report first.', 'warning');
  const w = window.open('', '_blank', 'width=850,height=750');
  if (!w) return toast('Please allow pop-ups to print Z-Reading.', 'warning');
  w.document.write(`<!DOCTYPE html><html><head><title>Z-Reading Report</title>
    <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.0/dist/css/bootstrap.min.css" rel="stylesheet">
    <style>body{padding:20px;font-family:system-ui,-apple-system,sans-serif;}@media print{@page{margin:10mm;}}</style>
  </head><body>${el.innerHTML}
  <script>window.onload=function(){window.print();setTimeout(()=>window.close(),300);}<\/script></body></html>`);
  w.document.close();
}

async function closePOS() {
  const dateVal = $('eodDate').value || todayStr();
  if (state.eodGenerated !== dateVal) { showModal('eodRequiredModal'); return; }
  if (!(await posConfirm(`Close POS for ${dateVal}, archive Z-Reading, and reset branch tables?`, 'Close POS'))) return;
  showLoading('Closing POS…');
  try {
    const res = await callServerT(20000, 'archiveAndResetPOS', state.token, dateVal);
    state.eodGenerated = null;
    loadEodHistory();
    loadAdminStats();
    showDone(res.message || 'POS Closed!', () => poll(true));
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

async function downloadZipBackup() {
  showLoading('Preparing branch backup…');
  try {
    const data = await callServerT(20000, 'exportBackup', state.token);
    hideLoading();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `pos_backup_${state.activeBranchId}_${todayStr()}.json`;
    a.click();
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

/* ============================================================
   RECEIPT & KITCHEN TICKET PRINTING
   ============================================================ */
function getPrintMode() { return lsGet('pos_print_mode') || 'thermal'; }
function setPrintMode(m) {
  lsSet('pos_print_mode', m);
  document.querySelectorAll('.print-mode-select').forEach(s => s.value = m);
}
function getPrintCss(mode) {
  return mode === 'standard'
    ? '@page{size:auto;margin:12mm;}body{font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:12px;color:#000;}'
    : '@page{size:80mm auto;margin:2mm;}body{font-family:"Courier New",monospace;width:76mm;margin:0 auto;padding:4px;font-size:12px;color:#000;}';
}

async function viewReceipt(orderId, showKitchenBtn = false) {
  showLoading('Loading receipt…');
  try {
    const data = await callServerT(12000, 'getReceiptData', state.token, orderId);
    hideLoading();
    if (!data) return;
    window._lastReceiptOrderId = orderId;
    const kitchenBtn = $('btnReceiptPrintKitchen');
    if (kitchenBtn) kitchenBtn.classList.toggle('d-none', !showKitchenBtn);

    const o = data.order, items = data.items || [], payments = data.payments || [], c = curr();
    const activeBr = state.branches.find(b => b.BranchID === (o.BranchID || state.activeBranchId));
    const vatPct = Number(state.settings.TAX_RATE || 12);
    const isSenior = o.DiscountType === 'Senior/PWD';
    const lessVat = Number(o.LessVat || 0);
    const vatableSales = Number(o.VatableSales || 0);
    const vatExemptSales = Number(o.VatExemptSales || 0);

    $('receiptPreviewContent').innerHTML = `
      <div class="text-center mb-2">
        <h5 class="fw-bold mb-0">${escapeHtml(data.settings.RESTAURANT_NAME || 'Tuna Choice POS')}</h5>
        <div class="small fw-semibold">${escapeHtml(activeBr ? activeBr.BranchName : '')}</div>
        ${activeBr && activeBr.Address ? `<div class="small text-muted">${escapeHtml(activeBr.Address)}</div>` : ''}
        <div class="small">${new Date(o.CreatedAt).toLocaleString()}</div>
      </div><hr>
      <div class="small mb-2">
        Order: <strong>${escapeHtml(o.OrderNumber)}</strong><br>
        Table: ${escapeHtml(o.TableNumber || 'Takeout')}<br>
        Customer: <strong>${escapeHtml(o.CustomerName || 'Walk-In Customer')}</strong><br>
        ${isSenior && o.SeniorPwdId ? `SC/PWD ID: <strong>${escapeHtml(o.SeniorPwdId)}</strong><br>` : ''}
        Cashier: ${escapeHtml(o.CounterName || '')}
      </div><hr>
      ${items.map(i => `<div class="d-flex justify-content-between small">
        <span>${formatOrderItemQtyLabel(i)} ${escapeHtml(i.ItemNameSnapshot || i.ItemName)}</span>
        <span>${c}${(Number(i.UnitPriceSnapshot || i.UnitPrice || 0) * Number(i.Quantity || i.Qty || 1)).toFixed(2)}</span>
      </div>`).join('')}<hr>
      <div class="small">
        <div class="d-flex justify-content-between"><span>Subtotal</span><span>${c}${Number(o.Subtotal || 0).toFixed(2)}</span></div>
        ${lessVat > 0 ? `<div class="d-flex justify-content-between"><span>Less: VAT-Exempt (${vatPct}%)</span><span>-${c}${lessVat.toFixed(2)}</span></div>` : ''}
        ${Number(o.Discount || 0) > 0 ? `<div class="d-flex justify-content-between"><span>${isSenior ? `SC/PWD Discount (${getSeniorPct()}%)` : 'Discount'}</span><span>-${c}${Number(o.Discount).toFixed(2)}</span></div>` : ''}
        ${Number(o.ServiceCharge || 0) > 0 ? `<div class="d-flex justify-content-between"><span>Service Charge</span><span>${c}${Number(o.ServiceCharge).toFixed(2)}</span></div>` : ''}
        <div class="d-flex justify-content-between fw-bold fs-6 mt-1"><span>TOTAL</span><span>${c}${Number(o.GrandTotal || 0).toFixed(2)}</span></div>
      </div><hr>
      <div class="small">
        ${isSenior ? `
          <div class="d-flex justify-content-between"><span>VAT-Exempt Sales:</span><span>${c}${vatExemptSales.toFixed(2)}</span></div>
          <div class="d-flex justify-content-between"><span>VAT Amount:</span><span>${c}0.00</span></div>
        ` : (Number(o.Tax || 0) > 0 ? `
          <div class="d-flex justify-content-between"><span>VATable Sales:</span><span>${c}${vatableSales.toFixed(2)}</span></div>
          <div class="d-flex justify-content-between"><span>VAT (${vatPct}%):</span><span>${c}${Number(o.Tax).toFixed(2)}</span></div>
        ` : '')}
      </div>${(isSenior || Number(o.Tax || 0) > 0) ? '<hr>' : ''}
      ${payments.map(p => `<div class="small">
        Paid (${escapeHtml(p.PaymentMethod === 'Delivery' && p.DeliveryPlatform ? `Delivery - ${p.DeliveryPlatform}` : p.PaymentMethod)}): ${c}${Number(p.AmountPaid || 0).toFixed(2)}<br>
        ${p.ReferenceNumber ? `Ref #: ${escapeHtml(p.ReferenceNumber)}<br>` : ''}
        Change: ${c}${Number(p.ChangeAmount || 0).toFixed(2)}
      </div>`).join('')}
      <div class="text-center small mt-3">${escapeHtml(data.settings.RECEIPT_FOOTER || 'Thank you!')}</div>`;
    setPrintMode(getPrintMode());
    showModal('receiptModal');
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}

function printReceipt() {
  const mode = getPrintMode(), w = window.open('', '_blank', 'width=420,height=650');
  if (!w) return toast('Allow pop-ups to print', 'warning');
  w.document.write(`<!DOCTYPE html><html><head><title>Receipt</title><style>${getPrintCss(mode)}
    .d-flex{display:flex;justify-content:space-between;}.text-center{text-align:center;}.fw-bold{font-weight:bold;}
    .small{font-size:11px;}.fs-6{font-size:14px;}hr{border:0;border-top:1px dashed #000;margin:6px 0;}
  </style></head><body>${$('receiptPreviewContent').innerHTML}
  <script>window.onload=function(){window.print();setTimeout(()=>window.close(),250);}<\/script></body></html>`);
  w.document.close();
}

function printKitchenFromReceiptModal() {
  const orderId = window._lastReceiptOrderId;
  if (!orderId) return;
  hideModal('receiptModal');
  openKitchenTicketModal(orderId);
}

function openKitchenTicketModal(orderId) {
  const o = state.orders.find(x => x.OrderID === orderId);
  if (!o) return;
  $('kitchenTicketPreviewContent').innerHTML = `
    <div class="text-center mb-2"><h5 class="fw-bold mb-0">KITCHEN TICKET</h5>
      <div class="small">${new Date(o.CreatedAt).toLocaleTimeString()}</div></div><hr>
    <div class="mb-2"><strong>${escapeHtml(o.OrderNumber)}</strong> &bull; <strong>${escapeHtml(o.TableNumber || 'Takeout')}</strong><br>
      <span class="small">Customer: <strong>${escapeHtml(o.CustomerName || 'Walk-In')}</strong></span><br>
      <span class="small">Waiter: ${escapeHtml(o.WaiterName || '—')}</span></div><hr>
    ${(o.items || []).map(i => `<div class="mb-2"><strong>${formatOrderItemQtyLabel(i)} ${escapeHtml(i.ItemNameSnapshot || i.ItemName)}</strong>
      <div class="small text-muted">[${escapeHtml(i.Station || 'Kitchen')}]</div></div>`).join('')}<hr>
    <div class="text-center small">*** END OF TICKET ***</div>`;
  setPrintMode(getPrintMode());
  showModal('kitchenTicketModal');
}

function printKitchenTicketNow() {
  const mode = getPrintMode(), w = window.open('', '_blank', 'width=420,height=600');
  if (!w) return toast('Allow pop-ups to print', 'warning');
  w.document.write(`<!DOCTYPE html><html><head><title>Kitchen Ticket</title><style>${getPrintCss(mode)}
    .text-center{text-align:center;}.fw-bold{font-weight:bold;}.small{font-size:11px;}hr{border:0;border-top:1px dashed #000;margin:6px 0;}
  </style></head><body>${$('kitchenTicketPreviewContent').innerHTML}
  <script>window.onload=function(){window.print();setTimeout(()=>window.close(),250);}<\/script></body></html>`);
  w.document.close();
}

/* ============================================================
   HELP & PASSWORD CHANGE
   ============================================================ */
function openHelpModal() { showModal('helpModal'); }

function printSystemHelpGuide() {
  const restName = escapeHtml(state.settings.RESTAURANT_NAME || 'Tuna Choice POS');
  const printedAt = new Date().toLocaleString();
  const w = window.open('', '_blank', 'width=380,height=720');
  if (!w) return toast('Please allow pop-ups to print the thermal guide.', 'warning');

  w.document.write(`<!DOCTYPE html><html><head><title>POS Quick Guide (80mm)</title><style>
    @page { size: 80mm auto; margin: 2mm; }
    body {
      font-family: "Courier New", Courier, monospace;
      width: 74mm;
      margin: 0 auto;
      padding: 4px;
      font-size: 11px;
      line-height: 1.32;
      color: #000;
    }
    .center { text-align: center; }
    .bold { font-weight: bold; }
    .title { font-size: 14px; font-weight: bold; letter-spacing: 0.5px; }
    .sec { font-size: 12px; font-weight: bold; margin-top: 6px; margin-bottom: 2px; text-transform: uppercase; border-bottom: 1px solid #000; }
    .item { margin-bottom: 4px; }
    hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; }
  </style></head><body>
    <div class="center">
      <div class="title">${restName}</div>
      <div class="bold">OPERATIONS QUICK MANUAL</div>
      <div>${escapeHtml(APP_VERSION)} &bull; ${escapeHtml(printedAt)}</div>
    </div>
    <hr>

    <div class="sec">1. Roles &amp; Screens</div>
    <div class="item"><span class="bold">DASHBOARD:</span> Table status, reservations, table transfers, table merges, serve checklist &amp; new orders.</div>
    <div class="item"><span class="bold">COUNTER:</span> Settle Single, Hybrid Split, or Delivery orders; SC/PWD &amp; manual discounts; receipts; item refunds/voids (PIN).</div>
    <div class="item"><span class="bold">KITCHEN (KDS):</span> Accept tickets, set prep ETA mins, mark Ready &amp; print kitchen tickets.</div>
    <div class="item"><span class="bold">ADMIN SETTING:</span> Branch settings, menu, tables, categories, users/PINs, reports &amp; Z-Reading.</div>

    <div class="sec">2. Core POS Workflows</div>
    <div class="item"><span class="bold">NEW ORDER:</span> Pick category or search item, adjust Qty/Kg in basket, select table/Takeout &amp; Submit (works offline).</div>
    <div class="item"><span class="bold">TABLES:</span> Tap Available table to Reserve; tap Reserved table to edit/release/move; use Transfer or Merge Tables for active orders.</div>
    <div class="item"><span class="bold">PAYMENTS &amp; VAT:</span> Cash, GCash, Maya, Card, Other, Hybrid Split, or Delivery (Food Panda, GrabFood, Maxim). SC/PWD applies % off &amp; VAT-exempt (ID # req). Manual discount &amp; refunds require Manager/Admin PIN.</div>
    <div class="item"><span class="bold">SERVE CHECKLIST:</span> Check ready items &amp; served qty. Partial serves stay PREPARING until all items are SERVED.</div>

    <div class="sec">3. Reports &amp; Logs</div>
    <div class="item"><span class="bold">SALES REPORT:</span> Filter by date &amp; branch scope; view net sales, VAT/discounts, payment splits, top items, refunds log &amp; export CSV.</div>
    <div class="item"><span class="bold">ACTIVITY LOG:</span> Admin audit trail of orders, payments, refunds, menu, settings &amp; user updates.</div>

    <div class="sec">4. End of Day &amp; Close POS</div>
    <div class="item"><span class="bold">STEP 1:</span> Select Business Date, enter Opening Cash Float &amp; Actual Cash Counted (or use Bills/Coins counter).</div>
    <div class="item"><span class="bold">STEP 2:</span> Click <span class="bold">GENERATE</span> to verify Z-Reading totals, VAT, discounts &amp; cash drawer variance.</div>
    <div class="item"><span class="bold">STEP 3:</span> Click <span class="bold">CLOSE POS</span> to archive Z-Reading, complete paid orders &amp; reset tables (or use 12:00 Midnight Auto-Close).</div>

    <hr>
    <div class="center bold">*** END OF POS GUIDE ***</div>
    <script>window.onload=function(){window.print();setTimeout(()=>window.close(),300);}<\/script>
  </body></html>`);
  w.document.close();
}

function openChangePasswordModal() {
  $('cpOldPw').value = '';
  $('cpNewPw').value = '';
  $('cpNewPw2').value = '';
  showModal('changePwModal');
}

async function submitChangePassword() {
  const o = $('cpOldPw').value, n1 = $('cpNewPw').value, n2 = $('cpNewPw2').value;
  if (n1.length < 6) return toast('New password must be at least 6 characters', 'warning');
  if (n1 !== n2) return toast('Passwords do not match', 'warning');
  showLoading('Updating password…');
  try {
    const res = await callServerT(12000, 'changePassword', state.token, o, n1);
    hideLoading();
    if (!res || !res.success) toast((res && res.message) || 'Error', 'danger');
    else { hideModal('changePwModal'); toast(res.message || 'Password updated!', 'success'); }
  } catch (err) {
    hideLoading();
    toast(err.message, 'danger');
  }
}
