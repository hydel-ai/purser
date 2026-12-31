import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS holds (
    hold_id TEXT PRIMARY KEY,
    idempotency_key TEXT UNIQUE NOT NULL,
    action_hash TEXT NOT NULL,
    session_id TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    rail TEXT NOT NULL,
    payee TEXT,
    action_kind TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'work',
    granted_minor INTEGER NOT NULL,
    checkpointed_minor INTEGER NOT NULL DEFAULT 0,
    actual_minor INTEGER,
    overage_minor INTEGER DEFAULT 0,
    asset TEXT NOT NULL,
    scale INTEGER NOT NULL,
    fx_rate_num INTEGER NOT NULL DEFAULT 1,
    fx_rate_den INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    allowance_expires_at_ms INTEGER,
    updated_at_ms INTEGER NOT NULL,
    settlement_ref TEXT,
    delivery TEXT,
    response_json TEXT NOT NULL,
    hold_token TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_holds_status_exp ON holds(status, expires_at_ms);
  CREATE INDEX IF NOT EXISTS idx_holds_session ON holds(root_session_id, status);
  CREATE INDEX IF NOT EXISTS idx_holds_agent ON holds(agent_id, created_at_ms);
  CREATE INDEX IF NOT EXISTS idx_holds_principal ON holds(principal_id, created_at_ms);
  CREATE INDEX IF NOT EXISTS idx_holds_settlement ON holds(settlement_ref);

  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    root_session_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    killed INTEGER NOT NULL DEFAULT 0,
    killed_at_ms INTEGER,
    kill_reason TEXT
  );

  CREATE TABLE IF NOT EXISTS reports (
    report_id TEXT PRIMARY KEY,
    idempotency_key TEXT UNIQUE NOT NULL,
    payload_hash TEXT NOT NULL,
    session_id TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    rail TEXT NOT NULL,
    payee TEXT,
    actual_minor INTEGER NOT NULL,
    asset TEXT NOT NULL,
    scale INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    settlement_ref TEXT,
    delivery TEXT,
    response_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS refunds (
    refund_id TEXT PRIMARY KEY,
    idempotency_key TEXT UNIQUE NOT NULL,
    hold_id TEXT NOT NULL,
    settlement_ref TEXT,
    session_id TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    rail TEXT NOT NULL,
    amount_minor INTEGER NOT NULL,
    asset TEXT NOT NULL,
    scale INTEGER NOT NULL,
    credit_status TEXT NOT NULL,
    reason TEXT,
    refund_ref TEXT,
    created_at_ms INTEGER NOT NULL,
    approved_at_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_refunds_hold ON refunds(hold_id);
  CREATE INDEX IF NOT EXISTS idx_refunds_session ON refunds(root_session_id, credit_status);

  CREATE TABLE IF NOT EXISTS idempotency_keys (
    idempotency_key TEXT PRIMARY KEY,
    endpoint TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS balances (
    balance_id TEXT PRIMARY KEY,
    session_id TEXT,
    rail TEXT,
    balance_minor INTEGER NOT NULL,
    burn_rate_minor_per_sec REAL NOT NULL DEFAULT 0,
    low_threshold_minor INTEGER NOT NULL DEFAULT 0,
    low_runway_seconds INTEGER,
    updated_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS alerts (
    alert_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    session_id TEXT,
    scope TEXT,
    payload_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS receipts (
    authorizer_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    receipt_id TEXT UNIQUE NOT NULL,
    session_id TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL,
    body_json TEXT NOT NULL,
    PRIMARY KEY (authorizer_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_receipts_session ON receipts(session_id, seq);
`;

export function createSqliteStorage({ dbPath = ":memory:" } = {}) {
  const db = new DatabaseSync(dbPath);
  // Normative durability: WAL + synchronous=FULL guarantees fsync before commit returns.
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  try {
    db.exec("ALTER TABLE holds ADD COLUMN hold_token TEXT");
  } catch {
    /* already present */
  }

  const txApi = {
    async lockScopes() {
      // Single-writer serialization is already enforced by BEGIN IMMEDIATE.
    },
    async get(sql, params = []) {
      return db.prepare(sql).get(...params);
    },
    async all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      return db.prepare(sql).run(...params);
    }
  };

  return {
    kind: "sqlite",
    db,
    async init() {},
    async transaction(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = await fn(txApi);
        db.exec("COMMIT");
        return res;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    },
    get: txApi.get,
    all: txApi.all,
    run: txApi.run,
    async close() {
      db.close();
    }
  };
}
