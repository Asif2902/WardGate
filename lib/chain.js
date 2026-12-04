import fs from "node:fs";
import { ethers } from "ethers";
import {
  ERC20_ABI,
  ERC8004_REGISTRY_ABI,
  ERC8004_REGISTRY_V2_ABI,
  MULTICALL3_ABI,
  WARDGATE_FACTORY_ABI,
  WARDGATE_VAULT_ABI,
  WARDGATE_VAULT_V2_ABI,
  WOTS_MERKLE_VERIFIER_ABI,
} from "../shared/abis.js";

let cachedProvider = null;
let customTestProvider = null;
const verifiedVaultCache = new Set();
let cachedFallbacks;

const V20_SNAPSHOT_ABI = [
  "function reputationRegistry() view returns (address)",
  "function getVaultSnapshot(address sessionKey) view returns ((address vaultOwner, uint8 paymentMode, uint256 vaultTotal, uint256 vaultAvailable, uint256 reservedQuarantine, uint256 pendingQuarantineCount, uint256 totalQuarantineCount, uint256 sessionKeyCount, (bool activeNow, bool allowlistOnly, bool requirePreApprovedIntent, uint8 minReputationScore, uint64 expiresAt, uint64 cooldownSeconds, uint64 cooldownRemaining, uint64 dayResetAt, uint64 weekResetAt, uint64 monthResetAt, uint256 maxPerTx, uint256 autoApproveMaxTx, uint256 dailyCap, uint256 effectiveSpentDay, uint256 remainingDay, uint256 weeklyCap, uint256 effectiveSpentWeek, uint256 remainingWeek, uint256 monthlyCap, uint256 effectiveSpentMonth, uint256 remainingMonth) session))",
];
const v21VaultIface = new ethers.Interface(WARDGATE_VAULT_V2_ABI);
const v20VaultIface = new ethers.Interface(V20_SNAPSHOT_ABI);

function readJsonSafe(relativePath) {
  try {
    const raw = fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function loadDeploymentFallbacks() {
  if (cachedFallbacks !== undefined) return cachedFallbacks;
  cachedFallbacks = {
    v2: readJsonSafe("../deployments/aevum-v2-44005.json"),
    v1: readJsonSafe("../deployments/aevum-44005.json"),
  };
  return cachedFallbacks;
}

export function normalizePrivateKey(raw) {
  const trimmed = (raw || "").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) return null;
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

export function getEnvConfig() {
  const { v2: v2Fallback, v1: fallback } = loadDeploymentFallbacks();
  const rpcUrl = (
    process.env.RPC_URL ||
    v2Fallback?.rpcUrl ||
    fallback?.rpcUrl ||
    "https://rpc-test.qday.info"
  ).trim();
  const rawWsRpcUrl = (process.env.WS_RPC_URL || "").trim();
  // QDay Aevum rpc-test.qday.info does not serve WebSocket upgrades; ignore it even if still present in .env / Vercel
  const wsRpcUrl = /^wss?:\/\/rpc-test\.qday\.info\/?$/i.test(rawWsRpcUrl) ? "" : rawWsRpcUrl;
  const chainId = Number(process.env.CHAIN_ID || v2Fallback?.chainId || fallback?.chainId || 44005);
  const explorerUrl = (
    process.env.EXPLORER_URL ||
    v2Fallback?.explorerUrl ||
    fallback?.explorerUrl ||
    "https://explorer-test.qday.info"
  )
    .trim()
    .replace(/\/$/, "");
  const tusd8Address = (
    process.env.TUSD8_ADDRESS ||
    v2Fallback?.contracts?.tUSD8?.address ||
    fallback?.contracts?.tUSD8?.address ||
    "0x456569838f1d43009A91ebA4263147Afd7233483"
  ).trim();
  const multicall3Address = (
    process.env.MULTICALL3_ADDRESS ||
    v2Fallback?.contracts?.Multicall3?.address ||
    "0xcA11bde05977b3631167028862bE2a173976CA11"
  ).trim();

  // V2 Multi-User Contracts
  const registryV2Address = (
    process.env.REGISTRY_V2_ADDRESS ||
    v2Fallback?.contracts?.ERC8004RegistryV2?.address ||
    ""
  ).trim();
  const vaultV2ImplementationAddress = (
    process.env.VAULT_V2_IMPLEMENTATION_ADDRESS ||
    v2Fallback?.contracts?.WardGateVaultV2Implementation?.address ||
    ""
  ).trim();
  const vaultFactoryAddress = (
    process.env.VAULT_FACTORY_ADDRESS ||
    v2Fallback?.contracts?.WardGateVaultFactory?.address ||
    ""
  ).trim();
  const legacyVaultFactoryAddress = (
    process.env.LEGACY_VAULT_FACTORY_ADDRESS ||
    v2Fallback?.contracts?.LegacyWardGateVaultFactoryV20?.address ||
    (chainId === 44005 ? "0xBbc7C81C07C9E75960aDAb5F6Ee94e639C24832b" : "")
  ).trim();
  const pqVerifierAddress = (
    process.env.PQ_VERIFIER_ADDRESS ||
    v2Fallback?.contracts?.WotsMerkleVerifier?.address ||
    ""
  ).trim();

  // Legacy V1 Reference Fallbacks
  const legacyRegistryAddress = (
    process.env.REGISTRY_ADDRESS ||
    fallback?.contracts?.ERC8004Registry?.address ||
    ""
  ).trim();
  const legacyVaultAddress = (
    process.env.VAULT_ADDRESS ||
    fallback?.contracts?.WardGateVault?.address ||
    ""
  ).trim();

  const activeRegistryAddress = ethers.isAddress(registryV2Address)
    ? registryV2Address
    : legacyRegistryAddress;

  const trustedMerchantAddress = (
    process.env.TRUSTED_MERCHANT_ADDRESS ||
    v2Fallback?.testbedMerchants?.trustedOracle?.address ||
    fallback?.bootstrap?.trustedMerchantAddress ||
    ""
  ).trim();
  const untrustedMerchantAddress = (
    process.env.UNTRUSTED_MERCHANT_ADDRESS ||
    v2Fallback?.testbedMerchants?.untrustedEndpoint?.address ||
    fallback?.bootstrap?.untrustedMerchantAddress ||
    ""
  ).trim();
  const attackerAddress = (
    process.env.ATTACKER_ADDRESS ||
    fallback?.bootstrap?.attackerAddress ||
    ""
  ).trim();
  const trustedPriceUnits = String(process.env.X402_TRUSTED_PRICE_UNITS || "100000").trim();
  const untrustedPriceUnits = String(process.env.X402_UNTRUSTED_PRICE_UNITS || "100000").trim();

  const demoWeatherSellerAddress = (
    process.env.DEMO_WEATHER_SELLER_ADDRESS ||
    v2Fallback?.demoSellers?.weather?.address ||
    ""
  ).trim();
  const demoMarketSellerAddress = (
    process.env.DEMO_MARKET_SELLER_ADDRESS ||
    v2Fallback?.demoSellers?.marketReport?.address ||
    ""
  ).trim();
  const demoSignalsSellerAddress = (
    process.env.DEMO_SIGNALS_SELLER_ADDRESS ||
    v2Fallback?.demoSellers?.cheapSignals?.address ||
    ""
  ).trim();
  const demoBulkSellerAddress = (
    process.env.DEMO_BULK_SELLER_ADDRESS ||
    v2Fallback?.demoSellers?.bulkData?.address ||
    ""
  ).trim();

  const relayerKey = normalizePrivateKey(
    process.env.RELAYER_PRIVATE_KEY || process.env.AGENT_SESSION_PRIVATE_KEY
  );
  const relayerAddress = relayerKey ? new ethers.Wallet(relayerKey).address : "";

  const agentKey = normalizePrivateKey(process.env.AGENT_SESSION_PRIVATE_KEY);
  const agentSessionAddress = agentKey
    ? new ethers.Wallet(agentKey).address
    : (process.env.AGENT_SESSION_ADDRESS || fallback?.bootstrap?.agentSessionAddress || "").trim();

  return {
    version: ethers.isAddress(vaultFactoryAddress) ? "2.0" : "1.0-compat",
    multiUserEnabled: ethers.isAddress(vaultFactoryAddress),
    rpcUrl,
    wsRpcUrl,
    chainId,
    chainIdHex: `0x${chainId.toString(16).toLowerCase()}`,
    networkName: "QDay Aevum Testnet",
    explorerUrl,
    faucetUrl: "https://faucet.qday.info/en",
    tusd8Address,
    multicall3Address,
    registryV2Address,
    vaultV2ImplementationAddress,
    vaultFactoryAddress,
    legacyVaultFactoryAddress,
    pqVerifierAddress,
    registryAddress: activeRegistryAddress,
    legacyRegistryAddress,
    vaultAddress: legacyVaultAddress,
    relayerAddress,
    agentSessionAddress,
    trustedMerchantAddress,
    untrustedMerchantAddress,
    attackerAddress,
    demoSellers: {
      weatherAddress: demoWeatherSellerAddress,
      marketReportAddress: demoMarketSellerAddress,
      cheapSignalsAddress: demoSignalsSellerAddress,
      bulkDataAddress: demoBulkSellerAddress,
    },
    pricing: {
      trustedUnits: trustedPriceUnits,
      trustedFormatted: ethers.formatUnits(BigInt(trustedPriceUnits), 6),
      untrustedUnits: untrustedPriceUnits,
      untrustedFormatted: ethers.formatUnits(BigInt(untrustedPriceUnits), 6),
    },
  };
}

export function getProvider() {
  if (customTestProvider) return customTestProvider;
  const { rpcUrl, chainId } = getEnvConfig();
  if (!cachedProvider || cachedProvider._wgRpcUrl !== rpcUrl) {
    cachedProvider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
    cachedProvider._wgRpcUrl = rpcUrl;
  }
  return cachedProvider;
}

export function setCustomProviderForTests(provider) {
  customTestProvider = provider || null;
  verifiedVaultCache.clear();
}

export function getRelayerSigner() {
  const key = normalizePrivateKey(
    process.env.RELAYER_PRIVATE_KEY ||
      process.env.AGENT_SESSION_PRIVATE_KEY ||
      (process.env.VERCEL ? "" : process.env.DEPLOYER_PRIVATE_KEY)
  );
  if (!key) {
    throw new Error(
      "RELAYER_PRIVATE_KEY is not configured. Configure a low-balance gas relayer key or use a funded session key."
    );
  }
  return new ethers.Wallet(key, getProvider());
}

export function getAgentSigner() {
  const key = normalizePrivateKey(process.env.AGENT_SESSION_PRIVATE_KEY);
  if (!key) {
    throw new Error("AGENT_SESSION_PRIVATE_KEY is not configured in environment variables.");
  }
  return new ethers.Wallet(key, getProvider());
}

export function getFactoryContract(runner = getProvider()) {
  const { vaultFactoryAddress } = getEnvConfig();
  if (!ethers.isAddress(vaultFactoryAddress)) {
    throw new Error("VAULT_FACTORY_ADDRESS is not configured.");
  }
  return new ethers.Contract(vaultFactoryAddress, WARDGATE_FACTORY_ABI, runner);
}

export function getPQVerifierContract(runner = getProvider()) {
  const { pqVerifierAddress } = getEnvConfig();
  if (!ethers.isAddress(pqVerifierAddress)) {
    throw new Error("PQ_VERIFIER_ADDRESS is not configured.");
  }
  return new ethers.Contract(pqVerifierAddress, WOTS_MERKLE_VERIFIER_ABI, runner);
}

export function getVaultV2Contract(vaultAddress, runner = getProvider()) {
  if (!ethers.isAddress(vaultAddress)) {
    throw new Error(`Invalid vault address: ${vaultAddress}`);
  }
  return new ethers.Contract(ethers.getAddress(vaultAddress), WARDGATE_VAULT_V2_ABI, runner);
}

export function getRegistryV2Contract(runner = getProvider()) {
  const { registryV2Address } = getEnvConfig();
  if (!ethers.isAddress(registryV2Address)) {
    throw new Error("REGISTRY_V2_ADDRESS is not configured.");
  }
  return new ethers.Contract(registryV2Address, ERC8004_REGISTRY_V2_ABI, runner);
}

export function getVaultContract(runner = getProvider(), explicitAddress = null) {
  const cfg = getEnvConfig();
  const addr = explicitAddress || cfg.vaultAddress;
  if (!ethers.isAddress(addr)) {
    throw new Error("VAULT_ADDRESS is not configured.");
  }
  return new ethers.Contract(addr, WARDGATE_VAULT_ABI, runner);
}

export function getRegistryContract(runner = getProvider()) {
  const cfg = getEnvConfig();
  if (ethers.isAddress(cfg.registryV2Address)) {
    return new ethers.Contract(cfg.registryV2Address, ERC8004_REGISTRY_V2_ABI, runner);
  }
  if (!ethers.isAddress(cfg.legacyRegistryAddress)) {
    throw new Error("REGISTRY_ADDRESS is not configured.");
  }
  return new ethers.Contract(cfg.legacyRegistryAddress, ERC8004_REGISTRY_ABI, runner);
}

export function getTusd8Contract(runner = getProvider()) {
  const { tusd8Address } = getEnvConfig();
  return new ethers.Contract(tusd8Address, ERC20_ABI, runner);
}

export function getMulticall3Contract(runner = getProvider()) {
  const { multicall3Address } = getEnvConfig();
  return new ethers.Contract(multicall3Address, MULTICALL3_ABI, runner);
}

/**
 * Verifies whether a candidate emitter address is a genuine WardGate vault
 * (either deployed via WardGateVaultFactory or the configured legacy v1 vault).
 */
export async function verifyGenuineWardGateVault(candidateAddress) {
  if (!ethers.isAddress(candidateAddress)) return false;
  const normalized = candidateAddress.toLowerCase();
  if (verifiedVaultCache.has(normalized)) return true;

  const cfg = getEnvConfig();
  if (ethers.isAddress(cfg.vaultAddress) && normalized === cfg.vaultAddress.toLowerCase()) {
    verifiedVaultCache.add(normalized);
    return true;
  }

  const provider = getProvider();
  const factoryCandidates = [cfg.vaultFactoryAddress, cfg.legacyVaultFactoryAddress].filter(
    (addr, idx, arr) => ethers.isAddress(addr) && arr.indexOf(addr) === idx
  );

  for (const facAddr of factoryCandidates) {
    try {
      const factory = new ethers.Contract(facAddr, WARDGATE_FACTORY_ABI, provider);
      const ok = await factory.isWardGateVault(candidateAddress);
      if (ok) {
        verifiedVaultCache.add(normalized);
        return true;
      }
    } catch {
      // Try next official factory generation
    }
  }

  return false;
}

/**
 * Version-aware `getVaultSnapshot(address)` reader that cleanly decodes both:
 *  - V2.1-PQ vaults (`1,024` bytes / 32 words, including `pqVerifier`, `pqRoot`, `pqNonce`)
 *  - V2.0 pre-PQ vaults (`928` bytes / 29 words, e.g. `0xc5aa45da1fe84631c2733f18eb1ec35be8c881fe`)
 */
export async function readVaultSnapshot(vaultAddress, sessionKeyAddress = ethers.ZeroAddress, provider = getProvider()) {
  const checksumVault = ethers.getAddress(vaultAddress);
  const checksumSession =
    sessionKeyAddress && ethers.isAddress(sessionKeyAddress)
      ? ethers.getAddress(sessionKeyAddress)
      : ethers.ZeroAddress;
  const callData = v21VaultIface.encodeFunctionData("getVaultSnapshot", [checksumSession]);
  const rawHex = await provider.call({ to: checksumVault, data: callData });
  const byteLen = rawHex && rawHex.startsWith("0x") ? (rawHex.length - 2) / 2 : 0;

  if (byteLen >= 1024) {
    const [snap] = v21VaultIface.decodeFunctionResult("getVaultSnapshot", rawHex);
    const hasPQ = Boolean(snap.pqRoot && snap.pqRoot !== ethers.ZeroHash);
    return {
      vaultOwner: snap.vaultOwner,
      paymentMode: snap.paymentMode,
      vaultTotal: snap.vaultTotal,
      vaultAvailable: snap.vaultAvailable,
      reservedQuarantine: snap.reservedQuarantine,
      pendingQuarantineCount: snap.pendingQuarantineCount,
      totalQuarantineCount: snap.totalQuarantineCount,
      sessionKeyCount: snap.sessionKeyCount,
      session: snap.session,
      pqVerifier: snap.pqVerifier,
      pqRoot: snap.pqRoot,
      pqNonce: snap.pqNonce,
      pqProtected: hasPQ,
      vaultGeneration: hasPQ ? "v2.1-pq" : "v2.1",
    };
  }

  if (byteLen === 928) {
    const [snap] = v20VaultIface.decodeFunctionResult("getVaultSnapshot", rawHex);
    return {
      vaultOwner: snap.vaultOwner,
      paymentMode: snap.paymentMode,
      vaultTotal: snap.vaultTotal,
      vaultAvailable: snap.vaultAvailable,
      reservedQuarantine: snap.reservedQuarantine,
      pendingQuarantineCount: snap.pendingQuarantineCount,
      totalQuarantineCount: snap.totalQuarantineCount,
      sessionKeyCount: snap.sessionKeyCount,
      session: snap.session,
      pqVerifier: ethers.ZeroAddress,
      pqRoot: ethers.ZeroHash,
      pqNonce: 0n,
      pqProtected: false,
      vaultGeneration: "v2.0",
    };
  }

  throw new Error(`Unexpected getVaultSnapshot return size (${byteLen} bytes) from ${checksumVault}.`);
}

/**
 * Evaluates `evaluateTrust(recipient)` against the exact on-chain `ERC8004RegistryV2` bound to `vaultAddress`
 * (falling back to `cfg.registryV2Address`).
 */
export async function evaluateVaultCounterpartyTrust(vaultAddress, recipient, provider = getProvider()) {
  let regAddr = getEnvConfig().registryV2Address;
  if (vaultAddress && ethers.isAddress(vaultAddress)) {
    try {
      const v = new ethers.Contract(vaultAddress, V20_SNAPSHOT_ABI, provider);
      const boundReg = await v.reputationRegistry();
      if (ethers.isAddress(boundReg) && boundReg !== ethers.ZeroAddress) {
        regAddr = boundReg;
      }
    } catch {
      // Fallback to default configured registryV2Address
    }
  }
  const registry = new ethers.Contract(regAddr, ERC8004_REGISTRY_V2_ABI, provider);
  const trustEval = await registry.evaluateTrust(ethers.getAddress(recipient));
  return { registryAddress: regAddr, trustEval };
}

export function computeIntentHash(taskId, recipient, amountUnits) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "address", "uint256"],
      [taskId, ethers.getAddress(recipient), BigInt(amountUnits)]
    )
  );
}

export function explorerTxUrl(txHash) {
  return `${getEnvConfig().explorerUrl}/tx/${txHash}`;
}

export function explorerAddressUrl(address) {
  return `${getEnvConfig().explorerUrl}/address/${address}`;
}
