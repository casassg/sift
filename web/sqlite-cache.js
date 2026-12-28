/**
 * Sift Local SQLite Cache (sql.js WebAssembly + IndexedDB Persistence).
 *
 * Stores the full mailbox locally inside the user's browser using real SQLite
 * tables (`app_meta`, `threads`, `messages`, `stack_rules`), persisted as a
 * binary SQLite database in IndexedDB. Works 100% client-side on GitHub Pages
 * without requiring COOP/COEP headers, with automatic localStorage fallback.
 */

const IDB_NAME = 'sift_sqlite_store_v1';
const IDB_STORE = 'databases';
const IDB_KEY = 'mailbox.sqlite';
const FALLBACK_KEY = 'sift_blood_state_v5';

function openIdb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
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
    const store = tx.objectStore(IDB_STORE);
    const req = store.get(IDB_KEY);
    req.onsuccess = () => resolve(req.result ? new Uint8Array(req.result) : null);
    req.onerror = () => reject(req.error || new Error('Failed reading SQLite blob'));
  });
}

async function writeIdbBytes(bytes) {
  const idb = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = idb.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    store.put(bytes, IDB_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed writing SQLite blob'));
  });
}

function loadSqlJsScript() {
  if (typeof window.initSqlJs === 'function') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-sift-sqljs]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Failed loading sql.js')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = './vendor/sql-wasm.js';
    script.async = true;
    script.dataset.siftSqljs = '1';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Could not load ./vendor/sql-wasm.js'));
    document.head.appendChild(script);
  });
}

export class SqliteMailboxCache {
  constructor() {
    this.db = null;
    this.mode = 'localStorage';
    this.lastByteSize = 0;
    this._persistChain = Promise.resolve();
  }

  async init() {
    try {
      await loadSqlJsScript();
      const SQL = await window.initSqlJs({
        locateFile: () => './vendor/sql-wasm.wasm',
      });
      let savedBytes = null;
      try {
        savedBytes = await readIdbBytes();
      } catch {
        savedBytes = null;
      }
      this.db = savedBytes && savedBytes.byteLength > 0
        ? new SQL.Database(savedBytes)
        : new SQL.Database();
      this.ensureSchema();
      this.lastByteSize = savedBytes ? savedBytes.byteLength : 0;
      this.mode = 'SQLite WASM + IndexedDB';
    } catch (err) {
      console.warn('Sift SQLite cache unavailable, using localStorage fallback:', err);
      this.db = null;
      this.mode = 'localStorage fallback';
    }
    return this.mode;
  }

  ensureSchema() {
    if (!this.db) return;
    this.db.run(`
      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        sender_email TEXT NOT NULL,
        snippet TEXT NOT NULL,
        status TEXT NOT NULL,
        pinned INTEGER NOT NULL,
        unread INTEGER NOT NULL,
        waiting_on INTEGER NOT NULL,
        day_group TEXT NOT NULL,
        updated_ms INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_threads_status_updated ON threads(status, updated_ms DESC);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        from_email TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        body TEXT NOT NULL,
        is_me INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, timestamp_ms ASC);
      CREATE TABLE IF NOT EXISTS stack_rules (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);
  }

  loadStateJson() {
    if (this.db) {
      try {
        const res = this.db.exec("SELECT value FROM app_meta WHERE key = 'state_json' LIMIT 1");
        if (res.length > 0 && res[0].values.length > 0 && res[0].values[0][0]) {
          return String(res[0].values[0][0]);
        }
      } catch {
        // Fall through to localStorage
      }
    }
    try {
      return localStorage.getItem(FALLBACK_KEY);
    } catch {
      return null;
    }
  }

  saveState(stateObj, stateJson) {
    // Always keep lightweight fallback mirror only if SQLite is unavailable
    if (!this.db) {
      try { localStorage.setItem(FALLBACK_KEY, stateJson); } catch {}
      return;
    }

    try {
      this.db.run('BEGIN TRANSACTION');
      const upsertMeta = this.db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)');
      upsertMeta.run(['state_json', stateJson]);
      upsertMeta.run(['account_email', String(stateObj?.account_email || '')]);
      upsertMeta.run(['gmail_connected', stateObj?.gmail_connected ? '1' : '0']);
      upsertMeta.run(['cleared_today', String(stateObj?.cleared_today || 0)]);
      upsertMeta.run(['updated_at', String(Date.now())]);
      upsertMeta.free();

      this.db.run('DELETE FROM threads');
      this.db.run('DELETE FROM messages');
      const insThread = this.db.prepare(`
        INSERT INTO threads (
          id, subject, sender_name, sender_email, snippet, status,
          pinned, unread, waiting_on, day_group, updated_ms, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insMsg = this.db.prepare(`
        INSERT OR REPLACE INTO messages (id, thread_id, from_email, timestamp_ms, body, is_me)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      for (const t of stateObj?.threads || []) {
        insThread.run([
          t.id,
          t.subject || '',
          t.sender_name || '',
          t.sender_email || '',
          t.snippet || '',
          t.status || 'inbox',
          t.pinned ? 1 : 0,
          t.unread ? 1 : 0,
          t.waiting_on ? 1 : 0,
          t.day_group || 'Today',
          Number(t.updated_ms || 0),
          JSON.stringify(t),
        ]);
        for (const m of t.messages || []) {
          insMsg.run([
            m.id,
            t.id,
            m.from_email || '',
            Number(m.timestamp_ms || 0),
            m.body || '',
            m.is_me ? 1 : 0,
          ]);
        }
      }
      insThread.free();
      insMsg.free();

      this.db.run('DELETE FROM stack_rules');
      const insRule = this.db.prepare(`
        INSERT INTO stack_rules (id, kind, name, enabled, payload_json)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const r of stateObj?.stack_rules || []) {
        insRule.run([
          r.id,
          r.kind || 'custom',
          r.name || '',
          r.enabled ? 1 : 0,
          JSON.stringify(r),
        ]);
      }
      insRule.free();
      this.db.run('COMMIT');

      const bytes = this.db.export();
      this.lastByteSize = bytes.byteLength;
      this._persistChain = this._persistChain
        .then(() => writeIdbBytes(bytes))
        .catch(() => {
          try { localStorage.setItem(FALLBACK_KEY, stateJson); } catch {}
        });
    } catch (err) {
      try { this.db.run('ROLLBACK'); } catch {}
      console.warn('SQLite save failed, falling back to localStorage:', err);
      try { localStorage.setItem(FALLBACK_KEY, stateJson); } catch {}
    }
  }

  loadPrefs() {
    if (!this.db) return null;
    try {
      const res = this.db.exec("SELECT value FROM app_meta WHERE key = 'user_prefs' LIMIT 1");
      if (res.length > 0 && res[0].values.length > 0 && res[0].values[0][0]) {
        return JSON.parse(String(res[0].values[0][0]));
      }
    } catch {
      return null;
    }
    return null;
  }

  savePrefs(prefs) {
    if (!this.db) return;
    try {
      const stmt = this.db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)');
      stmt.run(['user_prefs', JSON.stringify(prefs)]);
      stmt.free();
      const bytes = this.db.export();
      this.lastByteSize = bytes.byteLength;
      this._persistChain = this._persistChain
        .then(() => writeIdbBytes(bytes))
        .catch(() => {});
    } catch (err) {
      console.warn('SQLite prefs save skipped:', err);
    }
  }

  getStats() {
    if (!this.db) {
      return {
        engine: this.mode,
        threads: 0,
        messages: 0,
        rules: 0,
        sizeKb: 0,
      };
    }
    const scalar = (sql) => {
      try {
        const r = this.db.exec(sql);
        return r.length && r[0].values.length ? Number(r[0].values[0][0]) : 0;
      } catch {
        return 0;
      }
    };
    return {
      engine: this.mode,
      threads: scalar('SELECT COUNT(*) FROM threads'),
      messages: scalar('SELECT COUNT(*) FROM messages'),
      rules: scalar('SELECT COUNT(*) FROM stack_rules'),
      sizeKb: Math.max(1, Math.round(this.lastByteSize / 1024)),
    };
  }
}
