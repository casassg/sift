/**
 * Pure Google Identity Services (GIS) OAuth 2.0 popup trigger.
 *
 * ZERO token storage in JS — all access tokens, expiry timestamps, email, and
 * client IDs are held and persisted exclusively inside Blood (`bsqlite`).
 */

const GMAIL_SCOPES = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send';
let forceConsentNext = false;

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

export async function authorizeGmail(clientId, { loginHint = '', prompt = 'consent', verifyProfile } = {}) {
  if (!clientId || !clientId.trim()) {
    throw new Error('Please enter a Google Cloud OAuth 2.0 Web Client ID first.');
  }
  await loadGisScript();

  let usedPrompt = prompt === '' && forceConsentNext ? 'consent' : prompt;
  let tokenResp;
  try {
    tokenResp = await requestGisToken(clientId, loginHint, usedPrompt);
  } catch (err) {
    if (
      usedPrompt === '' &&
      (err?.code === 'consent_required' || err?.code === 'interaction_required' || err?.code === 'login_required')
    ) {
      forceConsentNext = true;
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
    forceConsentNext = true;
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

  forceConsentNext = false;
  return {
    accessToken: tokenResp.accessToken,
    email: profile.email || loginHint || '',
    expiresAt: tokenResp.expiresAt,
  };
}
