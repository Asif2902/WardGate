/**
 * WardGate WOTS+ (w = 16, 67 chains) + Domain-Separated Binary Merkle Tree
 * Pure client/shared implementation matching `contracts/WotsMerkleVerifier.sol` bit-for-bit.
 *
 * Security invariants:
 * - Zero ML-DSA, zero ML-KEM, zero external post-quantum dependencies.
 * - Secret seeds stay strictly on the owner's device (never transmitted to any server).
 * - Enforces strict one-time leaf binding: a `leafIndex` under a `pqRoot` can NEVER sign two different messages.
 */

export const WOTS_CHAINS = 67;
export const WOTS_MESSAGE_CHAINS = 64;
export const WOTS_CHECKSUM_CHAINS = 3;
export const DEFAULT_TREE_HEIGHT = 6; // 64 one-time signatures per tree (~95ms generation)

// Keccak-f[1600] round constants (64-bit lanes split into [lo32, hi32])
const RC_LO = new Uint32Array([
  0x00000001, 0x00008082, 0x0000808a, 0x80008000, 0x0000808b, 0x80000001,
  0x80008081, 0x00008009, 0x0000008a, 0x00000088, 0x80008009, 0x8000000a,
  0x8000808b, 0x0000008b, 0x00008089, 0x00008003, 0x00008002, 0x00000080,
  0x0000800a, 0x8000000a, 0x80008081, 0x00008080, 0x80000001, 0x80008008,
]);

const RC_HI = new Uint32Array([
  0x00000000, 0x00000000, 0x80000000, 0x80000000, 0x00000000, 0x00000000,
  0x80000000, 0x80000000, 0x00000000, 0x00000000, 0x00000000, 0x00000000,
  0x00000000, 0x80000000, 0x80000000, 0x80000000, 0x80000000, 0x80000000,
  0x00000000, 0x80000000, 0x80000000, 0x80000000, 0x00000000, 0x80000000,
]);

const ROTC = new Uint8Array([
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
]);

const PILN = new Uint8Array([
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
]);

function keccakF1600(sLo, sHi) {
  const bLo = new Uint32Array(5);
  const bHi = new Uint32Array(5);

  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      bLo[x] = sLo[x] ^ sLo[x + 5] ^ sLo[x + 10] ^ sLo[x + 15] ^ sLo[x + 20];
      bHi[x] = sHi[x] ^ sHi[x + 5] ^ sHi[x + 10] ^ sHi[x + 15] ^ sHi[x + 20];
    }

    for (let x = 0; x < 5; x++) {
      const xPrev = (x + 4) % 5;
      const xNext = (x + 1) % 5;
      const rotLo = (bLo[xNext] << 1) | (bHi[xNext] >>> 31);
      const rotHi = (bHi[xNext] << 1) | (bLo[xNext] >>> 31);
      const dLo = bLo[xPrev] ^ rotLo;
      const dHi = bHi[xPrev] ^ rotHi;

      for (let y = 0; y < 25; y += 5) {
        sLo[x + y] ^= dLo;
        sHi[x + y] ^= dHi;
      }
    }

    let curLo = sLo[1];
    let curHi = sHi[1];
    for (let t = 0; t < 24; t++) {
      const j = PILN[t];
      const r = ROTC[t];
      const tmpLo = sLo[j];
      const tmpHi = sHi[j];
      if (r < 32) {
        sLo[j] = (curLo << r) | (curHi >>> (32 - r));
        sHi[j] = (curHi << r) | (curLo >>> (32 - r));
      } else {
        const rs = r - 32;
        sLo[j] = (curHi << rs) | (curLo >>> (32 - rs));
        sHi[j] = (curLo << rs) | (curHi >>> (32 - rs));
      }
      curLo = tmpLo;
      curHi = tmpHi;
    }

    for (let y = 0; y < 25; y += 5) {
      const y0l = sLo[y], y1l = sLo[y + 1], y2l = sLo[y + 2], y3l = sLo[y + 3], y4l = sLo[y + 4];
      const y0h = sHi[y], y1h = sHi[y + 1], y2h = sHi[y + 2], y3h = sHi[y + 3], y4h = sHi[y + 4];
      sLo[y] = y0l ^ (~y1l & y2l);
      sHi[y] = y0h ^ (~y1h & y2h);
      sLo[y + 1] = y1l ^ (~y2l & y3l);
      sHi[y + 1] = y1h ^ (~y2h & y3h);
      sLo[y + 2] = y2l ^ (~y3l & y4l);
      sHi[y + 2] = y2h ^ (~y3h & y4h);
      sLo[y + 3] = y3l ^ (~y4l & y0l);
      sHi[y + 3] = y3h ^ (~y4h & y0h);
      sLo[y + 4] = y4l ^ (~y0l & y1l);
      sHi[y + 4] = y4h ^ (~y0h & y1h);
    }

    sLo[0] ^= RC_LO[round];
    sHi[0] ^= RC_HI[round];
  }
}

const _stateLo = new Uint32Array(25);
const _stateHi = new Uint32Array(25);
const _tailBlock = new Uint8Array(136);

/**
 * Pure Ethereum Keccak-256 (0x01 domain pad) over a `Uint8Array`, writing into `out` (default new `Uint8Array(32)`).
 */
export function keccak256Bytes(input, out = new Uint8Array(32)) {
  _stateLo.fill(0);
  _stateHi.fill(0);

  const len = input.length;
  let offset = 0;

  while (offset + 136 <= len) {
    for (let lane = 0; lane < 17; lane++) {
      const p = offset + lane * 8;
      _stateLo[lane] ^=
        input[p] | (input[p + 1] << 8) | (input[p + 2] << 16) | (input[p + 3] << 24);
      _stateHi[lane] ^=
        input[p + 4] | (input[p + 5] << 8) | (input[p + 6] << 16) | (input[p + 7] << 24);
    }
    keccakF1600(_stateLo, _stateHi);
    offset += 136;
  }

  _tailBlock.fill(0);
  const rem = len - offset;
  if (rem > 0) {
    _tailBlock.set(input.subarray(offset), 0);
  }
  _tailBlock[rem] ^= 0x01;
  _tailBlock[135] ^= 0x80;

  for (let lane = 0; lane < 17; lane++) {
    const p = lane * 8;
    _stateLo[lane] ^=
      _tailBlock[p] |
      (_tailBlock[p + 1] << 8) |
      (_tailBlock[p + 2] << 16) |
      (_tailBlock[p + 3] << 24);
    _stateHi[lane] ^=
      _tailBlock[p + 4] |
      (_tailBlock[p + 5] << 8) |
      (_tailBlock[p + 6] << 16) |
      (_tailBlock[p + 7] << 24);
  }
  keccakF1600(_stateLo, _stateHi);

  for (let lane = 0; lane < 4; lane++) {
    const lo = _stateLo[lane];
    const hi = _stateHi[lane];
    const p = lane * 8;
    out[p] = lo & 0xff;
    out[p + 1] = (lo >>> 8) & 0xff;
    out[p + 2] = (lo >>> 16) & 0xff;
    out[p + 3] = (lo >>> 24) & 0xff;
    out[p + 4] = hi & 0xff;
    out[p + 5] = (hi >>> 8) & 0xff;
    out[p + 6] = (hi >>> 16) & 0xff;
    out[p + 7] = (hi >>> 24) & 0xff;
  }
  return out;
}

const HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function bytesToHex(bytes) {
  if (typeof bytes.toHex === "function") {
    return `0x${bytes.toHex()}`;
  }
  let s = "0x";
  for (let i = 0; i < bytes.length; i++) {
    s += HEX_TABLE[bytes[i]];
  }
  return s;
}

export function hexToBytes(hex, expectedLen = null) {
  if (hex instanceof Uint8Array) {
    if (expectedLen !== null && hex.length !== expectedLen) {
      throw new Error(`Expected ${expectedLen} bytes, got ${hex.length}`);
    }
    return new Uint8Array(hex);
  }
  const clean = String(hex || "").trim().replace(/^0x/i, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out =
    typeof Uint8Array.fromHex === "function"
      ? Uint8Array.fromHex(clean)
      : (() => {
          const arr = new Uint8Array(clean.length / 2);
          for (let i = 0; i < arr.length; i++) {
            arr[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
          }
          return arr;
        })();
  if (expectedLen !== null && out.length !== expectedLen) {
    throw new Error(`Expected ${expectedLen} bytes, got ${out.length}`);
  }
  return out;
}

export function randomSeedHex() {
  const buf = new Uint8Array(32);
  globalThis.crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

function writeUint32BE(buf, offset, value) {
  const v = value >>> 0;
  buf[offset] = (v >>> 24) & 0xff;
  buf[offset + 1] = (v >>> 16) & 0xff;
  buf[offset + 2] = (v >>> 8) & 0xff;
  buf[offset + 3] = v & 0xff;
}

/**
 * Extract the 67 Winternitz w=16 nibbles (64 message nibbles + 3 checksum nibbles).
 */
export function computeWotsDigits(messageDigest) {
  const msgBytes = hexToBytes(messageDigest, 32);
  const digits = new Uint8Array(WOTS_CHAINS);
  let checksum = 0;

  for (let k = 0; k < 32; k++) {
    const b = msgBytes[k];
    const hi = (b >>> 4) & 0x0f;
    const lo = b & 0x0f;
    digits[k * 2] = hi;
    digits[k * 2 + 1] = lo;
    checksum += 15 - hi + (15 - lo);
  }

  digits[64] = (checksum >>> 8) & 0x0f;
  digits[65] = (checksum >>> 4) & 0x0f;
  digits[66] = checksum & 0x0f;
  return digits;
}

/**
 * Derive public tweak seed deterministically from `(secretSeed, treeGeneration)`.
 */
export function derivePubSeed(secretSeed, treeGeneration = 0) {
  const sec = hexToBytes(secretSeed, 32);
  const preimage = new Uint8Array(37);
  preimage[0] = 0xff;
  preimage.set(sec, 1);
  writeUint32BE(preimage, 33, treeGeneration);
  return keccak256Bytes(preimage);
}

// Reusable scratch buffers for zero-allocation tree & signature generation
const _skPreimage = new Uint8Array(70); // 0xfe || secretSeed(32) || pubSeed(32) || uint32BE(leafIndex) || uint8(chainIdx)
const _stepBuf = new Uint8Array(71);    // 0x10 || pubSeed(32) || uint32BE(leafIndex) || uint8(chainIdx) || uint8(stepIdx) || X(32)
const _leafBuf = new Uint8Array(2181);  // 0x00 || pubSeed(32) || uint32BE(leafIndex) || pk_0..pk_66(2144)
const _nodeBuf = new Uint8Array(65);    // 0x01 || left(32) || right(32)
const _rootBuf = new Uint8Array(66);    // 0x02 || uint8(height) || pubSeed(32) || treeRoot(32)

/**
 * Compute WOTS+ leaf hash for `leafIndex` from `(secretSeedBytes, pubSeedBytes)`.
 */
export function computeWotsLeafBytes(secretSeedBytes, pubSeedBytes, leafIndex, out = new Uint8Array(32)) {
  _skPreimage[0] = 0xfe;
  _skPreimage.set(secretSeedBytes, 1);
  _skPreimage.set(pubSeedBytes, 33);
  writeUint32BE(_skPreimage, 65, leafIndex);

  _stepBuf[0] = 0x10;
  _stepBuf.set(pubSeedBytes, 1);
  writeUint32BE(_stepBuf, 33, leafIndex);

  _leafBuf[0] = 0x00;
  _leafBuf.set(pubSeedBytes, 1);
  writeUint32BE(_leafBuf, 33, leafIndex);

  const cur = _stepBuf.subarray(39, 71);

  for (let i = 0; i < WOTS_CHAINS; i++) {
    _skPreimage[69] = i;
    keccak256Bytes(_skPreimage, cur);
    _stepBuf[37] = i;
    for (let s = 0; s < 15; s++) {
      _stepBuf[38] = s;
      keccak256Bytes(_stepBuf, cur);
    }
    _leafBuf.set(cur, 37 + i * 32);
  }

  return keccak256Bytes(_leafBuf, out);
}

/**
 * Generate a complete WOTS+/Merkle tree on-device.
 * @param {object} [opts]
 * @param {string|Uint8Array} [opts.secretSeed] 32-byte secret seed (generated randomly if omitted)
 * @param {string|Uint8Array} [opts.pubSeed] 32-byte public seed (derived if omitted)
 * @param {number} [opts.height=6] Merkle tree height in `[1, 16]` (`2^height` one-time keys)
 * @param {number} [opts.generation=0] Tree rotation generation counter
 */
export function generateWotsMerkleTree(opts = {}) {
  const height = Number(opts.height ?? DEFAULT_TREE_HEIGHT);
  if (!Number.isInteger(height) || height < 1 || height > 16) {
    throw new Error("WOTS+/Merkle tree height must be an integer between 1 and 16.");
  }

  const secretSeedBytes = opts.secretSeed ? hexToBytes(opts.secretSeed, 32) : hexToBytes(randomSeedHex(), 32);
  const pubSeedBytes = opts.pubSeed
    ? hexToBytes(opts.pubSeed, 32)
    : derivePubSeed(secretSeedBytes, Number(opts.generation || 0));

  const leafCount = 1 << height;
  const layers = [];
  const leafLayer = new Array(leafCount);

  for (let idx = 0; idx < leafCount; idx++) {
    leafLayer[idx] = computeWotsLeafBytes(secretSeedBytes, pubSeedBytes, idx);
  }
  layers.push(leafLayer);

  _nodeBuf[0] = 0x01;
  let currentLayer = leafLayer;
  for (let lvl = 0; lvl < height; lvl++) {
    const nextLen = currentLayer.length >>> 1;
    const nextLayer = new Array(nextLen);
    for (let j = 0; j < nextLen; j++) {
      _nodeBuf.set(currentLayer[j * 2], 1);
      _nodeBuf.set(currentLayer[j * 2 + 1], 33);
      nextLayer[j] = keccak256Bytes(_nodeBuf);
    }
    layers.push(nextLayer);
    currentLayer = nextLayer;
  }

  const treeRootBytes = currentLayer[0];
  _rootBuf[0] = 0x02;
  _rootBuf[1] = height;
  _rootBuf.set(pubSeedBytes, 2);
  _rootBuf.set(treeRootBytes, 34);
  const pqRootBytes = keccak256Bytes(_rootBuf);

  return {
    height,
    leafCount,
    generation: Number(opts.generation || 0),
    secretSeed: bytesToHex(secretSeedBytes),
    pubSeed: bytesToHex(pubSeedBytes),
    treeRoot: bytesToHex(treeRootBytes),
    pqRoot: bytesToHex(pqRootBytes),
    leavesHex: leafLayer.map(bytesToHex),
    layersHex: layers.map((layer) => layer.map(bytesToHex)),
  };
}

/**
 * Rebuild Merkle layers quickly from persisted `leavesHex` + `pubSeed` + `height` (takes < 0.3ms, zero WOTS+ recomputation!).
 */
export function rebuildMerkleLayersFromLeaves(leavesHex, pubSeed, height) {
  const leafCount = 1 << height;
  if (!Array.isArray(leavesHex) || leavesHex.length !== leafCount) {
    throw new Error(`Expected ${leafCount} leaves for height ${height}`);
  }
  const pubSeedBytes = hexToBytes(pubSeed, 32);
  const layers = [leavesHex.map((h) => hexToBytes(h, 32))];

  _nodeBuf[0] = 0x01;
  let currentLayer = layers[0];
  for (let lvl = 0; lvl < height; lvl++) {
    const nextLen = currentLayer.length >>> 1;
    const nextLayer = new Array(nextLen);
    for (let j = 0; j < nextLen; j++) {
      _nodeBuf.set(currentLayer[j * 2], 1);
      _nodeBuf.set(currentLayer[j * 2 + 1], 33);
      nextLayer[j] = keccak256Bytes(_nodeBuf);
    }
    layers.push(nextLayer);
    currentLayer = nextLayer;
  }

  _rootBuf[0] = 0x02;
  _rootBuf[1] = height;
  _rootBuf.set(pubSeedBytes, 2);
  _rootBuf.set(currentLayer[0], 34);
  const pqRoot = bytesToHex(keccak256Bytes(_rootBuf));

  return {
    pqRoot,
    layersHex: layers.map((layer) => layer.map(bytesToHex)),
  };
}

/**
 * Low-level WOTS+ + Merkle proof generator for a specific `(leafIndex, messageDigest)`.
 * Callers MUST use `StatefulWotsMerkleSigner` or `pq-wallet.js` to enforce one-time leaf anti-reuse!
 */
export function signDigestAtLeaf(tree, leafIndex, messageDigest) {
  const height = Number(tree.height);
  const leafCount = 1 << height;
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= leafCount) {
    throw new Error(`leafIndex ${leafIndex} out of bounds [0, ${leafCount - 1}]`);
  }

  const secretSeedBytes = hexToBytes(tree.secretSeed, 32);
  const pubSeedBytes = hexToBytes(tree.pubSeed, 32);
  const digits = computeWotsDigits(messageDigest);

  let layersHex = tree.layersHex;
  if (!Array.isArray(layersHex) || layersHex.length !== height + 1) {
    layersHex = rebuildMerkleLayersFromLeaves(tree.leavesHex, tree.pubSeed, height).layersHex;
  }

  _skPreimage[0] = 0xfe;
  _skPreimage.set(secretSeedBytes, 1);
  _skPreimage.set(pubSeedBytes, 33);
  writeUint32BE(_skPreimage, 65, leafIndex);

  _stepBuf[0] = 0x10;
  _stepBuf.set(pubSeedBytes, 1);
  writeUint32BE(_stepBuf, 33, leafIndex);

  const cur = _stepBuf.subarray(39, 71);
  const wotsSig = new Array(WOTS_CHAINS);

  for (let i = 0; i < WOTS_CHAINS; i++) {
    _skPreimage[69] = i;
    keccak256Bytes(_skPreimage, cur);
    _stepBuf[37] = i;
    const steps = digits[i];
    for (let s = 0; s < steps; s++) {
      _stepBuf[38] = s;
      keccak256Bytes(_stepBuf, cur);
    }
    wotsSig[i] = bytesToHex(cur);
  }

  const siblings = new Array(height);
  let idx = leafIndex;
  for (let lvl = 0; lvl < height; lvl++) {
    const sibIdx = idx ^ 1;
    siblings[lvl] = layersHex[lvl][sibIdx];
    idx >>>= 1;
  }

  const pubSeedHex = bytesToHex(pubSeedBytes);
  const packed = packPQProofBytes(leafIndex, pubSeedBytes, wotsSig, siblings);

  return {
    leafIndex,
    pubSeed: pubSeedHex,
    wotsSig,
    siblings,
    encoded: bytesToHex(packed),
  };
}

/**
 * Pack `{ leafIndex, pubSeed, wotsSig, siblings }` into compact `bytes` (`2,180 + 32 * H` bytes)
 * matching `WotsMerkleVerifier.verifyCompact` (`uint32BE(leafIndex) || pubSeed || wotsSig[67] || siblings[H]`).
 */
export function packPQProofBytes(leafIndex, pubSeed, wotsSig, siblings) {
  if (!Array.isArray(wotsSig) || wotsSig.length !== WOTS_CHAINS) {
    throw new Error(`Expected ${WOTS_CHAINS} WOTS+ chains`);
  }
  if (!Array.isArray(siblings) || siblings.length < 1 || siblings.length > 16) {
    throw new Error("Expected 1..16 Merkle siblings");
  }
  const out = new Uint8Array(2180 + siblings.length * 32);
  writeUint32BE(out, 0, leafIndex);
  out.set(hexToBytes(pubSeed, 32), 4);
  for (let i = 0; i < WOTS_CHAINS; i++) {
    out.set(hexToBytes(wotsSig[i], 32), 36 + i * 32);
  }
  for (let lvl = 0; lvl < siblings.length; lvl++) {
    out.set(hexToBytes(siblings[lvl], 32), 2180 + lvl * 32);
  }
  return out;
}

export function encodePQProof(proof) {
  if (typeof proof === "string") return proof;
  return bytesToHex(packPQProofBytes(proof.leafIndex, proof.pubSeed, proof.wotsSig, proof.siblings));
}

export function decodePQProof(packedHex) {
  const bytes = hexToBytes(packedHex);
  if (bytes.length < 2212 || (bytes.length - 2180) % 32 !== 0) {
    throw new Error(`Invalid packed PQProof byte length: ${bytes.length}`);
  }
  const height = (bytes.length - 2180) >>> 5;
  const leafIndex =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  const pubSeed = bytesToHex(bytes.subarray(4, 36));
  const wotsSig = new Array(WOTS_CHAINS);
  for (let i = 0; i < WOTS_CHAINS; i++) {
    const start = 36 + i * 32;
    wotsSig[i] = bytesToHex(bytes.subarray(start, start + 32));
  }
  const siblings = new Array(height);
  for (let lvl = 0; lvl < height; lvl++) {
    const start = 2180 + lvl * 32;
    siblings[lvl] = bytesToHex(bytes.subarray(start, start + 32));
  }
  return {
    leafIndex,
    pubSeed,
    wotsSig,
    siblings,
    encoded: bytesToHex(bytes),
  };
}

/**
 * Pure JavaScript verifier mirroring `WotsMerkleVerifier.sol` for client-side preflight checks.
 */
export function verifyWotsMerkleProofJS(expectedRoot, messageDigest, pqProof) {
  try {
    const siblings = pqProof.siblings || [];
    const height = siblings.length;
    if (height < 1 || height > 16) return false;
    const leafIndex = Number(pqProof.leafIndex);
    if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= 1 << height) return false;
    if (!Array.isArray(pqProof.wotsSig) || pqProof.wotsSig.length !== WOTS_CHAINS) return false;

    const pubSeedBytes = hexToBytes(pqProof.pubSeed, 32);
    const digits = computeWotsDigits(messageDigest);

    _stepBuf[0] = 0x10;
    _stepBuf.set(pubSeedBytes, 1);
    writeUint32BE(_stepBuf, 33, leafIndex);

    _leafBuf[0] = 0x00;
    _leafBuf.set(pubSeedBytes, 1);
    writeUint32BE(_leafBuf, 33, leafIndex);

    const cur = _stepBuf.subarray(39, 71);
    for (let i = 0; i < WOTS_CHAINS; i++) {
      cur.set(hexToBytes(pqProof.wotsSig[i], 32));
      _stepBuf[37] = i;
      for (let s = digits[i]; s < 15; s++) {
        _stepBuf[38] = s;
        keccak256Bytes(_stepBuf, cur);
      }
      _leafBuf.set(cur, 37 + i * 32);
    }

    let node = keccak256Bytes(_leafBuf);
    _nodeBuf[0] = 0x01;
    let idx = leafIndex;
    for (let lvl = 0; lvl < height; lvl++) {
      const sib = hexToBytes(siblings[lvl], 32);
      if ((idx & 1) === 0) {
        _nodeBuf.set(node, 1);
        _nodeBuf.set(sib, 33);
      } else {
        _nodeBuf.set(sib, 1);
        _nodeBuf.set(node, 33);
      }
      node = keccak256Bytes(_nodeBuf);
      idx >>>= 1;
    }

    _rootBuf[0] = 0x02;
    _rootBuf[1] = height;
    _rootBuf.set(pubSeedBytes, 2);
    _rootBuf.set(node, 34);
    const computedRoot = bytesToHex(keccak256Bytes(_rootBuf));
    return computedRoot.toLowerCase() === String(expectedRoot || "").toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Stateful WOTS+/Merkle signer enforcing the strict one-time key anti-reuse invariant:
 * NEVER signs two different messages with the same `leafIndex`!
 */
export class StatefulWotsMerkleSigner {
  constructor(treeOrOpts = {}) {
    this.tree =
      treeOrOpts.pqRoot && Array.isArray(treeOrOpts.leavesHex)
        ? treeOrOpts
        : generateWotsMerkleTree(treeOrOpts);
    this.nextLeafIndex = Number(treeOrOpts.nextLeafIndex || 0);
    this.boundDigests = new Map(Object.entries(treeOrOpts.boundDigests || {}).map(([k, v]) => [Number(k), String(v).toLowerCase()]));
  }

  get pqRoot() {
    return this.tree.pqRoot;
  }

  get pubSeed() {
    return this.tree.pubSeed;
  }

  get height() {
    return this.tree.height;
  }

  get totalLeaves() {
    return this.tree.leafCount;
  }

  get remainingLeaves() {
    return Math.max(0, this.tree.leafCount - this.nextLeafIndex);
  }

  /**
   * Sign `messageDigest` at an explicit `leafIndex`, strictly rejecting any attempt to sign a second distinct message!
   */
  signAtLeaf(leafIndex, messageDigest) {
    const normalizedDigest = bytesToHex(hexToBytes(messageDigest, 32)).toLowerCase();
    const existing = this.boundDigests.get(leafIndex);
    if (existing && existing !== normalizedDigest) {
      throw new Error(
        `WOTS+ one-time key reuse blocked: leaf #${leafIndex} under root ${this.pqRoot} is already bound to a different message.`
      );
    }
    this.boundDigests.set(leafIndex, normalizedDigest);
    if (leafIndex >= this.nextLeafIndex) {
      this.nextLeafIndex = leafIndex + 1;
    }
    return signDigestAtLeaf(this.tree, leafIndex, normalizedDigest);
  }

  /**
   * Reserve the next unused one-time leaf and sign `messageDigest`.
   */
  signNext(messageDigest) {
    const normalizedDigest = bytesToHex(hexToBytes(messageDigest, 32)).toLowerCase();
    while (this.nextLeafIndex < this.tree.leafCount) {
      const candidate = this.nextLeafIndex;
      const existing = this.boundDigests.get(candidate);
      if (!existing) {
        return this.signAtLeaf(candidate, normalizedDigest);
      }
      this.nextLeafIndex++;
    }
    throw new Error(
      `All ${this.tree.leafCount} one-time WOTS+ keys under root ${this.pqRoot} are exhausted. Rotate your post-quantum root.`
    );
  }

  exportState() {
    return {
      pqRoot: this.tree.pqRoot,
      pubSeed: this.tree.pubSeed,
      secretSeed: this.tree.secretSeed,
      height: this.tree.height,
      leafCount: this.tree.leafCount,
      generation: this.tree.generation,
      nextLeafIndex: this.nextLeafIndex,
      boundDigests: Object.fromEntries(this.boundDigests.entries()),
    };
  }
}
