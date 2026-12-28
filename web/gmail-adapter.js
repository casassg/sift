/**
 * Gmail REST API v1 + OAuth 2.0 (PKCE / GIS Token Client) Browser Transport.
 *
 * Security boundary:
 * All TLS and OAuth token exchanges run through the browser's audited Web Crypto
 * and Fetch stack — never through Blood's pre-alpha TLS. Once fetched, raw thread
 * payloads are passed into the Blood WebAssembly engine (`import_gmail`), which
 * runs Smart Bundle classification, state updates, and indexing.
 */

import { SIFT_CONFIG } from './config.js';

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const GMAIL_SCOPES = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send';
const STORAGE_CLIENT_ID = 'sift_gmail_client_id';
const STORAGE_TOKEN = 'sift_gmail_access_token';
const STORAGE_EMAIL = 'sift_gmail_account_email';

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

export function getSavedSession() {
  try {
    return {
      accessToken: sessionStorage.getItem(STORAGE_TOKEN) || '',
      email: sessionStorage.getItem(STORAGE_EMAIL) || '',
    };
  } catch {
    return { accessToken: '', email: '' };
  }
}

export function clearSession() {
  try {
    sessionStorage.removeItem(STORAGE_TOKEN);
    sessionStorage.removeItem(STORAGE_EMAIL);
  } catch {
    // Ignore
  }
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

/**
 * Request an OAuth 2.0 access token via Google Identity Services (popup flow)
 * using the user's own Google Cloud Web OAuth Client ID.
 */
export async function authorizeGmail(clientId) {
  if (!clientId || !clientId.trim()) {
    throw new Error('Please enter a Google Cloud OAuth 2.0 Web Client ID first.');
  }
  saveClientId(clientId);
  await loadGisScript();

  const token = await new Promise((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId.trim(),
      scope: GMAIL_SCOPES,
      callback: (resp) => {
        if (resp.error) reject(new Error(resp.error_description || resp.error));
        else resolve(resp.access_token);
      },
      error_callback: (err) => reject(new Error(err?.message || 'OAuth popup closed or blocked.')),
    });
    client.requestAccessToken({ prompt: 'consent' });
  });

  const profileRes = await fetch(`${GMAIL_API_BASE}/profile`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!profileRes.ok) {
    throw new Error(`Gmail profile fetch failed (${profileRes.status}).`);
  }
  const profile = await profileRes.json();
  try {
    sessionStorage.setItem(STORAGE_TOKEN, token);
    sessionStorage.setItem(STORAGE_EMAIL, profile.emailAddress || '');
  } catch {
    // Ignore
  }
  return { accessToken: token, email: profile.emailAddress || '' };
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
    throw new Error(`Gmail list failed (${listRes.status}).`);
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
      const msgs = thread.messages || [];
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
      if ((msgs.length > 1 || hasSentByMe) && from.email) {
        threadKnownSenders.add(from.email.toLowerCase());
      }

      const plainSnippet = decodeHtmlEntities(latest.snippet)
        || body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);

      return {
        id: `gm-${thread.id}`,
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

async function modifyGmailThreadLabels(accessToken, siftThreadId, addLabelIds = [], removeLabelIds = []) {
  const gmId = rawGmailThreadId(siftThreadId);
  if (!gmId || !accessToken) return;
  await fetch(`${GMAIL_API_BASE}/threads/${encodeURIComponent(gmId)}/modify`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ addLabelIds, removeLabelIds }),
  });
}

async function sendGmailRawMessage(accessToken, { to, subject, body, threadId = '' }) {
  if (!accessToken || !to || !body) return;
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
  await fetch(`${GMAIL_API_BASE}/messages/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
}

/**
 * Best-effort background write-back of Sift triage & send actions to Gmail REST API v1
 * when the user is signed into a live Gmail session.
 */
export async function syncActionToGmail(actionObj, { prevThread = null, nextThread = null } = {}) {
  const { accessToken } = getSavedSession();
  if (!accessToken) return;
  try {
    switch (actionObj.kind) {
      case 'toggle_done':
      case 'mark_done':
      case 'mark_inbox': {
        if (!nextThread) return;
        if (nextThread.status === 'done') {
          await modifyGmailThreadLabels(accessToken, nextThread.id, [], ['INBOX']);
        } else if (nextThread.status === 'inbox') {
          await modifyGmailThreadLabels(accessToken, nextThread.id, ['INBOX'], []);
        }
        break;
      }
      case 'clear_stack':
      case 'snooze_many': {
        const ids = actionObj.thread_ids || [];
        await Promise.all(ids.map((id) => modifyGmailThreadLabels(accessToken, id, [], ['INBOX'])));
        break;
      }
      case 'snooze_thread': {
        await modifyGmailThreadLabels(accessToken, actionObj.thread_id, [], ['INBOX']);
        break;
      }
      case 'unsnooze_thread': {
        await modifyGmailThreadLabels(accessToken, actionObj.thread_id, ['INBOX'], []);
        break;
      }
      case 'open_thread':
      case 'mark_read': {
        await modifyGmailThreadLabels(accessToken, actionObj.thread_id, [], ['UNREAD']);
        break;
      }
      case 'mark_unread': {
        await modifyGmailThreadLabels(accessToken, actionObj.thread_id, ['UNREAD'], []);
        break;
      }
      case 'toggle_pin': {
        if (!nextThread) return;
        if (nextThread.pinned) {
          await modifyGmailThreadLabels(accessToken, nextThread.id, ['STARRED', 'INBOX'], []);
        } else {
          await modifyGmailThreadLabels(accessToken, nextThread.id, [], ['STARRED']);
        }
        break;
      }
      case 'reply_thread':
      case 'reply_and_done':
      case 'reply_and_wait': {
        const target = prevThread || nextThread;
        if (!target) return;
        const subj = target.subject?.startsWith('Re:') ? target.subject : `Re: ${target.subject || ''}`;
        await sendGmailRawMessage(accessToken, {
          to: target.sender_email,
          subject: subj,
          body: actionObj.body,
          threadId: target.id,
        });
        if (actionObj.kind === 'reply_and_done') {
          await modifyGmailThreadLabels(accessToken, target.id, [], ['INBOX']);
        }
        break;
      }
      case 'compose_thread': {
        await sendGmailRawMessage(accessToken, {
          to: actionObj.to_email,
          subject: actionObj.subject,
          body: actionObj.body,
        });
        break;
      }
    }
  } catch (err) {
    console.warn('Background Gmail sync skipped:', err);
  }
}
