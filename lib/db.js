import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

let dbAdapter = null;
let schemaReadyPromise = null;

async function createDatabaseAdapter() {
  const tursoUrl = (process.env.TURSO_DATABASE_URL || "").trim();
  const tursoToken = (process.env.TURSO_AUTH_TOKEN || "").trim();

  // 1. Production / Cloud Turso over stateless HTTP (`@libsql/client/web`)
  if (tursoUrl && /^(libsql|https?):\/\//i.test(tursoUrl)) {
    const { createClient } = await import("@libsql/client/web");
    const httpUrl = tursoUrl.replace(/^libsql:\/\//i, "https://");
    const client = createClient({ url: httpUrl, authToken: tursoToken || undefined });
    return {
      driver: "turso-http",
      execute: (sql, args = []) => client.execute({ sql, args }),
    };
  }

  // 2. Local SQLite file / memory (for `npm run dev` and automated tests)
  const localUrl = (process.env.WARDGATE_LOCAL_DB_URL || tursoUrl || "file:./.data/wardgate-local.db").trim();
  if (localUrl.startsWith("file:") && !localUrl.includes(":memory:")) {
    const filePath = localUrl.replace(/^file:/, "");
    fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  }

  try {
    const { createClient } = await import("@libsql/client");
    const client = createClient({ url: localUrl });
    return {
      driver: "libsql-local",
      execute: (sql, args = []) => client.execute({ sql, args }),
    };
  } catch {
    // Built-in Node.js 22.5+ / 24+ SQLite fallback if native @libsql binary is absent
    const { DatabaseSync } = await import("node:sqlite");
    const target = localUrl === ":memory:" ? ":memory:" : localUrl.replace(/^file:/, "");
    const sqlite = new DatabaseSync(target);
    return {
      driver: "node-sqlite",
      execute: async (sql, args = []) => {
        const trimmed = sql.trim();
        const stmt = sqlite.prepare(trimmed);
        if (/^(SELECT|PRAGMA)/i.test(trimmed)) {
          const rows = stmt.all(...args);
          return { rows, rowsAffected: 0 };
        }
        const res = stmt.run(...args);
        return { rows: [], rowsAffected: Number(res.changes || 0) };
      },
    };
  }
}

export async function getDb() {
  if (!dbAdapter) {
    dbAdapter = await createDatabaseAdapter();
  }
  if (!schemaReadyPromise) {
    schemaReadyPromise = initializeSchema(dbAdapter);
  }
  await schemaReadyPromise;
  return dbAdapter;
}

export function resetDbForTests() {
  dbAdapter = null;
  schemaReadyPromise = null;
}

async function initializeSchema(db) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS user_vaults (
      vault_address TEXT PRIMARY KEY,
      owner_address TEXT NOT NULL,
      vault_index INTEGER NOT NULL DEFAULT 0,
      label TEXT,
      created_tx_hash TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_user_vaults_owner ON user_vaults(owner_address)`,
    `CREATE TABLE IF NOT EXISTS siwe_nonces (
      nonce TEXT PRIMARY KEY,
      address TEXT,
      expires_at INTEGER NOT NULL,
      consumed INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS agent_connections (
      id TEXT PRIMARY KEY,
      owner_address TEXT NOT NULL,
      vault_address TEXT NOT NULL,
      session_key_address TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      custody_mode TEXT NOT NULL DEFAULT 'envelope',
      token_hash TEXT UNIQUE NOT NULL,
      token_prefix TEXT NOT NULL,
      ciphertext TEXT,
      iv TEXT,
      auth_tag TEXT,
      salt TEXT,
      scopes_json TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_agents_owner_vault ON agent_connections(owner_address, vault_address)`,
    `CREATE INDEX IF NOT EXISTS idx_agents_token_hash ON agent_connections(token_hash)`,
    `CREATE TABLE IF NOT EXISTS payment_activities (
      id TEXT PRIMARY KEY,
      vault_address TEXT NOT NULL,
      owner_address TEXT NOT NULL,
      session_key_address TEXT,
      agent_id TEXT,
      agent_name TEXT,
      q_id TEXT,
      task_id TEXT NOT NULL,
      tx_hash TEXT,
      recipient TEXT NOT NULL,
      amount_units TEXT NOT NULL,
      status TEXT NOT NULL,
      mode_at_creation TEXT,
      quarantine_reason TEXT,
      x402_url TEXT,
      agent_reason TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolve_tx_hash TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_activities_vault_time ON payment_activities(vault_address, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_activities_vault_task ON payment_activities(vault_address, task_id)`,
    `CREATE TABLE IF NOT EXISTS consumed_x402_proofs (
      proof_key TEXT PRIMARY KEY,
      tx_hash TEXT NOT NULL,
      resource TEXT NOT NULL,
      vault_address TEXT NOT NULL,
      recipient TEXT NOT NULL,
      amount_units TEXT NOT NULL,
      task_id TEXT,
      consumed_at INTEGER NOT NULL
    )`,
  ];

  for (const sql of statements) {
    await db.execute(sql);
  }
}

// ============================================================
// 1. SIWE Single-Use Nonces
// ============================================================
export async function issueSiweNonce(address = null) {
  const db = await getDb();
  const nonce = crypto.randomBytes(16).toString("hex");
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + 300; // 5 minutes

  // Opportunistically prune expired nonces older than 1 hour
  await db.execute(`DELETE FROM siwe_nonces WHERE expires_at < ?`, [nowSec - 3600]);
  await db.execute(
    `INSERT INTO siwe_nonces (nonce, address, expires_at, consumed) VALUES (?, ?, ?, 0)`,
    [nonce, address ? String(address).toLowerCase() : null, expiresAt]
  );
  return { nonce, expiresAt };
}

export async function consumeSiweNonce(nonce) {
  const db = await getDb();
  const nowSec = Math.floor(Date.now() / 1000);
  const res = await db.execute(
    `UPDATE siwe_nonces SET consumed = 1 WHERE nonce = ? AND consumed = 0 AND expires_at >= ?`,
    [String(nonce || ""), nowSec]
  );
  return Number(res.rowsAffected || 0) === 1;
}

// ============================================================
// 2. Multi-User Vault Directory Cache
// ============================================================
export async function upsertUserVault({
  vaultAddress,
  ownerAddress,
  vaultIndex = 0,
  label = "Primary Vault",
  createdTxHash = null,
}) {
  const db = await getDb();
  const nowMs = Date.now();
  await db.execute(
    `INSERT INTO user_vaults (vault_address, owner_address, vault_index, label, created_tx_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(vault_address) DO UPDATE SET
       owner_address = excluded.owner_address,
       label = COALESCE(excluded.label, user_vaults.label),
       created_tx_hash = COALESCE(excluded.created_tx_hash, user_vaults.created_tx_hash)`,
    [
      vaultAddress.toLowerCase(),
      ownerAddress.toLowerCase(),
      Number(vaultIndex),
      label,
      createdTxHash,
      nowMs,
    ]
  );
}

export async function listUserVaultsFromDb(ownerAddress) {
  const db = await getDb();
  const res = await db.execute(
    `SELECT vault_address, owner_address, vault_index, label, created_tx_hash, created_at
     FROM user_vaults WHERE owner_address = ? ORDER BY vault_index ASC`,
    [ownerAddress.toLowerCase()]
  );
  return res.rows || [];
}

// ============================================================
// 3. Agent MCP Connections (Split-Secret Envelope Store)
// ============================================================
export async function createAgentConnection({
  ownerAddress,
  vaultAddress,
  sessionKeyAddress,
  agentName,
  custodyMode = "envelope",
  tokenHash,
  tokenPrefix,
  envelope = null,
  scopes = ["vault:read", "payment:request", "x402:fetch"],
  expiresAt,
}) {
  const db = await getDb();
  const id = `agt_${crypto.randomBytes(10).toString("hex")}`;
  const nowMs = Date.now();

  await db.execute(
    `INSERT INTO agent_connections (
      id, owner_address, vault_address, session_key_address, agent_name, custody_mode,
      token_hash, token_prefix, ciphertext, iv, auth_tag, salt, scopes_json, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      ownerAddress.toLowerCase(),
      vaultAddress.toLowerCase(),
      sessionKeyAddress.toLowerCase(),
      String(agentName || "AI Agent").slice(0, 80),
      custodyMode,
      tokenHash,
      tokenPrefix,
      envelope?.ciphertext || null,
      envelope?.iv || null,
      envelope?.authTag || null,
      envelope?.salt || null,
      JSON.stringify(scopes),
      Number(expiresAt),
      nowMs,
    ]
  );

  return { id, createdAt: nowMs };
}

export async function listAgentConnections(ownerAddress, vaultAddress = null) {
  const db = await getDb();
  const params = [ownerAddress.toLowerCase()];
  let sql = `SELECT id, owner_address, vault_address, session_key_address, agent_name, custody_mode,
                    token_prefix, scopes_json, expires_at, revoked_at, last_used_at, created_at
             FROM agent_connections WHERE owner_address = ?`;
  if (vaultAddress) {
    sql += ` AND vault_address = ?`;
    params.push(vaultAddress.toLowerCase());
  }
  sql += ` ORDER BY created_at DESC`;
  const res = await db.execute(sql, params);
  return (res.rows || []).map((r) => ({
    id: r.id,
    ownerAddress: r.owner_address,
    vaultAddress: r.vault_address,
    sessionKeyAddress: r.session_key_address,
    agentName: r.agent_name,
    custodyMode: r.custody_mode,
    tokenPrefix: r.token_prefix,
    scopes: JSON.parse(r.scopes_json || "[]"),
    expiresAt: Number(r.expires_at),
    revokedAt: r.revoked_at ? Number(r.revoked_at) : null,
    lastUsedAt: r.last_used_at ? Number(r.last_used_at) : null,
    createdAt: Number(r.created_at),
  }));
}

export async function findActiveAgentByTokenHash(tokenHash) {
  const db = await getDb();
  const nowSec = Math.floor(Date.now() / 1000);
  const res = await db.execute(
    `SELECT * FROM agent_connections
     WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1`,
    [tokenHash, nowSec]
  );
  const row = res.rows?.[0];
  if (!row) return null;
  return {
    id: row.id,
    ownerAddress: row.owner_address,
    vaultAddress: row.vault_address,
    sessionKeyAddress: row.session_key_address,
    agentName: row.agent_name,
    custodyMode: row.custody_mode,
    tokenPrefix: row.token_prefix,
    envelope: row.ciphertext
      ? {
          ciphertext: row.ciphertext,
          iv: row.iv,
          authTag: row.auth_tag,
          salt: row.salt,
        }
      : null,
    scopes: JSON.parse(row.scopes_json || "[]"),
    expiresAt: Number(row.expires_at),
  };
}

export async function touchAgentLastUsed(id) {
  const db = await getDb();
  await db.execute(`UPDATE agent_connections SET last_used_at = ? WHERE id = ?`, [Date.now(), id]);
}

export async function revokeAgentConnectionInDb(id, ownerAddress) {
  const db = await getDb();
  const res = await db.execute(
    `UPDATE agent_connections
     SET revoked_at = ?, ciphertext = NULL, iv = NULL, auth_tag = NULL, salt = NULL
     WHERE id = ? AND owner_address = ? AND revoked_at IS NULL`,
    [Date.now(), id, ownerAddress.toLowerCase()]
  );
  return Number(res.rowsAffected || 0) > 0;
}

// ============================================================
// 4. Isolated Per-Vault Payment & Quarantine Activity Store
// ============================================================
export async function recordPaymentActivity({
  vaultAddress,
  ownerAddress,
  sessionKeyAddress = null,
  agentId = null,
  agentName = null,
  qId = null,
  taskId,
  txHash = null,
  recipient,
  amountUnits,
  status,
  modeAtCreation = null,
  quarantineReason = null,
  x402Url = null,
  agentReason = null,
}) {
  const db = await getDb();
  const id = `pay_${crypto.randomBytes(10).toString("hex")}`;
  const nowMs = Date.now();

  await db.execute(
    `INSERT INTO payment_activities (
      id, vault_address, owner_address, session_key_address, agent_id, agent_name,
      q_id, task_id, tx_hash, recipient, amount_units, status, mode_at_creation,
      quarantine_reason, x402_url, agent_reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      vaultAddress.toLowerCase(),
      ownerAddress.toLowerCase(),
      sessionKeyAddress ? sessionKeyAddress.toLowerCase() : null,
      agentId,
      agentName,
      qId !== null && qId !== undefined ? String(qId) : null,
      String(taskId),
      txHash,
      recipient.toLowerCase(),
      String(amountUnits),
      status,
      modeAtCreation,
      quarantineReason,
      x402Url,
      agentReason ? String(agentReason).slice(0, 500) : null,
      nowMs,
    ]
  );
  return id;
}

export async function markQuarantineActivityResolved({ vaultAddress, qId, status, resolveTxHash = null }) {
  const db = await getDb();
  await db.execute(
    `UPDATE payment_activities
     SET status = ?, resolved_at = ?, resolve_tx_hash = COALESCE(?, resolve_tx_hash)
     WHERE vault_address = ? AND q_id = ?`,
    [status, Date.now(), resolveTxHash, vaultAddress.toLowerCase(), String(qId)]
  );
}

export async function listPaymentActivities(vaultAddress, limit = 50) {
  const db = await getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const res = await db.execute(
    `SELECT * FROM payment_activities WHERE vault_address = ? ORDER BY created_at DESC LIMIT ?`,
    [vaultAddress.toLowerCase(), safeLimit]
  );
  return (res.rows || []).map((r) => ({
    id: r.id,
    vaultAddress: r.vault_address,
    ownerAddress: r.owner_address,
    sessionKeyAddress: r.session_key_address,
    agentId: r.agent_id,
    agentName: r.agent_name,
    qId: r.q_id,
    taskId: r.task_id,
    txHash: r.tx_hash,
    recipient: r.recipient,
    amountUnits: r.amount_units,
    status: r.status,
    modeAtCreation: r.mode_at_creation,
    quarantineReason: r.quarantine_reason,
    x402Url: r.x402_url,
    agentReason: r.agent_reason,
    createdAt: Number(r.created_at),
    resolvedAt: r.resolved_at ? Number(r.resolved_at) : null,
    resolveTxHash: r.resolve_tx_hash || null,
  }));
}

export async function getActivityByQuarantineId(vaultAddress, qId) {
  const db = await getDb();
  const res = await db.execute(
    `SELECT * FROM payment_activities WHERE vault_address = ? AND q_id = ? ORDER BY created_at DESC LIMIT 1`,
    [vaultAddress.toLowerCase(), String(qId)]
  );
  return res.rows?.[0] || null;
}

// ============================================================
// 5. Atomic x402 Proof Anti-Replay Store
// ============================================================
export async function tryConsumeX402Proof({
  txHash,
  logIndex = 0,
  resource,
  vaultAddress,
  recipient,
  amountUnits,
  taskId = null,
}) {
  const db = await getDb();
  const proofKey = `${txHash.toLowerCase()}:${Number(logIndex)}:${resource}`;
  try {
    await db.execute(
      `INSERT INTO consumed_x402_proofs (
        proof_key, tx_hash, resource, vault_address, recipient, amount_units, task_id, consumed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        proofKey,
        txHash.toLowerCase(),
        resource,
        vaultAddress.toLowerCase(),
        recipient.toLowerCase(),
        String(amountUnits),
        taskId,
        Date.now(),
      ]
    );
    return { consumed: true, replay: false };
  } catch (err) {
    if (/UNIQUE|PRIMARY KEY|constraint/i.test(String(err.message || err))) {
      return { consumed: false, replay: true };
    }
    throw err;
  }
}
