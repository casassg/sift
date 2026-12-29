/**
 * Minimal browser-capability hooks for Sift's `blood-web` UI (`sift_ui.wasm`).
 *
 * Registers `window.__bw_hooks` synchronously BEFORE dynamically importing
 * `./vendor/blood-dom.min.js`. All application state, keyboard shortcuts,
 * modals, stack rules, compose stats, and view rendering run inside Blood WASM.
 *
 * Only genuine browser-only capabilities live here:
 * - `sift-host`: Web Worker (`sift_worker.wasm` / `bsqlite`) + `GmailReconciler` + GIS OAuth + theme/PWA
 * - `email-body`: Sanitized email HTML (`Document.parseHTML` / DOMPurify) + plain-text linkifier
 * - `swipe-item`: CSS scroll-snap row/stack/section swipe + WAAPI collapse animation
 * - `scroll-opt`: Passive `scroll` / `scrollend` deferral signal to Blood
 * - `reader-swipe`: Mobile horizontal reader navigation swipe (with vertical scroll lock guard)
 * - `modal`: `<dialog>.showModal()` + top-layer exit animation fallback
 */

import { GmailReconciler } from './gmail-reconciler.js?v=19';
import {
  authorizeGmail,
  fetchArchivedGmailThreads,
  getSavedClientId,
  getSavedSession,
  hasLiveGmailSession,
} from './gmail-adapter.js?v=19';

const LEGACY_STATE_KEY = 'sift_blood_state_v5';
const LEGACY_SYNC_KEY = 'sift_gmail_sync_state_v1';
const LEGACY_SENDS_KEY = 'sift_gmail_pending_sends_v1';
const PREF_ONBOARDED_KEY = 'sift_onboarded_v1';
const PREF_INSTALL_DISMISSED_KEY = 'sift_install_dismissed_v1';

// Shared open-thread raw message bodies (cached here so HTML payloads never cross into sift_ui.wasm).
const bodyCache = new Map();
const MAX_BODY_CACHE = 250;
const sanitizedHtmlCache = new Map();
const MAX_SANITIZED_CACHE = 200;

let domPurifyPromise = null;
let deferredInstallPrompt = null;
let hostCtx = null;
let worker = null;
let workerNextId = 1;
const workerPending = new Map();
let workerReadyPromise = null;
let reconciler = null;
let currentMeta = { gmail_connected: false, account_email: '' };
let archivedNextPageToken = '';
let archivedLoading = false;
let pendingSwipeSnooze = null;
let authInFlight = false;

function cacheOpenThreadBodies(snapshot) {
  const th = snapshot?.open_thread;
  if (!th?.messages) return;
  for (const m of th.messages) {
    const key = `${th.id}:${m.id}:${m.body_len ?? (m.body?.length || 0)}`;
    if (bodyCache.size >= MAX_BODY_CACHE && !bodyCache.has(key)) {
      bodyCache.delete(bodyCache.keys().next().value);
    }
    bodyCache.set(key, { body: m.body || '', isHtml: Boolean(m.is_html) });
    // Strip heavy body text before crossing into sift_ui.wasm.
    delete m.body;
  }
}

function workerRpc(method, params = {}) {
  if (!worker) return Promise.reject(new Error('Worker not started'));
  const id = workerNextId++;
  return new Promise((resolve, reject) => {
    workerPending.set(id, { resolve, reject });
    worker.postMessage({ id, method, params });
  });
}

function makeStoreAdapter() {
  return {
    reconcileBootstrap: (inbox_refs, now_ms) => workerRpc('reconcileBootstrap', { inbox_refs, now_ms }),
    reconcilePlanPush: () => workerRpc('reconcilePlanPush', {}),
    reconcileAckPush: (ack) => workerRpc('reconcileAckPush', ack),
    reconcilePlanPull: (inbox_refs, inbox_truncated) => workerRpc('reconcilePlanPull', { inbox_refs, inbox_truncated }),
    reconcileApplyPull: (req) => workerRpc('reconcileApplyPull', req),
  };
}

function readLegacyLocalStorage() {
  try {
    const legacyStateJson = localStorage.getItem(LEGACY_STATE_KEY) || '';
    const syncObj = JSON.parse(localStorage.getItem(LEGACY_SYNC_KEY) || '{}');
    const legacySyncStates = Object.entries(syncObj || {}).map(([thread_id, v]) => ({
      thread_id,
      remote_in_inbox: Boolean(v?.remote_in_inbox),
      remote_unread: Boolean(v?.remote_unread),
      remote_starred: Boolean(v?.remote_starred),
      remote_history_id: String(v?.remote_history_id || ''),
      last_reconciled_ms: Number(v?.last_reconciled_ms || 0),
    }));
    const sends = JSON.parse(localStorage.getItem(LEGACY_SENDS_KEY) || '[]');
    return {
      legacyStateJson,
      legacySyncStates,
      legacyPendingSends: Array.isArray(sends) ? sends : [],
    };
  } catch {
    return { legacyStateJson: '', legacySyncStates: [], legacyPendingSends: [] };
  }
}

function detectInstallPlatform() {
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
  if (/^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(ua)) return 'safari';
  if (/Android/i.test(ua)) return 'android';
  return 'desktop';
}

function isInstalledPwa() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: minimal-ui)').matches ||
    window.matchMedia('(display-mode: window-controls-overlay)').matches ||
    window.navigator.standalone === true
  );
}

function pushToBlood(event, data) {
  if (!hostCtx) return;
  hostCtx.push(event, typeof data === 'string' ? data : JSON.stringify(data));
}

function toggleTheme() {
  const metaEl = document.querySelector('meta[name="color-scheme"]');
  let stored = null;
  try { stored = localStorage.getItem('color-scheme'); } catch {}
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const current = stored || (systemDark ? 'dark' : 'light');
  const target = current === 'dark' ? 'light' : 'dark';
  const systemScheme = systemDark ? 'dark' : 'light';
  const next = target === systemScheme ? 'light dark' : target;
  try {
    if (next === 'light dark') localStorage.removeItem('color-scheme');
    else localStorage.setItem('color-scheme', next);
  } catch {}
  if (metaEl) metaEl.content = next;
  pushToBlood('theme_changed', next);
}

async function handleGmailAuthorize(clientId, source) {
  if (authInFlight) return;
  authInFlight = true;
  const cid = (clientId || '').trim() || getSavedClientId();
  const sess = getSavedSession();
  try {
    if (currentMeta.gmail_connected && hasLiveGmailSession() && sess.email) {
      reconciler?.markAuthenticated();
      const res = await reconciler.reconcileNow({ pull: true, fullArchive: true, silent: false });
      pushToBlood('gmail_result', { ok: true, source, email: sess.email, error_msg: '' });
      if (res?.pushed > 0) {
        pushToBlood('toast', `Synced ${res.pushed} change${res.pushed === 1 ? '' : 's'} to Gmail`);
      } else {
        pushToBlood('toast', 'Gmail is up to date');
      }
      return;
    }
    const auth = await authorizeGmail(cid, {
      loginHint: currentMeta.account_email || sess.email,
      prompt: currentMeta.gmail_connected ? '' : 'consent',
    });
    reconciler?.markAuthenticated();
    const res = await reconciler.reconcileNow({
      pull: true,
      fullArchive: true,
      silent: false,
      forceAccountEmail: auth.email,
    });
    pushToBlood('gmail_result', { ok: true, source, email: auth.email, error_msg: '' });
    if (res?.pushed > 0) {
      pushToBlood('toast', `Synced ${res.pushed} change${res.pushed === 1 ? '' : 's'} to Gmail`);
    } else {
      pushToBlood('toast', currentMeta.gmail_connected ? 'Reconnected to Gmail' : 'Connected to Gmail');
    }
  } catch (err) {
    pushToBlood('gmail_result', { ok: false, source, email: '', error_msg: err?.message || 'Unable to authorize Gmail.' });
  } finally {
    authInFlight = false;
  }
}

async function handleSyncPillClick() {
  if (authInFlight) return;
  authInFlight = true;
  try {
    const sess = getSavedSession();
    if (hasLiveGmailSession() && sess.email) {
      reconciler?.markAuthenticated();
      const res = await reconciler.reconcileNow({ pull: true, silent: false });
      pushToBlood('gmail_result', { ok: true, source: 'pill', email: sess.email, error_msg: '' });
      pushToBlood('toast', res?.pushed > 0 ? `Synced ${res.pushed} change${res.pushed === 1 ? '' : 's'} to Gmail` : 'Gmail is up to date');
      return;
    }
    const auth = await authorizeGmail(getSavedClientId(), {
      loginHint: currentMeta.account_email || sess.email,
      prompt: '',
    });
    reconciler?.markAuthenticated();
    const res = await reconciler.reconcileNow({
      pull: true,
      silent: false,
      forceAccountEmail: auth.email,
    });
    pushToBlood('gmail_result', { ok: true, source: 'pill', email: auth.email, error_msg: '' });
    pushToBlood('toast', res?.pushed > 0 ? `Synced ${res.pushed} change${res.pushed === 1 ? '' : 's'} to Gmail` : 'Reconnected to Gmail');
  } catch (err) {
    pushToBlood('gmail_result', { ok: false, source: 'pill', email: '', error_msg: '' });
    pushToBlood('toast', err?.message || 'Unable to sync with Gmail');
  } finally {
    authInFlight = false;
  }
}

async function handleLoadArchived({ interactive = true, searchQuery = '' } = {}) {
  if (archivedLoading) return;
  archivedLoading = true;
  pushToBlood('archived_state', { loading: true, loaded: false, next_page_token: archivedNextPageToken, toast: '' });
  try {
    let sess = getSavedSession();
    let token = hasLiveGmailSession() ? sess.accessToken : '';
    let email = sess.email || currentMeta.account_email || '';
    const fetchPage = (tok) => fetchArchivedGmailThreads(tok, {
      maxResults: 40,
      pageToken: searchQuery ? '' : archivedNextPageToken,
      searchQuery,
    });
    let res;
    if (token) {
      try { res = await fetchPage(token); } catch { token = ''; }
    }
    if (!res) {
      if (!interactive) return;
      const auth = await authorizeGmail(getSavedClientId(), { loginHint: email, prompt: '' });
      token = auth.accessToken;
      email = auth.email;
      reconciler?.markAuthenticated();
      res = await fetchPage(token);
    }
    if (!searchQuery) archivedNextPageToken = res.nextPageToken || '';
    if (res.threads?.length) {
      const applied = await workerRpc('reconcileApplyPull', {
        account_email: email,
        known_senders: res.knownSenders || [],
        fetched_threads: res.threads,
        deleted_ids: [],
        now_ms: Date.now(),
        is_initial_chunk: false,
        silent: !interactive,
      });
      if (applied?.meta) currentMeta = applied.meta;
      pushToBlood('pull_applied', {
        changed: Boolean(applied?.changed),
        new_inbox_count: 0,
        silent: !interactive,
        is_progress_chunk: false,
        loaded: res.threads.length,
        total: res.threads.length,
        archived_next_page_token: archivedNextPageToken,
        archived_loaded: !searchQuery,
      });
    } else if (interactive) {
      pushToBlood('archived_state', {
        loading: false,
        loaded: !searchQuery,
        next_page_token: archivedNextPageToken,
        toast: searchQuery ? 'No matching archived emails in Gmail' : 'All archived mail is already loaded',
      });
      return;
    }
    pushToBlood('archived_state', {
      loading: false,
      loaded: !searchQuery,
      next_page_token: archivedNextPageToken,
      toast: '',
    });
  } catch (err) {
    pushToBlood('archived_state', {
      loading: false,
      loaded: false,
      next_page_token: archivedNextPageToken,
      toast: interactive ? (err?.message || 'Unable to load archived Gmail mail') : '',
    });
  } finally {
    archivedLoading = false;
  }
}

async function handleHostCommand(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  const cmd = msg?.cmd;
  if (cmd === 'init') {
    await workerReadyPromise;
    return;
  }
  if (cmd === 'theme_toggle') { toggleTheme(); return; }
  if (cmd === 'install_pwa') {
    if (isInstalledPwa()) {
      pushToBlood('pwa_state', { installed: true, dismissed: false });
      return;
    }
    if (deferredInstallPrompt) {
      const ev = deferredInstallPrompt;
      deferredInstallPrompt = null;
      try {
        await ev.prompt();
        const choice = await ev.userChoice;
        if (choice?.outcome === 'accepted') {
          pushToBlood('pwa_state', { installed: true, dismissed: false });
          pushToBlood('toast', 'Sift installed');
        }
        return;
      } catch {}
    }
    pushToBlood('open_install_guide', '');
    return;
  }
  if (cmd === 'visibility') {
    await workerReadyPromise;
    if (msg.value === '0') {
      workerRpc('flushPersist').catch(() => {});
    }
    return;
  }

  // Queue worker/Gmail RPCs behind workerReadyPromise so boot commands never race.
  await workerReadyPromise;

  if (cmd === 'query') {
    const res = await workerRpc('query', {
      query: msg.query,
      open_thread_id: msg.open_thread_id || '',
    });
    cacheOpenThreadBodies(res.snapshot);
    currentMeta = {
      gmail_connected: Boolean(res.snapshot?.gmail_connected),
      account_email: res.snapshot?.account_email || '',
    };
    reconciler?.setPendingCount(res.snapshot?.pending_reconcile_count || 0);
    pushToBlood('snapshot', {
      toast: '',
      can_undo: Boolean(res.snapshot?.can_undo),
      focus_thread_id: '',
      open_thread_id: msg.open_thread_id || '',
      focused_key: '',
      exec_ms: res.exec_ms || '0.0 ms',
      silent: true,
      snapshot: res.snapshot,
    });
  } else if (cmd === 'dispatch') {
    const res = await workerRpc('dispatch', {
      action: msg.action,
      query: msg.query,
      auto_advance: Boolean(msg.auto_advance),
      is_mobile: Boolean(msg.is_mobile),
      open_thread_id: msg.open_thread_id || '',
      upcoming_id: msg.upcoming_id || '',
      section: msg.section || 'inbox',
      now_ms: msg.now_ms || Date.now(),
    });
    cacheOpenThreadBodies(res.snapshot);
    currentMeta = {
      gmail_connected: Boolean(res.snapshot?.gmail_connected),
      account_email: res.snapshot?.account_email || '',
    };
    reconciler?.setPendingCount(res.snapshot?.pending_reconcile_count || 0);
    if (msg.action?.kind === 'reset_demo') {
      archivedNextPageToken = '';
    }
    pushToBlood('snapshot', {
      toast: res.toast || '',
      can_undo: Boolean(res.can_undo),
      focus_thread_id: res.focus_thread_id || '',
      open_thread_id: res.open_thread_id || '',
      focused_key: res.focused_key || '',
      exec_ms: res.exec_ms || '0.0 ms',
      silent: false,
      snapshot: res.snapshot,
    });
    if (currentMeta.gmail_connected && msg.action?.kind !== 'import_gmail' && msg.action?.kind !== 'reset_demo') {
      reconciler?.poke();
    }
  } else if (cmd === 'commands') {
    const items = await workerRpc('commands', msg.query || {});
    pushToBlood('commands', items);
  } else if (cmd === 'save_prefs') {
    await workerRpc('savePrefs', { prefs: msg.prefs });
  } else if (cmd === 'gmail_authorize') {
    await handleGmailAuthorize(msg.value, msg.source || 'settings');
  } else if (cmd === 'gmail_sync_pill') {
    await handleSyncPillClick();
  } else if (cmd === 'load_archived') {
    await handleLoadArchived({ interactive: msg.interactive !== false, searchQuery: msg.value || '' });
  }
}

// ============================================================================
// Email HTML sanitization (`Document.parseHTML` with lazy DOMPurify fallback)
// ============================================================================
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
const EMAIL_HTML_ATTRS = ['href', 'src', 'alt', 'title', 'colspan', 'rowspan', 'align', 'valign', 'dir', 'lang', 'width', 'height'];

function loadDOMPurify() {
  domPurifyPromise ??= import('./vendor/purify.es.mjs').then((mod) => mod.default ?? mod);
  return domPurifyPromise;
}

function postProcessEmailFragment(root) {
  root.querySelectorAll('a').forEach((a) => {
    const href = (a.getAttribute('href') || '').trim();
    if (!/^(?:https?:|mailto:)/i.test(href)) a.removeAttribute('href');
    else { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); }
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
    img.setAttribute('decoding', 'async');
    img.setAttribute('referrerpolicy', 'no-referrer');
  });
  root.querySelectorAll('table, td, th, div').forEach((el) => {
    el.removeAttribute('width');
    el.removeAttribute('height');
  });
}

function renderPlainTextWithLinks(el, text) {
  const frag = document.createDocumentFragment();
  const re = /https?:\/\/[^\s<>"')]+/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
    const url = m[0].replace(/[.,;:!?]+$/, '');
    const trail = m[0].slice(url.length);
    const a = document.createElement('a');
    a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = url;
    frag.appendChild(a);
    if (trail) frag.appendChild(document.createTextNode(trail));
    last = m.index + m[0].length;
  }
  if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
  el.replaceChildren(frag);
}

async function mountEmailBody(el) {
  const key = el.getAttribute('data-msg-key') || '';
  const cached = bodyCache.get(key);
  if (!cached) return;
  if (!cached.isHtml) {
    renderPlainTextWithLinks(el, cached.body);
    return;
  }
  if (sanitizedHtmlCache.has(key)) {
    el.innerHTML = sanitizedHtmlCache.get(key);
    return;
  }
  const cleaned = cached.body
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  let fragment = null;
  if (typeof Document !== 'undefined' && 'parseHTML' in Document) {
    const doc = Document.parseHTML(cleaned, {
      sanitizer: { elements: ['html', 'body', ...EMAIL_HTML_ELEMENTS], attributes: EMAIL_HTML_ATTRS },
    });
    if (doc?.body) {
      fragment = document.createDocumentFragment();
      fragment.append(...doc.body.childNodes);
    }
  } else {
    const DOMPurify = await loadDOMPurify();
    fragment = DOMPurify.sanitize(cleaned, {
      ALLOWED_TAGS: [...EMAIL_HTML_ELEMENTS, '#text'],
      ALLOWED_ATTR: EMAIL_HTML_ATTRS,
      ALLOW_ARIA_ATTR: false,
      ALLOW_DATA_ATTR: false,
      KEEP_CONTENT: false,
      RETURN_DOM_FRAGMENT: true,
    });
  }
  if (!el.isConnected || !fragment) return;
  postProcessEmailFragment(fragment);
  el.replaceChildren(fragment);
  if (sanitizedHtmlCache.size >= MAX_SANITIZED_CACHE) {
    sanitizedHtmlCache.delete(sanitizedHtmlCache.keys().next().value);
  }
  sanitizedHtmlCache.set(key, el.innerHTML);
}

// ============================================================================
// Dialog exit animation fallback
// ============================================================================
let _supportsDisplayTransition;
function supportsTopLayerExit() {
  if (!window.CSS?.supports?.('overlay', 'auto')) return false;
  if (_supportsDisplayTransition === undefined) {
    if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) return false;
    const p = document.createElement('div');
    p.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
    document.body.appendChild(p);
    getComputedStyle(p).display;
    p.style.display = 'none';
    _supportsDisplayTransition = getComputedStyle(p).display === 'block';
    p.remove();
  }
  return _supportsDisplayTransition;
}

async function closeDialog(dialog) {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const anims = dialog.getAnimations({ subtree: true });
    if (anims.length > 0) {
      await Promise.race([Promise.allSettled(anims.map((a) => a.finished)), new Promise((r) => setTimeout(r, 400))]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
}

// ============================================================================
// Swipe item (CSS scroll-snap + IO + WAAPI collapse; zero MutationObserver)
// ============================================================================
const needsScrollWorkaround = !CSS.supports('scroll-initial-target', 'nearest');
const swipeStates = new WeakMap();
const trackRO = needsScrollWorkaround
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

async function collapseSwipeItem(item, content, direction, entry, announcement) {
  const statusEl = document.getElementById('swipe-status');
  if (statusEl && announcement) statusEl.textContent = announcement;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const opts = { duration: reduce ? 130 : 240, easing: 'ease', fill: 'forwards' };
  const rect = entry?.boundingClientRect?.width ? entry.boundingClientRect : content.getBoundingClientRect();
  const rootRect = entry?.rootBounds?.width ? entry.rootBounds : item.getBoundingClientRect();
  const x = rect.x - rootRect.x;
  const translate = direction === 'left' ? rect.width - x : -(x + rect.width);
  item.classList.add('is-removing');
  item.animate([{ height: `${rect.height}px` }, { height: '0px' }], opts);
  if (!reduce) content.animate([{ translate: `${translate}px` }], opts);
  await Promise.allSettled(item.getAnimations({ subtree: true }).map((a) => a.finished));
}

function snapBackPendingSwipeSnooze() {
  if (!pendingSwipeSnooze) return;
  const { item, track } = pendingSwipeSnooze;
  pendingSwipeSnooze = null;
  item.classList.remove('is-activating', 'is-removing');
  if (track?.isConnected && track.clientWidth > 0) {
    track.scrollTo({ left: track.clientWidth, behavior: 'smooth' });
  }
}

// ============================================================================
// Register hooks synchronously before loading blood-dom.min.js
// ============================================================================
window.__bw_hooks = {
  'sift-host': {
    mounted(_el, ctx) {
      hostCtx = ctx;
      worker = new Worker('./mailbox-worker.js?v=19');
      worker.addEventListener('message', (event) => {
        const { id, ok, result, error } = event.data || {};
        const p = workerPending.get(id);
        if (!p) return;
        workerPending.delete(id);
        if (ok) p.resolve(result);
        else p.reject(new Error(error || 'Worker RPC failed'));
      });
      worker.addEventListener('error', (err) => {
        for (const [, p] of workerPending) p.reject(new Error(err?.message || 'Worker error'));
        workerPending.clear();
      });

      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        let dismissed = false;
        try { dismissed = localStorage.getItem(PREF_INSTALL_DISMISSED_KEY) === '1'; } catch {}
        pushToBlood('pwa_state', { installed: false, dismissed });
      });
      window.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        pushToBlood('pwa_state', { installed: true, dismissed: false });
        pushToBlood('toast', 'Sift installed as an app');
      });
      window.addEventListener('pagehide', () => {
        workerRpc('flushPersist').catch(() => {});
      });

      workerReadyPromise = (async () => {
        const res = await workerRpc('init', readLegacyLocalStorage());
        currentMeta = res.meta || currentMeta;
        reconciler = new GmailReconciler({
          store: makeStoreAdapter(),
          getMeta: () => currentMeta,
          onPullApplied: (info) => {
            if (info.archivedLoaded) archivedNextPageToken = info.archivedNextPageToken || '';
            pushToBlood('pull_applied', {
              changed: Boolean(info.changed),
              new_inbox_count: info.newInboxCount || 0,
              silent: Boolean(info.silent),
              is_progress_chunk: Boolean(info.isProgressChunk),
              loaded: info.loaded || 0,
              total: info.total || 0,
              archived_next_page_token: info.archivedNextPageToken || '',
              archived_loaded: Boolean(info.archivedLoaded),
            });
          },
          onStatusChange: (st) => {
            pushToBlood('reconcile_status', {
              phase: st.phase || 'idle',
              pending_count: st.pendingCount || 0,
              live_session: Boolean(st.liveSession),
              archived_next_page_token: st.archivedNextPageToken || archivedNextPageToken,
              archived_loaded: Boolean(st.archivedLoaded),
              error_msg: st.lastError?.message || '',
            });
          },
        });
        reconciler.setPendingCount(res.pending_reconcile_count || 0);
        reconciler.start();

        let prefs = null;
        try { prefs = res.prefs_json ? JSON.parse(res.prefs_json) : null; } catch {}
        let onboarded = false;
        let dismissed = false;
        try {
          onboarded = localStorage.getItem(PREF_ONBOARDED_KEY) === '1';
          dismissed = localStorage.getItem(PREF_INSTALL_DISMISSED_KEY) === '1';
        } catch {}

        pushToBlood('init_done', {
          gmail_connected: Boolean(currentMeta.gmail_connected),
          account_email: currentMeta.account_email || '',
          prefs,
          stats: res.stats,
          pending_count: res.pending_reconcile_count || 0,
          live_session: hasLiveGmailSession(),
          client_id: getSavedClientId(),
          origin_url: window.location.origin,
          is_mobile: window.matchMedia('(max-width: 900px)').matches,
          pwa_installed: isInstalledPwa(),
          pwa_dismissed: dismissed,
          install_platform: detectInstallPlatform(),
          onboarded,
        });

        if (currentMeta.gmail_connected && hasLiveGmailSession()) {
          reconciler.reconcileNow({ pull: true, silent: true }).catch(() => {});
        }
      })();
      workerReadyPromise.catch((err) => {
        console.error('Sift worker boot failed:', err);
        pushToBlood('toast', `Unable to start mailbox worker: ${err.message}`);
      });
    },
    onPort(_el, data) {
      handleHostCommand(data).catch((err) => {
        console.warn('Sift host command error:', err);
      });
    },
    destroyed() {
      reconciler?.stop();
      worker?.terminate();
      worker = null;
      hostCtx = null;
    },
  },

  'email-body': {
    mounted(el) {
      mountEmailBody(el).catch(() => {
        const key = el.getAttribute('data-msg-key') || '';
        const cached = bodyCache.get(key);
        if (cached && el.isConnected) renderPlainTextWithLinks(el, cached.body);
      });
    },
  },

  'swipe-item': {
    mounted(item) {
      const track = item.querySelector('.SwipeableList-track');
      const content = track?.querySelector('.SwipeableList-content');
      if (!track || !content) return;
      item.classList.add('is-initialized');
      if (track.clientWidth > 0) track.scrollLeft = track.clientWidth;
      if (trackRO) trackRO.observe(track);

      const io = new IntersectionObserver((entries) => {
        const entry = entries.at(-1);
        if (!entry || !entry.rootBounds || entry.rootBounds.width === 0) return;
        if (item.classList.contains('is-removing')) return;
        const ratio = entry.intersectionRatio;
        const deltaX = entry.boundingClientRect.x - entry.rootBounds.x;
        const direction = deltaX > 0 ? 'left' : 'right';
        if (ratio < 0.25) {
          const kind = item.dataset.swipeKind || 'thread';
          const ids = (item.dataset.swipeIds || '').split(',').filter(Boolean);
          const label = item.dataset.swipeLabel || 'Item';
          if (!ids.length) return;
          if (direction === 'left') {
            collapseSwipeItem(item, content, 'left', entry, `${label} archived`).then(() => {
              pushToBlood('swipe_archive', { kind, ids, label });
            });
          } else {
            pendingSwipeSnooze = { item, track, content, entry, label };
            pushToBlood('swipe_snooze', { kind, ids, label });
          }
          return;
        }
        item.classList.toggle('is-activating', ratio < 0.8);
        if (deltaX !== 0) item.dataset.swipeDirection = direction;
      }, { root: track, threshold: [0.25, 0.8] });

      io.observe(content);
      swipeStates.set(item, { io, track });
    },
    destroyed(item) {
      const st = swipeStates.get(item);
      if (st) {
        st.io.disconnect();
        if (trackRO) trackRO.unobserve(st.track);
        swipeStates.delete(item);
      }
    },
  },

  'scroll-opt': {
    mounted(el) {
      let scrolling = false;
      let timer = null;
      const setScrolling = (active) => {
        if (scrolling === active) return;
        scrolling = active;
        pushToBlood('scroll_state', active ? '1' : '0');
      };
      const onScroll = () => {
        setScrolling(true);
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => setScrolling(false), 120);
      };
      const onScrollEnd = () => {
        if (timer) clearTimeout(timer);
        setScrolling(false);
      };
      el.addEventListener('scroll', onScroll, { passive: true });
      el.addEventListener('scrollend', onScrollEnd, { passive: true });
      el._siftCleanupScroll = () => {
        if (timer) clearTimeout(timer);
        el.removeEventListener('scroll', onScroll);
        el.removeEventListener('scrollend', onScrollEnd);
      };
    },
    destroyed(el) {
      el._siftCleanupScroll?.();
    },
  },

  'reader-swipe': {
    mounted(el) {
      const EDGE_GUARD = 22;
      const LOCK_PX = 14;
      const COMMIT_PX = 68;
      let active = false;
      let locked = '';
      let startX = 0;
      let startY = 0;
      let lastDx = 0;
      let startTime = 0;
      let startTarget = null;
      const pill = () => document.getElementById('reader-swipe-pill');
      const hidePill = () => pill()?.classList.remove('is-visible', 'is-ready', 'is-prev', 'is-next');
      const hasHScroll = (target, dx) => {
        let node = target instanceof Element ? target : target?.parentElement;
        while (node && node !== el) {
          if (node.scrollWidth > node.clientWidth + 4) {
            if ((dx < 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 2) || (dx > 0 && node.scrollLeft > 2)) return true;
          }
          node = node.parentElement;
        }
        return false;
      };
      const reset = (anim) => {
        el.style.transition = anim ? 'transform 0.18s cubic-bezier(0.22, 1, 0.36, 1)' : '';
        el.style.transform = '';
        if (anim) setTimeout(() => { el.style.transition = ''; }, 190);
      };
      const onStart = (e) => {
        if (e.touches.length !== 1) return;
        const t = e.touches[0];
        if (t.clientX < EDGE_GUARD || t.clientX > window.innerWidth - EDGE_GUARD) return;
        if (/INPUT|TEXTAREA|SELECT/.test(e.target?.tagName || '')) return;
        if (window.getSelection?.()?.toString()) return;
        active = true; locked = ''; startX = t.clientX; startY = t.clientY; lastDx = 0; startTime = Date.now(); startTarget = e.target;
        el.style.transition = '';
      };
      const onMove = (e) => {
        if (!active || e.touches.length !== 1) return;
        const t = e.touches[0];
        const dx = t.clientX - startX;
        const dy = t.clientY - startY;
        if (!locked) {
          if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) { locked = 'v'; active = false; return; }
          if (Math.abs(dx) > LOCK_PX && Math.abs(dx) > Math.abs(dy) * 1.35) {
            if (hasHScroll(startTarget, dx)) { locked = 'v'; active = false; return; }
            locked = 'h';
          } else return;
        }
        if (locked === 'h') {
          if (!e.cancelable) { active = false; locked = 'v'; hidePill(); reset(false); return; }
          e.preventDefault();
          lastDx = dx;
          const dir = dx < 0 ? 1 : -1;
          el.style.transform = `translateX(${Math.max(-140, Math.min(140, dx * 0.72))}px)`;
          const p = pill();
          if (p) {
            p.textContent = dir > 0 ? 'Next →' : '← Previous';
            p.classList.toggle('is-next', dir > 0);
            p.classList.toggle('is-prev', dir < 0);
            p.classList.add('is-visible');
            p.classList.toggle('is-ready', Math.abs(dx) >= COMMIT_PX);
          }
        }
      };
      const onEnd = () => {
        if (!active) return;
        const wasH = locked === 'h';
        const dx = lastDx;
        const dt = Math.max(1, Date.now() - startTime);
        active = false; locked = ''; lastDx = 0; hidePill();
        if (!wasH) return;
        const vx = Math.abs(dx) / dt;
        if (Math.abs(dx) >= COMMIT_PX || (Math.abs(dx) >= 34 && vx >= 0.42)) {
          reset(false);
          pushToBlood('reader_nav', dx < 0 ? '1' : '-1');
        } else {
          reset(true);
        }
      };
      el.addEventListener('touchstart', onStart, { passive: true });
      el.addEventListener('touchmove', onMove, { passive: false });
      el.addEventListener('touchend', onEnd, { passive: true });
      el.addEventListener('touchcancel', () => { active = false; locked = ''; lastDx = 0; hidePill(); reset(true); }, { passive: true });
    },
  },

  'modal': {
    mounted(dialog) {
      dialog.addEventListener('cancel', (ev) => {
        if (!supportsTopLayerExit()) {
          ev.preventDefault();
          closeDialog(dialog);
        }
      });
      dialog.addEventListener('close', () => {
        dialog.returnValue = '';
        if (dialog.id === 'dialog-snooze') snapBackPendingSwipeSnooze();
        pushToBlood('modal_closed', dialog.id);
      });
      if (!('closedBy' in HTMLDialogElement.prototype) && dialog.getAttribute('closedby') === 'any') {
        let downOut = false;
        const outside = (e) => {
          const r = dialog.getBoundingClientRect();
          return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
        };
        dialog.addEventListener('pointerdown', (e) => { downOut = outside(e); });
        dialog.addEventListener('pointerup', (e) => { if (downOut && outside(e)) closeDialog(dialog); });
      }
    },
    onPort(dialog, data) {
      if (data === 'open') {
        if (!dialog.open) dialog.showModal();
      } else if (data === 'close') {
        closeDialog(dialog);
      }
    },
  },
};

// Load blood-dom microkernel only after hooks are registered synchronously.
try {
  await import('./vendor/blood-dom.min.js?v=19');
} catch (err) {
  console.error('Failed to load blood-dom microkernel:', err);
  window.__siftShowBootError?.(err);
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
