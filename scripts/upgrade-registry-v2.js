import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import {
  ERC8004_REGISTRY_V2_ABI,
  WARDGATE_FACTORY_ABI,
  WARDGATE_VAULT_V2_ABI,
} from "../shared/abis.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const DEPLOYMENT_FILE = path.join(ROOT_DIR, "deployments", "aevum-v2-44005.json");
const ARTIFACT_FILE = path.join(
  ROOT_DIR,
  "artifacts",
  "contracts",
  "ERC8004RegistryV2.sol",
  "ERC8004RegistryV2.json"
);

function upsertEnvValue(filePath, key, value) {
  if (!fs.existsSync(filePath)) return;
  let content = fs.readFileSync(filePath, "utf8");
  const regex = new RegExp(`^${key}=.*$`, "m");
  if (regex.test(content)) {
    content = content.replace(regex, `${key}=${value}`);
  } else {
    const suffix = content.endsWith("\n") || content.length === 0 ? "" : "\n";
    content += `${suffix}${key}=${value}\n`;
  }
  fs.writeFileSync(filePath, content, "utf8");
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(DEPLOYMENT_FILE, "utf8"));
  const rpcUrl = (process.env.RPC_URL || manifest.rpcUrl || "https://rpc-test.qday.info").trim();
  const explorerUrl = (process.env.EXPLORER_URL || manifest.explorerUrl || "https://explorer-test.qday.info")
    .trim()
    .replace(/\/$/, "");
  const rawKey = (process.env.DEPLOYER_PRIVATE_KEY || "").trim();
  if (!rawKey) {
    throw new Error("DEPLOYER_PRIVATE_KEY is missing in .env");
  }
  const privKey = rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`;

  const provider = new ethers.JsonRpcProvider(rpcUrl, 44005, { staticNetwork: true });
  const deployer = new ethers.Wallet(privKey, provider);
  const net = await provider.getNetwork();
  if (net.chainId !== 44005n) {
    throw new Error(`Expected QDay Aevum Testnet (44005), connected to ${net.chainId}`);
  }

  const factoryAddress = ethers.getAddress(
    process.env.VAULT_FACTORY_ADDRESS || manifest.contracts.WardGateVaultFactory.address
  );
  const trustedMerchant = ethers.getAddress(
    process.env.TRUSTED_MERCHANT_ADDRESS || manifest.testbedMerchants.trustedOracle.address
  );
  const untrustedMerchant = ethers.getAddress(
    process.env.UNTRUSTED_MERCHANT_ADDRESS || manifest.testbedMerchants.untrustedEndpoint.address
  );

  const gasBal = await provider.getBalance(deployer.address);
  console.log("=== WardGate v2 — ERC8004RegistryV2 Live Upgrade & Wiring (QDay Aevum 44005) ===");
  console.log(`Deployer         : ${deployer.address}`);
  console.log(`Deployer Gas     : ${ethers.formatEther(gasBal)} tQDAY`);
  console.log(`VaultFactory     : ${factoryAddress}`);
  console.log(`Trusted Oracle   : ${trustedMerchant}`);
  console.log(`Untrusted Target : ${untrustedMerchant}`);

  const artifact = JSON.parse(fs.readFileSync(ARTIFACT_FILE, "utf8"));
  const RegistryFactory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, deployer);

  console.log("\n[1/5] Deploying fixed ERC8004RegistryV2...");
  const newRegistry = await RegistryFactory.deploy(deployer.address);
  const deployTx = newRegistry.deploymentTransaction();
  const deployReceipt = await provider.waitForTransaction(deployTx.hash, 1, 90000);
  const newRegistryAddress = ethers.getAddress(await newRegistry.getAddress());
  console.log(`New Registry V2  : ${newRegistryAddress}`);
  console.log(`Deploy Tx        : ${explorerUrl}/tx/${deployTx.hash} (block #${deployReceipt.blockNumber})`);

  const registryContract = new ethers.Contract(newRegistryAddress, ERC8004_REGISTRY_V2_ABI, deployer);

  console.log("\n[2/5] Linking WardGateVaultFactory in new ERC8004RegistryV2...");
  const linkTx = await registryContract.setVaultFactory(factoryAddress);
  await provider.waitForTransaction(linkTx.hash, 1, 90000);
  console.log(`Factory Linked   : ${explorerUrl}/tx/${linkTx.hash}`);

  console.log("\n[3/5] Registering & attesting reference identities...");
  const r1Tx = await registryContract.registerFor(trustedMerchant, "/erc8004/trusted-oracle.json");
  await provider.waitForTransaction(r1Tx.hash, 1, 90000);

  const attestTx = await registryContract.setAttestedScore(
    trustedMerchant,
    92,
    "WardGate v2 Reference Testbed Oracle Attestation"
  );
  await provider.waitForTransaction(attestTx.hash, 1, 90000);

  const r2Tx = await registryContract.registerFor(untrustedMerchant, "/erc8004/untrusted-endpoint.json");
  await provider.waitForTransaction(r2Tx.hash, 1, 90000);
  console.log(`Identities Ready : ${explorerUrl}/tx/${attestTx.hash}`);

  console.log("\n[4/5] Updating default registry on WardGateVaultFactory...");
  const factoryContract = new ethers.Contract(factoryAddress, WARDGATE_FACTORY_ABI, deployer);
  const facUpdateTx = await factoryContract.setDefaultReputationRegistry(newRegistryAddress);
  await provider.waitForTransaction(facUpdateTx.hash, 1, 90000);
  console.log(`Factory Updated  : ${explorerUrl}/tx/${facUpdateTx.hash}`);

  console.log("\n[5/5] Upgrading deployer-owned existing vaults to new ERC8004RegistryV2...");
  const totalVaults = Number(await factoryContract.totalVaults());
  const allVaults = await factoryContract.getVaultsPage(0, Math.max(totalVaults, 1));
  for (const vAddr of allVaults) {
    const vault = new ethers.Contract(vAddr, WARDGATE_VAULT_V2_ABI, deployer);
    const [ownerAddr, currReg] = await Promise.all([vault.owner(), vault.reputationRegistry()]);
    if (ownerAddr.toLowerCase() === deployer.address.toLowerCase()) {
      if (currReg.toLowerCase() !== newRegistryAddress.toLowerCase()) {
        const upTx = await vault.setReputationRegistry(newRegistryAddress);
        await provider.waitForTransaction(upTx.hash, 1, 90000);
        console.log(`Upgraded Vault   : ${vAddr} -> ${explorerUrl}/tx/${upTx.hash}`);
      }
    } else {
      console.log(`Skipped Non-Owner Vault: ${vAddr} (owned by ${ownerAddr})`);
    }
  }

  // On-chain verification assertions
  const [trustedEval, untrustedEval, factoryDefaultReg] = await Promise.all([
    registryContract.evaluateTrust(trustedMerchant),
    registryContract.evaluateTrust(untrustedMerchant),
    factoryContract.reputationRegistry(),
  ]);
  if (Number(trustedEval.effectiveScore) !== 92 || !trustedEval.attested) {
    throw new Error(`Unexpected trustedOracle state: score=${trustedEval.effectiveScore}`);
  }
  if (Number(untrustedEval.effectiveScore) !== 35 || untrustedEval.attested) {
    throw new Error(`Unexpected untrustedEndpoint state: score=${untrustedEval.effectiveScore}`);
  }
  if (factoryDefaultReg.toLowerCase() !== newRegistryAddress.toLowerCase()) {
    throw new Error(`Factory default registry mismatch: ${factoryDefaultReg}`);
  }

  console.log(
    `\nOn-Chain Verification Passed:\n` +
      `  Trusted Oracle Score   : ${trustedEval.effectiveScore}/100 (attested=true)\n` +
      `  Untrusted Target Score : ${untrustedEval.effectiveScore}/100 (attested=false, capped <=65)\n` +
      `  Factory Default Reg    : ${factoryDefaultReg}`
  );

  // Update .env and deployments/aevum-v2-44005.json
  upsertEnvValue(ENV_PATH, "REGISTRY_V2_ADDRESS", newRegistryAddress);
  manifest.deployedAt = new Date().toISOString();
  manifest.contracts.ERC8004RegistryV2 = {
    address: newRegistryAddress,
    txHash: deployTx.hash,
    blockNumber: Number(deployReceipt.blockNumber),
    explorer: `${explorerUrl}/address/${newRegistryAddress}`,
    txExplorer: `${explorerUrl}/tx/${deployTx.hash}`,
  };
  manifest.testbedMerchants.trustedOracle.effectiveScore = Number(trustedEval.effectiveScore);
  manifest.testbedMerchants.untrustedEndpoint.effectiveScore = Number(untrustedEval.effectiveScore);
  fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  console.log(`\nUpdated .env and deployments/aevum-v2-44005.json with ${newRegistryAddress}`);
}

main().catch((err) => {
  console.error("ERC8004RegistryV2 upgrade failed:", err);
  process.exit(1);
});
