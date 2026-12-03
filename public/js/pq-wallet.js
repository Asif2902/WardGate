import {
  DEFAULT_TREE_HEIGHT,
  bytesToHex,
  generateWotsMerkleTree,
  hexToBytes,
  rebuildMerkleLayersFromLeaves,
  signDigestAtLeaf,
  verifyWotsMerkleProofJS,
} from "./wots-merkle.js";

const DB_NAME = "wardgate_pq_vault_v1";
const STORE_TREES = "pq_trees";
const DB_VERSION = 1;
const PBKDF2_ITERATIONS = 210_000;

const _memoryFallback = new Map();
const _vaultLocks = new Map();

export class PQKeyMissingError extends Error {
  constructor(vaultAddress, pqRoot) {
    super(
      `Post-quantum WOTS+ key for vault ${vaultAddress.slice(0, 8)}… (root ${pqRoot.slice(0, 10)}…) is not present on this device. Import your encrypted PQ key backup to authorize fund movements or limit increases.`
    );
    this.name = "PQKeyMissingError";
    this.code = "PQ_KEY_MISSING";
    this.vaultAddress = vaultAddress;
    this.pqRoot = pqRoot;
  }
}

function makeRecordId(chainId, contractAddress, pqRoot) {
  return `${Number(chainId)}:${String(contractAddress).toLowerCase()}:${String(pqRoot).toLowerCase()}`;
}

function makeVaultScope(chainId, contractAddress) {
  return `${Number(chainId)}:${String(contractAddress).toLowerCase()}`;
}

async function withVaultLock(scopeKey, fn) {
  const prev = _vaultLocks.get(scopeKey) || Promise.resolve();
  let release;
  const gate = new Promise((res) => {
    release = res;
  });
  _vaultLocks.set(scopeKey, prev.then(() => gate));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (_vaultLocks.get(scopeKey) === gate) {
      _vaultLocks.delete(scopeKey);
    }
  }
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_TREES)) {
        const store = db.createObjectStore(STORE_TREES, { keyPath: "id" });
        store.createIndex("by_vault", "vaultScope", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function putTreeRecord(record) {
  _memoryFallback.set(record.id, structuredClone(record));
  const db = await openDb().catch(() => null);
  if (!db) return;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_TREES, "readwrite");
    tx.objectStore(STORE_TREES).put(record);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error);
    };
  });
}

async function getTreeRecord(id) {
  const db = await openDb().catch(() => null);
  if (!db) {
    const mem = _memoryFallback.get(id);
    return mem ? structuredClone(mem) : null;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_TREES, "readonly");
    const req = tx.objectStore(STORE_TREES).get(id);
    req.onsuccess = () => {
      db.close();
      const val = req.result || _memoryFallback.get(id) || null;
      resolve(val ? structuredClone(val) : null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

async function listRecordsByVault(chainId, contractAddress) {
  const scope = makeVaultScope(chainId, contractAddress);
  const db = await openDb().catch(() => null);
  if (!db) {
    return Array.from(_memoryFallback.values())
      .filter((r) => r.vaultScope === scope)
      .map((r) => structuredClone(r));
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_TREES, "readonly");
    const idx = tx.objectStore(STORE_TREES).index("by_vault");
    const req = idx.getAll(scope);
    req.onsuccess = () => {
      db.close();
      resolve(Array.isArray(req.result) ? req.result : []);
    };
    req.onerror = () => {
      db.close();
      reject(req.error);
    };
  });
}

/**
 * Generate and persist a brand-new device-local WOTS+/Merkle tree bound to `(chainId, predictedOrActiveVaultAddress)`.
 * Secret seed NEVER leaves this browser device.
 */
export async function createLocalVaultPQTree({
  chainId,
  vaultAddress,
  ownerAddress,
  height = DEFAULT_TREE_HEIGHT,
  generation = 0,
}) {
  const tree = generateWotsMerkleTree({ height, generation });
  const id = makeRecordId(chainId, vaultAddress, tree.pqRoot);
  const record = {
    id,
    vaultScope: makeVaultScope(chainId, vaultAddress),
    chainId: Number(chainId),
    vaultAddress,
    ownerAddress: ownerAddress || "",
    pqRoot: tree.pqRoot,
    pubSeed: tree.pubSeed,
    secretSeed: tree.secretSeed,
    height: tree.height,
    leafCount: tree.leafCount,
    generation: tree.generation,
    leavesHex: tree.leavesHex,
    nextLeafIndex: 0,
    boundDigests: {},
    createdAt: Date.now(),
  };
  await putTreeRecord(record);
  return {
    pqRoot: record.pqRoot,
    pubSeed: record.pubSeed,
    height: record.height,
    leafCount: record.leafCount,
    remainingLeaves: record.leafCount,
    nextLeafIndex: 0,
  };
}

/**
 * Inspect whether this browser holds the local WOTS+/Merkle key matching the vault's active `onChainRoot`,
 * and synchronize `nextLeafIndex` forward against on-chain `_usedPQLeaves` bitmap.
 */
export async function getLocalVaultPQStatus({ chainId, vaultAddress, onChainRoot, vaultReadContract = null }) {
  if (!vaultAddress || !onChainRoot || /^0x0+$/.test(onChainRoot)) {
    return {
      hasLocalKey: false,
      pqRoot: onChainRoot || null,
      height: 0,
      leafCount: 0,
      nextLeafIndex: 0,
      remainingLeaves: 0,
    };
  }
  const id = makeRecordId(chainId, vaultAddress, onChainRoot);
  const record = await getTreeRecord(id);
  if (!record) {
    return {
      hasLocalKey: false,
      pqRoot: onChainRoot,
      height: 0,
      leafCount: 0,
      nextLeafIndex: 0,
      remainingLeaves: 0,
    };
  }

  let nextIdx = Number(record.nextLeafIndex || 0);
  if (vaultReadContract && nextIdx < record.leafCount) {
    while (nextIdx < record.leafCount) {
      const used = await vaultReadContract.isPQLeafUsed(onChainRoot, nextIdx).catch(() => false);
      if (!used) break;
      nextIdx++;
    }
    if (nextIdx !== record.nextLeafIndex) {
      record.nextLeafIndex = nextIdx;
      await putTreeRecord(record);
    }
  }

  return {
    hasLocalKey: true,
    pqRoot: record.pqRoot,
    pubSeed: record.pubSeed,
    height: record.height,
    leafCount: record.leafCount,
    nextLeafIndex: nextIdx,
    remainingLeaves: Math.max(0, record.leafCount - nextIdx),
    generation: record.generation || 0,
  };
}

/**
 * Reserve a fresh one-time WOTS+ leaf BEFORE signing, persist the digest binding atomically in IndexedDB,
 * and return the packed post-quantum proof for a pre-deployment `createVaultWithSession` (`nonce = 0`).
 */
export async function signInitialVaultSessionPQ({
  ethers,
  chainId,
  predictedVaultAddress,
  pqRoot,
  sessionCfg,
}) {
  const scopeKey = makeVaultScope(chainId, predictedVaultAddress);
  return withVaultLock(scopeKey, async () => {
    const id = makeRecordId(chainId, predictedVaultAddress, pqRoot);
    const record = await getTreeRecord(id);
    if (!record) {
      throw new PQKeyMissingError(predictedVaultAddress, pqRoot);
    }

    const coder = ethers.AbiCoder.defaultAbiCoder();
    const domainTag = ethers.id("WardGateVaultV2.WOTS_MERKLE.v1");
    const actionTag = ethers.id("CONFIGURE_SESSION");
    const paramsHash = hashSessionConfigParams(ethers, sessionCfg);
    const digest = ethers
      .keccak256(
        coder.encode(
          ["bytes32", "uint256", "address", "bytes32", "bytes32", "uint256"],
          [
            domainTag,
            BigInt(chainId),
            ethers.getAddress(predictedVaultAddress),
            actionTag,
            paramsHash,
            0n,
          ]
        )
      )
      .toLowerCase();

    return _reserveLeafAndSign(record, digest, null);
  });
}

export function hashSessionConfigParams(ethers, cfg) {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  return ethers.keccak256(
    coder.encode(
      [
        "address",
        "uint64",
        "uint64",
        "uint8",
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "bool",
        "bool",
      ],
      [
        ethers.getAddress(cfg.sessionKey),
        BigInt(cfg.expiresAt),
        BigInt(cfg.cooldownSeconds),
        Number(cfg.minReputationScore),
        BigInt(cfg.maxPerTx),
        BigInt(cfg.autoApproveMaxTx),
        BigInt(cfg.dailyCap),
        BigInt(cfg.weeklyCap),
        BigInt(cfg.monthlyCap),
        Boolean(cfg.allowlistOnly),
        Boolean(cfg.requirePreApprovedIntent),
      ]
    )
  );
}

export const VAULT_PQ_ACTIONS = {
  WITHDRAW: "WITHDRAW",
  CONFIGURE_SESSION: "CONFIGURE_SESSION",
  SET_PAYMENT_MODE: "SET_PAYMENT_MODE",
  SET_RECIPIENT_ALLOWLIST: "SET_RECIPIENT_ALLOWLIST",
  SET_RECIPIENT_DENYLIST: "SET_RECIPIENT_DENYLIST",
  APPROVE_INTENT: "APPROVE_INTENT",
  APPROVE_QUARANTINED: "APPROVE_QUARANTINED",
  SET_REPUTATION_REGISTRY: "SET_REPUTATION_REGISTRY",
  SET_PQ_VERIFIER: "SET_PQ_VERIFIER",
  SET_PQ_ROOT: "SET_PQ_ROOT",
  UPGRADE_VAULT: "UPGRADE_VAULT",
  TRANSFER_OWNERSHIP: "TRANSFER_OWNERSHIP",
  SUBMIT_VERIFIED_FEEDBACK: "SUBMIT_VERIFIED_FEEDBACK",
};

/**
 * Sign any PQ-protected action on a deployed `WardGateVaultV2`, atomically reserving a fresh one-time leaf
 * in IndexedDB BEFORE producing the signature so a leaf can NEVER sign two different messages.
 */
export async function signVaultPQAction({
  chainId,
  vaultAddress,
  vaultContract,
  actionTag,
  paramsHash,
}) {
  const scopeKey = makeVaultScope(chainId, vaultAddress);
  return withVaultLock(scopeKey, async () => {
    const [, onChainRoot, onChainNonce] = await vaultContract.getPQStatus();
    const id = makeRecordId(chainId, vaultAddress, onChainRoot);
    const record = await getTreeRecord(id);
    if (!record) {
      throw new PQKeyMissingError(vaultAddress, onChainRoot);
    }

    const digest = (await vaultContract.computePQDigest(actionTag, paramsHash, onChainNonce)).toLowerCase();
    return _reserveLeafAndSign(record, digest, async (candidateLeaf) =>
      vaultContract.isPQLeafUsed(onChainRoot, candidateLeaf)
    );
  });
}

async function _reserveLeafAndSign(record, normalizedDigest, isUsedOnChainFn) {
  let leafIndex = Number(record.nextLeafIndex || 0);
  record.boundDigests = record.boundDigests || {};

  while (leafIndex < record.leafCount) {
    const bound = record.boundDigests[leafIndex];
    if (bound) {
      if (bound !== normalizedDigest) {
        leafIndex++;
        continue;
      }
      // Never reuse even for retries if on-chain might have moved; advance strictly to a fresh leaf!
      leafIndex++;
      continue;
    }
    if (isUsedOnChainFn) {
      const usedOnChain = await isUsedOnChainFn(leafIndex);
      if (usedOnChain) {
        record.boundDigests[leafIndex] = "0xonchain_consumed";
        leafIndex++;
        continue;
      }
    }
    break;
  }

  if (leafIndex >= record.leafCount) {
    throw new Error(
      `All ${record.leafCount} one-time WOTS+ signatures in your current Merkle tree are used. Rotate to a fresh Post-Quantum Root first.`
    );
  }

  if (record.boundDigests[leafIndex] && record.boundDigests[leafIndex] !== normalizedDigest) {
    throw new Error(`WOTS+ one-time key reuse blocked on leaf #${leafIndex}.`);
  }

  // Persist leaf reservation BEFORE generating or returning the signature
  record.boundDigests[leafIndex] = normalizedDigest;
  record.nextLeafIndex = leafIndex + 1;
  await putTreeRecord(record);

  const rebuilt = rebuildMerkleLayersFromLeaves(record.leavesHex, record.pubSeed, record.height);
  const proof = signDigestAtLeaf(
    {
      height: record.height,
      secretSeed: record.secretSeed,
      pubSeed: record.pubSeed,
      leavesHex: record.leavesHex,
      layersHex: rebuilt.layersHex,
    },
    leafIndex,
    normalizedDigest
  );

  if (!verifyWotsMerkleProofJS(record.pqRoot, normalizedDigest, proof)) {
    throw new Error("Local WOTS+/Merkle self-verification failed; signature aborted.");
  }

  return {
    ...proof,
    pqRoot: record.pqRoot,
    remainingLeaves: Math.max(0, record.leafCount - record.nextLeafIndex),
  };
}

/**
 * Encrypt local PQ key record(s) for `vaultAddress` using WebCrypto PBKDF2-SHA256 + AES-256-GCM.
 * Stays 100% on the owner's device as a downloadable `.json` backup file.
 */
export async function exportEncryptedPQBackup({ chainId, vaultAddress, onChainRoot, passphrase }) {
  if (!passphrase || passphrase.length < 8) {
    throw new Error("Enter a backup passphrase of at least 8 characters.");
  }
  const records = onChainRoot
    ? [await getTreeRecord(makeRecordId(chainId, vaultAddress, onChainRoot))].filter(Boolean)
    : await listRecordsByVault(chainId, vaultAddress);

  if (records.length === 0) {
    throw new PQKeyMissingError(vaultAddress, onChainRoot || "0x0");
  }

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new TextEncoder();

  const baseKey = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );

  const plaintextPayload = JSON.stringify({
    schema: "wardgate.pq-wots-backup.v1",
    exportedAt: new Date().toISOString(),
    trees: records.map((r) => ({
      chainId: r.chainId,
      vaultAddress: r.vaultAddress,
      ownerAddress: r.ownerAddress,
      pqRoot: r.pqRoot,
      pubSeed: r.pubSeed,
      secretSeed: r.secretSeed,
      height: r.height,
      generation: r.generation || 0,
      nextLeafIndex: r.nextLeafIndex,
      boundDigests: r.boundDigests || {},
    })),
  });

  const ciphertextBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    enc.encode(plaintextPayload)
  );

  return JSON.stringify(
    {
      format: "wardgate-wots-merkle-encrypted-backup",
      version: 1,
      kdf: "PBKDF2-HMAC-SHA256",
      iterations: PBKDF2_ITERATIONS,
      cipher: "AES-256-GCM",
      chainId: Number(chainId),
      vaultAddress,
      pqRoots: records.map((r) => r.pqRoot),
      saltHex: bytesToHex(salt),
      ivHex: bytesToHex(iv),
      ciphertextHex: bytesToHex(new Uint8Array(ciphertextBuf)),
    },
    null,
    2
  );
}

/**
 * Decrypt and import an encrypted `.json` PQ backup locally on the owner's device,
 * preserving monotonic `nextLeafIndex` and `boundDigests` so used leaves are NEVER reused.
 */
export async function importEncryptedPQBackup(backupJsonText, passphrase) {
  if (!passphrase) {
    throw new Error("Enter the passphrase used when exporting your PQ backup.");
  }
  let parsed;
  try {
    parsed = JSON.parse(backupJsonText);
  } catch {
    throw new Error("Invalid backup JSON file.");
  }
  if (parsed?.format !== "wardgate-wots-merkle-encrypted-backup" || !parsed.ciphertextHex) {
    throw new Error("Unrecognized WardGate PQ backup format.");
  }

  const salt = hexToBytes(parsed.saltHex, 16);
  const iv = hexToBytes(parsed.ivHex, 12);
  const ciphertext = hexToBytes(parsed.ciphertextHex);
  const enc = new TextEncoder();
  const dec = new TextDecoder("utf-8", { fatal: true });

  const baseKey = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations: Number(parsed.iterations || PBKDF2_ITERATIONS),
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );

  let plaintextBytes;
  try {
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ciphertext);
    plaintextBytes = new Uint8Array(plainBuf);
  } catch {
    throw new Error("Incorrect backup passphrase or corrupted backup file.");
  }

  const inner = JSON.parse(dec.decode(plaintextBytes));
  if (!Array.isArray(inner?.trees) || inner.trees.length === 0) {
    throw new Error("Backup contains no WOTS+/Merkle trees.");
  }

  const importedRoots = [];
  for (const item of inner.trees) {
    const regenerated = generateWotsMerkleTree({
      secretSeed: item.secretSeed,
      pubSeed: item.pubSeed,
      height: Number(item.height),
      generation: Number(item.generation || 0),
    });
    if (regenerated.pqRoot.toLowerCase() !== String(item.pqRoot || "").toLowerCase()) {
      throw new Error("Backup integrity check failed: derived WOTS+/Merkle root did not match.");
    }

    const id = makeRecordId(item.chainId, item.vaultAddress, regenerated.pqRoot);
    const existing = await getTreeRecord(id);
    const mergedDigests = {
      ...(item.boundDigests || {}),
      ...(existing?.boundDigests || {}),
    };
    const safeNextLeaf = Math.max(
      Number(item.nextLeafIndex || 0),
      Number(existing?.nextLeafIndex || 0),
      ...Object.keys(mergedDigests).map((k) => Number(k) + 1),
      0
    );

    await putTreeRecord({
      id,
      vaultScope: makeVaultScope(item.chainId, item.vaultAddress),
      chainId: Number(item.chainId),
      vaultAddress: item.vaultAddress,
      ownerAddress: item.ownerAddress || "",
      pqRoot: regenerated.pqRoot,
      pubSeed: regenerated.pubSeed,
      secretSeed: regenerated.secretSeed,
      height: regenerated.height,
      leafCount: regenerated.leafCount,
      generation: regenerated.generation,
      leavesHex: regenerated.leavesHex,
      nextLeafIndex: Math.min(regenerated.leafCount, safeNextLeaf),
      boundDigests: mergedDigests,
      createdAt: existing?.createdAt || Date.now(),
    });
    importedRoots.push(regenerated.pqRoot);
  }

  return { importedCount: importedRoots.length, pqRoots: importedRoots };
}
