/**
 * Thin async I/O driver for Sift's Blood-owned Gmail <-> bsqlite reconciler.
 *
 * ALL diffing, upgrade bootstrapping, Push-before-Pull gating, historyId delta
 * planning, snooze protection, pin_only_in_inbox, and in-flight race protection
 * run inside Blood (`engine/core/src/reconciler.blood` + `sift_worker.wasm`).
 * This module owns only timers, OAuth token renewal, bounded fetch concurrency,
 * single-flight serialization, and main-thread yielding.
 */

import {
  clearAccessToken,
  fetchAllInboxThreadRefs,
  fetchArchivedGmailThreads,
  fetchGmailThreadsByIds,
  fetchSentKnownSenders,
  getSavedClientId,
  getSavedSession,
  hasLiveGmailSession,
  isTokenExpiringSoon,
  modifyGmailThreadLabels,
  sendGmailRawMessage,
  trySilentRenewGmailToken,
} from './gmail-adapter.js?v=19';

const DEFAULT_API = {
  getSavedClientId,
  getSavedSession,
  hasLiveGmailSession,
  isTokenExpiringSoon,
  clearAccessToken,
  trySilentRenewGmailToken,
  modifyGmailThreadLabels,
  sendGmailRawMessage,
  fetchAllInboxThreadRefs,
  fetchGmailThreadsByIds,
  fetchArchivedGmailThreads,
  fetchSentKnownSenders,
};

const BACKOFF_STEPS_MS = [5000, 15000, 30000, 60000];

function isAuthError(err) {
  return err?.status === 401 || err?.status === 403;
}

async function yieldToMain() {
  if (typeof globalThis.scheduler?.yield === 'function') {
    await globalThis.scheduler.yield();
  } else {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export class GmailReconciler {
  constructor({
    store,
    getMeta,
    onPullApplied = () => {},
    onStatusChange = () => {},
    api = DEFAULT_API,
    pollIntervalMs = 30000,
    pokeDebounceMs = 250,
    renewCooldownMs = 5 * 60 * 1000,
    proactiveRenewBufferMs = 180000,
    autoSilentRenew = false,
  }) {
    this.store = store;
    this.getMeta = getMeta;
    this.onPullApplied = onPullApplied;
    this.onStatusChange = onStatusChange;
    this.api = { ...DEFAULT_API, ...api };
    this.pollIntervalMs = pollIntervalMs;
    this.pokeDebounceMs = pokeDebounceMs;
    this.renewCooldownMs = renewCooldownMs;
    this.proactiveRenewBufferMs = proactiveRenewBufferMs;
    this.autoSilentRenew = Boolean(autoSilentRenew);

    this._timer = null;
    this._pokeTimer = null;
    this._backoffTimer = null;
    this._renewTimer = null;
    this._backoffStep = 0;
    this._lastSilentRenewFailedAt = 0;
    this._running = false;
    this._queuedRun = false;
    this._queuedPull = false;
    this._queuedFullArchive = false;
    this._queuedSilent = true;
    this._queuedEmail = '';
    this._waiters = [];
    this._started = false;
    this._lastSyncedAt = 0;
    this._lastPendingCount = 0;

    this._onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        this._triggerBackgroundPull();
      }
    };
    this._onOnline = () => {
      this._backoffStep = 0;
      this._clearBackoffTimer();
      this._triggerBackgroundPull();
    };
  }

  _clearBackoffTimer() {
    if (this._backoffTimer) {
      clearTimeout(this._backoffTimer);
      this._backoffTimer = null;
    }
  }

  _clearRenewTimer() {
    if (this._renewTimer) {
      clearTimeout(this._renewTimer);
      this._renewTimer = null;
    }
  }

  _scheduleRenewTimer() {
    this._clearRenewTimer();
    if (!this._started || !this.getMeta()?.gmail_connected) return;
    const sess = this.api.getSavedSession();
    if (!sess?.accessToken || sess.isExpired || !sess.expiresAt) return;
    const delay = this.autoSilentRenew
      ? sess.expiresAt - this.proactiveRenewBufferMs - Date.now()
      : Math.max(0, sess.expiresAt - Date.now());
    if (this.autoSilentRenew && delay <= 0) return;
    // Cap timer delay to avoid 32-bit overflow.
    const clamped = Math.min(delay, 2147483640);
    this._renewTimer = setTimeout(() => {
      this._renewTimer = null;
      if (!this.autoSilentRenew) {
        this._emit('needs_auth', this._lastPendingCount);
        return;
      }
      this._ensureLiveToken({ allowSilentRenew: true }).then((live) => {
        if (live) this._scheduleRenewTimer();
        else this._emit('needs_auth', this._lastPendingCount);
      }).catch(() => {});
    }, clamped);
  }

  _scheduleBackoff() {
    this._clearBackoffTimer();
    const delay = BACKOFF_STEPS_MS[Math.min(this._backoffStep, BACKOFF_STEPS_MS.length - 1)];
    this._backoffStep += 1;
    this._backoffTimer = setTimeout(() => {
      this._backoffTimer = null;
      if (this.getMeta()?.gmail_connected) {
        this.reconcileNow({ pull: true, silent: true }).catch(() => {});
      }
    }, delay);
  }

  _emit(phase, pendingCount = this._lastPendingCount, lastError = null, extra = {}) {
    this._lastPendingCount = Number(pendingCount || 0);
    this.onStatusChange({
      phase,
      pendingCount: this._lastPendingCount,
      lastSyncedAt: this._lastSyncedAt,
      lastError,
      liveSession: Boolean(this.api.hasLiveGmailSession()),
      ...extra,
    });
  }

  _canAttemptSilentRenew() {
    if (!this.autoSilentRenew) return false;
    if (this._lastSilentRenewFailedAt === 0) return true;
    return Date.now() - this._lastSilentRenewFailedAt >= this.renewCooldownMs;
  }

  async _ensureLiveToken({ allowSilentRenew = this.autoSilentRenew, forceEmail = '' } = {}) {
    const sess = this.api.getSavedSession();
    if (!this.autoSilentRenew || !allowSilentRenew) {
      if (sess?.accessToken && !sess.isExpired) return sess;
      return null;
    }

    const expiringSoon = this.api.isTokenExpiringSoon(this.proactiveRenewBufferMs);
    if (sess?.accessToken && !sess.isExpired && !expiringSoon) {
      return sess;
    }

    if (this._canAttemptSilentRenew()) {
      const clientId = this.api.getSavedClientId();
      if (clientId) {
        const email = forceEmail || this.getMeta()?.account_email || sess?.email || '';
        const renewed = await this.api.trySilentRenewGmailToken(clientId, { loginHint: email });
        if (renewed?.ok && renewed.accessToken) {
          this._lastSilentRenewFailedAt = 0;
          const nextSess = {
            accessToken: renewed.accessToken,
            email: renewed.email || email,
            expiresAt: renewed.expiresAt || 0,
            isExpired: false,
          };
          this._scheduleRenewTimer();
          return nextSess;
        }
        this._lastSilentRenewFailedAt = Date.now();
      }
    }

    // If token is still technically valid (just approaching expiry), keep using it.
    if (sess?.accessToken && !sess.isExpired) {
      return sess;
    }
    return null;
  }

  _triggerBackgroundPull() {
    if (!this.getMeta()?.gmail_connected) return;
    if (!this.autoSilentRenew && !this.api.hasLiveGmailSession()) {
      this._emit('needs_auth', this._lastPendingCount);
      return;
    }
    this.reconcileNow({ pull: true, silent: true }).catch(() => {});
  }

  start() {
    if (this._started) return;
    this._started = true;
    this._timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      this._triggerBackgroundPull();
    }, this.pollIntervalMs);
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', this._onOnline);
    }
    this._scheduleRenewTimer();
    const phase = this.getMeta()?.gmail_connected && !this.api.hasLiveGmailSession()
      ? 'needs_auth'
      : 'idle';
    this._emit(phase, this._lastPendingCount);
  }

  stop() {
    this._started = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._pokeTimer) {
      clearTimeout(this._pokeTimer);
      this._pokeTimer = null;
    }
    this._clearBackoffTimer();
    this._clearRenewTimer();
    if (typeof document !== 'undefined' && document.removeEventListener) {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('online', this._onOnline);
    }
  }

  markAuthenticated() {
    this._lastSilentRenewFailedAt = 0;
    this._backoffStep = 0;
    this._clearBackoffTimer();
    this._scheduleRenewTimer();
  }

  setPendingCount(count) {
    this._lastPendingCount = Number(count || 0);
  }

  poke() {
    if (!this.getMeta()?.gmail_connected) return;
    if (!this.api.hasLiveGmailSession() && (!this.autoSilentRenew || !this._canAttemptSilentRenew())) {
      this._emit('needs_auth', this._lastPendingCount);
      return;
    }
    this._emit(this._running ? 'reconciling' : 'idle', this._lastPendingCount);
    if (this._pokeTimer) clearTimeout(this._pokeTimer);
    this._pokeTimer = setTimeout(() => {
      this._pokeTimer = null;
      this.reconcileNow({ pull: false, silent: true }).catch(() => {});
    }, this.pokeDebounceMs);
  }

  reconcileNow({ pull = true, fullArchive = false, silent = false, forceAccountEmail = '' } = {}) {
    if (this._pokeTimer) {
      clearTimeout(this._pokeTimer);
      this._pokeTimer = null;
    }
    this._queuedRun = true;
    this._queuedPull = this._queuedPull || Boolean(pull);
    this._queuedFullArchive = this._queuedFullArchive || Boolean(fullArchive);
    this._queuedSilent = this._queuedSilent && Boolean(silent);
    if (forceAccountEmail) this._queuedEmail = forceAccountEmail;

    return new Promise((resolve) => {
      this._waiters.push(resolve);
      if (!this._running) {
        this._drainLoop();
      }
    });
  }

  async _drainLoop() {
    this._running = true;
    let lastResult = { ok: true, pushed: 0, pulled: 0, authRequired: false };
    try {
      while (this._queuedRun) {
        const pull = this._queuedPull;
        const fullArchive = this._queuedFullArchive;
        const silent = this._queuedSilent;
        const forceAccountEmail = this._queuedEmail;
        const waiters = this._waiters;

        this._queuedRun = false;
        this._queuedPull = false;
        this._queuedFullArchive = false;
        this._queuedSilent = true;
        this._queuedEmail = '';
        this._waiters = [];

        try {
          lastResult = await this._runCycleWithAuthRetry({ pull, fullArchive, silent, forceAccountEmail }, false);
        } catch (err) {
          if (isAuthError(err)) {
            this.api.clearAccessToken();
            this._emit('needs_auth', this._lastPendingCount, err);
            lastResult = { ok: false, pushed: 0, pulled: 0, authRequired: true, error: err };
          } else {
            this._scheduleBackoff();
            this._emit('backoff', this._lastPendingCount, err);
            lastResult = { ok: false, pushed: 0, pulled: 0, authRequired: false, error: err };
          }
        }

        for (const resolve of waiters) resolve(lastResult);
      }
    } finally {
      this._running = false;
    }
  }

  async _runCycleWithAuthRetry(opts, didRetryAuth) {
    try {
      return await this._runCycle(opts);
    } catch (err) {
      if (err?.status === 401 && this.autoSilentRenew && !didRetryAuth) {
        this.api.clearAccessToken();
        const renewed = await this._ensureLiveToken({
          allowSilentRenew: true,
          forceEmail: opts.forceAccountEmail,
        });
        if (renewed?.accessToken) {
          return this._runCycleWithAuthRetry(opts, true);
        }
      }
      throw err;
    }
  }

  async _runCycle({ pull, fullArchive, silent, forceAccountEmail }) {
    const meta = this.getMeta() || {};
    const connected = Boolean(meta.gmail_connected || forceAccountEmail);
    if (!connected) {
      this._emit('idle', 0);
      return { ok: true, pushed: 0, pulled: 0, authRequired: false };
    }

    const sess = await this._ensureLiveToken({
      allowSilentRenew: this.autoSilentRenew,
      forceEmail: forceAccountEmail,
    });
    if (!sess?.accessToken) {
      this._emit('needs_auth', this._lastPendingCount);
      return { ok: false, pushed: 0, pulled: 0, authRequired: true };
    }

    const email = forceAccountEmail || meta.account_email || sess.email || '';
    const token = sess.accessToken;
    this._emit('reconciling', this._lastPendingCount);

    let pushed = 0;
    let cachedRefsRes = null;

    // Step 1: Upgrade bootstrap in Blood for already-connected mailboxes missing baselines.
    if (meta.gmail_connected) {
      cachedRefsRes = await this.api.fetchAllInboxThreadRefs(token);
      const bootRes = await this.store.reconcileBootstrap(cachedRefsRes.refs, Date.now());
      if (typeof bootRes?.pending_count === 'number') {
        this._lastPendingCount = bootRes.pending_count;
      }
    }

    // Step 2 (Phase 1): Push Convergence planned by Blood `reconcile_plan_push`.
    const pushPlan = await this.store.reconcilePlanPush();
    const pendingSends = pushPlan?.pending_sends || [];
    const driftOps = pushPlan?.ops || [];
    this._lastPendingCount = Number(pushPlan?.pending_count ?? (pendingSends.length + driftOps.length));

    let deadline = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 50;

    for (const op of pendingSends) {
      await this.api.sendGmailRawMessage(token, {
        to: op.to_email,
        subject: op.subject,
        body: op.body,
        threadId: op.thread_id,
      });
      const ack = await this.store.reconcileAckPush({ kind: 'send', send_id: op.id });
      if (typeof ack?.pending_count === 'number') this._lastPendingCount = ack.pending_count;
      pushed += 1;

      const tick = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (tick >= deadline) {
        await yieldToMain();
        deadline = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 50;
      }
    }

    for (const op of driftOps) {
      try {
        await this.api.modifyGmailThreadLabels(token, op.thread_id, op.add_label_ids, op.remove_label_ids);
      } catch (err) {
        if (err?.status !== 404) throw err;
        // Thread permanently deleted in Gmail; converge baseline so we stop retrying it.
      }
      const nextBase = { ...op.desired, last_reconciled_ms: Date.now() };
      const ack = await this.store.reconcileAckPush({ kind: 'label', baseline: nextBase });
      if (typeof ack?.pending_count === 'number') this._lastPendingCount = ack.pending_count;
      pushed += 1;

      const tick = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (tick >= deadline) {
        await yieldToMain();
        deadline = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 50;
      }
    }

    if (!pull) {
      this._backoffStep = 0;
      this._clearBackoffTimer();
      this._lastSyncedAt = Date.now();
      this._emit('idle', this._lastPendingCount);
      return { ok: true, pushed, pulled: 0, authRequired: false };
    }

    // Step 3 (Phase 2): Pull Convergence planned & merged by Blood.
    // Re-list inbox refs if any pushes changed labels (or if not yet listed on initial connect).
    const refsRes = !cachedRefsRes || pushed > 0
      ? await this.api.fetchAllInboxThreadRefs(token)
      : cachedRefsRes;

    const pullPlan = await this.store.reconcilePlanPull(refsRes.refs, refsRes.truncated);
    if (pullPlan?.blocked_by_local_drift) {
      // A new local edit landed mid-cycle; let the pending poke push before pulling.
      this._emit('idle', this._lastPendingCount);
      return { ok: true, pushed, pulled: 0, authRequired: false };
    }

    let sentKnown = [];
    if (!meta.gmail_connected || fullArchive) {
      sentKnown = await this.api.fetchSentKnownSenders(token, 60).catch(() => []);
    }

    let totalPulled = 0;
    let totalNewInbox = 0;
    let anyChanged = false;
    let isFirstChunk = !meta.gmail_connected;
    const toFetch = pullPlan?.to_fetch_ids || [];

    if (toFetch.length > 0) {
      await this.api.fetchGmailThreadsByIds(token, toFetch, {
        concurrency: 12,
        chunkSize: 48,
        onChunk: async ({ threads, deletedIds, knownSenders, loaded, total }) => {
          const applyRes = await this.store.reconcileApplyPull({
            account_email: email,
            known_senders: isFirstChunk ? [...sentKnown, ...knownSenders] : knownSenders,
            fetched_threads: threads,
            deleted_ids: deletedIds,
            now_ms: Date.now(),
            is_initial_chunk: isFirstChunk,
            silent,
          });
          isFirstChunk = false;
          totalPulled += Number(applyRes?.pulled_count || 0);
          totalNewInbox += Number(applyRes?.new_inbox_count || 0);
          if (applyRes?.changed) anyChanged = true;
          if (typeof applyRes?.pending_count === 'number') {
            this._lastPendingCount = applyRes.pending_count;
          }
          if (applyRes?.changed || total >= 100) {
            this.onPullApplied({
              changed: Boolean(applyRes?.changed),
              newInboxCount: Number(applyRes?.new_inbox_count || 0),
              silent,
              isProgressChunk: loaded < total,
              loaded,
              total,
            });
          }
          await yieldToMain();
        },
      });
    } else if (isFirstChunk) {
      // Empty initial inbox still marks Gmail connected in Blood state.
      await this.store.reconcileApplyPull({
        account_email: email,
        known_senders: sentKnown,
        fetched_threads: [],
        deleted_ids: [],
        now_ms: Date.now(),
        is_initial_chunk: true,
        silent,
      });
      anyChanged = true;
      this.onPullApplied({ changed: true, newInboxCount: 0, silent, isProgressChunk: false, loaded: 0, total: 0 });
    }

    // External archive / deletion check across local inbox threads missing from full inbox list.
    const missingIds = pullPlan?.external_missing_ids || [];
    if (missingIds.length > 0) {
      const extRes = await this.api.fetchGmailThreadsByIds(token, missingIds, {
        concurrency: 10,
        chunkSize: 48,
      });
      const applyExt = await this.store.reconcileApplyPull({
        account_email: email,
        known_senders: extRes.knownSenders,
        fetched_threads: extRes.threads,
        deleted_ids: extRes.deletedIds,
        now_ms: Date.now(),
        is_initial_chunk: false,
        silent: true,
      });
      totalPulled += Number(applyExt?.pulled_count || 0);
      if (applyExt?.changed) {
        anyChanged = true;
        this.onPullApplied({
          changed: true,
          newInboxCount: 0,
          silent: true,
          isProgressChunk: false,
          loaded: missingIds.length,
          total: missingIds.length,
        });
      }
      if (typeof applyExt?.pending_count === 'number') {
        this._lastPendingCount = applyExt.pending_count;
      }
    }

    let archivedNextPageToken = '';
    if (fullArchive) {
      const archivedRes = await this.api.fetchArchivedGmailThreads(token, { maxResults: 40 }).catch((err) => {
        if (isAuthError(err)) throw err;
        return { threads: [], knownSenders: [], nextPageToken: '' };
      });
      archivedNextPageToken = archivedRes?.nextPageToken || '';
      if (archivedRes?.threads?.length) {
        const applyArch = await this.store.reconcileApplyPull({
          account_email: email,
          known_senders: archivedRes.knownSenders || [],
          fetched_threads: archivedRes.threads,
          deleted_ids: [],
          now_ms: Date.now(),
          is_initial_chunk: false,
          silent,
        });
        totalPulled += Number(applyArch?.pulled_count || 0);
        if (applyArch?.changed) {
          anyChanged = true;
          this.onPullApplied({
            changed: true,
            newInboxCount: 0,
            silent,
            isProgressChunk: false,
            loaded: archivedRes.threads.length,
            total: archivedRes.threads.length,
            archivedNextPageToken,
            archivedLoaded: true,
          });
        }
      } else {
        this.onPullApplied({
          changed: false,
          newInboxCount: 0,
          silent,
          isProgressChunk: false,
          loaded: 0,
          total: 0,
          archivedNextPageToken,
          archivedLoaded: true,
        });
      }
    }

    this._backoffStep = 0;
    this._clearBackoffTimer();
    this._lastSyncedAt = Date.now();
    this._scheduleRenewTimer();
    this._emit('idle', this._lastPendingCount, null, {
      archivedNextPageToken: fullArchive ? archivedNextPageToken : undefined,
      archivedLoaded: fullArchive ? true : undefined,
    });
    return {
      ok: true,
      pushed,
      pulled: totalPulled,
      newInboxCount: totalNewInbox,
      changed: anyChanged,
      unchangedCount: Number(pullPlan?.unchanged_count || 0),
      authRequired: false,
    };
  }
}
