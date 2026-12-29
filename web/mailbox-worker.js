/**
 * Minimal classic Web Worker hosting Sift's pure-Blood SQLite 3 (`bsqlite`)
 * and bidirectional reconciler engine (`sift_worker.wasm`).
 *
 * ZERO SQL strings, ZERO business logic, and ZERO sql.js in JavaScript.
 * JS only persists the exported raw SQLite 3 binary blob to IndexedDB (150ms debounce)
 * and shuttles UTF-8 JSON payloads between `postMessage` and Blood WASM.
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

function openIdb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const idb = req.result;
      if (!idb.objectStoreNames.contains(IDB_STORE)) {
        idb.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

async function readIdbBytes() {
  const idb = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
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

async function loadWasm(url = './sift_worker.wasm?v=19') {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url} (${res.status})`);
  let loaded;
  if (WebAssembly.instantiateStreaming && res.headers.get('content-type')?.includes('application/wasm')) {
    loaded = await WebAssembly.instantiateStreaming(res, {});
  } else {
    loaded = await WebAssembly.instantiate(await res.arrayBuffer(), {});
  }
  wasmExports = loaded.instance.exports;
  if (typeof wasmExports.__wasm_call_ctors === 'function') {
    wasmExports.__wasm_call_ctors();
  }
}

function writeBytes(rawBytes) {
  if (!rawBytes || rawBytes.byteLength === 0) return { ptr: 0, len: 0 };
  const ptr = wasmExports.blood_alloc(rawBytes.byteLength, 16) >>> 0;
  if (ptr === 0) throw new Error('Blood WASM allocator returned null');
  new Uint8Array(wasmExports.memory.buffer, ptr, rawBytes.byteLength).set(rawBytes);
  return { ptr, len: rawBytes.byteLength };
}

function writeStr(str) {
  return writeBytes(encoder.encode(str));
}

function freeBuf(buf) {
  if (buf && buf.ptr !== 0 && buf.len > 0) {
    wasmExports.blood_free(buf.ptr, buf.len);
  }
}

function callOutBytes(invoke, initialCap = 65536) {
  let cap = initialCap;
  for (let attempt = 0; attempt < 2; attempt++) {
    const allocCap = cap;
    const outPtr = wasmExports.blood_alloc(allocCap, 16) >>> 0;
    if (outPtr === 0) throw new Error('Blood WASM output allocation failed');
    try {
      const needed = invoke(outPtr, allocCap) >>> 0;
      if (needed <= allocCap) {
        return new Uint8Array(wasmExports.memory.buffer.slice(outPtr, outPtr + needed));
      }
      cap = needed + 128;
    } finally {
      wasmExports.blood_free(outPtr, allocCap);
    }
  }
  throw new Error('Blood WASM output exceeded retry buffer');
}

function callOutJson(invoke, initialCap = 65536) {
  const bytes = callOutBytes(invoke, initialCap);
  return JSON.parse(decoder.decode(bytes));
}

function callOutStr(invoke, initialCap = 65536) {
  return decoder.decode(callOutBytes(invoke, initialCap));
}

async function flushPersistNow() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!wasmExports || workerHandle === 0n || !persistDirty) return false;
  persistDirty = false;
  const nowBig = BigInt(Date.now());
  const dbBytes = callOutBytes(
    (outPtr, cap) => wasmExports.sift_worker_export_db(workerHandle, nowBig, outPtr, cap),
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
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistNow().catch(() => {});
  }, PERSIST_DEBOUNCE_MS);
}

async function handleMethod(method, params = {}) {
  switch (method) {
    case 'init': {
      const [, savedDb] = await Promise.all([
        loadWasm('./sift_worker.wasm?v=19'),
        readIdbBytes().catch(() => new Uint8Array(0)),
      ]);
      const initPayload = JSON.stringify({
        now_ms: Date.now(),
        legacy_state_json: params.legacyStateJson || '',
        legacy_sync_states: params.legacySyncStates || [],
        legacy_pending_sends: params.legacyPendingSends || [],
      });
      const dbBuf = writeBytes(savedDb);
      const initBuf = writeStr(initPayload);
      try {
        const rawJson = callOutStr(
          (outPtr, cap) => wasmExports.sift_worker_open(dbBuf.ptr, dbBuf.len, initBuf.ptr, initBuf.len, outPtr, cap),
          65536,
        );
        // Preserve full 64-bit box handle without IEEE-754 precision loss.
        const handleMatch = rawJson.match(/"handle"\s*:\s*(\d+)/);
        workerHandle = handleMatch ? BigInt(handleMatch[1]) : 0n;
        const parsed = JSON.parse(rawJson);
        if (parsed.dirty) schedulePersist();
        return {
          meta: parsed.meta,
          prefs_json: parsed.prefs_json || '',
          stats: parsed.stats,
          pending_reconcile_count: parsed.pending_reconcile_count || 0,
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
        return {
          snapshot,
          exec_ms: `${(performance.now() - t0).toFixed(1)} ms`,
        };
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
    case 'reconcileBootstrap': {
      const reqBuf = writeStr(JSON.stringify({
        inbox_refs: params.inbox_refs || [],
        now_ms: params.now_ms || Date.now(),
      }));
      try {
        const res = callOutJson(
          (outPtr, cap) => wasmExports.sift_worker_reconcile_bootstrap(workerHandle, reqBuf.ptr, reqBuf.len, outPtr, cap),
          16384,
        );
        if (res.bootstrapped > 0) schedulePersist();
        return res;
      } finally {
        freeBuf(reqBuf);
      }
    }
    case 'reconcilePlanPush': {
      return callOutJson(
        (outPtr, cap) => wasmExports.sift_worker_reconcile_plan_push(workerHandle, outPtr, cap),
        65536,
      );
    }
    case 'reconcileAckPush': {
      const reqBuf = writeStr(JSON.stringify(params));
      try {
        const res = callOutJson(
          (outPtr, cap) => wasmExports.sift_worker_reconcile_ack_push(workerHandle, reqBuf.ptr, reqBuf.len, outPtr, cap),
          4096,
        );
        schedulePersist();
        return res;
      } finally {
        freeBuf(reqBuf);
      }
    }
    case 'reconcilePlanPull': {
      const reqBuf = writeStr(JSON.stringify({
        inbox_refs: params.inbox_refs || [],
        inbox_truncated: Boolean(params.inbox_truncated),
      }));
      try {
        return callOutJson(
          (outPtr, cap) => wasmExports.sift_worker_reconcile_plan_pull(workerHandle, reqBuf.ptr, reqBuf.len, outPtr, cap),
          131072,
        );
      } finally {
        freeBuf(reqBuf);
      }
    }
    case 'reconcileApplyPull': {
      const reqBuf = writeStr(JSON.stringify(params));
      try {
        const res = callOutJson(
          (outPtr, cap) => wasmExports.sift_worker_reconcile_apply_pull(workerHandle, reqBuf.ptr, reqBuf.len, outPtr, cap),
          65536,
        );
        if (res.changed || res.pulled_count > 0 || params.account_email) {
          schedulePersist();
        }
        return res;
      } finally {
        freeBuf(reqBuf);
      }
    }
    case 'flushPersist': {
      return flushPersistNow();
    }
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
