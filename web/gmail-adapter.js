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

function extractPlainBody(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractPlainBody(part);
      if (nested) return nested;
    }
  }
  if (payload.body?.data) return decodeBase64Url(payload.body.data);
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

/**
 * Fetch recent Gmail messages and normalize them into Blood `GmailRawThread` objects.
 */
export async function fetchRecentGmailThreads(accessToken, maxResults = 20) {
  const listRes = await fetch(`${GMAIL_API_BASE}/messages?maxResults=${maxResults}&q=in:inbox`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!listRes.ok) {
    throw new Error(`Gmail list failed (${listRes.status}).`);
  }
  const listData = await listRes.json();
  const refs = listData.messages || [];

  const detailed = await Promise.all(
    refs.slice(0, maxResults).map(async (ref) => {
      const res = await fetch(`${GMAIL_API_BASE}/messages/${encodeURIComponent(ref.id)}?format=full`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return null;
      const msg = await res.json();
      const headers = msg.payload?.headers || [];
      const getHeader = (name) =>
        headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value || '';

      const from = parseFromHeader(getHeader('From'));
      const internalMs = Number(msg.internalDate || Date.now());
      const body = extractPlainBody(msg.payload) || msg.snippet || '';
      const hasUnsubscribe = Boolean(getHeader('List-Unsubscribe'));

      return {
        id: `gm-${msg.threadId || msg.id}`,
        subject: getHeader('Subject') || '(no subject)',
        from_name: from.name,
        from_email: from.email,
        to_email: getHeader('To') || '',
        snippet: msg.snippet || body.slice(0, 140),
        body,
        has_unsubscribe: hasUnsubscribe,
        internal_date_ms: internalMs,
        time_label: formatRelativeTime(internalMs),
        day_group: formatDayGroup(internalMs),
        label_ids: Array.isArray(msg.labelIds) ? msg.labelIds : ['INBOX'],
      };
    })
  );

  return detailed.filter(Boolean);
}
