/**
 * Gmail REST API v1 + OAuth 2.0 (PKCE / GIS Token Client) Browser Transport.
 *
 * Security boundary:
 * All TLS and OAuth token exchanges run through the browser's audited Web Crypto
 * and Fetch stack — never through Blood's pre-alpha TLS. Once fetched, raw thread
 * payloads are passed into the Blood WebAssembly engine (`import_gmail`), which
 * runs Smart Bundle classification, state updates, and indexing.
 */

import { SIFT_CONFIG } from './config.js?v=19';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const GMAIL_SCOPES = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send';
const STORAGE_CLIENT_ID = 'sift_gmail_client_id';
const STORAGE_TOKEN = 'sift_gmail_access_token';
const STORAGE_EMAIL = 'sift_gmail_account_email';
const STORAGE_EXPIRES_AT = 'sift_gmail_token_expires_at';

export function getSavedClientId() {
  try {
    return localStorage.getItem(STORAGE_CLIENT_ID) || SIFT_CONFIG.DEFAULT_GMAIL_CLIENT_ID || '';
  } catch {
    return SIFT_CONFIG.DEFAULT_GMAIL_CLIENT_ID || '';
  }
}

export function saveClientId(clientId) {
  try {
    if (clientId) localStorage.setItem(STORAGE_CLIENT_ID, clientId.trim());
    else localStorage.removeItem(STORAGE_CLIENT_ID);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function saveSessionValues({ accessToken = '', email = '', expiresAt = 0 }) {
  try {
    if (accessToken) localStorage.setItem(STORAGE_TOKEN, accessToken);
    else localStorage.removeItem(STORAGE_TOKEN);
    if (email) localStorage.setItem(STORAGE_EMAIL, email);
    else localStorage.removeItem(STORAGE_EMAIL);
    if (expiresAt > 0) localStorage.setItem(STORAGE_EXPIRES_AT, String(expiresAt));
    else localStorage.removeItem(STORAGE_EXPIRES_AT);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
  try {
    if (accessToken) sessionStorage.setItem(STORAGE_TOKEN, accessToken);
    else sessionStorage.removeItem(STORAGE_TOKEN);
    if (email) sessionStorage.setItem(STORAGE_EMAIL, email);
    else sessionStorage.removeItem(STORAGE_EMAIL);
    if (expiresAt > 0) sessionStorage.setItem(STORAGE_EXPIRES_AT, String(expiresAt));
    else sessionStorage.removeItem(STORAGE_EXPIRES_AT);
  } catch {
    // Ignore
  }
}

export function getSavedSession() {
  let accessToken = '';
  let email = '';
  let expiresAt = 0;
  try {
    accessToken = localStorage.getItem(STORAGE_TOKEN) || sessionStorage.getItem(STORAGE_TOKEN) || '';
    email = localStorage.getItem(STORAGE_EMAIL) || sessionStorage.getItem(STORAGE_EMAIL) || '';
    expiresAt = Number(localStorage.getItem(STORAGE_EXPIRES_AT) || sessionStorage.getItem(STORAGE_EXPIRES_AT) || 0);
  } catch {
    try {
      accessToken = sessionStorage.getItem(STORAGE_TOKEN) || '';
      email = sessionStorage.getItem(STORAGE_EMAIL) || '';
      expiresAt = Number(sessionStorage.getItem(STORAGE_EXPIRES_AT) || 0);
    } catch {
      // Ignore
    }
  }
  const isExpired = !accessToken || (expiresAt > 0 && Date.now() >= expiresAt);
  return { accessToken, email, expiresAt, isExpired };
}

export function hasLiveGmailSession() {
  const sess = getSavedSession();
  return Boolean(sess.accessToken && !sess.isExpired);
}

export function isTokenExpiringSoon(bufferMs = 180000) {
  const sess = getSavedSession();
  if (!sess.accessToken || sess.isExpired) return true;
  if (sess.expiresAt > 0 && Date.now() >= sess.expiresAt - bufferMs) return true;
  return false;
}

export function clearAccessToken() {
  const { email } = getSavedSession();
  saveSessionValues({ accessToken: '', email, expiresAt: 0 });
}

export function clearSession() {
  saveSessionValues({ accessToken: '', email: '', expiresAt: 0 });
}

function decodeBase64Url(input) {
  if (!input) return '';
  try {
    const padded = input.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    const binary = atob(padded + '='.repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return '';
  }
}

function parseFromHeader(raw) {
  if (!raw) return { name: '', email: '' };
  const match = raw.match(/^(?:"?([^"]*)"?\s*)?<([^>]+)>$/);
  if (match) {
    return { name: (match[1] || match[2]).trim(), email: match[2].trim() };
  }
  return { name: raw.trim(), email: raw.trim() };
}

function decodeHtmlEntities(str) {
  if (!str || !str.includes('&')) return str || '';
  const el = document.createElement('textarea');
  el.innerHTML = str;
  return el.value;
}

function stripNonContentHtmlBlocks(html) {
  if (!html) return '';
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .trim();
}

function collectMimeParts(payload, out) {
  if (!payload) return;
  const mime = (payload.mimeType || '').toLowerCase();
  if (mime === 'text/html' && payload.body?.data && !out.html) {
    out.html = decodeBase64Url(payload.body.data);
  } else if (mime === 'text/plain' && payload.body?.data && !out.plain) {
    out.plain = decodeBase64Url(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      collectMimeParts(part, out);
    }
  }
}

function extractMessageBody(payload) {
  if (!payload) return '';
  const found = { html: '', plain: '' };
  collectMimeParts(payload, found);
  if (found.html) {
    const cleaned = stripNonContentHtmlBlocks(found.html);
    if (cleaned) return cleaned;
  }
  if (found.plain) return found.plain;
  if (payload.body?.data) {
    const raw = decodeBase64Url(payload.body.data);
    return (payload.mimeType || '').toLowerCase().includes('html')
      ? stripNonContentHtmlBlocks(raw)
      : raw;
  }
  return '';
}

function formatRelativeTime(ms) {
  if (!ms) return 'Recent';
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatDayGroup(ms) {
  if (!ms) return 'Today';
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86400000;
  if (ms >= startToday) return 'Today';
  if (ms >= startToday - dayMs) return 'Yesterday';
  if (ms >= startToday - 6 * dayMs) return 'This week';
  return 'Earlier';
}

function loadGisScript() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-sift-gis]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Failed to load Google Identity Services')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.dataset.siftGis = '1';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Could not load Google Identity Services script.'));
    document.head.appendChild(script);
  });
}

const FORCE_CONSENT_KEY = 'sift_gmail_force_consent';

function shouldForceConsent() {
  try {
    return sessionStorage.getItem(FORCE_CONSENT_KEY) === '1';
  } catch {
    return false;
  }
}

function setForceConsent(flag) {
  try {
    if (flag) sessionStorage.setItem(FORCE_CONSENT_KEY, '1');
    else sessionStorage.removeItem(FORCE_CONSENT_KEY);
  } catch {
    // Ignore
  }
}

async function fetchProfileEmail(accessToken) {
  const profileRes = await fetch(`${GMAIL_API_BASE}/profile`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!profileRes.ok) {
    let detail = '';
    let reason = '';
    try {
      const errBody = await profileRes.json();
      detail = errBody?.error?.message || '';
      reason = errBody?.error?.errors?.[0]?.reason || errBody?.error?.status || '';
    } catch {
      // Ignore non-JSON error body
    }
    const suffix = detail ? ` ${detail}` : '';
    const err = makeHttpError(`Gmail profile fetch failed (${profileRes.status}).${suffix}`, profileRes.status);
    err.reason = reason;
    throw err;
  }
  const profile = await profileRes.json();
  return profile.emailAddress || '';
}

/**
 * Request an OAuth 2.0 access token via Google Identity Services (popup flow)
 * using the user's own Google Cloud Web OAuth Client ID.
 */
export async function authorizeGmail(clientId, { loginHint = '', prompt = 'consent' } = {}) {
  if (!clientId || !clientId.trim()) {
    throw new Error('Please enter a Google Cloud OAuth 2.0 Web Client ID first.');
  }
  saveClientId(clientId);
  await loadGisScript();

  const effectivePrompt = prompt === '' && shouldForceConsent() ? 'consent' : prompt;

  const requestToken = (promptMode) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      const timer = setTimeout(() => {
        finish(reject, new Error('Sign-in timed out. Tap Reconnect Gmail to try again.'));
      }, 90000);
      const cfg = {
        client_id: clientId.trim(),
        scope: GMAIL_SCOPES,
        include_granted_scopes: true,
        callback: (resp) => {
          if (resp.error) {
            const err = new Error(resp.error_description || resp.error);
            err.code = resp.error;
            finish(reject, err);
            return;
          }
          const hasModify = typeof window.google?.accounts?.oauth2?.hasGrantedAllScopes === 'function'
            ? window.google.accounts.oauth2.hasGrantedAllScopes(resp, 'https://www.googleapis.com/auth/gmail.modify')
            : String(resp.scope || '').includes('gmail.modify');
          if (!hasModify) {
            if (promptMode === '') {
              const err = new Error('Gmail permission confirmation required.');
              err.code = 'consent_required';
              finish(reject, err);
              return;
            }
            finish(reject, new Error('Gmail modify permission is required. Please check the Gmail access box on the Google consent screen and try again.'));
            return;
          }
          const expiresInSec = Number(resp.expires_in || 3600);
          const expiresAt = Date.now() + Math.max(60, expiresInSec - 60) * 1000;
          finish(resolve, { accessToken: resp.access_token, expiresAt });
        },
        error_callback: (err) => {
          const e = new Error(err?.message || 'OAuth popup closed or blocked.');
          e.code = err?.type || 'popup_error';
          finish(reject, e);
        },
      };
      if (loginHint) cfg.hint = loginHint;
      const client = window.google.accounts.oauth2.initTokenClient(cfg);
      client.requestAccessToken({ prompt: promptMode });
    });

  let usedPrompt = effectivePrompt;
  let tokenResp;
  try {
    tokenResp = await requestToken(usedPrompt);
  } catch (err) {
    if (
      usedPrompt === '' &&
      (err?.code === 'consent_required' || err?.code === 'interaction_required' || err?.code === 'login_required')
    ) {
      setForceConsent(true);
      usedPrompt = 'consent';
      try {
        tokenResp = await requestToken('consent');
      } catch (retryErr) {
        if (retryErr?.code === 'popup_failed_to_open' || retryErr?.code === 'popup_closed') {
          throw new Error('Google needs permission confirmation — tap Reconnect Gmail once more.');
        }
        throw retryErr;
      }
    } else {
      throw err;
    }
  }

  let email = '';
  try {
    email = await fetchProfileEmail(tokenResp.accessToken);
  } catch (err) {
    if ((err?.status === 403 || err?.status === 401) && usedPrompt === '') {
      clearAccessToken();
      setForceConsent(true);
      try {
        tokenResp = await requestToken('consent');
        email = await fetchProfileEmail(tokenResp.accessToken);
      } catch (retryErr) {
        if (retryErr?.code === 'popup_failed_to_open' || retryErr?.code === 'popup_closed') {
          throw new Error('Google needs permission confirmation — tap Reconnect Gmail once more.');
        }
        throw retryErr;
      }
    } else {
      throw err;
    }
  }

  setForceConsent(false);
  saveSessionValues({
    accessToken: tokenResp.accessToken,
    email,
    expiresAt: tokenResp.expiresAt,
  });
  return { accessToken: tokenResp.accessToken, email, expiresAt: tokenResp.expiresAt };
}

/**
 * Attempt a silent Google OAuth 2.0 token renewal (`prompt: ''`) without user interaction.
 * Resolves to `{ ok: true, accessToken, email, expiresAt }` or `{ ok: false, reason }`
 * (never throws) so background polling respects browser popup/consent policies cleanly.
 */
export async function trySilentRenewGmailToken(clientId, { loginHint = '', timeoutMs = 10000 } = {}) {
  const cid = (clientId || '').trim();
  if (!cid) return { ok: false, reason: 'missing_client_id' };
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { ok: false, reason: 'no_browser_window' };
  }

  try {
    await loadGisScript();
  } catch (err) {
    return { ok: false, reason: err?.message || 'gis_load_failed' };
  }

  if (!window.google?.accounts?.oauth2?.initTokenClient) {
    return { ok: false, reason: 'gis_unavailable' };
  }

  const prevEmail = loginHint || getSavedSession().email || '';
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);

    try {
      const cfg = {
        client_id: cid,
        scope: GMAIL_SCOPES,
        callback: (resp) => {
          if (resp?.error) {
            finish({ ok: false, reason: String(resp.error) });
            return;
          }
          if (!resp?.access_token) {
            finish({ ok: false, reason: 'empty_token' });
            return;
          }
          if (resp.scope && !String(resp.scope).includes('gmail.modify')) {
            finish({ ok: false, reason: 'missing_modify_scope' });
            return;
          }
          const expiresInSec = Number(resp.expires_in || 3600);
          const expiresAt = Date.now() + Math.max(60, expiresInSec - 60) * 1000;
          saveSessionValues({
            accessToken: resp.access_token,
            email: prevEmail,
            expiresAt,
          });
          finish({
            ok: true,
            accessToken: resp.access_token,
            email: prevEmail,
            expiresAt,
          });
        },
        error_callback: (err) => finish({ ok: false, reason: String(err?.type || err?.message || 'error_callback') }),
      };
      if (prevEmail) cfg.hint = prevEmail;
      const client = window.google.accounts.oauth2.initTokenClient(cfg);
      client.requestAccessToken({ prompt: '' });
    } catch (err) {
      finish({ ok: false, reason: err?.message || 'init_failed' });
    }
  });
}

function extractEmailsFromHeader(raw) {
  if (!raw) return [];
  const matches = String(raw).match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  return matches.map((m) => m.toLowerCase());
}

/**
 * Fetch recipients from the user's recent Sent mail so people they have already
 * corresponded with are recognized as known senders rather than New senders.
 */
export async function fetchSentKnownSenders(accessToken, maxResults = 60) {
  try {
    const listRes = await fetch(`${GMAIL_API_BASE}/messages?maxResults=${maxResults}&q=in:sent`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!listRes.ok) return [];
    const listData = await listRes.json();
    const refs = listData.messages || [];

    const known = new Set();
    await Promise.all(
      refs.slice(0, maxResults).map(async (ref) => {
        const res = await fetch(
          `${GMAIL_API_BASE}/messages/${encodeURIComponent(ref.id)}?format=metadata&metadataHeaders=To&metadataHeaders=Cc`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (!res.ok) return;
        const msg = await res.json();
        for (const h of msg.payload?.headers || []) {
          const name = h.name?.toLowerCase();
          if (name === 'to' || name === 'cc') {
            for (const addr of extractEmailsFromHeader(h.value)) known.add(addr);
          }
        }
      })
    );
    return Array.from(known);
  } catch {
    return [];
  }
}

function makeHttpError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeGmailThread(thread, threadKnownSenders = null) {
  const msgs = thread?.messages || [];
  const latest = msgs[msgs.length - 1];
  if (!latest) return null;

  const headers = latest.payload?.headers || [];
  const getHeader = (name) =>
    headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value || '';

  const from = parseFromHeader(getHeader('From'));
  const internalMs = Number(latest.internalDate || Date.now());
  const body = extractMessageBody(latest.payload) || decodeHtmlEntities(latest.snippet) || '';
  const hasUnsubscribe = Boolean(getHeader('List-Unsubscribe'));

  // Aggregate labelIds across all messages in the thread
  const labelSet = new Set();
  let hasSentByMe = false;
  for (const m of msgs) {
    for (const l of m.labelIds || []) {
      labelSet.add(l);
      if (l === 'SENT') hasSentByMe = true;
    }
  }

  // Ongoing multi-message threads or threads we replied in are known correspondents
  if (threadKnownSenders && (msgs.length > 1 || hasSentByMe) && from.email) {
    threadKnownSenders.add(from.email.toLowerCase());
  }

  const plainSnippet = decodeHtmlEntities(latest.snippet)
    || body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);

  return {
    id: `gm-${thread.id}`,
    history_id: String(thread.historyId || ''),
    subject: getHeader('Subject') || '(no subject)',
    from_name: from.name,
    from_email: from.email,
    to_email: getHeader('To') || '',
    snippet: plainSnippet,
    body,
    has_unsubscribe: hasUnsubscribe,
    internal_date_ms: internalMs,
    time_label: formatRelativeTime(internalMs),
    day_group: formatDayGroup(internalMs),
    label_ids: Array.from(labelSet),
  };
}

/**
 * Fetch just the IDs of threads currently in Gmail's Inbox (1 API call).
 * Returns a Set of Sift IDs (`gm-<id>`).
 */
export async function fetchInboxThreadIds(accessToken, maxResults = 100) {
  const params = new URLSearchParams({
    maxResults: String(maxResults),
    q: 'in:inbox',
  });
  const listRes = await fetch(`${GMAIL_API_BASE}/threads?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!listRes.ok) {
    throw makeHttpError(`Gmail inbox list failed (${listRes.status}).`, listRes.status);
  }
  const listData = await listRes.json();
  const ids = new Set();
  for (const ref of listData.threads || []) {
    if (ref?.id) ids.add(`gm-${ref.id}`);
  }
  return ids;
}

/**
 * Paginate `in:inbox` thread references (500 per page, up to 2,500 threads)
 * returning `{ refs: [{ thread_id, history_id }], truncated }`.
 */
export async function fetchAllInboxThreadRefs(accessToken, { maxPages = 5, pageSize = 500 } = {}) {
  const refs = [];
  const seen = new Set();
  let pageToken = '';

  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({
      maxResults: String(pageSize),
      q: 'in:inbox',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const listRes = await fetch(`${GMAIL_API_BASE}/threads?${params.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!listRes.ok) {
      throw makeHttpError(`Gmail inbox list failed (${listRes.status}).`, listRes.status);
    }
    const listData = await listRes.json();
    for (const ref of listData.threads || []) {
      if (!ref?.id) continue;
      const tid = `gm-${ref.id}`;
      if (seen.has(tid)) continue;
      seen.add(tid);
      refs.push({
        thread_id: tid,
        history_id: String(ref.historyId || ''),
      });
    }
    pageToken = listData.nextPageToken || '';
    if (!pageToken) break;
  }

  return {
    refs,
    truncated: Boolean(pageToken),
  };
}

/**
 * Fetch and normalize a single Gmail thread by Sift ID (`gm-<id>`).
 * Returns null if permanently deleted (404). Retries once on HTTP 429.
 */
export async function fetchGmailThreadById(accessToken, siftThreadId, knownSendersSet = null) {
  const gmId = rawGmailThreadId(siftThreadId);
  if (!gmId) return null;
  const url = `${GMAIL_API_BASE}/threads/${encodeURIComponent(gmId)}?format=full`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 429 && attempt === 0) {
      await new Promise((r) => setTimeout(r, 600));
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      throw makeHttpError(`Gmail thread fetch failed (${res.status}).`, res.status);
    }
    const thread = await res.json();
    return normalizeGmailThread(thread, knownSendersSet);
  }
  return null;
}

/**
 * Fetch multiple Gmail threads by Sift ID (`gm-<id>`) with bounded concurrency,
 * streaming chunks of `chunkSize` via optional `onChunk({ threads, deletedIds, knownSenders })`.
 */
export async function fetchGmailThreadsByIds(
  accessToken,
  siftIds,
  { concurrency = 12, chunkSize = 48, onChunk = null } = {}
) {
  const uniqueIds = Array.from(new Set((siftIds || []).filter(Boolean)));
  const allThreads = [];
  const allDeletedIds = [];
  const allKnown = new Set();

  for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
    const slice = uniqueIds.slice(offset, offset + chunkSize);
    const chunkThreads = [];
    const chunkDeletedIds = [];
    const chunkKnown = new Set();
    let cursor = 0;

    const workerCount = Math.min(Math.max(1, concurrency), slice.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < slice.length) {
        const idx = cursor++;
        const id = slice[idx];
        const raw = await fetchGmailThreadById(accessToken, id, chunkKnown);
        if (raw) {
          chunkThreads.push(raw);
        } else {
          chunkDeletedIds.push(id);
        }
      }
    });
    await Promise.all(workers);

    for (const t of chunkThreads) allThreads.push(t);
    for (const d of chunkDeletedIds) allDeletedIds.push(d);
    for (const k of chunkKnown) allKnown.add(k);

    if (typeof onChunk === 'function') {
      await onChunk({
        threads: chunkThreads,
        deletedIds: chunkDeletedIds,
        knownSenders: Array.from(chunkKnown),
        loaded: Math.min(offset + slice.length, uniqueIds.length),
        total: uniqueIds.length,
      });
    }
  }

  return {
    threads: allThreads,
    deletedIds: allDeletedIds,
    knownSenders: Array.from(allKnown),
  };
}

/**
 * Fetch Gmail threads matching a Gmail search query and normalize them into Blood `GmailRawThread` objects.
 * Returns `{ threads, knownSenders, nextPageToken }`.
 */
async function fetchGmailThreadsByQuery(accessToken, { query, maxResults = 35, pageToken = '' }) {
  const params = new URLSearchParams({
    maxResults: String(maxResults),
    q: query,
  });
  if (pageToken) params.set('pageToken', pageToken);

  const listRes = await fetch(`${GMAIL_API_BASE}/threads?${params.toString()}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!listRes.ok) {
    throw makeHttpError(`Gmail list failed (${listRes.status}).`, listRes.status);
  }
  const listData = await listRes.json();
  const refs = listData.threads || [];

  const threadKnownSenders = new Set();

  const detailed = await Promise.all(
    refs.slice(0, maxResults).map(async (ref) => {
      const res = await fetch(`${GMAIL_API_BASE}/threads/${encodeURIComponent(ref.id)}?format=full`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return null;
      const thread = await res.json();
      return normalizeGmailThread(thread, threadKnownSenders);
    })
  );

  return {
    threads: detailed.filter(Boolean),
    knownSenders: Array.from(threadKnownSenders),
    nextPageToken: listData.nextPageToken || '',
  };
}

/**
 * Fetch recent Inbox Gmail threads and normalize them into Blood `GmailRawThread` objects.
 * Also attaches `.knownSenders` and `.nextPageToken` on the returned array.
 */
export async function fetchRecentGmailThreads(accessToken, maxResults = 40) {
  const res = await fetchGmailThreadsByQuery(accessToken, { query: 'in:inbox', maxResults });
  const threads = res.threads;
  threads.knownSenders = res.knownSenders;
  threads.nextPageToken = res.nextPageToken;
  return threads;
}

/**
 * Fetch archived Gmail threads (not in Inbox, Trash, Spam, or Drafts) — including
 * emails archived outside of Sift — with pagination and optional search query.
 */
export async function fetchArchivedGmailThreads(
  accessToken,
  { maxResults = 40, pageToken = '', searchQuery = '' } = {}
) {
  const base = '-in:inbox -in:trash -in:spam -in:drafts';
  const query = searchQuery && searchQuery.trim()
    ? `${base} (${searchQuery.trim()})`
    : base;
  return fetchGmailThreadsByQuery(accessToken, { query, maxResults, pageToken });
}

function encodeBase64UrlUtf8(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function rawGmailThreadId(siftThreadId) {
  return String(siftThreadId || '').startsWith('gm-') ? String(siftThreadId).slice(3) : '';
}

export async function modifyGmailThreadLabels(accessToken, siftThreadId, addLabelIds = [], removeLabelIds = []) {
  const gmId = rawGmailThreadId(siftThreadId);
  if (!gmId || !accessToken) return { ok: true };
  const add = Array.from(new Set(addLabelIds.filter(Boolean)));
  const remove = Array.from(new Set(removeLabelIds.filter(Boolean)));
  if (!add.length && !remove.length) return { ok: true };
  const body = {};
  if (add.length) body.addLabelIds = add;
  if (remove.length) body.removeLabelIds = remove;

  const res = await fetch(`${GMAIL_API_BASE}/threads/${encodeURIComponent(gmId)}/modify`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw makeHttpError(`Gmail modify failed (${res.status})`, res.status);
  }
  return { ok: true };
}

export async function sendGmailRawMessage(accessToken, { to, subject, body, threadId = '' }) {
  if (!accessToken || !to || !body) return { ok: true };
  const headers = [
    `To: ${to}`,
    `Subject: ${subject || '(no subject)'}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  const raw = encodeBase64UrlUtf8(`${headers.join('\r\n')}\r\n\r\n${body}`);
  const payload = { raw };
  const gmId = rawGmailThreadId(threadId);
  if (gmId) payload.threadId = gmId;
  const res = await fetch(`${GMAIL_API_BASE}/messages/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw makeHttpError(`Gmail send failed (${res.status})`, res.status);
  }
  return { ok: true };
}
