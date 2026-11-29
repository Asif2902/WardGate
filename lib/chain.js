import { ethers } from "ethers";
import {
  ERC20_ABI,
  ERC8004_REGISTRY_ABI,
  ERC8004_REGISTRY_V2_ABI,
  MULTICALL3_ABI,
  WARDGATE_FACTORY_ABI,
  WARDGATE_VAULT_ABI,
  WARDGATE_VAULT_V2_ABI,
} from "../shared/abis.js";

let cachedProvider = null;
let customTestProvider = null;
const verifiedVaultCache = new Set();

export function normalizePrivateKey(raw) {
  const trimmed = (raw || "").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) return null;
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

export function getEnvConfig() {
  const rpcUrl = (process.env.RPC_URL || "https://rpc-test.qday.info").trim();
  const wsRpcUrl = (process.env.WS_RPC_URL || "wss://rpc-test.qday.info").trim();
  const chainId = Number(process.env.CHAIN_ID || 44005);
  const explorerUrl = (process.env.EXPLORER_URL || "https://explorer-test.qday.info")
    .trim()
    .replace(/\/$/, "");
  const tusd8Address = (
    process.env.TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483"
  ).trim();
  const multicall3Address = (
    process.env.MULTICALL3_ADDRESS || "0xcA11bde05977b3631167028862bE2a173976CA11"
  ).trim();

  // V2 Multi-User Contracts
  const registryV2Address = (process.env.REGISTRY_V2_ADDRESS || "").trim();
  const vaultV2ImplementationAddress = (process.env.VAULT_V2_IMPLEMENTATION_ADDRESS || "").trim();
  const vaultFactoryAddress = (process.env.VAULT_FACTORY_ADDRESS || "").trim();

  // Legacy V1 Reference Fallbacks
  const legacyRegistryAddress = (process.env.REGISTRY_ADDRESS || "").trim();
  const legacyVaultAddress = (process.env.VAULT_ADDRESS || "").trim();

  const activeRegistryAddress = ethers.isAddress(registryV2Address)
    ? registryV2Address
    : legacyRegistryAddress;

  const trustedMerchantAddress = (process.env.TRUSTED_MERCHANT_ADDRESS || "").trim();
  const untrustedMerchantAddress = (process.env.UNTRUSTED_MERCHANT_ADDRESS || "").trim();
  const attackerAddress = (process.env.ATTACKER_ADDRESS || "").trim();
  const trustedPriceUnits = String(process.env.X402_TRUSTED_PRICE_UNITS || "100000").trim();
  const untrustedPriceUnits = String(process.env.X402_UNTRUSTED_PRICE_UNITS || "100000").trim();

  const relayerKey = normalizePrivateKey(
    process.env.RELAYER_PRIVATE_KEY || process.env.AGENT_SESSION_PRIVATE_KEY
  );
  const relayerAddress = relayerKey ? new ethers.Wallet(relayerKey).address : "";

  const agentKey = normalizePrivateKey(process.env.AGENT_SESSION_PRIVATE_KEY);
  const agentSessionAddress = agentKey ? new ethers.Wallet(agentKey).address : "";

  return {
    version: ethers.isAddress(vaultFactoryAddress) ? "2.0" : "1.0-compat",
    multiUserEnabled: ethers.isAddress(vaultFactoryAddress),
    rpcUrl,
    wsRpcUrl,
    chainId,
    chainIdHex: `0x${chainId.toString(16).toUpperCase()}`,
    networkName: "QDay Aevum Testnet",
    explorerUrl,
    faucetUrl: "https://faucet.qday.info/en",
    tusd8Address,
    multicall3Address,
    registryV2Address,
    vaultV2ImplementationAddress,
    vaultFactoryAddress,
    registryAddress: activeRegistryAddress,
    legacyRegistryAddress,
    vaultAddress: legacyVaultAddress,
    relayerAddress,
    agentSessionAddress,
    trustedMerchantAddress,
    untrustedMerchantAddress,
    attackerAddress,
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

  if (ethers.isAddress(cfg.vaultFactoryAddress)) {
    try {
      const factory = getFactoryContract(getProvider());
      const ok = await factory.isWardGateVault(candidateAddress);
      if (ok) {
        verifiedVaultCache.add(normalized);
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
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
