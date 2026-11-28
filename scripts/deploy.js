import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { network } from "hardhat";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const DEPLOYMENTS_DIR = path.join(ROOT_DIR, "deployments");
const DEPLOYMENT_FILE = path.join(DEPLOYMENTS_DIR, "aevum-44005.json");

const EXPLORER_URL = (process.env.EXPLORER_URL || "https://explorer-test.qday.info").replace(/\/$/, "");
const TUSD8_ADDRESS = process.env.TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483";

const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
  "function transfer(address to, uint256 value) returns (bool)",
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

function exportSharedAbis() {
  const vaultArtifactPath = path.join(
    ROOT_DIR,
    "artifacts",
    "contracts",
    "WardGateVault.sol",
    "WardGateVault.json"
  );
  const registryArtifactPath = path.join(
    ROOT_DIR,
    "artifacts",
    "contracts",
    "ERC8004Registry.sol",
    "ERC8004Registry.json"
  );

  const vaultArtifact = JSON.parse(fs.readFileSync(vaultArtifactPath, "utf8"));
  const registryArtifact = JSON.parse(fs.readFileSync(registryArtifactPath, "utf8"));

  const abiModuleContent = `// Auto-generated from Hardhat build artifacts by scripts/deploy.js
// Do not edit manually; re-run deployment/compile export if contract ABIs change.

export const ERC20_ABI = ${JSON.stringify(ERC20_ABI, null, 2)};

export const ERC8004_REGISTRY_ABI = ${JSON.stringify(registryArtifact.abi, null, 2)};

export const WARDGATE_VAULT_ABI = ${JSON.stringify(vaultArtifact.abi, null, 2)};
`;

  fs.mkdirSync(path.join(ROOT_DIR, "shared"), { recursive: true });
  fs.mkdirSync(path.join(ROOT_DIR, "public", "js"), { recursive: true });
  fs.writeFileSync(path.join(ROOT_DIR, "shared", "abis.js"), abiModuleContent, "utf8");
  fs.writeFileSync(path.join(ROOT_DIR, "public", "js", "abis.js"), abiModuleContent, "utf8");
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
  const tusd8 = new ethers.Contract(TUSD8_ADDRESS, ERC20_ABI, deployer);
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

  console.log("=== WardGate Live Deployment — QDay Aevum Testnet (44005) ===");
  console.log(`Deployer Address : ${deployer.address}`);
  console.log(`Deployer tQDAY   : ${ethers.formatEther(gasBalance)} tQDAY`);
  console.log(`Deployer ${symbol}   : ${ethers.formatUnits(tusd8Balance, 6)} ${symbol}`);
  console.log(`Live tUSD8       : ${TUSD8_ADDRESS}`);

  // 1. Deploy ERC8004Registry
  console.log("\n[1/2] Deploying ERC8004Registry...");
  const RegistryFactory = await ethers.getContractFactory("ERC8004Registry", deployer);
  const registry = await RegistryFactory.deploy(deployer.address);
  const registryTx = registry.deploymentTransaction();
  const registryReceipt = await registryTx.wait();
  const registryAddress = await registry.getAddress();
  console.log(`ERC8004Registry  : ${registryAddress}`);
  console.log(`Deploy Tx        : ${EXPLORER_URL}/tx/${registryTx.hash} (block #${registryReceipt.blockNumber})`);

  // 2. Deploy WardGateVault
  console.log("\n[2/2] Deploying WardGateVault...");
  const VaultFactory = await ethers.getContractFactory("WardGateVault", deployer);
  const vault = await VaultFactory.deploy(TUSD8_ADDRESS, registryAddress, deployer.address);
  const vaultTx = vault.deploymentTransaction();
  const vaultReceipt = await vaultTx.wait();
  const vaultAddress = await vault.getAddress();
  console.log(`WardGateVault    : ${vaultAddress}`);
  console.log(`Deploy Tx        : ${EXPLORER_URL}/tx/${vaultTx.hash} (block #${vaultReceipt.blockNumber})`);

  // 3. Live on-chain smoke read checks (verifies deployed bytecode executes cleanly on QDay Aevum EVM)
  const [liveToken, liveRegistry, liveOwner, liveAgentCount, liveVaultBal] = await Promise.all([
    vault.token(),
    vault.reputationRegistry(),
    vault.owner(),
    registry.totalRegisteredAgents(),
    vault.vaultBalance(),
  ]);

  if (liveToken.toLowerCase() !== TUSD8_ADDRESS.toLowerCase()) {
    throw new Error(`Vault token mismatch: ${liveToken}`);
  }
  if (liveRegistry.toLowerCase() !== registryAddress.toLowerCase()) {
    throw new Error(`Vault registry mismatch: ${liveRegistry}`);
  }
  console.log(
    `\nOn-Chain Smoke Check OK: owner=${liveOwner}, registeredAgents=${liveAgentCount}, vaultBalance=${ethers.formatUnits(liveVaultBal, 6)} ${symbol}`
  );

  // 4. Persist addresses to .env, deployment manifest, and shared ABIs
  upsertEnvValue(ENV_PATH, "REGISTRY_ADDRESS", registryAddress);
  upsertEnvValue(ENV_PATH, "VAULT_ADDRESS", vaultAddress);
  exportSharedAbis();

  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  const manifest = {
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
      ERC8004Registry: {
        address: registryAddress,
        txHash: registryTx.hash,
        blockNumber: registryReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${registryAddress}`,
        txExplorer: `${EXPLORER_URL}/tx/${registryTx.hash}`,
      },
      WardGateVault: {
        address: vaultAddress,
        txHash: vaultTx.hash,
        blockNumber: vaultReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${vaultAddress}`,
        txExplorer: `${EXPLORER_URL}/tx/${vaultTx.hash}`,
      },
    },
  };

  fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(`\nSaved deployment manifest to deployments/aevum-44005.json`);
  console.log(`Updated REGISTRY_ADDRESS and VAULT_ADDRESS in .env`);
  console.log(`Exported compiled ABIs to shared/abis.js and public/js/abis.js`);
}

main().catch((err) => {
  console.error("Deployment failed:", err);
  process.exit(1);
});
