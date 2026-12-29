/**
 * Minimal Google Identity Services (GIS) OAuth 2.0 popup & token storage shim.
 *
 * All Gmail REST URLs, RFC 2822 encoding, MIME/base64url parsing, `/profile`
 * verification, and the entire async reconciler loop run in Blood (`sift_worker.wasm`).
 * Only the browser-only GIS popup SDK (`accounts.google.com/gsi/client`) lives here.
 */

import { SIFT_CONFIG } from './config.js?v=20';

const GMAIL_SCOPES = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send';
const STORAGE_CLIENT_ID = 'sift_gmail_client_id';
const STORAGE_TOKEN = 'sift_gmail_access_token';
const STORAGE_EMAIL = 'sift_gmail_account_email';
const STORAGE_EXPIRES_AT = 'sift_gmail_token_expires_at';
const FORCE_CONSENT_KEY = 'sift_gmail_force_consent';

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
  } catch {}
}

export function saveSessionValues({ accessToken = '', email = '', expiresAt = 0 }) {
  for (const store of [localStorage, sessionStorage]) {
    try {
      if (accessToken) store.setItem(STORAGE_TOKEN, accessToken);
      else store.removeItem(STORAGE_TOKEN);
      if (email) store.setItem(STORAGE_EMAIL, email);
      else store.removeItem(STORAGE_EMAIL);
      if (expiresAt > 0) store.setItem(STORAGE_EXPIRES_AT, String(expiresAt));
      else store.removeItem(STORAGE_EXPIRES_AT);
    } catch {}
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
  } catch {}
  const isExpired = !accessToken || (expiresAt > 0 && Date.now() >= expiresAt);
  return { accessToken, email, expiresAt, isExpired };
}

export function hasLiveGmailSession() {
  const s = getSavedSession();
  return Boolean(s.accessToken && !s.isExpired);
}

export function clearAccessToken() {
  const { email } = getSavedSession();
  saveSessionValues({ accessToken: '', email, expiresAt: 0 });
}

function shouldForceConsent() {
  try { return sessionStorage.getItem(FORCE_CONSENT_KEY) === '1'; } catch { return false; }
}

function setForceConsent(flag) {
  try {
    if (flag) sessionStorage.setItem(FORCE_CONSENT_KEY, '1');
    else sessionStorage.removeItem(FORCE_CONSENT_KEY);
  } catch {}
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

function requestGisToken(clientId, loginHint, promptMode) {
  return new Promise((resolve, reject) => {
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
    window.google.accounts.oauth2.initTokenClient(cfg).requestAccessToken({ prompt: promptMode });
  });
}

/**
 * Run GIS OAuth popup and verify `/profile` through Blood (`verifyProfile` callback).
 */
export async function authorizeGmail(clientId, { loginHint = '', prompt = 'consent', verifyProfile } = {}) {
  if (!clientId || !clientId.trim()) {
    throw new Error('Please enter a Google Cloud OAuth 2.0 Web Client ID first.');
  }
  saveClientId(clientId);
  await loadGisScript();

  let usedPrompt = prompt === '' && shouldForceConsent() ? 'consent' : prompt;
  let tokenResp;
  try {
    tokenResp = await requestGisToken(clientId, loginHint, usedPrompt);
  } catch (err) {
    if (
      usedPrompt === '' &&
      (err?.code === 'consent_required' || err?.code === 'interaction_required' || err?.code === 'login_required')
    ) {
      setForceConsent(true);
      usedPrompt = 'consent';
      try {
        tokenResp = await requestGisToken(clientId, loginHint, 'consent');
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

  let profile = await verifyProfile(tokenResp.accessToken);
  if (!profile.ok && (profile.status === 403 || profile.status === 401) && usedPrompt === '') {
    clearAccessToken();
    setForceConsent(true);
    try {
      tokenResp = await requestGisToken(clientId, loginHint, 'consent');
      profile = await verifyProfile(tokenResp.accessToken);
    } catch (retryErr) {
      if (retryErr?.code === 'popup_failed_to_open' || retryErr?.code === 'popup_closed') {
        throw new Error('Google needs permission confirmation — tap Reconnect Gmail once more.');
      }
      throw retryErr;
    }
  }
  if (!profile.ok) {
    throw new Error(profile.error_msg || `Gmail profile fetch failed (${profile.status}).`);
  }

  setForceConsent(false);
  const email = profile.email || loginHint || '';
  saveSessionValues({ accessToken: tokenResp.accessToken, email, expiresAt: tokenResp.expiresAt });
  return { accessToken: tokenResp.accessToken, email, expiresAt: tokenResp.expiresAt };
}
