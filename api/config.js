import { ethers } from "ethers";
import {
  getEnvConfig,
  getProvider,
  getRegistryContract,
  getVaultContract,
} from "../lib/chain.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const cfg = getEnvConfig();
  let liveSnapshot = null;

  try {
    if (ethers.isAddress(cfg.vaultAddress) && ethers.isAddress(cfg.registryAddress)) {
      const provider = getProvider();
      const vault = getVaultContract(provider);
      const registry = getRegistryContract(provider);

      const [
        blockNumber,
        vaultOwner,
        vaultTotal,
        vaultAvailable,
        reservedQuarantine,
        trustedDetails,
        untrustedDetails,
        agentGas,
      ] = await Promise.all([
        provider.getBlockNumber(),
        vault.owner(),
        vault.vaultBalance(),
        vault.availableBalance(),
        vault.reservedForQuarantine(),
        ethers.isAddress(cfg.trustedMerchantAddress)
          ? registry.getReputationDetails(cfg.trustedMerchantAddress)
          : null,
        ethers.isAddress(cfg.untrustedMerchantAddress)
          ? registry.getReputationDetails(cfg.untrustedMerchantAddress)
          : null,
        ethers.isAddress(cfg.agentSessionAddress)
          ? provider.getBalance(cfg.agentSessionAddress)
          : 0n,
      ]);

      liveSnapshot = {
        blockNumber,
        vaultOwner,
        vaultTotalUnits: vaultTotal.toString(),
        vaultTotalFormatted: ethers.formatUnits(vaultTotal, 6),
        vaultAvailableUnits: vaultAvailable.toString(),
        vaultAvailableFormatted: ethers.formatUnits(vaultAvailable, 6),
        reservedQuarantineUnits: reservedQuarantine.toString(),
        reservedQuarantineFormatted: ethers.formatUnits(reservedQuarantine, 6),
        agentGasFormatted: ethers.formatEther(agentGas),
        trustedMerchantScore: trustedDetails ? Number(trustedDetails.score) : 0,
        untrustedMerchantScore: untrustedDetails ? Number(untrustedDetails.score) : 0,
      };
    }
  } catch (err) {
    liveSnapshot = { error: err.message };
  }

  return res.status(200).json({
    ok: true,
    config: cfg,
    liveSnapshot,
  });
}
