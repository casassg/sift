/**
 * Minimal Web Worker hosting Sift's pure-Blood SQLite 3 (`bsqlite`), Gmail REST
 * codec, and bidirectional reconciler state machine (`sift_worker.wasm`).
 *
 * ZERO SQL strings, ZERO Gmail URLs, ZERO MIME parsing, and ZERO reconciler
 * logic in JavaScript. JS only persists the raw SQLite blob to IndexedDB and
 * executes Blood's `http_fetch`, `set_timer`, and `emit_*` effects.
 */

const IDB_NAME = 'sift_sqlite_store_v1';
const IDB_STORE = 'databases';
const IDB_KEY = 'mailbox.sqlite';
const PERSIST_DEBOUNCE_MS = 150;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

let wasmExports = null;
let workerHandle = 0n;
let persistTimer = null;
let persistDirty = false;
let persistChain = Promise.resolve();

const activeTimers = new Map();
const pendingSyncs = new Map();
const pendingProfiles = new Map();
let nextSyncId = 1;
let nextProfileReqId = 900000;

function openIdb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

async function readIdbBytes() {
  const idb = await openIdb();
  return new Promise((resolve, reject) => {
    const req = idb.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(IDB_KEY);
    req.onsuccess = () => resolve(req.result ? new Uint8Array(req.result) : new Uint8Array(0));
    req.onerror = () => reject(req.error || new Error('Failed reading SQLite blob'));
  });
}

async function writeIdbBytes(bytes) {
  const idb = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(bytes, IDB_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed writing SQLite blob'));
  });
}

async function loadWasm(url = './sift_worker.wasm?v=22') {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url} (${res.status})`);
  const loaded = WebAssembly.instantiateStreaming && res.headers.get('content-type')?.includes('application/wasm')
    ? await WebAssembly.instantiateStreaming(res, {})
    : await WebAssembly.instantiate(await res.arrayBuffer(), {});
  wasmExports = loaded.instance.exports;
  if (typeof wasmExports.__wasm_call_ctors === 'function') wasmExports.__wasm_call_ctors();
}

function writeBytes(rawBytes) {
  if (!rawBytes || rawBytes.byteLength === 0) return { ptr: 0, len: 0 };
  const ptr = wasmExports.blood_alloc(rawBytes.byteLength, 16) >>> 0;
  if (ptr === 0) throw new Error('Blood WASM allocator returned null');
  new Uint8Array(wasmExports.memory.buffer, ptr, rawBytes.byteLength).set(rawBytes);
  return { ptr, len: rawBytes.byteLength };
}

function writeStr(str) { return writeBytes(encoder.encode(str)); }
function freeBuf(buf) { if (buf && buf.ptr !== 0 && buf.len > 0) wasmExports.blood_free(buf.ptr, buf.len); }

function callOutBytes(invoke, initialCap = 65536) {
  let cap = initialCap;
  for (let attempt = 0; attempt < 2; attempt++) {
    const allocCap = cap;
    const outPtr = wasmExports.blood_alloc(allocCap, 16) >>> 0;
    if (outPtr === 0) throw new Error('Blood WASM output allocation failed');
    try {
      const needed = invoke(outPtr, allocCap) >>> 0;
      if (needed <= allocCap) return new Uint8Array(wasmExports.memory.buffer.slice(outPtr, outPtr + needed));
      cap = needed + 128;
    } finally {
      wasmExports.blood_free(outPtr, allocCap);
    }
  }
  throw new Error('Blood WASM output exceeded retry buffer');
}

function callOutStr(invoke, cap = 65536) { return decoder.decode(callOutBytes(invoke, cap)); }
function callOutJson(invoke, cap = 65536) { return JSON.parse(callOutStr(invoke, cap)); }

async function flushPersistNow() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (!wasmExports || workerHandle === 0n || !persistDirty) return false;
  persistDirty = false;
  const dbBytes = callOutBytes(
    (outPtr, cap) => wasmExports.sift_worker_export_db(workerHandle, BigInt(Date.now()), outPtr, cap),
    262144,
  );
  if (dbBytes.byteLength > 0) {
    persistChain = persistChain.then(() => writeIdbBytes(dbBytes)).catch(() => {});
    await persistChain;
  }
  return true;
}

function schedulePersist() {
  persistDirty = true;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => { persistTimer = null; flushPersistNow().catch(() => {}); }, PERSIST_DEBOUNCE_MS);
}

function sendBloodSyncEvent(ev) {
  if (!wasmExports || workerHandle === 0n) return;
  const payload = {
    now_ms: Date.now(),
    tz_offset_mins: new Date().getTimezoneOffset(),
    ...ev,
  };
  const buf = writeStr(JSON.stringify(payload));
  let effects;
  try {
    effects = callOutJson(
      (outPtr, cap) => wasmExports.sift_worker_sync_event(workerHandle, buf.ptr, buf.len, outPtr, cap),
      65536,
    );
  } finally {
    freeBuf(buf);
  }
  if (Array.isArray(effects)) {
    for (const fx of effects) runSyncEffect(fx);
  }
}

function runSyncEffect(fx) {
  switch (fx.kind) {
    case 'http_fetch': {
      const headers = {};
      if (fx.auth_token) headers.Authorization = `Bearer ${fx.auth_token}`;
      if (fx.body) headers['Content-Type'] = 'application/json';
      const opts = { method: fx.method || 'GET', headers };
      if (fx.credentials) opts.credentials = fx.credentials;
      if (fx.body && opts.method !== 'GET' && opts.method !== 'HEAD') opts.body = fx.body;
      fetch(fx.url, opts)
        .then(async (res) => {
          const text = await res.text().catch(() => '');
          sendBloodSyncEvent({ kind: 'http_res', req_id: fx.req_id, status: res.status, body: text });
        })
        .catch(() => {
          sendBloodSyncEvent({ kind: 'http_res', req_id: fx.req_id, status: 0, body: '' });
        });
      break;
    }
    case 'set_timer': {
      const prev = activeTimers.get(fx.timer_id);
      if (prev) clearTimeout(prev);
      const tid = setTimeout(() => {
        activeTimers.delete(fx.timer_id);
        sendBloodSyncEvent({ kind: 'timer', timer_id: fx.timer_id });
      }, fx.delay_ms || 0);
      activeTimers.set(fx.timer_id, tid);
      break;
    }
    case 'clear_timer': {
      const prev = activeTimers.get(fx.timer_id);
      if (prev) { clearTimeout(prev); activeTimers.delete(fx.timer_id); }
      break;
    }
    case 'persist_db':
      schedulePersist();
      break;
    case 'emit_status':
      self.postMessage({
        event: 'reconcile_status',
        data: {
          phase: fx.phase || 'idle',
          pending_count: fx.pending_count || 0,
          live_session: Boolean(fx.live_session),
          archived_next_page_token: fx.archived_next_page_token || '',
          archived_loaded: Boolean(fx.archived_loaded),
          error_msg: fx.error_msg || '',
        },
      });
      break;
    case 'emit_pull_applied':
      self.postMessage({
        event: 'pull_applied',
        data: {
          changed: Boolean(fx.changed),
          new_inbox_count: fx.new_inbox_count || 0,
          silent: Boolean(fx.silent),
          is_progress_chunk: Boolean(fx.is_progress_chunk),
          loaded: fx.loaded || 0,
          total: fx.total || 0,
          archived_next_page_token: fx.archived_next_page_token || '',
          archived_loaded: Boolean(fx.archived_loaded),
        },
      });
      break;
    case 'emit_archived_state':
      self.postMessage({
        event: 'archived_state',
        data: {
          loading: Boolean(fx.loading),
          loaded: Boolean(fx.archived_loaded),
          next_page_token: fx.archived_next_page_token || '',
          toast: fx.toast || '',
        },
      });
      break;
    case 'emit_clear_token':
      self.postMessage({ event: 'clear_token', data: {} });
      break;
    case 'emit_sync_done': {
      const resolve = pendingSyncs.get(fx.sync_id);
      if (resolve) {
        pendingSyncs.delete(fx.sync_id);
        resolve({
          ok: Boolean(fx.ok),
          pushed: fx.pushed || 0,
          pulled: fx.pulled || 0,
          newInboxCount: fx.new_inbox_count || 0,
          changed: Boolean(fx.changed),
          unchangedCount: fx.unchanged_count || 0,
          authRequired: Boolean(fx.auth_required),
          errorMsg: fx.error_msg || '',
        });
      }
      break;
    }
    case 'emit_profile_result': {
      const resolve = pendingProfiles.get(fx.req_id);
      if (resolve) {
        pendingProfiles.delete(fx.req_id);
        resolve({
          ok: Boolean(fx.ok),
          status: fx.status || 0,
          email: fx.email || '',
          error_msg: fx.error_msg || '',
        });
      }
      break;
    }
  }
}

async function handleMethod(method, params = {}) {
  switch (method) {
    case 'init': {
      const [, savedDb] = await Promise.all([
        loadWasm('./sift_worker.wasm?v=22'),
        readIdbBytes().catch(() => new Uint8Array(0)),
      ]);
      const initPayload = JSON.stringify({
        now_ms: Date.now(),
        legacy_state_json: params.legacyStateJson || '',
        legacy_sync_states: params.legacySyncStates || [],
        legacy_pending_sends: params.legacyPendingSends || [],
        legacy_oauth: params.legacyOAuth || null,
        default_client_id: params.defaultClientId || '',
        default_oauth_base_url: params.defaultOAuthBaseUrl || '',
      });
      const dbBuf = writeBytes(savedDb);
      const initBuf = writeStr(initPayload);
      try {
        const rawJson = callOutStr(
          (outPtr, cap) => wasmExports.sift_worker_open(dbBuf.ptr, dbBuf.len, initBuf.ptr, initBuf.len, outPtr, cap),
          65536,
        );
        const handleMatch = rawJson.match(/"handle"\s*:\s*(\d+)/);
        workerHandle = handleMatch ? BigInt(handleMatch[1]) : 0n;
        const parsed = JSON.parse(rawJson);
        if (parsed.dirty) schedulePersist();
        return {
          meta: parsed.meta,
          prefs_json: parsed.prefs_json || '',
          stats: parsed.stats,
          pending_reconcile_count: parsed.pending_reconcile_count || 0,
          live_session: Boolean(parsed.live_session),
          client_id: parsed.client_id || '',
        };
      } finally {
        freeBuf(initBuf);
        freeBuf(dbBuf);
      }
    }
    case 'dispatch': {
      const reqBuf = writeStr(JSON.stringify(params));
      try {
        const t0 = performance.now();
        const res = callOutJson(
          (outPtr, cap) => wasmExports.sift_worker_dispatch(workerHandle, reqBuf.ptr, reqBuf.len, outPtr, cap),
          131072,
        );
        res.exec_ms = `${(performance.now() - t0).toFixed(1)} ms`;
        schedulePersist();
        return res;
      } finally {
        freeBuf(reqBuf);
      }
    }
    case 'query': {
      const reqBuf = writeStr(JSON.stringify(params));
      try {
        const t0 = performance.now();
        const snapshot = callOutJson(
          (outPtr, cap) => wasmExports.sift_worker_query(workerHandle, reqBuf.ptr, reqBuf.len, outPtr, cap),
          131072,
        );
        return { snapshot, exec_ms: `${(performance.now() - t0).toFixed(1)} ms` };
      } finally {
        freeBuf(reqBuf);
      }
    }
    case 'commands': {
      const reqBuf = writeStr(JSON.stringify(params));
      try {
        return callOutJson(
          (outPtr, cap) => wasmExports.sift_worker_commands(workerHandle, reqBuf.ptr, reqBuf.len, outPtr, cap),
          32768,
        );
      } finally {
        freeBuf(reqBuf);
      }
    }
    case 'savePrefs': {
      const buf = writeStr(JSON.stringify(params.prefs || {}));
      try {
        wasmExports.sift_worker_save_prefs(workerHandle, buf.ptr, buf.len);
        schedulePersist();
        return true;
      } finally {
        freeBuf(buf);
      }
    }
    case 'syncEvent': {
      sendBloodSyncEvent(params);
      return true;
    }
    case 'syncNow': {
      const sync_id = nextSyncId++;
      return new Promise((resolve) => {
        pendingSyncs.set(sync_id, resolve);
        sendBloodSyncEvent({ kind: 'sync_now', sync_id, ...params });
      });
    }
    case 'verifyProfile': {
      const req_id = nextProfileReqId++;
      return new Promise((resolve) => {
        pendingProfiles.set(req_id, resolve);
        sendBloodSyncEvent({ kind: 'verify_profile', req_id, access_token: params.access_token || '' });
      });
    }
    case 'flushPersist':
      return flushPersistNow();
    default:
      throw new Error(`Unknown mailbox worker method: ${method}`);
  }
}

self.addEventListener('message', async (event) => {
  const { id, method, params } = event.data || {};
  try {
    const result = await handleMethod(method, params);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
});
