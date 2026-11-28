import fs from "node:fs";
import { ethers } from "ethers";
import { ERC20_ABI, ERC8004_REGISTRY_ABI, WARDGATE_VAULT_ABI } from "../shared/abis.js";

let cachedProvider = null;
let cachedDeploymentFallback;

function loadDeploymentFallback() {
  if (cachedDeploymentFallback !== undefined) return cachedDeploymentFallback;
  try {
    const raw = fs.readFileSync(new URL("../deployments/aevum-44005.json", import.meta.url), "utf8");
    cachedDeploymentFallback = JSON.parse(raw);
  } catch {
    cachedDeploymentFallback = null;
  }
  return cachedDeploymentFallback;
}

function normalizePrivateKey(raw) {
  const trimmed = (raw || "").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) return null;
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

export function getEnvConfig() {
  const fallback = loadDeploymentFallback();
  const rpcUrl = (process.env.RPC_URL || fallback?.rpcUrl || "https://rpc-test.qday.info").trim();
  const wsRpcUrl = (process.env.WS_RPC_URL || "wss://rpc-test.qday.info").trim();
  const chainId = Number(process.env.CHAIN_ID || fallback?.chainId || 44005);
  const explorerUrl = (process.env.EXPLORER_URL || fallback?.explorerUrl || "https://explorer-test.qday.info").trim().replace(/\/$/, "");
  const tusd8Address = (
    process.env.TUSD8_ADDRESS ||
    fallback?.contracts?.tUSD8?.address ||
    "0x456569838f1d43009A91ebA4263147Afd7233483"
  ).trim();
  const registryAddress = (process.env.REGISTRY_ADDRESS || fallback?.contracts?.ERC8004Registry?.address || "").trim();
  const vaultAddress = (process.env.VAULT_ADDRESS || fallback?.contracts?.WardGateVault?.address || "").trim();
  const trustedMerchantAddress = (process.env.TRUSTED_MERCHANT_ADDRESS || fallback?.bootstrap?.trustedMerchantAddress || "").trim();
  const untrustedMerchantAddress = (process.env.UNTRUSTED_MERCHANT_ADDRESS || fallback?.bootstrap?.untrustedMerchantAddress || "").trim();
  const attackerAddress = (process.env.ATTACKER_ADDRESS || fallback?.bootstrap?.attackerAddress || "").trim();
  const trustedPriceUnits = String(process.env.X402_TRUSTED_PRICE_UNITS || "100000").trim();
  const untrustedPriceUnits = String(process.env.X402_UNTRUSTED_PRICE_UNITS || "100000").trim();

  const agentKey = normalizePrivateKey(process.env.AGENT_SESSION_PRIVATE_KEY);
  const agentSessionAddress = agentKey
    ? new ethers.Wallet(agentKey).address
    : (process.env.AGENT_SESSION_ADDRESS || fallback?.bootstrap?.agentSessionAddress || "").trim();

  return {
    rpcUrl,
    wsRpcUrl,
    chainId,
    chainIdHex: `0x${chainId.toString(16).toUpperCase()}`,
    networkName: "QDay Aevum Testnet",
    explorerUrl,
    faucetUrl: "https://faucet.qday.info/en",
    tusd8Address,
    registryAddress,
    vaultAddress,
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
  if (!cachedProvider) {
    const { rpcUrl, chainId } = getEnvConfig();
    cachedProvider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true });
  }
  return cachedProvider;
}

export function getAgentSigner() {
  const key = normalizePrivateKey(process.env.AGENT_SESSION_PRIVATE_KEY);
  if (!key) {
    throw new Error("AGENT_SESSION_PRIVATE_KEY is not configured in environment variables.");
  }
  return new ethers.Wallet(key, getProvider());
}

export function getVaultContract(signerOrProvider = getProvider()) {
  const { vaultAddress } = getEnvConfig();
  if (!ethers.isAddress(vaultAddress)) {
    throw new Error("VAULT_ADDRESS is not configured.");
  }
  return new ethers.Contract(vaultAddress, WARDGATE_VAULT_ABI, signerOrProvider);
}

export function getRegistryContract(signerOrProvider = getProvider()) {
  const { registryAddress } = getEnvConfig();
  if (!ethers.isAddress(registryAddress)) {
    throw new Error("REGISTRY_ADDRESS is not configured.");
  }
  return new ethers.Contract(registryAddress, ERC8004_REGISTRY_ABI, signerOrProvider);
}

export function getTusd8Contract(signerOrProvider = getProvider()) {
  const { tusd8Address } = getEnvConfig();
  return new ethers.Contract(tusd8Address, ERC20_ABI, signerOrProvider);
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
