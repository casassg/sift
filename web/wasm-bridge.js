/**
 * Zero-dependency WebAssembly bridge for the Blood-compiled `sift_engine.wasm`.
 *
 * Uses Blood's exported `blood_alloc` / `blood_free` and safe `(ptr, len)` slice
 * convention with dynamic output sizing so payloads are never truncated.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export class BloodEmailEngine {
  constructor(instance) {
    this.exports = instance.exports;
    if (typeof this.exports.__wasm_call_ctors === 'function') {
      this.exports.__wasm_call_ctors();
    }
  }

  static async load(wasmUrl = './sift_engine.wasm') {
    const response = await fetch(wasmUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch ${wasmUrl} (${response.status})`);
    }
    let result;
    if (WebAssembly.instantiateStreaming && response.headers.get('content-type')?.includes('application/wasm')) {
      result = await WebAssembly.instantiateStreaming(response, {});
    } else {
      const bytes = await response.arrayBuffer();
      result = await WebAssembly.instantiate(bytes, {});
    }
    return new BloodEmailEngine(result.instance);
  }

  _writeBytes(str) {
    const bytes = encoder.encode(str);
    if (bytes.length === 0) return { ptr: 0, len: 0 };
    const ptr = this.exports.blood_alloc(bytes.length, 16) >>> 0;
    if (ptr === 0) throw new Error('Blood WASM allocator returned null');
    new Uint8Array(this.exports.memory.buffer, ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  }

  _freeBytes(buf) {
    if (buf.ptr !== 0 && buf.len > 0) {
      this.exports.blood_free(buf.ptr, buf.len);
    }
  }

  /**
   * Call a Blood WASM function writing UTF-8 JSON into an output slice.
   * Automatically grows and retries once if the payload exceeds initialCap.
   */
  _callWithOut(invoke, initialCap = 65536) {
    let cap = initialCap;
    for (let attempt = 0; attempt < 2; attempt++) {
      const allocCap = cap;
      const outPtr = this.exports.blood_alloc(allocCap, 16) >>> 0;
      if (outPtr === 0) throw new Error('Blood WASM output allocation failed');
      try {
        const needed = invoke(outPtr, allocCap) >>> 0;
        if (needed <= allocCap) {
          // Refresh view in case linear memory grew during execution.
          const view = new Uint8Array(this.exports.memory.buffer, outPtr, needed);
          return decoder.decode(view);
        }
        cap = needed + 64;
      } finally {
        this.exports.blood_free(outPtr, allocCap);
      }
    }
    throw new Error('Blood WASM output exceeded retry buffer');
  }

  demoStateJson() {
    return this._callWithOut((outPtr, cap) => this.exports.sift_demo_state(outPtr, cap), 65536);
  }

  dispatch(stateJson, actionObj) {
    const actionJson = JSON.stringify(actionObj);
    const sBuf = this._writeBytes(stateJson);
    const aBuf = this._writeBytes(actionJson);
    try {
      const resJson = this._callWithOut(
        (outPtr, cap) => this.exports.sift_dispatch(sBuf.ptr, sBuf.len, aBuf.ptr, aBuf.len, outPtr, cap),
        Math.max(65536, sBuf.len * 2 + 16384),
      );
      return JSON.parse(resJson);
    } finally {
      this._freeBytes(aBuf);
      this._freeBytes(sBuf);
    }
  }

  query(stateJson, queryObj) {
    const queryJson = JSON.stringify(queryObj);
    const sBuf = this._writeBytes(stateJson);
    const qBuf = this._writeBytes(queryJson);
    try {
      const snapJson = this._callWithOut(
        (outPtr, cap) => this.exports.sift_query(sBuf.ptr, sBuf.len, qBuf.ptr, qBuf.len, outPtr, cap),
        Math.max(65536, sBuf.len + 16384),
      );
      return JSON.parse(snapJson);
    } finally {
      this._freeBytes(qBuf);
      this._freeBytes(sBuf);
    }
  }

  commands(stateJson, commandQueryObj) {
    const queryJson = JSON.stringify(commandQueryObj);
    const sBuf = this._writeBytes(stateJson);
    const qBuf = this._writeBytes(queryJson);
    try {
      const cmdJson = this._callWithOut(
        (outPtr, cap) => this.exports.sift_commands(sBuf.ptr, sBuf.len, qBuf.ptr, qBuf.len, outPtr, cap),
        32768,
      );
      return JSON.parse(cmdJson);
    } finally {
      this._freeBytes(qBuf);
      this._freeBytes(sBuf);
    }
  }
}
