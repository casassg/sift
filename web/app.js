import { BloodEmailEngine } from './wasm-bridge.js';
import { SqliteMailboxCache } from './sqlite-cache.js';
import {
  authorizeGmail,
  fetchArchivedGmailThreads,
  fetchRecentGmailThreads,
  fetchSentKnownSenders,
  getSavedClientId,
  getSavedSession,
  syncActionToGmail,
} from './gmail-adapter.js';

const STATE_STORAGE_KEY = 'sift_blood_state_v5';
const PREF_AUTO_ADVANCE_KEY = 'sift_auto_advance';
const PREF_FONT_KEY = 'sift_font';
const PREF_ACCENT_KEY = 'sift_accent';
const PREF_ONBOARDED_KEY = 'sift_onboarded_v1';
const PREF_INSTALL_DISMISSED_KEY = 'sift_install_dismissed_v1';

// ============================================================================
// Runtime UI State (mailbox & Stack Rules live in Blood WASM + SQLite Cache)
// ============================================================================
let engine = null;
const sqliteCache = new SqliteMailboxCache();
let stateJson = '';
let stateObj = null;
let snapshot = null;
let deferredInstallPrompt = null;

const ui = {
  section: 'inbox',
  search: '',
  pinnedOnly: false,
  autoAdvance: true,
  expandedStacks: new Set(),
  openThreadId: '',
  focusedKey: '',
  visibleItems: [],
  visibleThreadIds: [],
  snoozeTargetId: '',
  cmdItems: [],
  cmdIndex: 0,
  lastExecMs: 0,
  toastTimer: null,
  pendingSend: null,
  pendingGoKey: false,
  goKeyTimer: null,
  archivedNextPageToken: '',
  archivedLoadedInSession: false,
  archivedLoading: false,
};

// DOM References
const $ = (id) => document.getElementById(id);
const elViewTitle = $('view-title');
const elReadingPace = $('reading-pace');
const elPinFilterBtn = $('btn-pinned-filter');
const elInstallPwaBtn = $('btn-install-pwa');
const elPrefInstallRow = $('pref-install-row');
const elPrefInstallDivider = $('pref-install-divider');
const elSearchInput = $('search-input');
const elMobileSearchBar = $('mobile-search-bar');
const elMobileSearchInput = $('mobile-search-input');
const elMobNavSearch = $('mob-nav-search');
const elHorizonFill = $('horizon-fill');
const elPanes = $('panes');
const elStreamList = $('stream-list');
const elReaderPane = $('reader-pane');
const elReaderActions = $('reader-actions');
const elReaderBody = $('reader-body');
const elReaderSwipePill = $('reader-swipe-pill');
const elBtnReaderPrev = $('btn-reader-prev');
const elBtnReaderNext = $('btn-reader-next');
const elQuickReplyForm = $('quick-reply-form');
const elQuickReplyInput = $('quick-reply-input');
const elQuickReplyTo = $('quick-reply-to');
const elToast = $('toast');
const elToastMsg = $('toast-message');
const elToastUndo = $('toast-undo-btn');
const elToastSendNow = $('toast-send-now-btn');
const elToastProgress = $('toast-progress');
const elGmailDot = $('gmail-dot');
const elGmailStatusText = $('gmail-status-text');
const elAboutEngineSpeed = $('about-engine-speed');
const elAboutSqliteStatus = $('about-sqlite-status');
const elComposeStats = $('compose-stats');
const elPrefAutoAdvance = $('pref-auto-advance');
const elRulesList = $('rules-list');
const elCustomRuleForm = $('custom-rule-form');

const dlgCmd = $('dialog-cmd');
const dlgSnooze = $('dialog-snooze');
const dlgCompose = $('dialog-compose');
const dlgOnboarding = $('dialog-onboarding');
const dlgGmail = $('dialog-gmail');
const dlgRules = $('dialog-rules');
const dlgShortcuts = $('dialog-shortcuts');
const dlgInstall = $('dialog-install');

// ============================================================================
// Utilities & Modern Web Guidance Fallbacks
// ============================================================================
function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (parts[0]?.slice(0, 2) || '?').toUpperCase();
}

function formatReadTime(secs) {
  if (!secs || secs < 45) return 'under 1 min read';
  const mins = Math.max(1, Math.round(secs / 60));
  return `${mins} min read`;
}

function isMobileViewport() {
  return window.matchMedia('(max-width: 900px)').matches;
}

let _supportsDisplayTransition;
function canTransitionDisplay() {
  if (_supportsDisplayTransition !== undefined) return _supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  _supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return _supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

async function closeModal(dialog) {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const anims = dialog.getAnimations({ subtree: true });
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
}

function setupDialogFallbacks() {
  const dialogs = document.querySelectorAll('dialog.modal');
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  for (const dialog of dialogs) {
    dialog.addEventListener('cancel', (event) => {
      if (!supportsTopLayerExit()) {
        event.preventDefault();
        closeModal(dialog);
      }
    });
    dialog.addEventListener('close', () => { dialog.returnValue = ''; });
    dialog.querySelectorAll('[data-close-dialog]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(dialog));
    });
    if (!('closedBy' in HTMLDialogElement.prototype) && dialog.getAttribute('closedby') === 'any') {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) closeModal(dialog); });
    }
  }
}

function toggleTheme() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  let stored = null;
  try { stored = localStorage.getItem('color-scheme'); } catch {}
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const currentRendered = stored || (systemDark ? 'dark' : 'light');
  const target = currentRendered === 'dark' ? 'light' : 'dark';
  const systemScheme = systemDark ? 'dark' : 'light';

  if (target === systemScheme) {
    try { localStorage.removeItem('color-scheme'); } catch {}
    meta.content = 'light dark';
    persistPreferences();
    showToast('Using system appearance', false);
  } else {
    try { localStorage.setItem('color-scheme', target); } catch {}
    meta.content = target;
    persistPreferences();
    showToast(`Switched to ${target} appearance`, false);
  }
}

function getSavedFont() {
  try { return localStorage.getItem(PREF_FONT_KEY) || 'sans'; } catch { return 'sans'; }
}

function getSavedAccent() {
  try { return localStorage.getItem(PREF_ACCENT_KEY) || 'pine'; } catch { return 'pine'; }
}

function getSavedColorScheme() {
  try { return localStorage.getItem('color-scheme') || 'light dark'; } catch { return 'light dark'; }
}

function persistPreferences() {
  let fontExplicit = false;
  try { fontExplicit = localStorage.getItem(PREF_FONT_KEY) !== null; } catch {}
  const prefs = {
    colorScheme: getSavedColorScheme(),
    font: getSavedFont(),
    fontExplicit,
    accent: getSavedAccent(),
    autoAdvance: ui.autoAdvance,
    pinnedOnly: ui.pinnedOnly,
    expandedStacks: Array.from(ui.expandedStacks),
  };
  try {
    localStorage.setItem(PREF_AUTO_ADVANCE_KEY, ui.autoAdvance ? '1' : '0');
    localStorage.setItem('sift_pinned_only', ui.pinnedOnly ? '1' : '0');
    localStorage.setItem('sift_expanded_stacks', JSON.stringify(prefs.expandedStacks));
  } catch {}
  sqliteCache.savePrefs(prefs);
}

function hydratePreferences() {
  const sqlPrefs = sqliteCache.loadPrefs();

  // Restore color-scheme, font, and accent from SQLite if localStorage was cleared
  if (sqlPrefs) {
    try {
      if (!localStorage.getItem('color-scheme') && sqlPrefs.colorScheme && sqlPrefs.colorScheme !== 'light dark') {
        localStorage.setItem('color-scheme', sqlPrefs.colorScheme);
        const meta = document.querySelector('meta[name="color-scheme"]');
        if (meta) meta.content = sqlPrefs.colorScheme;
      }
      const shouldRestoreFont = sqlPrefs.font && sqlPrefs.font !== 'sans' && (
        sqlPrefs.fontExplicit === true || sqlPrefs.font !== 'editorial'
      );
      if (!localStorage.getItem(PREF_FONT_KEY) && shouldRestoreFont) {
        applyFontPreference(sqlPrefs.font, { announce: false, persist: false });
      }
      if (!localStorage.getItem(PREF_ACCENT_KEY) && sqlPrefs.accent && sqlPrefs.accent !== 'pine') {
        applyAccentPreference(sqlPrefs.accent, { announce: false, persist: false });
      }
    } catch {}
  }

  try {
    const storedAdv = localStorage.getItem(PREF_AUTO_ADVANCE_KEY);
    if (storedAdv === '0' || storedAdv === '1') {
      ui.autoAdvance = storedAdv === '1';
    } else if (typeof sqlPrefs?.autoAdvance === 'boolean') {
      ui.autoAdvance = sqlPrefs.autoAdvance;
    }

    const storedPinned = localStorage.getItem('sift_pinned_only');
    if (storedPinned === '1') ui.pinnedOnly = true;
    else if (storedPinned === null && typeof sqlPrefs?.pinnedOnly === 'boolean') ui.pinnedOnly = sqlPrefs.pinnedOnly;

    const storedExpanded = localStorage.getItem('sift_expanded_stacks');
    const expandedList = storedExpanded ? JSON.parse(storedExpanded) : sqlPrefs?.expandedStacks;
    if (Array.isArray(expandedList)) {
      ui.expandedStacks = new Set(expandedList.filter((id) => typeof id === 'string'));
    }
  } catch {}

  syncSettingsPickers();
}

function applyFontPreference(fontKey, { announce = false, persist = true } = {}) {
  const valid = ['sans', 'editorial', 'literary', 'mono'];
  const next = valid.includes(fontKey) ? fontKey : 'sans';
  if (next === 'sans') {
    delete document.documentElement.dataset.font;
    try { localStorage.removeItem(PREF_FONT_KEY); } catch {}
  } else {
    document.documentElement.dataset.font = next;
    try { localStorage.setItem(PREF_FONT_KEY, next); } catch {}
  }
  syncSettingsPickers();
  if (persist) persistPreferences();
  if (announce) {
    const names = { sans: 'Crisp Sans', editorial: 'Editorial', literary: 'Warm Serif', mono: 'Atelier Mono' };
    showToast(`Font set to ${names[next]}`, false);
  }
}

function applyAccentPreference(accentKey, { announce = false, persist = true } = {}) {
  const valid = ['pine', 'cobalt', 'terracotta', 'plum', 'ochre', 'graphite'];
  const next = valid.includes(accentKey) ? accentKey : 'pine';
  if (next === 'pine') {
    delete document.documentElement.dataset.accent;
    try { localStorage.removeItem(PREF_ACCENT_KEY); } catch {}
  } else {
    document.documentElement.dataset.accent = next;
    try { localStorage.setItem(PREF_ACCENT_KEY, next); } catch {}
  }
  syncSettingsPickers();
  if (persist) persistPreferences();
  if (announce) {
    const names = { pine: 'Pine', cobalt: 'Cobalt', terracotta: 'Terracotta', plum: 'Plum', ochre: 'Ochre', graphite: 'Graphite' };
    showToast(`Accent color set to ${names[next]}`, false);
  }
}

function syncSettingsPickers() {
  const curFont = getSavedFont();
  document.querySelectorAll('[data-font-choice]').forEach((btn) => {
    const active = btn.dataset.fontChoice === curFont;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const curAccent = getSavedAccent();
  document.querySelectorAll('[data-accent-choice]').forEach((btn) => {
    const active = btn.dataset.accentChoice === curAccent;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

window.addEventListener('storage', (e) => {
  if (e.key === 'color-scheme') {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = e.newValue ?? 'light dark';
  } else if (e.key === PREF_FONT_KEY) {
    applyFontPreference(e.newValue || 'sans', { persist: false });
  } else if (e.key === PREF_ACCENT_KEY) {
    applyAccentPreference(e.newValue || 'pine', { persist: false });
  }
});

// ============================================================================
// Blood WASM Engine Bridge + Auto-Advance + Graceful 5s Undo-Send
// ============================================================================
function updateSqliteStatusLabel() {
  if (!elAboutSqliteStatus) return;
  const st = sqliteCache.getStats();
  if (st.engine.startsWith('SQLite')) {
    elAboutSqliteStatus.textContent = `SQLite WASM (${st.threads} threads, ${st.messages} msgs, ${st.sizeKb} KB)`;
  } else {
    elAboutSqliteStatus.textContent = st.engine;
  }
}

function persistState() {
  sqliteCache.saveState(stateObj, stateJson);
  updateSqliteStatusLabel();
}

function findThread(id) {
  return stateObj?.threads?.find((t) => t.id === id) || null;
}

function adjacentThread(currentId, direction = 1) {
  const idx = ui.visibleThreadIds.indexOf(currentId);
  if (idx === -1) return '';
  if (direction >= 0) {
    if (idx + 1 < ui.visibleThreadIds.length) return ui.visibleThreadIds[idx + 1];
    if (idx - 1 >= 0) return ui.visibleThreadIds[idx - 1];
  } else {
    if (idx - 1 >= 0) return ui.visibleThreadIds[idx - 1];
    if (idx + 1 < ui.visibleThreadIds.length) return ui.visibleThreadIds[idx + 1];
  }
  return '';
}

function runQueryAndRender() {
  const t0 = performance.now();
  snapshot = engine.query(stateJson, {
    section: ui.section,
    search: ui.search,
    pinned_only: ui.pinnedOnly,
    expanded_stacks: Array.from(ui.expandedStacks),
    now_ms: Date.now(),
  });
  ui.lastExecMs = performance.now() - t0;
  renderAll();
  if (dlgRules.open) renderRulesStudio();
}

function dispatchAction(actionObj, { silent = false, advanceDir = 1 } = {}) {
  const wasOpenId = ui.openThreadId;
  const upcomingId = wasOpenId ? adjacentThread(wasOpenId, advanceDir) : '';
  const prevThread = actionObj.thread_id ? findThread(actionObj.thread_id) : null;
  const isClearingAction =
    actionObj.kind === 'mark_done' ||
    actionObj.kind === 'toggle_done' ||
    actionObj.kind === 'snooze_thread' ||
    actionObj.kind === 'reply_and_done' ||
    actionObj.kind === 'mute_sender' ||
    actionObj.kind === 'unsubscribe_sender';

  const t0 = performance.now();
  const result = engine.dispatch(stateJson, actionObj);
  ui.lastExecMs = performance.now() - t0;
  stateObj = result.state;
  stateJson = JSON.stringify(stateObj);
  persistState();

  if (stateObj?.gmail_connected && actionObj.kind !== 'import_gmail' && actionObj.kind !== 'reset_demo') {
    const nextThread = actionObj.thread_id ? findThread(actionObj.thread_id) : null;
    syncActionToGmail(actionObj, { prevThread, nextThread });
  }

  if (result.focus_thread_id) {
    ui.openThreadId = result.focus_thread_id;
    ui.focusedKey = `thread:${result.focus_thread_id}`;
  } else if (wasOpenId && isClearingAction) {
    const updated = findThread(wasOpenId);
    const leftInbox = ui.section === 'inbox' && (!updated || updated.status !== 'inbox');
    if (leftInbox) {
      if (ui.autoAdvance && !isMobileViewport() && upcomingId && findThread(upcomingId)?.status === 'inbox') {
        ui.openThreadId = upcomingId;
        ui.focusedKey = `thread:${upcomingId}`;
        const nextTh = findThread(upcomingId);
        if (nextTh?.unread) {
          const rRead = engine.dispatch(stateJson, { kind: 'mark_read', thread_id: upcomingId });
          stateObj = rRead.state;
          stateJson = JSON.stringify(stateObj);
          persistState();
        }
      } else {
        ui.openThreadId = '';
      }
    }
  }

  runQueryAndRender();
  if (!silent && result.toast) {
    showToast(result.toast, result.can_undo);
  }
  return result;
}

function scheduleGracefulSend(label, actionObj, restoreFn) {
  if (ui.pendingSend) commitPendingSend();

  const DELAY_MS = 5000;
  elToastMsg.textContent = label;
  elToastUndo.textContent = 'Undo';
  elToastUndo.hidden = false;
  elToastSendNow.hidden = false;
  elToastProgress.hidden = false;
  elToast.hidden = false;

  elToastProgress.style.transition = 'none';
  elToastProgress.style.transform = 'scaleX(1)';
  void elToastProgress.offsetWidth;
  elToastProgress.style.transition = `transform ${DELAY_MS}ms linear`;
  elToastProgress.style.transform = 'scaleX(0)';

  clearTimeout(ui.toastTimer);
  const timerId = setTimeout(() => commitPendingSend(), DELAY_MS);
  ui.pendingSend = { actionObj, timerId, restoreFn };
}

function commitPendingSend() {
  if (!ui.pendingSend) return;
  const { actionObj, timerId } = ui.pendingSend;
  clearTimeout(timerId);
  ui.pendingSend = null;
  elToastSendNow.hidden = true;
  elToastProgress.hidden = true;
  dispatchAction(actionObj);
}

function cancelPendingSend() {
  if (!ui.pendingSend) return;
  const { timerId, restoreFn } = ui.pendingSend;
  clearTimeout(timerId);
  ui.pendingSend = null;
  elToastSendNow.hidden = true;
  elToastProgress.hidden = true;
  if (typeof restoreFn === 'function') restoreFn();
  showToast('Sending cancelled', false);
}

function showToast(message, canUndo = false) {
  if (ui.pendingSend) return;
  elToastMsg.textContent = message;
  elToastUndo.textContent = 'Undo';
  elToastUndo.hidden = !canUndo;
  elToastSendNow.hidden = true;
  elToastProgress.hidden = true;
  elToast.hidden = false;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => { elToast.hidden = true; }, 4200);
}

// ============================================================================
// Icons
// ============================================================================
const ICONS = {
  check: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
  clock: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
  pin: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
  inbox: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
  waiting: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"/><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/></svg>',
  chevron: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
};

// ============================================================================
// Rendering
// ============================================================================
function sectionTitle(section) {
  const map = {
    inbox: 'Inbox',
    pinned: 'Pinned',
    snoozed: 'Snoozed',
    done: 'Done',
    sent: 'Sent',
  };
  return map[section] || 'Inbox';
}

function syncMobileBottomNav() {
  const searchOpen = !elMobileSearchBar.hidden;
  document.querySelectorAll('.mob-nav-btn[data-section]').forEach((btn) => {
    btn.classList.toggle('is-active', !searchOpen && btn.dataset.section === ui.section);
  });
  if (elMobNavSearch) {
    elMobNavSearch.classList.toggle('is-active', searchOpen);
    elMobNavSearch.setAttribute('aria-expanded', searchOpen ? 'true' : 'false');
  }
}

function renderChrome() {
  const c = snapshot.counts;
  const counts = [
    ['count-inbox', c.inbox],
    ['count-pinned', c.pinned],
    ['count-snoozed', c.snoozed],
    ['count-done', c.done],
    ['count-sent', c.sent],
    ['count-rules', c.active_rules],
  ];
  for (const [id, val] of counts) {
    const el = $(id);
    if (el) el.textContent = val > 0 ? String(val) : '';
  }

  document.querySelectorAll('.nav-item[data-section]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.section === ui.section);
  });
  syncMobileBottomNav();

  elViewTitle.textContent = sectionTitle(ui.section);
  elPinFilterBtn.hidden = ui.section !== 'inbox';
  elPinFilterBtn.setAttribute('aria-pressed', ui.pinnedOnly ? 'true' : 'false');

  // Quiet Horizon progress line & reading pace
  const cleared = snapshot.cleared_today || 0;
  const remaining = c.inbox;
  const totalForPace = cleared + remaining;
  const pct = totalForPace > 0 ? Math.round((cleared / totalForPace) * 100) : 100;
  elHorizonFill.style.width = `${pct}%`;

  if (ui.section === 'inbox') {
    if (remaining === 0) {
      elReadingPace.textContent = cleared > 0 ? `${cleared} cleared today` : 'All clear';
    } else {
      const mins = Math.max(1, Math.round((snapshot.total_inbox_read_secs || 60) / 60));
      elReadingPace.textContent = `About ${mins} min to clear`;
    }
  } else {
    elReadingPace.textContent = '';
  }

  if (stateObj.gmail_connected) {
    elGmailDot.classList.add('is-live');
    elGmailStatusText.textContent = stateObj.account_email;
  } else {
    elGmailDot.classList.remove('is-live');
    elGmailStatusText.textContent = 'Connect Gmail';
  }

  if (elAboutEngineSpeed) {
    elAboutEngineSpeed.textContent = `${ui.lastExecMs.toFixed(1)} ms`;
  }
}

function renderThreadRow(t) {
  const key = `thread:${t.id}`;
  ui.visibleItems.push(key);
  ui.visibleThreadIds.push(t.id);
  const isFocused = ui.focusedKey === key;
  const isOpen = ui.openThreadId === t.id;
  const msgCount = t.messages?.length > 1 ? `<span class="msg-count-badge">${t.messages.length}</span>` : '';
  const doneTitle = t.status === 'done' ? 'Move to Inbox' : 'Mark done';
  const doneIcon = t.status === 'done' ? ICONS.inbox : ICONS.check;
  const timeHtml = t.status === 'snoozed' && t.snooze_label
    ? `<span class="row-snooze-tag">${esc(t.snooze_label)}</span>`
    : `<span class="row-time">${esc(t.time_label)}</span>`;

  return `
    <div class="SwipeableList-item" data-swipe-kind="thread" data-swipe-ids="${esc(t.id)}" data-swipe-label="${esc(t.subject)}">
      <div class="SwipeableList-track">
        <div class="SwipeableList-content">
          <div class="mail-row ${t.unread ? 'is-unread' : ''} ${isFocused ? 'is-focused' : ''} ${isOpen ? 'is-open' : ''}"
               data-row-key="${esc(key)}" data-thread-id="${esc(t.id)}" role="button" tabindex="0">
            <span class="unread-indicator" aria-hidden="true"></span>
            <span class="row-sender">${esc(t.sender_name)}${msgCount}</span>
            <span class="row-content">
              <span class="row-subject">${esc(t.subject)}</span>
              <span class="row-snippet">${esc(t.snippet)}</span>
            </span>
            <span class="row-meta">
              ${timeHtml}
              <span class="row-actions">
                <button type="button" class="row-act-btn act-pin ${t.pinned ? 'is-pinned' : ''}"
                        data-act="toggle_pin" data-id="${esc(t.id)}" title="${t.pinned ? 'Unpin' : 'Pin'}" aria-label="Pin">${ICONS.pin}</button>
                <button type="button" class="row-act-btn act-snooze"
                        data-act="open_snooze" data-id="${esc(t.id)}" title="Snooze" aria-label="Snooze">${ICONS.clock}</button>
                <button type="button" class="row-act-btn act-done"
                        data-act="toggle_done" data-id="${esc(t.id)}" title="${doneTitle}" aria-label="${doneTitle}">${doneIcon}</button>
              </span>
            </span>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderStackRow(st) {
  const key = `stack:${st.id}`;
  ui.visibleItems.push(key);
  const isFocused = ui.focusedKey === key;
  const idsCsv = st.threads.map((t) => t.id).join(',');
  const childrenHtml = st.expanded
    ? `<div class="stack-children">${st.threads.map((t) => renderThreadRow(t)).join('')}</div>`
    : '';

  return `
    <div class="stack-wrap ${st.expanded ? 'is-expanded' : ''}">
      <div class="SwipeableList-item" data-swipe-kind="stack" data-swipe-ids="${esc(idsCsv)}" data-swipe-label="${esc(st.title)}">
        <div class="SwipeableList-track">
          <div class="SwipeableList-content">
            <div class="stack-row ${st.unread_count > 0 ? 'is-unread' : ''} ${isFocused ? 'is-focused' : ''}"
                 data-row-key="${esc(key)}" data-stack-toggle="${esc(st.id)}" role="button" tabindex="0">
              <span class="stack-chevron" aria-hidden="true">${ICONS.chevron}</span>
              <span class="stack-title-cell">
                <span class="stack-title-text">${esc(st.title)}</span>
                <span class="stack-count">${st.count}</span>
              </span>
              <span class="stack-subtitle">${esc(st.subtitle)}</span>
              <span class="stack-right">
                <span class="row-time stack-time">${esc(st.latest_time)}</span>
              </span>
            </div>
          </div>
        </div>
      </div>
      ${childrenHtml}
    </div>
  `;
}

function collectEntryThreadIds(entries) {
  const ids = [];
  for (const entry of entries || []) {
    if (entry.kind === 'thread' && entry.thread) {
      ids.push(entry.thread.id);
    } else if (entry.kind === 'stack' && entry.stack) {
      for (const t of entry.stack.threads || []) ids.push(t.id);
    }
  }
  return ids.join(',');
}

function renderEntriesHtml(entries) {
  return (entries || []).map((entry) => {
    if (entry.kind === 'stack' && entry.stack) return renderStackRow(entry.stack);
    if (entry.kind === 'thread' && entry.thread) return renderThreadRow(entry.thread);
    return '';
  }).join('');
}

function renderGroup(title, innerHtml, { pinned = false, swipeIds = '' } = {}) {
  const headerInner = `
    <div class="group-header">
      <span class="group-title ${pinned ? 'is-pinned' : ''}">${pinned ? ICONS.pin : ''}${esc(title)}</span>
    </div>
  `;
  const headerHtml = swipeIds
    ? `
      <div class="SwipeableList-item is-section-swipe" data-swipe-kind="section" data-swipe-ids="${esc(swipeIds)}" data-swipe-label="${esc(title)}">
        <div class="SwipeableList-track">
          <div class="SwipeableList-content">${headerInner}</div>
        </div>
      </div>
    `
    : headerInner;

  return `
    <section class="group-block">
      ${headerHtml}
      <div class="row-list">${innerHtml}</div>
    </section>
  `;
}

function renderStream() {
  ui.visibleItems = [];
  ui.visibleThreadIds = [];
  let html = '';

  if (snapshot.is_inbox_zero) {
    const clearedNote = snapshot.cleared_today > 0
      ? `You cleared ${snapshot.cleared_today} ${snapshot.cleared_today === 1 ? 'thread' : 'threads'} today. Everything else is safely snoozed or done.`
      : 'Nothing waiting in your inbox right now.';
    html = `
      <div class="zen-state">
        <div class="zen-mark">${ICONS.check}</div>
        <h2>Your desk is clear</h2>
        <p>${esc(clearedNote)}</p>
        <div style="display:flex;gap:10px;">
          <button type="button" class="btn-primary" id="btn-zen-compose">New message</button>
          <button type="button" class="btn-ghost" id="btn-zen-reset">Restore sample mail</button>
        </div>
      </div>
    `;
  } else if (ui.section === 'inbox') {
    if (snapshot.pinned_threads.length > 0) {
      html += renderGroup('Pinned', snapshot.pinned_threads.map((t) => renderThreadRow(t)).join(''), { pinned: true });
    }

    const chronologicalSections = [
      ['Today', snapshot.today_entries],
      ['Yesterday', snapshot.yesterday_entries],
      ['This week', snapshot.this_week_entries],
      ['Earlier', snapshot.earlier_entries],
    ];

    for (const [label, entries] of chronologicalSections) {
      if (entries && entries.length > 0) {
        html += renderGroup(label, renderEntriesHtml(entries), {
          swipeIds: collectEntryThreadIds(entries),
        });
      }
    }

    if (ui.visibleItems.length === 0) {
      html += `<div class="empty-state">No matching messages.</div>`;
    }
  } else {
    if (snapshot.flat_threads.length > 0) {
      html += renderGroup(sectionTitle(ui.section), snapshot.flat_threads.map((t) => renderThreadRow(t)).join(''));
    } else {
      html = `<div class="empty-state">Nothing in ${esc(sectionTitle(ui.section))}.</div>`;
    }

    if (ui.section === 'done' && stateObj?.gmail_connected) {
      if (ui.search.trim()) {
        html += `
          <div class="archive-footer">
            <button type="button" class="btn-ghost" id="btn-search-gmail-archive" ${ui.archivedLoading ? 'disabled' : ''}>
              ${ui.archivedLoading ? 'Searching Gmail archive…' : `Search all Gmail archive for “${esc(ui.search.trim())}”`}
            </button>
          </div>
        `;
      } else if (ui.archivedLoading) {
        html += `<div class="archive-footer"><span class="archive-footer-note">Loading archived mail from Gmail…</span></div>`;
      } else if (!ui.archivedLoadedInSession || ui.archivedNextPageToken) {
        html += `
          <div class="archive-footer">
            <button type="button" class="btn-ghost" id="btn-load-more-archive">
              ${ui.archivedLoadedInSession ? 'Load older archived mail' : 'Sync archived mail from Gmail'}
            </button>
          </div>
        `;
      } else {
        html += `<div class="archive-footer"><span class="archive-footer-note">All archived mail loaded</span></div>`;
      }
    }
  }

  elStreamList.innerHTML = html;

  if (ui.visibleItems.length > 0 && !ui.visibleItems.includes(ui.focusedKey)) {
    ui.focusedKey = ui.visibleItems[0];
    const firstEl = elStreamList.querySelector(`[data-row-key="${CSS.escape(ui.focusedKey)}"]`);
    if (firstEl) firstEl.classList.add('is-focused');
  }
}

const EMAIL_HTML_ELEMENTS = [
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'big',
  'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col', 'colgroup',
  'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption',
  'figure', 'font', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
  'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p',
  'picture', 'pre', 'q', 's', 'samp', 'section', 'small', 'span', 'strike',
  'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'time', 'tr', 'tt', 'u', 'ul', 'var', 'wbr',
];
const EMAIL_HTML_ATTRS = [
  'href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'align', 'valign',
  'dir', 'lang', 'width', 'height',
];

let domPurifyPromise = null;
let readerRenderSeq = 0;

function loadDOMPurify() {
  domPurifyPromise ??= import('./vendor/purify.es.mjs').then((mod) => mod.default ?? mod);
  return domPurifyPromise;
}

function looksLikeHtml(str) {
  if (!str) return false;
  const trimmed = str.trim();
  if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<meta\b|<style\b)/i.test(trimmed)) return true;
  return /<(?:p|div|table|tr|td|th|a|h[1-6]|ul|ol|li|blockquote|section|article|center|font|span|strong|em)\b[^>]*>[\s\S]*<\/(?:p|div|table|tr|td|th|a|h[1-6]|ul|ol|li|blockquote|section|article|center|font|span|strong|em)>/i.test(trimmed)
    || /<br\s*\/?>/i.test(trimmed);
}

function postProcessEmailFragment(root) {
  root.querySelectorAll('a').forEach((a) => {
    const href = (a.getAttribute('href') || '').trim();
    if (!/^(?:https?:|mailto:)/i.test(href)) {
      a.removeAttribute('href');
    } else {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
  });
  root.querySelectorAll('img').forEach((img) => {
    const src = (img.getAttribute('src') || '').trim();
    const w = parseInt(img.getAttribute('width') || '', 10);
    const h = parseInt(img.getAttribute('height') || '', 10);
    if (!/^(?:https?:|data:image\/)/i.test(src) || (w > 0 && w <= 2 && h > 0 && h <= 2)) {
      img.remove();
      return;
    }
    img.removeAttribute('width');
    img.removeAttribute('height');
    img.setAttribute('loading', 'lazy');
    img.setAttribute('referrerpolicy', 'no-referrer');
  });
  root.querySelectorAll('table, td, th, div').forEach((el) => {
    el.removeAttribute('width');
    el.removeAttribute('height');
  });
}

function renderPlainTextWithLinks(container, text) {
  const frag = document.createDocumentFragment();
  const urlRe = /https?:\/\/[^\s<>"')]+/g;
  let lastIdx = 0;
  let match;
  while ((match = urlRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      frag.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const url = match[0].replace(/[.,;:!?]+$/, '');
    const trailing = match[0].slice(url.length);
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = url;
    frag.appendChild(a);
    if (trailing) frag.appendChild(document.createTextNode(trailing));
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    frag.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
  container.replaceChildren(frag);
}

async function renderSanitizedEmailHtml(container, rawHtml, renderToken) {
  const cleanedRaw = rawHtml
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');

  let fragment = null;
  if (typeof Document !== 'undefined' && 'parseHTML' in Document) {
    const doc = Document.parseHTML(cleanedRaw, {
      sanitizer: {
        elements: ['html', 'body', ...EMAIL_HTML_ELEMENTS],
        attributes: EMAIL_HTML_ATTRS,
      },
    });
    if (doc?.body) {
      fragment = document.createDocumentFragment();
      fragment.append(...doc.body.childNodes);
    }
  } else {
    const DOMPurify = await loadDOMPurify();
    if (renderToken !== readerRenderSeq) return;
    fragment = DOMPurify.sanitize(cleanedRaw, {
      ALLOWED_TAGS: [...EMAIL_HTML_ELEMENTS, '#text'],
      ALLOWED_ATTR: EMAIL_HTML_ATTRS,
      ALLOW_ARIA_ATTR: false,
      ALLOW_DATA_ATTR: false,
      KEEP_CONTENT: false,
      RETURN_DOM_FRAGMENT: true,
    });
  }
  if (renderToken !== readerRenderSeq || !fragment) return;
  postProcessEmailFragment(fragment);
  container.replaceChildren(fragment);
}

function renderReader() {
  const thread = ui.openThreadId ? findThread(ui.openThreadId) : null;
  if (!thread) {
    elReaderPane.hidden = true;
    elPanes.classList.remove('has-reader');
    return;
  }

  elReaderPane.hidden = false;
  elPanes.classList.add('has-reader');
  const renderToken = ++readerRenderSeq;

  const isDone = thread.status === 'done';
  elReaderActions.innerHTML = `
    <button type="button" class="reader-act-pill ${thread.pinned ? 'is-pinned' : ''}" data-reader-act="toggle_pin">
      ${ICONS.pin} <span>${thread.pinned ? 'Pinned' : 'Pin'}</span> <kbd class="desktop-only">S</kbd>
    </button>
    <button type="button" class="reader-act-pill" data-reader-act="open_snooze">
      ${ICONS.clock} <span>Snooze</span> <kbd class="desktop-only">B</kbd>
    </button>
    <button type="button" class="reader-act-pill desktop-only ${thread.waiting_on ? 'is-pinned' : ''}" data-reader-act="toggle_waiting" title="Track in Waiting on stack">
      ${ICONS.waiting} <span>${thread.waiting_on ? 'Waiting' : 'Wait'}</span> <kbd>W</kbd>
    </button>
    <button type="button" class="reader-act-pill is-done-cta" data-reader-act="toggle_done">
      ${isDone ? ICONS.inbox : ICONS.check} <span>${isDone ? 'To Inbox' : 'Done'}</span> <kbd class="desktop-only">E</kbd>
    </button>
  `;

  const msgCount = thread.messages?.length || 1;
  const countText = msgCount === 1 ? '1 message' : `${msgCount} messages`;
  const readText = formatReadTime(thread.read_secs);
  const statusNote = thread.status === 'snoozed' && thread.snooze_label
    ? ` — snoozed until ${thread.snooze_label}`
    : thread.waiting_on
      ? ' — in Waiting on stack'
      : '';

  const messages = thread.messages || [];
  const msgsHtml = messages.map((m, idx) => {
    const isHtml = looksLikeHtml(m.body);
    return `
      <article class="message-card">
        <div class="message-meta">
          <span class="avatar-circle ${m.is_me ? 'is-me' : ''}">${esc(initials(m.from_name))}</span>
          <div class="message-sender-info">
            <span class="message-sender-name">${esc(m.from_name)}</span>
            <span class="message-sender-addr">${esc(m.from_email)}</span>
          </div>
          <span class="message-time">${esc(m.time_label)}</span>
        </div>
        <div class="${isHtml ? 'message-html' : 'message-text'}" data-msg-body-idx="${idx}"></div>
      </article>
    `;
  }).join('');

  elReaderBody.innerHTML = `
    <h2 class="reader-subject">${esc(thread.subject)}</h2>
    <div class="reader-submeta">${esc(`${countText}, ${readText}${statusNote}`)}</div>
    ${msgsHtml}
  `;

  messages.forEach((m, idx) => {
    const bodyEl = elReaderBody.querySelector(`[data-msg-body-idx="${idx}"]`);
    if (!bodyEl) return;
    const rawBody = m.body || '';
    if (looksLikeHtml(rawBody)) {
      renderSanitizedEmailHtml(bodyEl, rawBody, renderToken).catch(() => {
        if (renderToken === readerRenderSeq) {
          renderPlainTextWithLinks(bodyEl, rawBody);
        }
      });
    } else {
      renderPlainTextWithLinks(bodyEl, rawBody);
    }
  });

  elQuickReplyTo.textContent = `Reply to ${thread.sender_name}`;

  const prevTh = getAdjacentThread(-1);
  const nextTh = getAdjacentThread(1);
  if (elBtnReaderPrev) {
    elBtnReaderPrev.disabled = !prevTh;
    elBtnReaderPrev.title = prevTh ? `Previous: ${prevTh.sender_name} (K)` : 'First email';
  }
  if (elBtnReaderNext) {
    elBtnReaderNext.disabled = !nextTh;
    elBtnReaderNext.title = nextTh ? `Next: ${nextTh.sender_name} (J)` : 'Last email';
  }
}

function getAdjacentThread(direction) {
  if (!ui.openThreadId || !ui.visibleThreadIds.length) return null;
  const idx = ui.visibleThreadIds.indexOf(ui.openThreadId);
  if (idx === -1) return null;
  const nextId = ui.visibleThreadIds[idx + direction];
  return nextId ? findThread(nextId) : null;
}

function navigateOpenThread(direction) {
  const neighbor = getAdjacentThread(direction);
  if (!neighbor) return false;
  openThread(neighbor.id);
  elReaderBody.scrollTop = 0;
  elReaderBody.classList.remove('is-entering-from-right', 'is-entering-from-left');
  void elReaderBody.offsetWidth;
  elReaderBody.classList.add(direction > 0 ? 'is-entering-from-right' : 'is-entering-from-left');
  const statusEl = $('swipe-status');
  if (statusEl) {
    statusEl.textContent = `${direction > 0 ? 'Next' : 'Previous'} email: ${neighbor.subject}`;
  }
  return true;
}

function hasHorizontalScrollAncestor(target, dx) {
  let node = target instanceof Element ? target : target?.parentElement;
  while (node && node !== elReaderBody) {
    if (node.scrollWidth > node.clientWidth + 4) {
      const canScrollRight = dx < 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 2;
      const canScrollLeft = dx > 0 && node.scrollLeft > 2;
      if (canScrollRight || canScrollLeft) return true;
    }
    node = node.parentElement;
  }
  return false;
}

function setupReaderSwipe() {
  if (!elReaderBody) return;
  const EDGE_GUARD_PX = 22;
  const LOCK_PX = 14;
  const COMMIT_PX = 68;
  const FLICK_MIN_PX = 34;
  const FLICK_VELOCITY = 0.42;

  let active = false;
  let locked = ''; // 'h' | 'v' | ''
  let startX = 0;
  let startY = 0;
  let lastDx = 0;
  let startTime = 0;
  let startTarget = null;

  const hidePill = () => {
    if (!elReaderSwipePill) return;
    elReaderSwipePill.classList.remove('is-visible', 'is-ready', 'is-prev', 'is-next');
  };

  const resetBodyTransform = (animate) => {
    elReaderBody.style.transition = animate ? 'transform 0.18s cubic-bezier(0.22, 1, 0.36, 1)' : '';
    elReaderBody.style.transform = '';
    if (animate) {
      window.setTimeout(() => {
        elReaderBody.style.transition = '';
      }, 190);
    }
  };

  elReaderBody.addEventListener('touchstart', (e) => {
    if (!ui.openThreadId || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX < EDGE_GUARD_PX || t.clientX > window.innerWidth - EDGE_GUARD_PX) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (window.getSelection?.()?.toString()) return;

    active = true;
    locked = '';
    startX = t.clientX;
    startY = t.clientY;
    lastDx = 0;
    startTime = Date.now();
    startTarget = e.target;
    elReaderBody.style.transition = '';
  }, { passive: true });

  elReaderBody.addEventListener('touchmove', (e) => {
    if (!active || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;

    if (!locked) {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
        locked = 'v';
        active = false;
        return;
      }
      if (Math.abs(dx) > LOCK_PX && Math.abs(dx) > Math.abs(dy) * 1.35) {
        if (hasHorizontalScrollAncestor(startTarget, dx)) {
          locked = 'v';
          active = false;
          return;
        }
        locked = 'h';
      } else {
        return;
      }
    }

    if (locked === 'h') {
      if (!e.cancelable) {
        active = false;
        locked = 'v';
        hidePill();
        resetBodyTransform(false);
        return;
      }
      e.preventDefault();
      lastDx = dx;
      const direction = dx < 0 ? 1 : -1; // swipe left = next, swipe right = previous
      const neighbor = getAdjacentThread(direction);
      const damped = neighbor
        ? Math.max(-140, Math.min(140, dx * 0.72))
        : Math.max(-44, Math.min(44, dx * 0.24));
      elReaderBody.style.transform = `translateX(${damped}px)`;

      if (elReaderSwipePill) {
        const ready = Boolean(neighbor) && Math.abs(dx) >= COMMIT_PX;
        elReaderSwipePill.textContent = neighbor
          ? (direction > 0 ? `${neighbor.sender_name} →` : `← ${neighbor.sender_name}`)
          : (direction > 0 ? 'Last email' : 'First email');
        elReaderSwipePill.classList.toggle('is-next', direction > 0);
        elReaderSwipePill.classList.toggle('is-prev', direction < 0);
        elReaderSwipePill.classList.add('is-visible');
        elReaderSwipePill.classList.toggle('is-ready', ready);
      }
    }
  }, { passive: false });

  const finishSwipe = () => {
    if (!active) return;
    const wasHorizontal = locked === 'h';
    const dx = lastDx;
    const dt = Math.max(1, Date.now() - startTime);
    active = false;
    locked = '';
    lastDx = 0;
    hidePill();

    if (!wasHorizontal) return;

    const direction = dx < 0 ? 1 : -1;
    const neighbor = getAdjacentThread(direction);
    const vx = Math.abs(dx) / dt;
    const shouldCommit = Boolean(neighbor) && (
      Math.abs(dx) >= COMMIT_PX || (Math.abs(dx) >= FLICK_MIN_PX && vx >= FLICK_VELOCITY)
    );

    if (shouldCommit) {
      resetBodyTransform(false);
      navigateOpenThread(direction);
    } else {
      resetBodyTransform(true);
    }
  };

  elReaderBody.addEventListener('touchend', finishSwipe, { passive: true });
  elReaderBody.addEventListener('touchcancel', () => {
    active = false;
    locked = '';
    lastDx = 0;
    hidePill();
    resetBodyTransform(true);
  }, { passive: true });
}

function ruleKindLabel(kind) {
  const map = {
    otp: 'One-time password',
    same_sender: 'Same sender',
    new_sender: 'New sender',
    waiting_on: 'Waiting on',
    unsubscribe: 'Unsubscribe',
    custom: 'Custom',
  };
  return map[kind] || 'Custom';
}

function renderRulesStudio() {
  const rules = snapshot?.stack_rules || [];
  elRulesList.innerHTML = rules.map((r) => {
    const showWindow = r.kind === 'same_sender' || r.kind === 'waiting_on';
    const windowLabel = r.kind === 'same_sender' ? 'Within days' : 'Nudge after days';
    const customFields = r.kind === 'custom'
      ? `
        <label class="rule-inline-field">
          <span>Sender</span>
          <input type="text" data-rule-field="match_sender" data-rule-id="${esc(r.id)}" value="${esc(r.match_sender)}" placeholder="domain or email">
        </label>
        <label class="rule-inline-field">
          <span>Subject</span>
          <input type="text" data-rule-field="match_subject" data-rule-id="${esc(r.id)}" value="${esc(r.match_subject)}" placeholder="keyword">
        </label>
      `
      : '';

    return `
      <div class="rule-card ${r.enabled ? '' : 'is-paused'}" data-rule-card="${esc(r.id)}">
        <div class="rule-card-top">
          <div class="rule-card-info">
            <div class="rule-card-title-row">
              <span class="rule-card-name">${esc(r.name)}</span>
              <span class="rule-kind-tag">${esc(ruleKindLabel(r.kind))}</span>
            </div>
            ${r.description ? `<p class="rule-card-desc">${esc(r.description)}</p>` : ''}
          </div>
          <label class="rule-check-line" title="Enable or pause this stack rule">
            <input type="checkbox" data-rule-toggle="${esc(r.id)}" ${r.enabled ? 'checked' : ''}>
            <span>${r.enabled ? 'Active' : 'Paused'}</span>
          </label>
        </div>
        <div class="rule-controls">
          <label class="rule-inline-field">
            <span>Name</span>
            <input type="text" data-rule-field="name" data-rule-id="${esc(r.id)}" value="${esc(r.name)}">
          </label>
          ${showWindow ? `
            <label class="rule-inline-field">
              <span>${windowLabel}</span>
              <input type="number" min="0" max="60" data-rule-field="window_days" data-rule-id="${esc(r.id)}" value="${r.window_days}">
            </label>
          ` : ''}
          <label class="rule-inline-field">
            <span>Min threads</span>
            <input type="number" min="1" max="20" data-rule-field="min_count" data-rule-id="${esc(r.id)}" value="${r.min_count}">
          </label>
          ${customFields}
          ${!r.builtin ? `<button type="button" class="rule-delete-btn" data-rule-delete="${esc(r.id)}">Remove</button>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

function renderAll() {
  renderChrome();
  renderStream();
  renderReader();
}

// ============================================================================
// Interactions
// ============================================================================
function openThread(id) {
  const th = findThread(id);
  if (!th) return;
  ui.openThreadId = id;
  ui.focusedKey = `thread:${id}`;
  dispatchAction({ kind: 'open_thread', thread_id: id });
}

function closeReader() {
  ui.openThreadId = '';
  renderAll();
}

function setSection(section) {
  ui.section = section;
  ui.openThreadId = '';
  ui.focusedKey = '';
  if (!elMobileSearchBar.hidden) {
    elMobileSearchBar.hidden = true;
    if (ui.search) {
      ui.search = '';
      elSearchInput.value = '';
      elMobileSearchInput.value = '';
    }
  }
  runQueryAndRender();

  if (section === 'done' && stateObj?.gmail_connected && !ui.archivedLoadedInSession && !ui.archivedLoading) {
    const sess = getSavedSession();
    if (sess.accessToken && sess.email) {
      loadMoreArchivedGmail({ interactive: false });
    }
  }
}

function openMobileSearch() {
  elMobileSearchBar.hidden = false;
  elMobileSearchInput.value = ui.search;
  syncMobileBottomNav();
  elMobileSearchInput.focus();
}

function closeMobileSearch() {
  elMobileSearchBar.hidden = true;
  if (ui.search) {
    ui.search = '';
    elSearchInput.value = '';
    elMobileSearchInput.value = '';
    runQueryAndRender();
  } else {
    syncMobileBottomNav();
  }
}

function openRulesStudio() {
  elCustomRuleForm.hidden = true;
  renderRulesStudio();
  dlgRules.showModal();
}

let pendingSwipeSnooze = null;
let snoozeBatchTarget = null; // { ids: string[], label: string }

function snapBackPendingSwipeSnooze() {
  if (!pendingSwipeSnooze) return;
  const { item, track } = pendingSwipeSnooze;
  pendingSwipeSnooze = null;
  snoozeBatchTarget = null;
  item.classList.remove('is-activating', 'is-removing');
  if (track && track.isConnected && track.clientWidth > 0) {
    track.scrollTo({ left: track.clientWidth, behavior: 'smooth' });
  }
}

function openSnoozePicker(id, swipeContext = null) {
  const target = findThread(id);
  if (!target) return;
  ui.snoozeTargetId = id;
  snoozeBatchTarget = null;
  pendingSwipeSnooze = swipeContext;
  $('snooze-target-label').textContent = target.subject;
  dlgSnooze.showModal();
}

function openBatchSnoozePicker(ids, label, swipeContext = null) {
  if (!ids || !ids.length) return;
  ui.snoozeTargetId = '';
  snoozeBatchTarget = { ids, label };
  pendingSwipeSnooze = swipeContext;
  $('snooze-target-label').textContent = `${label} (${ids.length} ${ids.length === 1 ? 'thread' : 'threads'})`;
  dlgSnooze.showModal();
}

async function applySnoozePreset(preset) {
  if (!ui.snoozeTargetId && !snoozeBatchTarget) return;
  const now = Date.now();
  const presets = {
    later: { label: 'Today, 6:00 PM', ms: now + 3 * 3600 * 1000 },
    tomorrow: { label: 'Tomorrow, 8:00 AM', ms: now + 24 * 3600 * 1000 },
    weekend: { label: 'Sat, 9:00 AM', ms: now + 3 * 24 * 3600 * 1000 },
    nextweek: { label: 'Next Mon, 8:00 AM', ms: now + 7 * 24 * 3600 * 1000 },
  };
  const choice = presets[preset] || presets.tomorrow;
  const singleId = ui.snoozeTargetId;
  const batch = snoozeBatchTarget;
  const swipeCtx = pendingSwipeSnooze;
  pendingSwipeSnooze = null;
  snoozeBatchTarget = null;
  closeModal(dlgSnooze);

  if (swipeCtx) {
    await dismissSwipeItem(swipeCtx.item, swipeCtx.content, 'right', swipeCtx.entry, `${swipeCtx.label} snoozed`);
  }

  if (batch) {
    dispatchAction({
      kind: 'snooze_many',
      thread_ids: batch.ids,
      stack_label: batch.label,
      snooze_label: choice.label,
      snooze_until_ms: choice.ms,
    });
  } else if (singleId) {
    dispatchAction({
      kind: 'snooze_thread',
      thread_id: singleId,
      snooze_label: choice.label,
      snooze_until_ms: choice.ms,
    });
  }
}

function selectedThreadId() {
  if (ui.openThreadId) return ui.openThreadId;
  if (ui.focusedKey.startsWith('thread:')) return ui.focusedKey.slice(7);
  return '';
}

function sendReply({ andDone = false } = {}) {
  const body = elQuickReplyInput.value.trim();
  const tid = ui.openThreadId;
  if (!body || !tid) return;
  const th = findThread(tid);
  elQuickReplyInput.value = '';
  const actionObj = {
    kind: andDone ? 'reply_and_done' : 'reply_thread',
    thread_id: tid,
    body,
    now_ms: Date.now(),
  };
  const recipient = th?.sender_name || 'recipient';
  scheduleGracefulSend(
    andDone ? `Sending to ${recipient} & marking done…` : `Sending reply to ${recipient}…`,
    actionObj,
    () => {
      openThread(tid);
      elQuickReplyInput.value = body;
      elQuickReplyInput.focus();
    }
  );
}

// Command Palette
function openCommandPalette() {
  $('cmd-input').value = '';
  ui.cmdIndex = 0;
  refreshCommandResults('');
  dlgCmd.showModal();
  $('cmd-input').focus();
}

function refreshCommandResults(q) {
  ui.cmdItems = engine.commands(stateJson, {
    query: q,
    selected_thread_id: selectedThreadId(),
    active_section: ui.section,
  });
  ui.cmdIndex = 0;
  renderCommandResults();
}

function renderCommandResults() {
  const container = $('cmd-results');
  if (!ui.cmdItems.length) {
    container.innerHTML = '<div class="empty-state" style="padding:24px;">No matching commands.</div>';
    return;
  }
  container.innerHTML = ui.cmdItems.map((item, idx) => `
    <button type="button" class="cmd-item ${idx === ui.cmdIndex ? 'is-selected' : ''}" data-cmd-idx="${idx}" role="option" aria-selected="${idx === ui.cmdIndex}">
      <span class="cmd-item-left">
        <span class="cmd-item-title">${esc(item.title)}</span>
        <span class="cmd-item-sub">${esc(item.subtitle)}</span>
      </span>
      <span class="cmd-item-right">
        <span class="cmd-cat">${esc(item.category)}</span>
        ${item.shortcut ? `<kbd>${esc(item.shortcut)}</kbd>` : ''}
      </span>
    </button>
  `).join('');
}

function executeCommand(item) {
  if (!item) return;
  closeModal(dlgCmd);
  switch (item.action_kind) {
    case 'toggle_done': dispatchAction({ kind: 'toggle_done', thread_id: item.target_id }); break;
    case 'toggle_pin': dispatchAction({ kind: 'toggle_pin', thread_id: item.target_id }); break;
    case 'toggle_waiting': dispatchAction({ kind: 'toggle_waiting', thread_id: item.target_id }); break;
    case 'toggle_unread': dispatchAction({ kind: 'toggle_unread', thread_id: item.target_id }); break;
    case 'open_snooze': openSnoozePicker(item.target_id); break;
    case 'focus_reply':
      openThread(item.target_id);
      setTimeout(() => elQuickReplyInput.focus(), 40);
      break;
    case 'open_rules': openRulesStudio(); break;
    case 'open_compose': dlgCompose.showModal(); break;
    case 'undo': dispatchAction({ kind: 'undo' }); break;
    case 'goto_section': setSection(item.target_id); break;
    case 'open_thread': openThread(item.target_id); break;
    case 'open_gmail': openGmailDialog(); break;
    case 'toggle_theme': toggleTheme(); break;
    case 'open_shortcuts': dlgShortcuts.showModal(); break;
    case 'reset_demo': dispatchAction({ kind: 'reset_demo' }); break;
  }
}

function updateComposeStats() {
  if (!elComposeStats) return;
  const text = ($('compose-body')?.value || '').trim();
  if (!text) {
    elComposeStats.textContent = '';
    elComposeStats.classList.remove('is-visible');
    return;
  }
  const words = text.split(/\s+/).filter(Boolean).length;
  const mins = Math.max(1, Math.round(words / 220));
  const readLabel = words < 120 ? 'under 1 min read' : `${mins} min read`;
  elComposeStats.textContent = `${words} ${words === 1 ? 'word' : 'words'} · ${readLabel}`;
  elComposeStats.classList.add('is-visible');
}

function openCompose() {
  updateComposeStats();
  dlgCompose.showModal();
  setTimeout(() => {
    const toEl = $('compose-to');
    if (toEl && !toEl.value) toEl.focus();
    else $('compose-body')?.focus();
  }, 20);
}

function markOnboarded() {
  try { localStorage.setItem(PREF_ONBOARDED_KEY, '1'); } catch {}
}

function showOnboardingStep(step) {
  const s1 = $('onboarding-step-1');
  const s2 = $('onboarding-step-2');
  if (s1) s1.hidden = step !== 1;
  if (s2) s2.hidden = step !== 2;
  if (step === 2) {
    const originEl = $('onboarding-origin');
    if (originEl) originEl.textContent = window.location.origin;
    const cidInput = $('onboarding-client-id');
    if (cidInput) cidInput.value = getSavedClientId();
    const errEl = $('onboarding-error');
    if (errEl) errEl.hidden = true;
  }
}

function openOnboarding(startStep = 1) {
  showOnboardingStep(startStep);
  if (!dlgOnboarding.open) dlgOnboarding.showModal();
}

function dismissOnboarding() {
  markOnboarded();
  closeModal(dlgOnboarding);
}

function openGmailDialog() {
  $('gmail-client-id').value = getSavedClientId();
  $('gmail-error').hidden = true;
  elPrefAutoAdvance.checked = ui.autoAdvance;
  syncSettingsPickers();
  updateSqliteStatusLabel();
  updateInstallUi();
  const authBtn = $('btn-gmail-authorize');
  if (authBtn) {
    authBtn.textContent = stateObj?.gmail_connected ? 'Sync Gmail' : 'Connect Gmail';
  }
  dlgGmail.showModal();
}

function migrateLegacyStackRuleOrder(obj) {
  if (!obj || !Array.isArray(obj.stack_rules)) return false;
  let changed = false;

  if (obj.stack_rules.length >= 2 && obj.stack_rules[0]?.id === 'rule-new-sender') {
    const [first, ...rest] = obj.stack_rules;
    obj.stack_rules = [...rest, first];
    changed = true;
  }

  const hasOtp = obj.stack_rules.some((r) => r?.id === 'rule-otp' || r?.kind === 'otp');
  if (!hasOtp && obj.stack_rules.length > 0) {
    const otpRule = {
      id: 'rule-otp',
      kind: 'otp',
      name: 'One-time passwords',
      description: 'Group login codes, 2FA, and one-time verification passwords so they stay out of your way.',
      enabled: true,
      window_days: 0,
      min_count: 1,
      match_sender: '',
      match_subject: '',
      require_unsubscribe: false,
      builtin: true,
    };
    const waitingIdx = obj.stack_rules.findIndex((r) => r?.id === 'rule-waiting-on');
    const insertAt = waitingIdx >= 0 ? waitingIdx + 1 : 0;
    obj.stack_rules.splice(insertAt, 0, otpRule);
    changed = true;
  }

  return changed;
}

async function syncLiveGmail(accessToken, email) {
  const [inboxThreads, archivedRes, sentKnown] = await Promise.all([
    fetchRecentGmailThreads(accessToken, 40),
    fetchArchivedGmailThreads(accessToken, { maxResults: 40 }).catch(() => ({
      threads: [],
      knownSenders: [],
      nextPageToken: '',
    })),
    fetchSentKnownSenders(accessToken, 60).catch(() => []),
  ]);

  const seenIds = new Set(inboxThreads.map((t) => t.id));
  const combined = [...inboxThreads];
  for (const t of archivedRes.threads || []) {
    if (!seenIds.has(t.id)) {
      seenIds.add(t.id);
      combined.push(t);
    }
  }

  ui.archivedNextPageToken = archivedRes.nextPageToken || '';
  ui.archivedLoadedInSession = true;

  const mergedKnown = Array.from(
    new Set([
      ...(sentKnown || []),
      ...(inboxThreads.knownSenders || []),
      ...(archivedRes.knownSenders || []),
    ])
  );
  dispatchAction({
    kind: 'import_gmail',
    account_email: email,
    known_senders: mergedKnown,
    gmail_threads: combined,
  });
}

async function loadMoreArchivedGmail({ interactive = true, searchQuery = '' } = {}) {
  if (ui.archivedLoading) return;
  ui.archivedLoading = true;
  renderStream();

  try {
    let sess = getSavedSession();
    let accessToken = sess.accessToken;
    let email = sess.email || stateObj?.account_email || '';

    const fetchBatch = async (token) =>
      fetchArchivedGmailThreads(token, {
        maxResults: 40,
        pageToken: searchQuery ? '' : ui.archivedNextPageToken,
        searchQuery,
      });

    let res;
    if (accessToken) {
      try {
        res = await fetchBatch(accessToken);
      } catch {
        accessToken = '';
      }
    }

    if (!res) {
      if (!interactive) return;
      const clientId = getSavedClientId();
      const auth = await authorizeGmail(clientId);
      accessToken = auth.accessToken;
      email = auth.email;
      res = await fetchBatch(accessToken);
    }

    if (!searchQuery) {
      ui.archivedNextPageToken = res.nextPageToken || '';
      ui.archivedLoadedInSession = true;
    }

    if (res.threads.length > 0) {
      dispatchAction({
        kind: 'import_gmail',
        account_email: email,
        known_senders: res.knownSenders || [],
        gmail_threads: res.threads,
      });
    } else if (interactive) {
      showToast(searchQuery ? 'No matching archived emails in Gmail' : 'All archived mail is already loaded', false);
    }
  } catch (err) {
    if (interactive) {
      showToast(err?.message || 'Unable to load archived Gmail mail', false);
    }
  } finally {
    ui.archivedLoading = false;
    renderStream();
  }
}

// ============================================================================
// Progressive Web App (Install as App when opened in a browser)
// ============================================================================
function isInstalledPwa() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: minimal-ui)').matches ||
    window.matchMedia('(display-mode: window-controls-overlay)').matches ||
    window.navigator.standalone === true
  );
}

function isInstallBannerDismissed() {
  try { return localStorage.getItem(PREF_INSTALL_DISMISSED_KEY) === '1'; } catch { return false; }
}

function updateInstallUi() {
  const installed = isInstalledPwa();
  if (elInstallPwaBtn) {
    elInstallPwaBtn.hidden = installed || isInstallBannerDismissed();
  }
  if (elPrefInstallRow) elPrefInstallRow.hidden = installed;
  if (elPrefInstallDivider) elPrefInstallDivider.hidden = installed;
}

function renderInstallGuide() {
  const lead = $('install-guide-lead');
  const steps = $('install-guide-steps');
  if (!lead || !steps) return;

  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const isFirefox = /Firefox/i.test(ua);

  if (isIOS) {
    lead.textContent = 'Add Sift to your Home Screen so it opens full-screen without browser bars.';
    steps.innerHTML = `
      <li>Tap the <strong>Share</strong> button in Safari’s toolbar.</li>
      <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
      <li>Tap <strong>Add</strong> — Sift will open like a native app.</li>
    `;
  } else if (isSafari) {
    lead.textContent = 'Install Sift as a standalone desktop web app on macOS.';
    steps.innerHTML = `
      <li>In Safari’s menu bar, choose <strong>File → Add to Dock…</strong> (or click the <strong>Share</strong> button).</li>
      <li>Confirm <strong>Add</strong> to pin Sift to your Dock in its own window.</li>
    `;
  } else if (isAndroid) {
    lead.textContent = 'Install Sift to your home screen for full-screen email and offline SQLite cache.';
    steps.innerHTML = `
      <li>Tap the browser menu (<strong>⋮</strong>) in the top corner.</li>
      <li>Tap <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
    `;
  } else if (isFirefox) {
    lead.textContent = 'Firefox desktop does not expose one-click PWA install yet.';
    steps.innerHTML = `
      <li>Open <strong>${esc(window.location.href)}</strong> in Chrome, Edge, Arc, Brave, or Safari to install Sift as a standalone app.</li>
      <li>Or bookmark this tab — your local SQLite cache still works offline in Firefox.</li>
    `;
  } else {
    lead.textContent = 'Install Sift in its own window with offline SQLite cache.';
    steps.innerHTML = `
      <li>Click the <strong>Install</strong> icon on the right edge of your browser’s address bar.</li>
      <li>Or open the browser menu (<strong>⋮</strong>) and choose <strong>Cast, save, and share → Install Sift</strong>.</li>
    `;
  }
}

async function triggerInstallPwa() {
  if (isInstalledPwa()) {
    updateInstallUi();
    return;
  }
  if (deferredInstallPrompt) {
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice?.outcome === 'accepted') {
        updateInstallUi();
        showToast('Sift installed', false);
      }
      return;
    } catch {
      // Fall back to instructions modal if prompt fails
    }
  }
  renderInstallGuide();
  if (dlgInstall && !dlgInstall.open) dlgInstall.showModal();
}

function setupPwaInstall() {
  updateInstallUi();
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    updateInstallUi();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    updateInstallUi();
    showToast('Sift installed as an app', false);
  });
  const standaloneMq = window.matchMedia('(display-mode: standalone)');
  if (standaloneMq.addEventListener) {
    standaloneMq.addEventListener('change', updateInstallUi);
  }
}

function moveFocus(delta) {
  if (!ui.visibleItems.length) return;
  const idx = ui.visibleItems.indexOf(ui.focusedKey);
  const nextIdx = idx === -1 ? 0 : Math.max(0, Math.min(ui.visibleItems.length - 1, idx + delta));
  ui.focusedKey = ui.visibleItems[nextIdx];
  renderStream();
  const target = elStreamList.querySelector(`[data-row-key="${CSS.escape(ui.focusedKey)}"]`);
  if (target) target.scrollIntoView({ block: 'nearest' });
}

// ============================================================================
// Event Wiring
// ============================================================================
function wireEvents() {
  $('brand-home').addEventListener('click', (e) => { e.preventDefault(); setSection('inbox'); });
  document.querySelectorAll('.nav-item[data-section], .mob-nav-btn[data-section]').forEach((btn) => {
    btn.addEventListener('click', () => setSection(btn.dataset.section));
  });
  $('btn-stack-rules').addEventListener('click', openRulesStudio);
  $('btn-mobile-rules').addEventListener('click', openRulesStudio);
  $('btn-mobile-prefs').addEventListener('click', openGmailDialog);
  $('btn-pref-theme').addEventListener('click', toggleTheme);
  $('btn-pref-pinned').addEventListener('click', () => { closeModal(dlgGmail); setSection('pinned'); });
  $('btn-pref-sent').addEventListener('click', () => { closeModal(dlgGmail); setSection('sent'); });
  $('btn-open-onboarding').addEventListener('click', () => { closeModal(dlgGmail); openOnboarding(1); });
  if (elInstallPwaBtn) elInstallPwaBtn.addEventListener('click', triggerInstallPwa);
  $('btn-pref-install-pwa')?.addEventListener('click', () => {
    closeModal(dlgGmail);
    triggerInstallPwa();
  });
  $('btn-install-dismiss')?.addEventListener('click', () => {
    try { localStorage.setItem(PREF_INSTALL_DISMISSED_KEY, '1'); } catch {}
    updateInstallUi();
    closeModal(dlgInstall);
  });

  // Onboarding sequence
  $('btn-onboarding-next').addEventListener('click', () => showOnboardingStep(2));
  $('btn-onboarding-back').addEventListener('click', () => showOnboardingStep(1));
  $('btn-onboarding-demo').addEventListener('click', dismissOnboarding);
  $('btn-onboarding-demo2').addEventListener('click', dismissOnboarding);
  $('btn-onboarding-skip-x').addEventListener('click', dismissOnboarding);
  $('btn-onboarding-skip-x2').addEventListener('click', dismissOnboarding);
  dlgOnboarding.addEventListener('close', markOnboarded);

  $('btn-copy-origin').addEventListener('click', async () => {
    const origin = $('onboarding-origin')?.textContent || window.location.origin;
    try {
      await navigator.clipboard.writeText(origin);
      showToast(`Copied ${origin}`, false);
    } catch {
      showToast(origin, false);
    }
  });

  $('onboarding-gmail-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const clientId = $('onboarding-client-id').value.trim() || getSavedClientId();
    const errEl = $('onboarding-error');
    const btn = $('btn-onboarding-authorize');
    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = 'Connecting…';
    try {
      const { accessToken, email } = await authorizeGmail(clientId);
      markOnboarded();
      closeModal(dlgOnboarding);
      await syncLiveGmail(accessToken, email);
    } catch (err) {
      errEl.textContent = err?.message || 'Unable to authorize Gmail.';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Continue with Google';
    }
  });

  $('pref-font-picker').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-font-choice]');
    if (btn) applyFontPreference(btn.dataset.fontChoice, { announce: true });
  });
  $('pref-accent-picker').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-accent-choice]');
    if (btn) applyAccentPreference(btn.dataset.accentChoice, { announce: true });
  });

  $('btn-compose').addEventListener('click', openCompose);
  $('mob-compose-btn').addEventListener('click', openCompose);
  $('btn-cmd-palette').addEventListener('click', openCommandPalette);
  $('btn-theme-toggle').addEventListener('click', toggleTheme);
  $('btn-shortcuts').addEventListener('click', () => dlgShortcuts.showModal());
  $('btn-gmail-connect').addEventListener('click', openGmailDialog);
  $('btn-close-reader').addEventListener('click', closeReader);
  elBtnReaderPrev?.addEventListener('click', () => navigateOpenThread(-1));
  elBtnReaderNext?.addEventListener('click', () => navigateOpenThread(1));

  if (elMobNavSearch) {
    elMobNavSearch.addEventListener('click', () => {
      if (elMobileSearchBar.hidden) openMobileSearch();
      else closeMobileSearch();
    });
  }
  $('btn-mobile-search-close').addEventListener('click', closeMobileSearch);

  elPinFilterBtn.addEventListener('click', () => {
    ui.pinnedOnly = !ui.pinnedOnly;
    persistPreferences();
    runQueryAndRender();
  });

  const onSearchChange = (val) => {
    ui.search = val;
    if (elSearchInput.value !== val) elSearchInput.value = val;
    if (elMobileSearchInput.value !== val) elMobileSearchInput.value = val;
    runQueryAndRender();
  };
  elSearchInput.addEventListener('input', () => onSearchChange(elSearchInput.value));
  elMobileSearchInput.addEventListener('input', () => onSearchChange(elMobileSearchInput.value));

  elToastUndo.addEventListener('click', () => {
    if (ui.pendingSend) cancelPendingSend();
    else dispatchAction({ kind: 'undo' });
  });
  elToastSendNow.addEventListener('click', commitPendingSend);

  elPrefAutoAdvance.addEventListener('change', () => {
    ui.autoAdvance = elPrefAutoAdvance.checked;
    persistPreferences();
  });

  // Stream delegated clicks (Stacks are button-free; archive/snooze via swipe)
  elStreamList.addEventListener('click', (e) => {
    if (e.target.closest('#btn-zen-reset')) { dispatchAction({ kind: 'reset_demo' }); return; }
    if (e.target.closest('#btn-zen-compose')) { openCompose(); return; }
    if (e.target.closest('#btn-load-more-archive')) { loadMoreArchivedGmail({ interactive: true }); return; }
    if (e.target.closest('#btn-search-gmail-archive')) {
      loadMoreArchivedGmail({ interactive: true, searchQuery: ui.search.trim() });
      return;
    }

    const stackRow = e.target.closest('[data-stack-toggle]');
    if (stackRow) {
      const sid = stackRow.dataset.stackToggle;
      ui.focusedKey = `stack:${sid}`;
      if (ui.expandedStacks.has(sid)) ui.expandedStacks.delete(sid);
      else ui.expandedStacks.add(sid);
      persistPreferences();
      runQueryAndRender();
      return;
    }

    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.dataset.act;
      const id = actBtn.dataset.id;
      if (act === 'open_snooze') openSnoozePicker(id);
      else dispatchAction({ kind: act, thread_id: id });
      return;
    }

    const mailRow = e.target.closest('[data-thread-id]');
    if (mailRow) openThread(mailRow.dataset.threadId);
  });

  // Stack Rules Studio live editing
  elRulesList.addEventListener('change', (e) => {
    const toggle = e.target.closest('[data-rule-toggle]');
    if (toggle) {
      dispatchAction({ kind: 'toggle_stack_rule', rule_id: toggle.dataset.ruleToggle });
      return;
    }
    const fieldInput = e.target.closest('[data-rule-field]');
    if (fieldInput) {
      const ruleId = fieldInput.dataset.ruleId;
      const existing = (snapshot?.stack_rules || []).find((r) => r.id === ruleId);
      if (!existing) return;
      const field = fieldInput.dataset.ruleField;
      const updated = { ...existing };
      if (field === 'window_days' || field === 'min_count') {
        updated[field] = Math.max(field === 'min_count' ? 1 : 0, Number(fieldInput.value) || 0);
      } else {
        updated[field] = fieldInput.value;
      }
      dispatchAction({ kind: 'save_stack_rule', rule: updated });
    }
  });

  elRulesList.addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-rule-delete]');
    if (delBtn) dispatchAction({ kind: 'delete_stack_rule', rule_id: delBtn.dataset.ruleDelete });
  });

  $('btn-add-custom-rule').addEventListener('click', () => {
    elCustomRuleForm.hidden = false;
    $('custom-rule-name').focus();
  });
  $('btn-cancel-custom-rule').addEventListener('click', () => {
    elCustomRuleForm.reset();
    elCustomRuleForm.hidden = true;
  });
  $('btn-reset-rules').addEventListener('click', () => {
    dispatchAction({ kind: 'reset_stack_rules' });
  });
  elCustomRuleForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('custom-rule-name').value.trim();
    const match_sender = $('custom-rule-sender').value.trim();
    const match_subject = $('custom-rule-subject').value.trim();
    const min_count = Math.max(1, Number($('custom-rule-min').value) || 1);
    const require_unsubscribe = $('custom-rule-unsub').checked;
    if (!name) return;
    elCustomRuleForm.reset();
    elCustomRuleForm.hidden = true;
    dispatchAction({
      kind: 'save_stack_rule',
      rule: {
        id: '',
        kind: 'custom',
        name,
        description: match_sender || match_subject
          ? `Matches ${[match_sender && `sender "${match_sender}"`, match_subject && `text "${match_subject}"`].filter(Boolean).join(' and ')}`
          : 'Custom stack rule',
        enabled: true,
        window_days: 0,
        min_count,
        match_sender,
        match_subject,
        require_unsubscribe,
        builtin: false,
      },
    });
  });

  // Reader actions
  elReaderActions.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-reader-act]');
    if (!btn || !ui.openThreadId) return;
    const act = btn.dataset.readerAct;
    if (act === 'open_snooze') openSnoozePicker(ui.openThreadId);
    else dispatchAction({ kind: act, thread_id: ui.openThreadId });
  });

  // Quick Reply + Send & Done
  elQuickReplyForm.addEventListener('submit', (e) => { e.preventDefault(); sendReply({ andDone: false }); });
  $('btn-reply-done').addEventListener('click', () => sendReply({ andDone: true }));
  elQuickReplyInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      sendReply({ andDone: e.shiftKey });
    }
  });

  // Command Palette
  $('cmd-input').addEventListener('input', (e) => refreshCommandResults(e.target.value));
  $('cmd-input').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (ui.cmdItems.length) { ui.cmdIndex = (ui.cmdIndex + 1) % ui.cmdItems.length; renderCommandResults(); }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (ui.cmdItems.length) { ui.cmdIndex = (ui.cmdIndex - 1 + ui.cmdItems.length) % ui.cmdItems.length; renderCommandResults(); }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      executeCommand(ui.cmdItems[ui.cmdIndex]);
    }
  });
  $('cmd-results').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cmd-idx]');
    if (btn) executeCommand(ui.cmdItems[Number(btn.dataset.cmdIdx)]);
  });

  // Snooze picker
  $('snooze-options').addEventListener('click', (e) => {
    const opt = e.target.closest('[data-snooze-preset]');
    if (opt) applySnoozePreset(opt.dataset.snoozePreset);
  });
  dlgSnooze.addEventListener('keydown', (e) => {
    if (e.key === '1') { e.preventDefault(); applySnoozePreset('later'); }
    if (e.key === '2') { e.preventDefault(); applySnoozePreset('tomorrow'); }
    if (e.key === '3') { e.preventDefault(); applySnoozePreset('weekend'); }
    if (e.key === '4') { e.preventDefault(); applySnoozePreset('nextweek'); }
  });

  // Full-Page Zen Compose with Live Word Count + Graceful 5s Undo-Send
  $('compose-body').addEventListener('input', updateComposeStats);
  dlgCompose.querySelector('.zen-discard-btn')?.addEventListener('click', () => {
    $('compose-form').reset();
    updateComposeStats();
  });
  $('compose-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const to = $('compose-to').value.trim();
    const subject = $('compose-subject').value.trim();
    const body = $('compose-body').value.trim();
    if (!to || !body) return;
    $('compose-form').reset();
    updateComposeStats();
    closeModal(dlgCompose);
    scheduleGracefulSend(
      `Sending message to ${to}…`,
      { kind: 'compose_thread', to_email: to, subject, body, now_ms: Date.now() },
      () => {
        $('compose-to').value = to;
        $('compose-subject').value = subject;
        $('compose-body').value = body;
        openCompose();
      }
    );
  });
  $('compose-body').addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      $('compose-form').requestSubmit();
    }
  });

  // Gmail OAuth Connect
  $('btn-reset-demo').addEventListener('click', () => {
    closeModal(dlgGmail);
    dispatchAction({ kind: 'reset_demo' });
  });
  $('gmail-connect-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const clientId = $('gmail-client-id').value.trim() || getSavedClientId();
    const errEl = $('gmail-error');
    const btn = $('btn-gmail-authorize');
    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = stateObj?.gmail_connected ? 'Syncing…' : 'Connecting…';
    try {
      const sess = getSavedSession();
      if (stateObj?.gmail_connected && sess.accessToken && sess.email) {
        try {
          closeModal(dlgGmail);
          await syncLiveGmail(sess.accessToken, sess.email);
          return;
        } catch {
          // Token expired; fall through to fresh OAuth popup
        }
      }
      const { accessToken, email } = await authorizeGmail(clientId);
      closeModal(dlgGmail);
      await syncLiveGmail(accessToken, email);
    } catch (err) {
      errEl.textContent = err?.message || 'Unable to authorize Gmail.';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = stateObj?.gmail_connected ? 'Sync Gmail' : 'Connect Gmail';
    }
  });

  // Global Gmail + Superhuman Keyboard Shortcuts
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (dlgCmd.open) closeModal(dlgCmd);
      else openCommandPalette();
      return;
    }

    const tag = document.activeElement?.tagName;
    const isEditing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable;
    const anyModalOpen = Boolean(document.querySelector('dialog[open]'));
    if (anyModalOpen) return;

    if (e.key === 'Escape') {
      if (isEditing) { document.activeElement.blur(); return; }
      if (ui.openThreadId) { closeReader(); return; }
      if (ui.search) { onSearchChange(''); }
      return;
    }

    if (isEditing || e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.shiftKey && e.key.toLowerCase() === 'i') {
      const tid = selectedThreadId();
      if (tid) { e.preventDefault(); dispatchAction({ kind: 'mark_read', thread_id: tid }); }
      return;
    }
    if (e.shiftKey && e.key.toLowerCase() === 'u') {
      const tid = selectedThreadId();
      if (tid) { e.preventDefault(); dispatchAction({ kind: 'mark_unread', thread_id: tid }); }
      return;
    }

    const key = e.key.toLowerCase();
    if (ui.pendingGoKey) {
      ui.pendingGoKey = false;
      clearTimeout(ui.goKeyTimer);
      const goMap = { i: 'inbox', p: 'pinned', b: 'snoozed', h: 'snoozed', d: 'done', s: 'sent' };
      if (goMap[key]) { e.preventDefault(); setSection(goMap[key]); return; }
    }
    if (key === 'g') {
      ui.pendingGoKey = true;
      clearTimeout(ui.goKeyTimer);
      ui.goKeyTimer = setTimeout(() => { ui.pendingGoKey = false; }, 900);
      return;
    }

    if (key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (ui.openThreadId) navigateOpenThread(1);
      else moveFocus(1);
    } else if (key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (ui.openThreadId) navigateOpenThread(-1);
      else moveFocus(-1);
    } else if (e.key === 'ArrowRight' && ui.openThreadId) {
      e.preventDefault();
      navigateOpenThread(1);
    } else if (e.key === 'ArrowLeft' && ui.openThreadId) {
      e.preventDefault();
      navigateOpenThread(-1);
    } else if (e.key === 'Enter' || key === 'o') {
      if (ui.focusedKey.startsWith('thread:')) {
        e.preventDefault();
        openThread(ui.focusedKey.slice(7));
      } else if (ui.focusedKey.startsWith('stack:')) {
        e.preventDefault();
        const sid = ui.focusedKey.slice(6);
        if (ui.expandedStacks.has(sid)) ui.expandedStacks.delete(sid);
        else ui.expandedStacks.add(sid);
        runQueryAndRender();
      }
    } else if (key === 'u') {
      if (ui.openThreadId) { e.preventDefault(); closeReader(); }
    } else if (key === 'e' || e.key === ']' || e.key === '[') {
      const tid = selectedThreadId();
      if (tid) {
        e.preventDefault();
        dispatchAction({ kind: 'toggle_done', thread_id: tid }, { advanceDir: e.key === '[' ? -1 : 1 });
      }
    } else if (key === 's' || key === 'p') {
      const tid = selectedThreadId();
      if (tid) { e.preventDefault(); dispatchAction({ kind: 'toggle_pin', thread_id: tid }); }
    } else if (key === 'b' || key === 'h') {
      const tid = selectedThreadId();
      if (tid) { e.preventDefault(); openSnoozePicker(tid); }
    } else if (key === 'w') {
      const tid = selectedThreadId();
      if (tid) { e.preventDefault(); dispatchAction({ kind: 'toggle_waiting', thread_id: tid }); }
    } else if (key === 'r') {
      const tid = selectedThreadId();
      if (tid) {
        e.preventDefault();
        openThread(tid);
        setTimeout(() => elQuickReplyInput.focus(), 30);
      }
    } else if (key === 'c') {
      e.preventDefault();
      openCompose();
    } else if (key === 'z') {
      e.preventDefault();
      if (ui.pendingSend) cancelPendingSend();
      else dispatchAction({ kind: 'undo' });
    } else if (e.key === '/') {
      e.preventDefault();
      if (isMobileViewport()) openMobileSearch();
      else { elSearchInput.focus(); elSearchInput.select(); }
    } else if (e.key === '?') {
      e.preventDefault();
      dlgShortcuts.showModal();
    }
  });
}

// ============================================================================
// Swipe Right to Archive / Swipe Left to Snooze (CSS Scroll Snap + IO)
// Works across individual threads, Stacks, and Inbox section headers.
// ============================================================================
const swipeHandles = new WeakMap();
const needsScrollWorkaround = !CSS.supports('scroll-initial-target', 'nearest');

const trackResizeObserver = needsScrollWorkaround
  ? new ResizeObserver((entries) => {
      for (const entry of entries) {
        const track = entry.target;
        const item = track.closest('.SwipeableList-item');
        if (item && !item.classList.contains('is-removing') && !pendingSwipeSnooze) {
          track.scrollLeft = track.clientWidth;
        }
      }
    })
  : null;

const swipeViewportObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const item = entry.target;
    if (entry.isIntersecting) {
      const handle = swipeHandles.get(item) ?? setupSwipeItem(item);
      if (handle) handle.observer.observe(handle.content);
    } else {
      const handle = swipeHandles.get(item);
      if (handle) handle.observer.unobserve(handle.content);
    }
  }
});

async function dismissSwipeItem(item, content, direction, entry, announcement) {
  if (!item || !item.isConnected) return;
  const handle = swipeHandles.get(item);
  if (handle) {
    swipeViewportObserver.unobserve(item);
    if (trackResizeObserver) trackResizeObserver.unobserve(handle.track);
    handle.observer.disconnect();
  }

  const statusEl = $('swipe-status');
  if (statusEl && announcement) statusEl.textContent = announcement;

  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const opts = { duration: reduce ? 130 : 240, easing: 'ease', fill: 'forwards' };

  const rect = entry?.boundingClientRect?.width ? entry.boundingClientRect : content.getBoundingClientRect();
  const rootRect = entry?.rootBounds?.width ? entry.rootBounds : item.getBoundingClientRect();
  const x = rect.x - rootRect.x;
  const translate = direction === 'left'
    ? rect.width - x
    : -(x + rect.width);

  item.classList.add('is-removing');
  item.animate([{ height: `${rect.height}px` }, { height: '0px' }], opts);
  if (!reduce) content.animate([{ translate: `${translate}px` }], opts);

  await Promise.allSettled(
    item.getAnimations({ subtree: true }).map((a) => a.finished)
  );
}

function setupSwipeItem(item) {
  const track = item.querySelector('.SwipeableList-track');
  const content = track?.querySelector('.SwipeableList-content');
  if (!track || !content) return null;

  // 1. Upgrade row to scroll-snap container first.
  item.classList.add('is-initialized');

  // 2. Ensure initial resting position is the center content column BEFORE attaching IO.
  if (track.clientWidth > 0) {
    track.scrollLeft = track.clientWidth;
  }
  if (trackResizeObserver) {
    trackResizeObserver.observe(track);
  }

  const activateThreshold = 0.8;
  const commitThreshold = 0.25;

  const observer = new IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    if (!entry || !entry.rootBounds || entry.rootBounds.width === 0) return;
    if (item.classList.contains('is-removing')) return;

    const ratio = entry.intersectionRatio;
    const deltaX = entry.boundingClientRect.x - entry.rootBounds.x;
    // Positive deltaX: content pulled right -> left side (Archive / green) revealed.
    // Negative deltaX: content pulled left -> right side (Snooze / ochre) revealed.
    const direction = deltaX > 0 ? 'left' : 'right';

    if (ratio < commitThreshold) {
      commitSwipe(direction, entry);
      return;
    }

    item.classList.toggle('is-activating', ratio < activateThreshold);
    if (deltaX !== 0) {
      item.dataset.swipeDirection = direction;
    }
  }, {
    root: track,
    threshold: [commitThreshold, activateThreshold],
  });

  async function commitSwipe(direction, entry) {
    if (item.classList.contains('is-removing')) return;
    const kind = item.dataset.swipeKind || 'thread';
    const ids = (item.dataset.swipeIds || '').split(',').filter(Boolean);
    const label = item.dataset.swipeLabel || 'Item';
    if (!ids.length) return;

    if (direction === 'left') {
      // Swiped RIGHT -> Archive / Mark done immediately
      await dismissSwipeItem(item, content, 'left', entry, `${label} archived`);
      if (kind === 'thread') {
        dispatchAction({ kind: 'toggle_done', thread_id: ids[0] });
      } else {
        dispatchAction({ kind: 'clear_stack', thread_ids: ids, stack_label: label });
      }
    } else {
      // Swiped LEFT -> Open Snooze picker (snap back cleanly if dismissed)
      const swipeCtx = { item, track, content, entry, kind, ids, label };
      if (kind === 'thread') {
        openSnoozePicker(ids[0], swipeCtx);
      } else {
        openBatchSnoozePicker(ids, label, swipeCtx);
      }
    }
  }

  const handle = { observer, content, track };
  swipeHandles.set(item, handle);
  return handle;
}

function observeSwipeItemsIn(root) {
  root.querySelectorAll('.SwipeableList-item').forEach((item) => {
    swipeViewportObserver.observe(item);
  });
}

function setupSwipeEngine() {
  dlgSnooze.addEventListener('close', () => {
    snapBackPendingSwipeSnooze();
  });

  observeSwipeItemsIn(elStreamList);

  new MutationObserver(() => {
    observeSwipeItemsIn(elStreamList);
  }).observe(elStreamList, { childList: true, subtree: true });
}

// ============================================================================
// Bootstrap (Blood WASM + Local SQLite WASM + First-Visit Client Onboarding)
// ============================================================================
async function boot() {
  setupDialogFallbacks();
  setupSwipeEngine();
  setupReaderSwipe();
  setupPwaInstall();
  wireEvents();

  try {
    const [loadedEngine] = await Promise.all([
      BloodEmailEngine.load('./sift_engine.wasm'),
      sqliteCache.init(),
    ]);
    engine = loadedEngine;
    hydratePreferences();

    let saved = sqliteCache.loadStateJson();
    if (saved) {
      try {
        stateObj = JSON.parse(saved);
        if (migrateLegacyStackRuleOrder(stateObj)) {
          stateJson = JSON.stringify(stateObj);
          persistState();
        } else {
          stateJson = saved;
        }
      } catch {
        saved = null;
      }
    }
    if (!saved) {
      stateJson = engine.demoStateJson();
      stateObj = JSON.parse(stateJson);
      persistState();
    } else {
      updateSqliteStatusLabel();
    }

    dispatchAction({ kind: 'wake_snoozed', now_ms: Date.now() }, { silent: true });

    const sess = getSavedSession();
    if (sess.accessToken && sess.email) {
      elGmailDot.classList.add('is-live');
      elGmailStatusText.textContent = sess.email;
    }

    let onboarded = false;
    try { onboarded = localStorage.getItem(PREF_ONBOARDED_KEY) === '1'; } catch {}
    if (!onboarded && !stateObj.gmail_connected) {
      openOnboarding(1);
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  } catch (err) {
    elStreamList.innerHTML = `<div class="empty-state">Unable to start mailbox engine: ${esc(err.message)}</div>`;
    console.error(err);
  }
}

boot();
