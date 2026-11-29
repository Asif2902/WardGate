import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { network } from "hardhat";
import { exportAllSharedAbis, MULTICALL3_ABI } from "./export-abis.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const DEPLOYMENTS_DIR = path.join(ROOT_DIR, "deployments");
const DEPLOYMENT_FILE = path.join(DEPLOYMENTS_DIR, "aevum-v2-44005.json");

const EXPLORER_URL = (process.env.EXPLORER_URL || "https://explorer-test.qday.info").replace(/\/$/, "");
const TUSD8_ADDRESS = process.env.TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483";
const MULTICALL3_ADDRESS =
  process.env.MULTICALL3_ADDRESS || "0xcA11bde05977b3631167028862bE2a173976CA11";

const ERC20_CHECK_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address account) view returns (uint256)",
];

function upsertEnvValue(filePath, key, value) {
  let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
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
  const { ethers } = await network.create();
  const [deployer] = await ethers.getSigners();
  if (!deployer) {
    throw new Error("DEPLOYER_PRIVATE_KEY is missing or invalid in .env");
  }

  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 44005n) {
    throw new Error(`Expected QDay Aevum Testnet (Chain ID 44005), connected to ${net.chainId}`);
  }

  const gasBalance = await ethers.provider.getBalance(deployer.address);
  const tusd8 = new ethers.Contract(TUSD8_ADDRESS, ERC20_CHECK_ABI, deployer);
  const [symbol, decimals, tusd8Balance] = await Promise.all([
    tusd8.symbol(),
    tusd8.decimals(),
    tusd8.balanceOf(deployer.address),
  ]);

  if (Number(decimals) !== 6) {
    throw new Error(`Expected 6 decimals for ${TUSD8_ADDRESS}, got ${decimals}`);
  }
  if (gasBalance === 0n) {
    throw new Error(`Deployer ${deployer.address} has 0 tQDAY. Fund via https://faucet.qday.info/en`);
  }

  console.log("=== WardGate v2 Multi-User Deployment — QDay Aevum Testnet (44005) ===");
  console.log(`Deployer Address : ${deployer.address}`);
  console.log(`Deployer tQDAY   : ${ethers.formatEther(gasBalance)} tQDAY`);
  console.log(`Deployer ${symbol}   : ${ethers.formatUnits(tusd8Balance, 6)} ${symbol}`);
  console.log(`Live tUSD8       : ${TUSD8_ADDRESS}`);
  console.log(`Live Multicall3  : ${MULTICALL3_ADDRESS}`);

  // 1. Deploy Sybil-Hardened ERC8004RegistryV2
  console.log("\n[1/5] Deploying ERC8004RegistryV2...");
  const RegistryV2Factory = await ethers.getContractFactory("ERC8004RegistryV2", deployer);
  const registryV2 = await RegistryV2Factory.deploy(deployer.address);
  const regTx = registryV2.deploymentTransaction();
  const regReceipt = await regTx.wait();
  const registryV2Address = await registryV2.getAddress();
  console.log(`ERC8004RegistryV2: ${registryV2Address}`);
  console.log(`Deploy Tx        : ${EXPLORER_URL}/tx/${regTx.hash} (block #${regReceipt.blockNumber})`);

  // 2. Deploy WardGateVaultV2 Singleton Implementation (initializers locked)
  console.log("\n[2/5] Deploying WardGateVaultV2 singleton implementation...");
  const VaultV2ImplFactory = await ethers.getContractFactory("WardGateVaultV2", deployer);
  const vaultImpl = await VaultV2ImplFactory.deploy();
  const implTx = vaultImpl.deploymentTransaction();
  const implReceipt = await implTx.wait();
  const vaultImplAddress = await vaultImpl.getAddress();
  console.log(`WardGateVaultV2  : ${vaultImplAddress}`);
  console.log(`Deploy Tx        : ${EXPLORER_URL}/tx/${implTx.hash} (block #${implReceipt.blockNumber})`);

  // 3. Deploy WardGateVaultFactory (EIP-1167 deterministic per-user clones)
  console.log("\n[3/5] Deploying WardGateVaultFactory...");
  const FactoryContract = await ethers.getContractFactory("WardGateVaultFactory", deployer);
  const vaultFactory = await FactoryContract.deploy(
    vaultImplAddress,
    TUSD8_ADDRESS,
    registryV2Address,
    deployer.address
  );
  const facTx = vaultFactory.deploymentTransaction();
  const facReceipt = await facTx.wait();
  const vaultFactoryAddress = await vaultFactory.getAddress();
  console.log(`VaultFactory     : ${vaultFactoryAddress}`);
  console.log(`Deploy Tx        : ${EXPLORER_URL}/tx/${facTx.hash} (block #${facReceipt.blockNumber})`);

  // 4. Link Factory into ERC8004RegistryV2 so genuine user vaults can record verified settlements
  console.log("\n[4/5] Linking WardGateVaultFactory in ERC8004RegistryV2...");
  const linkTx = await registryV2.setVaultFactory(vaultFactoryAddress);
  await linkTx.wait();
  console.log(`Factory Linked   : ${EXPLORER_URL}/tx/${linkTx.hash}`);

  // 5. Seed Testbed Reference Endpoints in ERC8004RegistryV2 (Attested Oracle = 92, Unattested = <=65)
  console.log("\n[5/5] Registering Sandbox Testbed Merchants in ERC8004RegistryV2...");
  let trustedMerchant = (process.env.TRUSTED_MERCHANT_ADDRESS || "").trim();
  let untrustedMerchant = (process.env.UNTRUSTED_MERCHANT_ADDRESS || "").trim();
  let attackerAddr = (process.env.ATTACKER_ADDRESS || "").trim();

  if (!ethers.isAddress(trustedMerchant)) {
    trustedMerchant = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "TRUSTED_MERCHANT_ADDRESS", trustedMerchant);
  }
  if (!ethers.isAddress(untrustedMerchant)) {
    untrustedMerchant = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "UNTRUSTED_MERCHANT_ADDRESS", untrustedMerchant);
  }
  if (!ethers.isAddress(attackerAddr)) {
    attackerAddr = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "ATTACKER_ADDRESS", attackerAddr);
  }

  if (!(await registryV2.isRegistered(trustedMerchant))) {
    const r1 = await registryV2.registerFor(trustedMerchant, "/erc8004/trusted-oracle.json");
    await r1.wait();
  }
  const attestTx = await registryV2.setAttestedScore(
    trustedMerchant,
    92,
    "WardGate v2 Reference Testbed Oracle Attestation"
  );
  await attestTx.wait();

  if (!(await registryV2.isRegistered(untrustedMerchant))) {
    const r2 = await registryV2.registerFor(untrustedMerchant, "/erc8004/untrusted-endpoint.json");
    await r2.wait();
  }

  // Live smoke checks
  const multicall = new ethers.Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, deployer);
  const [trustedEval, untrustedEval, predictedDeployerVault, mcGas] = await Promise.all([
    registryV2.evaluateTrust(trustedMerchant),
    registryV2.evaluateTrust(untrustedMerchant),
    vaultFactory.predictVaultAddress(deployer.address, 0),
    multicall.getEthBalance(deployer.address),
  ]);

  console.log(
    `\nSmoke Check OK:\n` +
      `  Trusted Testbed Score   : ${trustedEval.effectiveScore}/100 (Attested=${trustedEval.attested})\n` +
      `  Untrusted Testbed Score : ${untrustedEval.effectiveScore}/100 (Attested=${untrustedEval.attested}, capped <=65)\n` +
      `  Predicted Vault #0      : ${predictedDeployerVault}\n` +
      `  Multicall3 Gas Check    : ${ethers.formatEther(mcGas)} tQDAY`
  );

  // Persist V2 contract addresses to .env and manifest
  upsertEnvValue(ENV_PATH, "REGISTRY_V2_ADDRESS", registryV2Address);
  upsertEnvValue(ENV_PATH, "VAULT_V2_IMPLEMENTATION_ADDRESS", vaultImplAddress);
  upsertEnvValue(ENV_PATH, "VAULT_FACTORY_ADDRESS", vaultFactoryAddress);
  upsertEnvValue(ENV_PATH, "MULTICALL3_ADDRESS", MULTICALL3_ADDRESS);
  exportAllSharedAbis();

  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  const manifest = {
    version: "2.0.0",
    network: "QDay Aevum Testnet",
    chainId: 44005,
    rpcUrl: process.env.RPC_URL || "https://rpc-test.qday.info",
    explorerUrl: EXPLORER_URL,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    contracts: {
      tUSD8: {
        address: TUSD8_ADDRESS,
        symbol,
        decimals: Number(decimals),
        explorer: `${EXPLORER_URL}/address/${TUSD8_ADDRESS}`,
      },
      Multicall3: {
        address: MULTICALL3_ADDRESS,
        explorer: `${EXPLORER_URL}/address/${MULTICALL3_ADDRESS}`,
      },
      ERC8004RegistryV2: {
        address: registryV2Address,
        txHash: regTx.hash,
        blockNumber: regReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${registryV2Address}`,
        txExplorer: `${EXPLORER_URL}/tx/${regTx.hash}`,
      },
      WardGateVaultV2Implementation: {
        address: vaultImplAddress,
        txHash: implTx.hash,
        blockNumber: implReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${vaultImplAddress}`,
        txExplorer: `${EXPLORER_URL}/tx/${implTx.hash}`,
      },
      WardGateVaultFactory: {
        address: vaultFactoryAddress,
        txHash: facTx.hash,
        blockNumber: facReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${vaultFactoryAddress}`,
        txExplorer: `${EXPLORER_URL}/tx/${facTx.hash}`,
      },
    },
    testbedMerchants: {
      trustedOracle: {
        address: trustedMerchant,
        effectiveScore: Number(trustedEval.effectiveScore),
      },
      untrustedEndpoint: {
        address: untrustedMerchant,
        effectiveScore: Number(untrustedEval.effectiveScore),
      },
    },
  };

  fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(`\nSaved V2 deployment manifest to deployments/aevum-v2-44005.json`);
  console.log(
    `Updated REGISTRY_V2_ADDRESS, VAULT_V2_IMPLEMENTATION_ADDRESS, and VAULT_FACTORY_ADDRESS in .env`
  );
}

main().catch((err) => {
  console.error("V2 deployment failed:", err);
  process.exit(1);
});
