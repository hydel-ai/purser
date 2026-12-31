import pg from "pg";
const { Pool } = pg;

const PG_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS scope_locks (
    scope_key TEXT PRIMARY KEY
  );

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
    granted_minor BIGINT NOT NULL,
    checkpointed_minor BIGINT NOT NULL DEFAULT 0,
    actual_minor BIGINT,
    overage_minor BIGINT DEFAULT 0,
    asset TEXT NOT NULL,
    scale INTEGER NOT NULL,
    fx_rate_num BIGINT NOT NULL DEFAULT 1,
    fx_rate_den BIGINT NOT NULL DEFAULT 1,
    status TEXT NOT NULL,
    created_at_ms BIGINT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    allowance_expires_at_ms BIGINT,
    updated_at_ms BIGINT NOT NULL,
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
    created_at_ms BIGINT NOT NULL,
    killed INTEGER NOT NULL DEFAULT 0,
    killed_at_ms BIGINT,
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
    actual_minor BIGINT NOT NULL,
    asset TEXT NOT NULL,
    scale INTEGER NOT NULL,
    created_at_ms BIGINT NOT NULL,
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
    amount_minor BIGINT NOT NULL,
    asset TEXT NOT NULL,
    scale INTEGER NOT NULL,
    credit_status TEXT NOT NULL,
    reason TEXT,
    refund_ref TEXT,
    created_at_ms BIGINT NOT NULL,
    approved_at_ms BIGINT
  );
  CREATE INDEX IF NOT EXISTS idx_refunds_hold ON refunds(hold_id);
  CREATE INDEX IF NOT EXISTS idx_refunds_session ON refunds(root_session_id, credit_status);

  CREATE TABLE IF NOT EXISTS idempotency_keys (
    idempotency_key TEXT PRIMARY KEY,
    endpoint TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    created_at_ms BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS balances (
    balance_id TEXT PRIMARY KEY,
    session_id TEXT,
    rail TEXT,
    balance_minor BIGINT NOT NULL,
    burn_rate_minor_per_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
    low_threshold_minor BIGINT NOT NULL DEFAULT 0,
    low_runway_seconds INTEGER,
    updated_at_ms BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS alerts (
    alert_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    session_id TEXT,
    scope TEXT,
    payload_json TEXT NOT NULL,
    created_at_ms BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS receipts (
    authorizer_id TEXT NOT NULL,
    seq BIGINT NOT NULL,
    receipt_id TEXT UNIQUE NOT NULL,
    session_id TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL,
    body_json TEXT NOT NULL,
    PRIMARY KEY (authorizer_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_receipts_session ON receipts(session_id, seq);
`;

function toPgSql(sql) {
  // Translate SQLite ? placeholders & INSERT OR IGNORE / MAX(0, x) to Postgres SQL
  let i = 0;
  let out = sql
    .replace(/INSERT OR IGNORE INTO/gi, "INSERT INTO")
    .replace(/MAX\(0,\s*([^)]+)\)/gi, "GREATEST(0, $1)");
  if (/INSERT OR IGNORE INTO/i.test(sql) && !/ON CONFLICT/i.test(out)) {
    out = out.trimEnd() + " ON CONFLICT DO NOTHING";
  }
  return out.replace(/\?/g, () => "$" + (++i));
}

function normalizeRow(row) {
  if (!row) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "string" && /^-?\d+$/.test(v) && (k.endsWith("_minor") || k.endsWith("_ms") || k === "seq" || k === "held" || k === "committed" || k === "reported" || k === "refunded" || k === "total" || k === "fx_rate_num" || k === "fx_rate_den")) {
      out[k] = Number(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function assertSafeSchema(schema) {
  if (!schema) return null;
  if (!/^[a-z][a-z0-9_]{0,62}$/i.test(schema)) {
    throw new Error(`Invalid Postgres schema name: ${schema}`);
  }
  return schema;
}

export function createPostgresStorage({ databaseUrl, schema = null, max = 20 } = {}) {
  const safeSchema = assertSafeSchema(schema);
  const pool = new Pool({ connectionString: databaseUrl, max });
  if (safeSchema) {
    pool.on("connect", (client) => {
      client.query(`SET search_path TO ${safeSchema}`);
    });
  }
  let initialized = false;

  async function init() {
    if (initialized) return;
    if (safeSchema) {
      // Create schema on public search_path before ledger tables.
      const boot = await pool.connect();
      try {
        await boot.query("SET search_path TO public");
        await boot.query(`CREATE SCHEMA IF NOT EXISTS ${safeSchema}`);
        await boot.query(`SET search_path TO ${safeSchema}`);
        await boot.query(PG_SCHEMA_SQL);
      } finally {
        boot.release();
      }
    } else {
      await pool.query(PG_SCHEMA_SQL);
    }
    await pool.query("ALTER TABLE holds ADD COLUMN IF NOT EXISTS hold_token TEXT").catch(() => {});
    initialized = true;
  }

  function wrapClient(client) {
    return {
      async lockScopes(scopeKeys = []) {
        const uniq = [...new Set(scopeKeys.filter(Boolean))].sort();
        if (uniq.length === 0) return;
        for (const k of uniq) {
          await client.query("INSERT INTO scope_locks (scope_key) VALUES ($1) ON CONFLICT DO NOTHING", [k]);
        }
        await client.query(
          "SELECT scope_key FROM scope_locks WHERE scope_key = ANY($1::text[]) ORDER BY scope_key FOR UPDATE",
          [uniq]
        );
      },
      async get(sql, params = []) {
        const r = await client.query(toPgSql(sql), params);
        return normalizeRow(r.rows[0]);
      },
      async all(sql, params = []) {
        const r = await client.query(toPgSql(sql), params);
        return r.rows.map(normalizeRow);
      },
      async run(sql, params = []) {
        return client.query(toPgSql(sql), params);
      }
    };
  }

  return {
    kind: "postgres",
    pool,
    init,
    async transaction(fn) {
      if (!initialized) await init();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const res = await fn(wrapClient(client));
        await client.query("COMMIT");
        return res;
      } catch (err) {
        try { await client.query("ROLLBACK"); } catch {}
        throw err;
      } finally {
        client.release();
      }
    },
    async get(sql, params = []) {
      if (!initialized) await init();
      const r = await pool.query(toPgSql(sql), params);
      return normalizeRow(r.rows[0]);
    },
    async all(sql, params = []) {
      if (!initialized) await init();
      const r = await pool.query(toPgSql(sql), params);
      return r.rows.map(normalizeRow);
    },
    async run(sql, params = []) {
      if (!initialized) await init();
      return pool.query(toPgSql(sql), params);
    },
    async close() {
      await pool.end();
    }
  };
}
